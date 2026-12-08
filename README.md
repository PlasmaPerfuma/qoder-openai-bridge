# qoder-openai-bridge

这个桥能把**你电脑上已经登录的 Qoder CN**变成一个 OpenAI 兼容接口，地址是 `http://127.0.0.1:8788/v1`。

任何会调 `/chat/completions` 的客户端（DeepSeek Harness、Codex、OpenCode、你自己写的脚本……）都可以直接连上来，用你的 Qoder 额度跑模型。

> Qoder 只负责出主意，动手的还是宿主程序。桥把宿主的工具交给 Qoder 来选，真正读写文件的是宿主。

## 为什么需要它

Qoder 官方提供的是 **Agent SDK**（`@qoder-ai/qoder-agent-sdk`）和 Cloud Agents API。

这两个都是「会话 / Agent」级别的接口，**没有**面向个人用户的 OpenAI 兼容模型接口。

所以，想让别的 harness 把 Qoder 当成一个普通模型来用，中间就得有个东西做翻译。这个桥就是干这个的。

## 原理

先看一遍请求的完整流程：

```
客户端 POST /v1/chat/completions (带 tools)
  └─> 桥把工具声明成假 MCP 工具（mcp__bridge__<Name>），喂给 Qoder CLI
       └─> Qoder 决定调用时，mcp-bridge.cjs 挂起这次 tools/call，转给桥
            └─> 桥合成 OpenAI tool_calls 返回给客户端 → 客户端真正执行
                 └─> 下一轮请求带上工具结果 → 桥灌回挂起的 MCP 响应
                      └─> Qoder 继续生成 → 最终文本返回
```

这里最关键的一点是：**Qoder CLI 的 `tool_use` 事件，和 OpenAI 的 `tool_calls` 其实是同一个结构**。

所以桥既不用逆向 Qoder 的网关，也不用伪造签名。

做法很简单：给 Qoder CLI 一套「假工具」，它想调哪个，桥就记下来，再翻译成 OpenAI 格式交给客户端去执行。

## 特性

- **OpenAI 兼容**：提供 `/v1/chat/completions`（含 SSE 分块）、`/v1/models`、`/v1/usage`
- **工具往返**：客户端声明的任意工具都能被 Qoder 调用，参数原样透传
- **工作区跟随**：从消息里抓 `Current working directory: "..."` 设为 CLI 的 cwd，目录变了会自动重启 worker
- **上下文对齐**：用消息指纹判断「CLI 那边的记录是否和客户端一致」。一致就只发新消息；不一致（换模型、换目录、客户端压缩过历史）就重放一段 transcript 对齐
- **多模型**：一个 DSH/OpenAI 的 model id 对应一个 Qoder `-m` 模型名
- **官方额度**：桥在后台跑 Qoder CN CLI 的 daemon 通道，直接问官方要账号额度（总量 / 已用 / 剩余 / 刷新时间），不用你自己填分母
- **本地记账**：每次请求的 credits 同时写到 `data/credits.jsonl`，和官方数字并排存着，方便核对有没有请求漏记
- **用量回传**：`usage` 里带 token 估算、credits、上下文占比和耗时。Qoder 只回 credits 和 `context_usage_ratio`，所以 prompt token 用「模型窗口 × 占比」推，completion token 按字符数估（约 3 字符/token）——够客户端显示成本和速度，不是精确账。流式请求带 `stream_options.include_usage` 时，按 OpenAI 规范在结尾补一个 `choices: []` 的 usage 块
- **压缩不丢会话（rebind）**：客户端把历史折成摘要后，「首条 user 消息」的指纹会变，会话键跟着变。桥用「最近消息的签名重合度」把请求认回原来的 CLI worker——不用冷启 14 秒，也不用重放一遍上下文
- **重放上限随窗口**：首轮全量重放默认 120 万字符，并按每个模型自己的上下文窗口收敛（窗口 × 1.2，最少 12 万）。历史里的图片会显式写成「这里原本有图，但重放只传文字」，不会静默变成 `[image_url]` 让模型瞎猜
- **外部守护**：`watchdog-bridge.cjs` 每 60 秒探一次 `/healthz`，连续两次不通就按端口找到卡住的进程、杀掉、静默重启（桥自己假死时只有外部能救）

## 环境要求

