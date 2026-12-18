# RPC 协议（stdio 二进制帧）

版本：`v=1`。Gateway 与每个 Worker 之间用子进程 `stdin/stdout` 传输，`stderr` 只用于日志；Worker 不创建 HTTP 监听端口。

## 1. 帧格式（大端）

```text
4 bytes  frameLength (uint32 BE) = 4 + jsonHeaderLength + payloadLength
4 bytes  jsonHeaderLength (uint32 BE)
N bytes  JSON Header (UTF-8)
M bytes  Binary Payload
```

- 一帧总字节数 = `4 + frameLength`。
- `jsonHeaderLength <= frameLength - 4`，`jsonHeaderLength <= 1 MiB`，`frameLength <= maxFrameBytes`（默认 128 MiB）。
- Header 是 JSON 对象，至少包含 `v`、`id`、`type`。`v` 必须为 1；`id` 是非空字符串；`type` 是非空字符串。
- Payload 是原始二进制（可为 0 字节），不放进 JSON、不做 Base64。
- 流解析必须支持任意分块：半帧、一次多个帧、帧跨越多个 chunk。截断、超长、非法 JSON、非法 header 长度都要报明确错误并关闭/标记会话。
- 实现：`src/ipc/frame-codec.mjs`（Node）、`workers/_lib/ipc.py`（Python）、`third_party/upstream/codearts2api/internal/server/stdio.go`（Go）。

## 2. 消息类型

| type | 方向 | 关键字段 | 说明 |
|---|---|---|---|
| `worker.ready` | Worker → Gateway | `name`, `version`, `protocolVersion`, `capabilities`, `pid` | 初始化完成后发送一次；Gateway 收到后才视为 IPC ready |
| `worker.event` | Worker → Gateway | `event`, `data?`, `id` | 状态/诊断事件（如 `cancelled`） |
| `worker.error` | Worker → Gateway | `code`, `message`, `id` | Worker 级或请求级错误；带请求 `id` 时只失败该请求 |
| `request.start` | Gateway → Worker | `method`, `path`, `query`, `headers` | 开始一个 HTTP 请求；`path` 已去掉 `/admin/{id}` 前缀 |
| `request.data` | Gateway → Worker | `seq`（0 起递增），payload=请求体块 | 请求体分块流 |
| `request.end` | Gateway → Worker | `seq` | 请求体结束 |
| `response.start` | Worker → Gateway | `statusCode`, `headers` | 响应状态码与响应头；每请求一次且必须在 data 前 |
| `response.data` | Worker → Gateway | `seq`（0 起严格递增），payload=响应体块 | 响应体流；SSE 逐块转发 |
| `response.end` | Worker → Gateway | `seq` | 响应结束；每请求一次 |
| `cancel` | 双向 | `reason` | Gateway 取消 Worker 请求；Worker 取消内部处理 |

`headers` 的值允许是字符串或字符串数组（多个同名头，尤其 `set-cookie`）；Node 侧输出统一规范化。

示例：

```json
{"v":1,"id":"req-1","type":"request.start","method":"POST","path":"/v1/chat/completions","query":"","headers":{"content-type":"application/json","content-length":"123"}}
{"v":1,"id":"req-1","type":"request.data","seq":0}
{"v":1,"id":"req-1","type":"request.end","seq":0}
{"v":1,"id":"req-1","type":"response.start","statusCode":200,"headers":{"content-type":"text/event-stream"}}
{"v":1,"id":"req-1","type":"response.data","seq":0}
{"v":1,"id":"req-1","type":"response.end","seq":1}
```

## 3. 工程规则

- **并发复用**：一个 Worker 的 stdio 上可以同时有多个 `id` 的请求；请求之间不得串流/串状态。
- **顺序**：`request.data` 的 `seq` 从 0 递增；`response.data` 的 `seq` 从 0 递增；出现重复/跳号/先于 `response.start` 都按协议错误失败该请求。
- **请求体分块**：Gateway 按 64 KiB 分块发送（不整包塞进一帧）；Worker 侧有界缓冲（默认 8 MiB/请求），超限返回明确错误，不无限缓存。
- **响应背压**：Node `RequestManager` 对每个请求维护有界响应队列（默认 8 MiB），超过上限立即取消该请求并报 `RESPONSE_BUFFER_LIMIT`；Worker 侧写 stdout 阻塞即自然背压；Gateway 写客户端 socket 返回 false 时等待 `drain`。
- **取消**：客户端断开或调用方取消时 Gateway 发送 `cancel`；Worker 关闭请求体、取消上游/关闭 socketpair，不再发送后续 data。取消后到达的旧 `id` 帧被丢弃，不会分配给其他请求。
- **异常退出**：Worker 退出时所有未完成请求立即以 `WORKER_EXITED`（含退出码/信号与 stderr 尾部摘要）失败；重新启动创建新的 RpcClient/RequestManager，旧 `id` 不会进入新会话。
- **Worker 重启隔离**：每个 Worker 独立进程；一个 Worker 崩溃不影响其他 Worker。
- **日志隔离**：Python Worker 在导入上游前把 fd 1 复制为协议通道并将 fd 1 重定向到 stderr；Go Worker 只向 stdout 写帧，日志走 `log` 默认 stderr。任何 print/println 不得写协议 stdout。
- **上限**：默认 `maxFrameBytes=128 MiB`、`maxHeaderBytes=1 MiB`、`maxConcurrentRequestsPerWorker=64`、`maxResponseBufferBytesPerRequest=8 MiB`、`maxRequestBodyBytes=64 MiB`，均在 `config/gateway.json` 的 `limits` 可调。

## 4. 测试覆盖

`tests/ipc/frame-codec.test.mjs`、`tests/ipc/rpc-python.test.mjs`、`tests/ipc/rpc-go.test.mjs` 覆盖：

- 帧编解码/二进制 payload/部分 chunk/多帧粘包/截断/超长/非法 JSON/版本错误；
- Python 与 Go 测试 Worker：ready 握手、20/12 并发、5 MiB/2 MiB 请求分块与 SHA-256 校验、慢消费者背压、SSE 首块提前到达与顺序、取消与 `cancelled` 事件、响应缓冲上限、Worker 崩溃时全部 pending 失败、崩溃后新会话恢复、启动失败 stderr 摘要。

## 7. Gateway-managed 管理请求认证（第二轮）

- Worker 由 Gateway 启动时通过环境变量接收：`AIGW_MANAGED=1`、`AIGW_WORKER_ID`、`AIGW_INTERNAL_KEY`（每 Worker 独立随机密钥，不落盘/不写日志）。
- `/admin/{id}/*` 经 Gateway 管理员 Session + CSRF 校验后，Gateway 剥离客户端 `X-AIGW-*`、`X-Panel-Token`、`Authorization` 等头，并附加：
  `X-AIGW-Internal-Auth: v1.<timestamp>.<nonce>.<hmac_sha256_hex>`
- 签名 payload（UTF-8，`\n` 连接）：`v1\n<workerId>\n<METHOD>\n<path>\n<query>\n<timestamp>\n<nonce>`；时间窗口 60 秒；绑定 method/path/query，跨路径重放失败。
- Python `workers/_lib/http_worker.py` 与 Go `internal/server/handler.go` 各自校验 HMAC；Python 校验通过后仅向上游 Handler 注入 `X-AIGW-Trusted-Admin: 1`，Go 在 `withAuth` 中直接放行。
- 无 `AIGW_MANAGED=1` 的原生独立运行模式不启用内部认证，保留原面板密码/Token/API Key 认证。
