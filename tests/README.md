# tests

零依赖，直接 `node` 跑。

| 脚本 | 用途 |
| --- | --- |
| `test-smoke.cjs [port] [model] [prompt]` | 打一次最小非流式请求，打印 status / 耗时 / content / usage。被 `npm run smoke` 调用（默认 8788）。 |
| `probe-usage-events.cjs [model]` | 直接 spawn Qoder CLI，把一次真实请求的 stream-json 事件全打出来，用来看上游到底给了哪些 usage 字段。 |
| `probe-daemon-transport.cjs [modelKey] [interruptAfterMs]` | 协议探针：daemon `--sdk` 握手 → open_session → 会话级 initialize → 流式 → interrupt → 上下文保留。 |
| `test-daemon-mode.cjs [port]` | daemon 传输层集成回归（对着以 `QODER_TRANSPORT=daemon` 启动的隔离桥跑，默认 8790）：多轮上下文、流式 usage、abort 不重启、工具回传、模型 key。 |
| `probe-context-limit.cjs [modelKey] [window] [fillerWords] [maxOut] [effort]` | 直接走 CLI daemon，用随机十六进制占位文本实测某模型在指定 contextWindow 下能接收多长输入，打印 `context_usage_ratio × window` 推得的实际 prompt tokens。 |

```powershell
node tests/test-smoke.cjs 8788 qoder-auto "回答两个字：好的"
node tests/probe-usage-events.cjs Auto
```

想在不打扰生产实例的情况下测，用另一个端口起一个隔离实例：

```powershell
$env:QODER_BRIDGE_PORT=8790; node bridge.cjs
```

（非 8788 端口的日志会写成 `bridge-YYYY-MM-DD-p8790.log`，不会污染生产日志。）