- Windows（当前版本依赖 Qoder CN 桌面端的安装结构）
- 本机装好 **Qoder CN** 并已登录（打开客户端登录一次就行）
- Node.js 18+

注意：桥自己**不会**拉起 Qoder 的登录流程。没登录的话，CLI 会报 `Not logged in`。

## 启动

```bat
:: 前台启动，Ctrl+C 结束
start-bridge.cmd
```

想无窗口常驻，双击 `start-bridge-silent.vbs`。

想开机自启，把它的快捷方式丢进 `shell:startup`。

建议同时挂一个外部守护（桥假死时进程还在、端口还占着，自己救不了自己）：

```bat
:: 无窗口常驻
wscript start-watchdog-silent.vbs

:: 或者注册成登录自启（只对当前用户、不需要管理员）
schtasks /create /tn QoderBridgeWatchdog /tr "wscript.exe \"%CD%\start-watchdog-silent.vbs\"" /sc onlogon /rl limited /f
```

守护的日志在 `logs/watchdog.log`：正常每 60 秒一行健康，异常时会写 `healthz FAIL #n`、`killing wedged pid=...`、`after restart: ok=true`。

看到下面这样的日志，就说明起来了：

```
[init] cli=C:\Users\you\AppData\Local\Programs\Qoder CN\Qoder CN.exe
[init] worker=...\qoder-worker-runtime.obf.mjs
listening on http://127.0.0.1:8788
```

可以自己测一下：

```bash
curl http://127.0.0.1:8788/v1/models
curl http://127.0.0.1:8788/v1/usage
```

## 接入客户端

下面三段是能直接抄的，仓库 `examples/` 里也有同名文件。

### DeepSeek Harness

```yaml
# ~/.dsh/profiles/desktop/cordis.patch.yml
llm-pi-ai:
  config:
    providers:
      - id: qoder-bridge
        api: openai-completions
        baseURL: http://127.0.0.1:8788/v1
        apiKeyEnv: QODER_BRIDGE_KEY   # 桥不校验，随便填
        models:
          - qoder-auto
          - qoder-qwen3.8-max
          - qoder-deepseek-v4-pro
          - qoder-glm-5.4
```

### Codex

```toml
# ~/.codex/config.toml
model = "qoder-auto"
model_provider = "qoder"

[model_providers.qoder]
name = "Qoder (local bridge)"
base_url = "http://127.0.0.1:8788/v1"
env_key = "QODER_BRIDGE_KEY"   # 随便填一个非空值
wire_api = "chat"              # 关键：Codex 默认走 responses，这里必须用 chat
```

```bash
set QODER_BRIDGE_KEY=x
codex
```

### 任意 OpenAI SDK

```python
from openai import OpenAI
c = OpenAI(base_url="http://127.0.0.1:8788/v1", api_key="x")
print(c.chat.completions.create(model="qoder-auto",
      messages=[{"role":"user","content":"hi"}]).choices[0].message.content)
```

## 配置

| 位置 | 键 | 说明 |
| --- | --- | --- |
| 环境变量 | `QODER_BRIDGE_PORT` | 监听端口，默认 8788 |
| 环境变量 | `QODER_CLI` | Qoder 可执行文件路径（默认自动探测 `%LOCALAPPDATA%\Programs\Qoder CN\Qoder CN.exe`） |
| 环境变量 | `QODER_WORKER_MJS` | `qoder-worker-runtime*.mjs` 路径（默认在安装目录里自动找） |
| 环境变量 | `QODER_BRIDGE_CONFIG` | 配置文件路径，默认 `data/config.json` |
| data/config.json | `cli` / `workerMjs` | 同上，不想设环境变量就写这里 |
| data/quota.json | `day` / `week` / `month` / `resetDay` | 本机账本的分母与套餐刷新日；拿到官方额度后分母以官方为准，这里只影响日/周窗口和 `localMonth` |
| 环境变量 | `QODER_QUOTA_DAY` / `QODER_QUOTA_WEEK` / `QODER_QUOTA_MONTH` | 同上的环境变量写法 |
| 环境变量 | `QODER_QUOTA_RESET_DAY` | 套餐刷新日，Qoder CN 是每月 17 号 0 点（默认 17） |
| 环境变量 | `QODER_REPLAY_CAP` | 首轮全量重放的字符上限（默认 1200000），实际还会按模型窗口收敛 |
| 环境变量 | `QODER_REPLAY_MSG_CAP` | 重放时单条消息的字符上限（默认 24000） |
| 环境变量 | `QODER_WATCHDOG_INTERVAL_MS` | 守护探活间隔（默认 60000） |
| 环境变量 | `QODER_WATCHDOG_TIMEOUT_MS` | 守护单次探活超时（默认 8000） |
| 环境变量 | `QODER_WATCHDOG_DRYRUN=1` | 守护只记日志、不杀进程不重启（排查用） |

