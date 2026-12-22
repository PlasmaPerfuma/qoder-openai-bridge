# qoder-bridge

把 **Qoder CN**（Qoder 官方 CLI 的 agent 内核）包装成一个 **OpenAI 兼容的模型服务**，并让它能**调用宿主 agent 的工具**。

一句话：**Qoder 只出脑子，手待在宿主这边。**

- 对外是一个 `/v1/chat/completions`（SSE 流式、`tools`、图片都支持）
- 对内把宿主的工具声明成假 MCP 工具喂给 Qoder CLI；Qoder 想调工具时桥拦下来，翻成 OpenAI `tool_calls` 交给宿主执行，再把结果灌回挂起的 MCP 调用
- 于是 Qoder 的订阅额度（Credits）拿来当脑子用，真正的读写文件 / 跑命令仍走宿主自己的工具与权限

> 为 Windows 上跑 DeepSeek Harness（DSH）而写，但任何 OpenAI 兼容客户端都能接。

## 实测

| 指标 | 数值 |
| --- | --- |
| 冷启动一次 | ~14s |
| 常驻后每轮 | 1.3–3.6s |
| 内存 | ~400MB / 每路 worker |
| 一次工具往返 | 0.16–0.34 credit（Qoder 内置工具约 0.97） |
| 已验证工具往返 | Auto / DeepSeek-V4-Pro / GLM-5.4 / MiniMax-M4 / Kimi-K3.1-Pro |

## 原理

```
宿主 / DSH（OpenAI 客户端）
  │  POST /v1/chat/completions   messages + tools
  ▼
bridge.cjs   127.0.0.1:8788
  │  spawn: Qoder CN.exe <worker.mjs> -p
  │         --input-format stream-json --output-format stream-json
  │         --include-partial-messages -m <Qoder 模型>
  │         --system-prompt "<宿主提示>" --tools mcp__bridge__Read,...
  ▼
Qoder CLI（Electron，ELECTRON_RUN_AS_NODE=1）
  │  想调工具 → stdout 吐 mcp_call 事件
  ▼
bridge.cjs   把 tool_use 翻成 OpenAI tool_calls → SSE 流回宿主
  │
宿主真执行（Read / Grep / Bash / run_code …），把 tool 结果发回来
  │
bridge.cjs   把结果灌回挂起的 MCP 调用 → Qoder 继续生成
```

## 关键设计

1. **工作目录跟随**：从消息里正则抓 `Current working directory: "..."`，设成 Qoder CLI 的 cwd；变了就重启 worker，模型因此知道自己在哪个工作区。
2. **身份覆盖**：spawn 时用 `--system-prompt` 整段替换 Qoder 自带 system prompt（不改 34MB bundle、不碰 wasm 签名）。实测 Auto / DeepSeek-V4-Pro / GLM-5.4 都会自称宿主的 agent 名；Kimi-K3.1-Pro 仍自称 Kimi/Moonshot（模型自身身份太硬）。
3. **一会话一 worker**：会话键 = `cwd + 模型 + 工具集 + maxTokens + 首条 user 指纹`。工具集或 cwd 变了才重启 worker。
4. **会话对齐（align / rebind）**：每次请求先比对消息指纹前缀。命中 `fast` 就直接续；否则用 `convKey` 去掉「首条 user 指纹」再匹配一次（`rebind`）——压缩工具改写会话头部时能复用已有 worker，免 14s 冷启；实在认不出才 `replay` 全量重放 transcript。
5. **工具回灌识别**：请求尾部的消息未必是 `role=tool`——压缩插件会在工具结果后追加一条 user 注记。桥按 `QODER_TAIL_SCAN`（默认 4）往前扫，找到 tool 消息且其后全是 user 注记就算回灌，并把这些注记合并进正文。
6. **真增量流**：CLI 开了 `--include-partial-messages`，逐块 `content_block_delta` 直通 SSE，首字延迟接近原生。
7. **视觉**：当前轮的 `image_url` / base64 图片转成 CLI 的 image block（远端图片先取回 base64，超 8MB 丢弃）。历史图片在重放时降级成文字占位说明，不伪造。
8. **400 档位退让**：上游拒收 reasoning effort 时，桥按模型记黑名单落盘（`data/effort-blocked.json`，删掉即重置），退档重试；且不会把上游的「假正文」当回答。
9. **假死兜底**：工具结果迟迟不回 → 宽限（90s）+ TTL（30min）+ cancel 三层收口；外部 watchdog 每 60s 打 `/healthz`，连续两次失败才重启（60s 冷却、开机 180s 宽限、pid 单实例）。
10. **可观测**：按天分日志、`logs/crash.log`（含栈）、`[alive]` 心跳（10min）、`/healthz` 里的 `align` 统计。

