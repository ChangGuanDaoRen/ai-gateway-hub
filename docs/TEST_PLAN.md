# 测试计划

## 1. 自动化测试

| 文件 | 覆盖 |
|---|---|
| `tests/ipc/frame-codec.test.mjs` | 二进制帧往返、二进制 payload、分块/粘包、截断、超长、非法 JSON、非法 header 长度、版本 |
| `tests/ipc/rpc-python.test.mjs` | Python Worker：ready、并发、5 MiB 分块请求、慢消费者背压、SSE 即时/顺序、取消、响应缓冲上限、崩溃恢复、启动失败 stderr |
| `tests/ipc/rpc-go.test.mjs` | Go Worker：ready、并发、2 MiB 请求、SSE、取消、崩溃恢复 |
| `tests/ipc/http-adapter.test.mjs` | Python `BaseHTTPRequestHandler` 经 socketpair：JSON/POST/头、close-delimited SSE、chunked 解码、取消后 Worker 仍可用 |
| `tests/api/gateway.test.mjs` | 单端口/静态首页、Host/路径校验、认证分离、模型命名空间（含 raw ID 斜杠）、三协议路由与 Worker Key 注入、SSE、模型禁用、管理面板 HTML/shim/静态/登录/重定向/Cookie、Worker 启停/重启/日志 |
| `tests/api/security.test.mjs` | 配置校验（loopback/唯一 id/前缀/stdio）、secret refs、管理员会话 cookie、日志脱敏 |
| `tests/integration/real-workers.test.mjs` | 四个真实 Worker 经 stdio 启动、唯一监听检查（Gateway 进程树）、聚合模型、CodeArts 协议拒绝、原面板 HTML/登录/状态/静态资源、Trae OAuth 无本地监听、取消后 Worker 隔离、CodeArts 停止/重启 |

运行：`npm test`（Node 26，无需额外 npm 依赖）。Go 测试 Worker 与 CodeArts Worker 若二进制不存在会由测试/脚本用本机 Go 构建。

## 2. 唯一端口验收

- 启动完整 Gateway（真实四个 Worker）。
- 用 PowerShell 枚举 Gateway 进程及其全部后代进程，取 `Get-NetTCPConnection -State Listen`。
- 断言：整个进程树只有 Gateway 自己的 1 个监听端口，Worker PID 无任何 LISTEN；禁止 7866/8788/8789/8790/8791/8792/8802-8805 被 Worker 监听。
- 代码层检查：`src/` 与 `workers/` 不通过 HTTP 访问本地后端端口；Worker 使用 stdio IPC；Python Worker 用 `socketpair`，Go Worker 用 `ServeStdio`。

## 3. 管理面板验收

逐项目检查：
1. `/admin/{id}/` HTML 正常返回，原项目标题/结构存在；
2. 根路径 shim 注入（Python 面板）或原生 BASE（CodeArts）；
3. 原登录接口可登录（WorkBuddy/Trae 默认 admin 在隔离数据；Qoder 测试密码；CodeArts Bearer Key）；
4. 登录后状态接口/健康接口正常；
5. 重定向、Set-Cookie 改写（fixture 测试）；
6. Trae 静态资源 `dashboard-v3.css/js` 经前缀访问；
7. 取消大面板流后 Worker 仍可响应。

## 4. 真实推理/SSE 验收边界

当前本机隔离数据中 Qoder/Trae/CodeArts 账号池为空；WorkBuddy 使用空数据目录测试，未启动真实账号快照（避免触碰旧 8788 服务与上游 token）。因此：

- 已实测：真实 Worker 的 `/v1/models`（WorkBuddy/Qoder/CodeArts）通过 Gateway 返回；CodeArts `/v1/chat/completions` 到达 Worker 并返回无账号 503；
- 未实测：真实账号下的 chat 成功、真实上游 SSE、真实上游取消；由测试 Worker 覆盖协议/流式/取消/崩溃路径。**不把测试 Worker 的 SSE 通过写成真实上游 SSE 通过。**

## 5. 手动验收（本机 8788）

1. 停掉占用 8788 的旧 WorkBuddy 进程（避免新旧 WorkBuddy 共享账号冲突）。
2. 双击 `start.cmd`（或 `node server.mjs`）；确认日志只监听 `127.0.0.1:8788`。
3. 打开 `http://127.0.0.1:8788/`，用 `data/secrets.json` 的 `adminPassword` 登录管理。
4. 分别点击四个卡片“管理”，确认进入 `/admin/<id>/` 并可登录原面板。
5. 配置客户端 Base URL `http://127.0.0.1:8788/v1` 与 `data/secrets.json` 的 `gatewayApiKey`，请求 `/v1/models` 与 chat。
6. `stop.cmd` 优雅停止；确认无残留 Worker。