`data/quota.json` 的写法示例：

```json
{ "month": 3000, "resetDay": 17, "resetHour": 0 }
```

## 额度是怎么查的

早先只能靠桥自己记账（也保留着）：每次请求 Qoder 在 `result` 事件里回一个 `total_credits`，桥累加成日/周/月。

但这样只能看到「经过这个桥的请求」，你在 Qoder 客户端或别的地方花的 credit 是看不到的。

现在的做法是直接问官方：桥在后台用 `Qoder CN.exe` 起一个 daemon 模式的 CLI 进程（`ELECTRON_RUN_AS_NODE=1` + `--sdk`），然后按顺序发三条消息——

```
daemon.initialize   { daemon_protocol_version: 2, sdk_version, capabilities }
daemon.authenticate { auth: { type: "qodercli" } }   → 直接复用本机已登录的账号，不用再登录
daemon.get_usage_info                                → { total, used, remaining, percent, expiresAt, ... }
```

拿到之后缓存 10 分钟，写进 `data/official-usage.json`，再并进 `/v1/usage` 的 `month` 窗口（`month.source = "official"`，本地账本挪到 `month.localMonth`）。

想立刻刷新：`curl -X POST http://127.0.0.1:8788/v1/usage/refresh`。

另外 `watch-align.mjs` 是给自己的体检脚本：跑一次就把 `/healthz` 的对齐计数（fast/replay/mismatch）和额度写一行到 `data/align-watch.log`。
配一个每日计划任务（`schtasks /create /tn QoderBridgeAlignWatch /tr "node D:\qoder-bridge\watch-align.mjs" /sc daily /st 22:30`），过几天翻日志就知道上下文对齐有没有开始漂。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/v1/chat/completions` | OpenAI 兼容；支持 `tools`、`stream` |
| GET | `/v1/models` | 当前映射的模型列表 |
| GET | `/v1/usage` | 日/周/套餐周期的 credits 汇总；`month` 是官方额度（拿不到时退回本地账本） |
| POST | `/v1/usage/refresh` | 强制刷新官方额度，绕开 10 分钟缓存 |

## 与官方 SDK 的关系

Qoder 官方有一个 `@qoder-ai/qoder-agent-sdk`（TS/Python）。

它会替你启动 `qodercli`、流式回传消息，还自带 **credits / 额度查询**接口。

单看这一点，官方 SDK 比这个桥「自己记账」的做法要干净得多。

这个移植版之所以直接驱动 CLI 的 `--print --output-format stream-json`，是因为在 DSH 这种「宿主自己执行工具」的场景里，这样更容易把工具循环拦下来。

如果你是在做新东西，优先考虑官方 SDK。

## 已知限制

- **不是真流式**：CLI 的流是「思考→工具→文本」事件流，转成 OpenAI 分块时是按段下发，不是逐 token。
- **token 是估算**：`usage` 里的 prompt token 由「窗口 × 上下文占比」推出来，completion token 按字符数估。credits 是准的，token 只用于显示。
- **历史图片看不到**：当前这条消息的图能传（base64 或 URL），但重放历史时只传文字，图片位置会留一个显式说明。
- **身份覆盖不总是生效**：`--system-prompt` 能压住多数模型，Kimi 仍会自称 Kimi。
- **一个会话一个 worker**：同一会话内的请求串行排队，不同会话（主会话 / 子代理）各跑各的；worker 冷启动约 14 秒，靠 rebind 尽量复用。

## 注意

这个桥用的是**你自己本机上已登录的 Qoder 账号**，花的是你自己的 credits。

请只在本机用。不要把端口暴露到公网，也不要拿它做账号共享或转售。

那样会违反 Qoder 的服务条款，你自己的账号也可能被风控。

## 许可

MIT