## daemon 传输层（原型，默认关闭）

设 `QODER_TRANSPORT=daemon` 时桥改用 CLI 的 `--sdk` 常驻 daemon：一个进程持有全部会话（`daemon.initialize` → `daemon.authenticate` → `daemon.open_session`），帧按顶层 `session_id` 路由。abort 走会话级 `interrupt`（毫秒级、不杀进程、上下文保留）；daemon 挂了下轮自动重启并按 DSH 历史重放。模型/上下文窗口/思考档通过会话级 `initialize` + `set_model` 下发（daemon 不认 worker_args 里的 `--model`，模型要用 `data/models-probe.json` 的 catalog key）。已知限制：内部协议（`daemon_protocol_version=2`）随 CLI 升级可能变；Auto/Fast 的 catalog 没有 efforts，daemon 下忽略 `reasoning_effort`；中途换档会关会话并在下一轮重放；单 daemon 故障影响全部会话（靠自动重启补偿）。默认仍为 `print`。

```powershell
$env:QODER_BRIDGE_PORT=8790; $env:QODER_TRANSPORT=daemon; node bridge.cjs
node tests/test-daemon-mode.cjs 8790       # daemon 集成回归（9 项）
node tests/probe-daemon-transport.cjs fast # 协议层探针
```

## 快速开始

前提：Windows；**Qoder CN 已安装并登录**；Node ≥ 22.13（`node --version`）。

```powershell
git clone <this-repo> qoder-bridge
cd qoder-bridge
powershell -ExecutionPolicy Bypass -File install.ps1
```

`install.ps1` 会：找到 node → 渲染静默启动器 `start-*-silent.vbs` → 建 `logs/ data/` → 登记 HKCU 开机自启（`QoderBridge` 与 `QoderBridgeWatchdog`）→ 起桥与守护 → 打一次 `/healthz` 验证。

若自动探测不到 Qoder CLI / worker mjs，把仓库根的 `data.example.json` 复制成 `data/config.json` 再填路径（也可用 `QODER_CLI` / `QODER_WORKER_MJS`）。

参数：`-Root` 安装目录、`-Node` 指定 node.exe、`-Port` 端口（默认 8788）、`-NoAutostart` 不登记自启。

手动跑（调试用，带窗口）：

```powershell
node bridge.cjs            # 前台
node watchdog-bridge.cjs   # 外部守护，另开一个窗口
```

自检：

```powershell
curl http://127.0.0.1:8788/healthz
node tests/test-smoke.cjs 8788 qoder-auto "回答两个字：好的"
```

## 接到 DSH

在 DSH 的 profile patch（`~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `llm-pi-ai` providers）里加：

```yaml
- id: qoder-bridge
  displayName: Qoder (桥)
  api: openai-completions
  baseURL: http://127.0.0.1:8788/v1
  apiKeyEnv: QODER_BRIDGE_KEY      # 桥不校验，随便给个非空值
  models:
    - qoder-auto
    - qoder-fast
    - qoder-minimax-m4
    - qoder-deepseek-v4-pro
    # …完整 15 个见 examples/dsh-provider.yml
```

需要按模型声明 `contextWindow` / `maxTokens` / `input: [text, image]` 时，照 DSH 的 provider 写法展开成对象即可（示例见 `README` 上一节或仓库 `examples/`）。

Codex CLI 之类的客户端见 `examples/codex.config.toml`。

## 模型

桥对外暴露 `qoder-*`，映射到 Qoder 的模型名：

| 桥 model id | Qoder 模型 | Credits 倍率 |
| --- | --- | --- |
| `qoder-auto` | Auto | 0.3 |
| `qoder-fast` | Fast | 0.6 |
| `qoder-qwen4-max` | Qwen4-Max | 0.4 |
| `qoder-qwen3.8-max` | Qwen3.8-Max | 0.5 |
| `qoder-qwen3.8-flash` | Qwen3.8-Flash | 0.1 |
| `qoder-minimax-m4` | MiniMax-M4 | 0.16 |
| `qoder-step-5` | Step-5 | 0.18 |
| `qoder-deepseek-v4-pro` | DeepSeek-V4-Pro | 0.5 |
| `qoder-deepseek-flash` | DeepSeek-Flash | 0.1 |
| `qoder-glm-5.4` | GLM-5.4 | 0.8 |
| `qoder-glm-5.3` | GLM-5.3 | 0.8 |
| `qoder-glm-5.3-flash` | GLM-5.3-Flash | 0.1 |
| `qoder-kimi-k3.1-pro` | Kimi-K3.1-Pro | 1.0 |
| `qoder-kimi-k2.8-preview` | Kimi-K3.2-Flash（目录已改名，id 保留） | 0.1 |
| `qoder-minimax-m3.1-flash` | MiniMax-M3.1-Flash | 0.1 |

上下文窗口：桥从 Qoder 模型目录的 `availableContextWindows` 取最大档（200K/400K/1M，默认 1M）；别再拿 `maxInputTokens`（180k/96k 那列）当窗口上限——实测 1M 窗口下 180k 档的 Qwen3.8-Flash 吃下 743k tokens、MiniMax-M4 吃下 281k、96k 档的 V4-Pro 吃下 283k、200k 档的 Auto 吃下 283k，全部返回 200。DSH 侧声明 `contextWindow: 1000000`、`maxTokens: 128000` 时，compaction 预留 65536 headroom 仍有充足 pressure budget（见 `tests/probe-context-limit.cjs`）。

倍率读自 `data/models-probe.json` 的 `priceFactor`（与官方模型选择器同源），**只用于展示，不参与任何扣费计算**。

## 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/`、`/healthz` | 存活与状态：sessions / pending / align 计数 / caps |
| GET | `/v1/models` | 模型列表 |
| POST | `/v1/chat/completions` | 主入口，`stream:true` 走 SSE |
| POST | `/v1/embeddings` | 默认本地确定性向量（1024 维）；设 `QODER_EMBED_UPSTREAM` 则透传给任何 OpenAI 兼容服务 |
| GET | `/v1/usage`、`/v1/credits`、`/usage` | 额度视图（日 / 周 / 月、滚动窗口、官方缓存） |
| POST | `/v1/usage/refresh` | 主动刷官方额度 |

