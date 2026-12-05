# qoder-openai-bridge

把本机已登录的 **Qoder CN** 变成一个 **OpenAI 兼容**接口（`http://127.0.0.1:8788/v1`），
让任何会说 `/chat/completions` 的客户端（DeepSeek Harness、Codex、OpenCode、脚本……）用上你的 Qoder 额度。

> Qoder 只出脑子，手还是宿主程序的：桥把宿主的工具转给 Qoder 决策，真正的读写文件仍由宿主执行。

## 为什么需要它

Qoder 官方给的是 **Agent SDK**（`@qoder-ai/qoder-agent-sdk`）和 Cloud Agents API，
它们都是「会话 / Agent」级别的接口，**没有**给个人用户的 OpenAI 兼容模型接口。
所以想让别的 harness 直接把它当模型用，就得在中间放一个翻译层——就是这个桥。

## 原理

```
客户端 POST /v1/chat/completions (带 tools)
  └─> 桥把工具声明成假 MCP 工具（mcp__bridge__<Name>），喂给 Qoder CLI
       └─> Qoder 决定调用时，mcp-bridge.cjs 挂起这次 tools/call，转给桥
            └─> 桥合成 OpenAI tool_calls 返回给客户端 → 客户端真正执行
                 └─> 下一轮请求带上工具结果 → 桥灌回挂起的 MCP 响应
                      └─> Qoder 继续生成 → 最终文本返回
```

关键在于：**Qoder CLI 的 `tool_use` 事件，和 OpenAI 的 `tool_calls` 是同构的**。
于是不需要逆向它的网关、也不需要伪造签名——只要给它一套「假工具」，让它自己决定调谁。

## 特性

- **OpenAI 兼容**：`/v1/chat/completions`（含 SSE 分块）、`/v1/models`、`/v1/usage`
- **工具往返**：客户端声明的任意工具都能被 Qoder 调用，参数原样透传
- **工作区跟随**：从消息里抓 `Current working directory: "..."` 设为 CLI 的 cwd，变了自动重启 worker
- **上下文对齐**：用消息指纹判断「CLI 那边的账本是否和客户端一致」，一致就只发新消息；不一致（换模型、换目录、客户端压缩过历史）就重放一段 transcript 对齐
- **多模型**：一个 DSH/OpenAI 的 model id 对应一个 Qoder `-m` 模型名
- **用量记账**：每次请求的 credits 落到 `data/credits.jsonl`，`/v1/usage` 按日/周/套餐周期汇总

## 环境要求

- Windows（当前版本依赖 Qoder CN 桌面端的安装结构）
- 本机装好 **Qoder CN** 并已登录（打开客户端登录一次即可）
- Node.js 18+（桥自己 **不会** 拉起 Qoder 的登录流程；未登录时 CLI 会报 `Not logged in`）

## 启动

```bat
:: 前台启动，Ctrl+C 结束
start-bridge.cmd
```

无窗口常驻：双击 `start-bridge-silent.vbs`（想开机自启就把它的快捷方式丢进 shell:startup）。

看到下面的日志就算成功：

```
[init] cli=C:\Users\you\AppData\Local\Programs\Qoder CN\Qoder CN.exe
[init] worker=...\qoder-worker-runtime.obf.mjs
listening on http://127.0.0.1:8788
```

自测：

```bash
curl http://127.0.0.1:8788/v1/models
curl http://127.0.0.1:8788/v1/usage
```

## 接入客户端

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
| data/quota.json | `day` / `week` / `month` / `resetDay` | 额度分母与套餐刷新日（Qoder CN 是每月 17 号 0 点），不填只显示绝对消耗 |

`data/quota.json` 示例：

```json
{ "month": 3000, "resetDay": 17, "resetHour": 0 }
```

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/v1/chat/completions` | OpenAI 兼容；支持 `tools`、`stream` |
| GET | `/v1/models` | 当前映射的模型列表 |
| GET | `/v1/usage` | 日/周/套餐周期的 credits 汇总与月末预测 |

## 与官方 SDK 的关系

Qoder 官方有 `@qoder-ai/qoder-agent-sdk`（TS/Python），它会替你起 `qodercli`、流式回传消息，
还带 **credits / 额度查询** 接口——比这个桥「自己记账」的做法干净得多。
这个移植版选择直接驱动 CLI 的 `--print --output-format stream-json`，是因为它在 DSH 这种
「宿主自己执行工具」的场景里更容易把工具循环拦下来；如果你在做新东西，优先考虑官方 SDK。

## 已知限制

- **不是真流式**：CLI 的流是「思考→工具→文本」事件流，转成 OpenAI 分块时是按段下发，不是逐 token。
- **没有 token 账**：`usage` 里的 token 全是 0，Qoder 只回 credits。上下文占用比例是 CLI 自己报的估算值。
- **图片输入未支持**（CLI 有 `--attachment`，桥还没接）。
- **身份覆盖不总是生效**：`--system-prompt` 能压住多数模型，Kimi 仍会自称 Kimi。
- **单 worker**：同一时刻只有一个 CLI 进程，并发请求会排队。

## 注意

这个桥使用的是**你自己本机上已登录的 Qoder 账号**，消耗的是你自己的 credits。
请只在本机使用，不要把端口暴露到公网，也不要拿它做账号共享或转售——
那会违反 Qoder 的服务条款，也可能让你自己的账号被风控。

## 许可

MIT