`/healthz` 里的 `align` 特别有用：`fast`（正常续会话）/ `rebind`（压缩变脸后复用）/ `replay`（冷启全量重放）/ `mismatch`（对不上，会重建）。`replay` 长期偏多说明会话键设计没吃住上游的改写。

## usage / credits 怎么来的

Qoder CLI 的 usage 事件里 **token 全是 0**，只有 `credits` 和 `context_usage_ratio` 是真值（官方文档也明说 token 不能直接换算成 Credits）。所以桥这样回填：

- `prompt_tokens` = `contextWindow × context_usage_ratio`（真实占比锚点，不是猜的）
- `completion_tokens` = 输出文本估算 ×模型系数（CJK 1 token/字、其它 3.5 字符/token）
- 同时回传 `credits`、`price_factor`、`credits_per_mtok`、`context_usage_ratio`、`duration_ms`
- 缓存命中：DSH 按 OpenAI 口径显示 `input = prompt_tokens - cached_tokens`，所以桥额外回传 `prompt_tokens_details.cached_tokens`。上游不给明细，这里按**同一会话上一轮已经进过上下文的那段**估算（前缀没被压缩改写时，上游 prefix cache 命中的正是它），命中估算时带 `cache_source: "estimated-prefix"`，首轮/换 key 后为 0
- 校准样本写 `data/usage-calib.jsonl`；若上游某天真的给了 token（`>0`），直接用真值（`usage.source = "upstream"`）

**不要拿这里的 token 做计费**，它只用于客户端估算上下文占用与展示；信用点以 `credits` 为准。

## 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `QODER_BRIDGE_PORT` | 8788 | 监听端口 |
| `QODER_CLI` | 自动探测 | Qoder CN.exe 路径 |
| `QODER_WORKER_MJS` | 自动探测 | worker runtime mjs 路径 |
| `QODER_TRANSPORT` | `print` | 传输层：`print`=一会话一 CLI 进程；`daemon`=单常驻 `--sdk` daemon（原型，见「daemon 传输层」） |
| `QODER_BRIDGE_CONFIG` | `data/config.json` | 覆盖 `cli` / `workerMjs` 等 |
| `QODER_MAX_SESSIONS` | 5 | 并发 worker 上限 |
| `QODER_SESSION_IDLE_MS` | 600000 | 空闲多久回收 worker |
| `QODER_QUEUE_MAX` | 8 | 单会话排队上限 |
| `QODER_WATCHDOG_MS` | 240000 | 一次请求的看门狗（超时判死） |
| `QODER_TOOL_TTL_MS` / `QODER_TOOL_GRACE_MS` | 1800000 / 90000 | 工具结果 TTL / 宽限 |
| `QODER_HEARTBEAT_MS` | 15000 | SSE 心跳间隔 |
| `QODER_TAIL_SCAN` | 4 | 回灌识别往前扫几条消息 |
| `QODER_REPLAY_CAP` | 1200000 | 重放 transcript 字符上限 |
| `QODER_REPLAY_MSG_CAP` | 24000 | 单条消息重放截断 |
| `QODER_SYS_CAP` | 60000 | system prompt 上限 |
| `QODER_CONTEXT_WINDOW` / `QODER_CTX_CAP` | 200000 / 1000000 | 上下文窗口与封顶 |
| `QODER_MAX_IMAGE_BYTES` | 8388608 | 单图上限 |
| `QODER_REPLAY_IMAGES` | 4 | 重放时最多附几张历史图片 |
| `QODER_REPLAY_IMG_BUDGET` | 12MB | 重放图片总预算 |
| `QODER_EMBED_DIM` | 1024 | 本地 embedding 维度 |
| `QODER_EMBED_UPSTREAM` / `QODER_EMBED_KEY` | — | 透传 `/v1/embeddings` 的上游地址与 key |
| `QODER_ALIVE_MS` | 600000 | `[alive]` 心跳间隔 |
| `QODER_WATCHDOG_INTERVAL_MS` / `QODER_WATCHDOG_TIMEOUT_MS` | 60000 / 8000 | 守护探测间隔 / 超时 |
| `QODER_WATCHDOG_DRYRUN` | — | `1` 只记日志不动手 |
| `QODER_QUOTA_RESET_DAY` | 自动 | 额度重置日 |

## 排障

| 症状 | 看哪里 |
| --- | --- |
| 请求转圈不出字 | `logs/bridge-YYYY-MM-DD.log` 找 `[req]` 的 `tail=` 与 `[align]`；`replay` 说明会话没认出来 |
| 桥静默消失 | `logs/crash.log`（有栈）、`logs/bridge-stdout.log`（stderr 落盘）、`logs/watchdog.log` |
| 工具调用卡死 | log 里 `[tool_call]` 之后有没有对应 `[tool_result]`；`[worker] kill stale pending` 说明兜底动作过 |
| 启动即退 | `[fatal] server error EADDRINUSE` = 端口被占（退出码 2）；`node --check bridge.cjs` 查语法 |
| 模型不认身份 | 见「关键设计 2」，某些模型自身身份过强 |
| 上游 400 | log 里 `[effort]` / `[retry]`；删 `data/effort-blocked.json` 可重置学习 |

## 目录

```
bridge.cjs              HTTP 服务（OpenAI 兼容 + SSE + 工具回灌 + 视觉 + 用量）
mcp-bridge.cjs          MCP stdio 服务，由 Qoder CLI 拉起，负责传工具调用
watchdog-bridge.cjs     外部守护：/healthz 探测 + 重启
install.ps1             安装：渲染启动器 + 登记自启 + 启动并验证
start-bridge.cmd        有窗口启动（调试）
templates/              静默启动器模板（install.ps1 渲染成 start-*-silent.vbs）
tests/                  冒烟脚本 + 上游事件探针（interrupt / usage）
examples/               DSH provider / Codex 配置示例
data.example.json       data/config.json 的模板（CLI 与 worker mjs 路径）
watch-align.mjs         align 统计复核小工具
data/                   运行期：models-probe.json、jsonl 账本、config.json
logs/                   按天日志 / crash.log / watchdog.log
```

仓库里不含 `logs/`、`data/`、`_archive/` 与本机渲染出来的 `start-*-silent.vbs`。

## 已知限制

- 只支持 **Windows**：依赖 Qoder CN 的 Electron CLI 与本机路径。
- Qoder CLI 的 token 字段不可用，usage 是估算（见上）。
- 真打断是 **杀 worker**：CLI 的 `control_request/interrupt` 在 `-p` 流式模式下不回包也不生效（`tests/probe-interrupt.cjs` 实测），所以 abort 走 `killWorkerKeepHistory` 并保留 `resumeSid` 预热，下一轮 fast path 免重放；代价是 CLI 侧那条被打断的 user 仍算「未答」，续问时它可能顺带补完。
- 历史图片在重放里最多附最近 4 张（总预算 12MB），更早的只留 `[图N]` 文字占位；图片同时落盘 `data/images/<sha1>.<ext>`。
- `/v1/embeddings` 默认是 hash-trick 向量：确定性、离线，但没有真正的语义泛化能力，只适合去重/粗排。
- 一个会话一个 worker；换模型/工具集/cwd 会重启 worker（约 14s）。
- 桥依赖 Qoder CLI 的内部接口（`stream-json`、MCP 工具注入），CLI 大版本升级后可能需要跟进。

## License

## 自检与 CI

```bash
node --check bridge.cjs      # 语法
node bridge.cjs --selftest   # 纯函数断言（不需要 Qoder CLI、不占端口）
```

`.github/workflows/ci.yml` 在 Windows 与 Ubuntu 的 Node 22 上跑这两步，外加 `install.ps1` 的语法解析。真正打上游的测试需要本机登录态，不进 CI。

## License

MIT，见 [LICENSE](LICENSE)。
