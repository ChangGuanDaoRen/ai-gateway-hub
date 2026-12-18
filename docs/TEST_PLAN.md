# 测试计划

## 1. 自动化测试文件

| 文件 | 覆盖 |
|---|---|
| `tests/ipc/frame-codec.test.mjs` | 二进制帧往返、二进制 payload、分块/粘包、截断、超长、非法 JSON、非法 header 长度、版本 |
| `tests/ipc/rpc-python.test.mjs` | Python Worker：ready、并发、5 MiB 分块请求、慢消费者背压、SSE 即时/顺序、取消、响应缓冲上限、崩溃恢复、启动失败 stderr |
| `tests/ipc/rpc-go.test.mjs` | Go Worker：ready、并发、2 MiB 请求、SSE、取消、崩溃恢复 |
| `tests/ipc/http-adapter.test.mjs` | Python `BaseHTTPRequestHandler` 经 socketpair：JSON/POST/头、close-delimited SSE、chunked 解码、取消后 Worker 仍可用 |
| `tests/api/gateway.test.mjs` | 单端口/静态首页、Host/路径校验、认证分离、模型命名空间（含 raw ID 斜杠）、三协议路由与 Worker Key 注入、SSE、模型禁用、SSO 管理面板代理/HTML shim/头剥离/重定向/Cookie、Worker 启停/重启/日志 |
| `tests/api/security.test.mjs` | 配置校验（loopback/唯一 id/前缀/stdio）、SecretStore、管理员会话 Cookie、日志脱敏 |
| `tests/api/sso.test.mjs` | 统一登录 Cookie/returnTo/全局保护/CSRF/Origin/注销；native Worker 原认证；managed Worker 伪造/跨路径签名拒绝与合法 HMAC |
| `tests/api/providers.test.mjs` | Preset/配置校验/CSRF/明文 Key 禁止；DPAPI 加密/不回显/模型发现/路由/SSE/取消/Key 轮换/手动模型/删除；Anthropic 原生 + chat 转换 + SSE；自定义 Header/Gemini/DeepSeek/DashScope/Azure；超时/错误分类；非破坏性迁移 |
| `tests/api/runtimes.test.mjs` | Ollama/LM Studio/vLLM/llama.cpp Mock Runtime 连接/发现/推理/SSE/取消/模型管理/离线恢复/可选协议/回环限制 |
| `tests/integration/real-workers.test.mjs` | 四个真实 Worker 经 stdio 启动、唯一监听检查（Gateway 进程树）、聚合模型、CodeArts 协议拒绝、四面板一次登录 SSO、Trae OAuth 无本地监听/未知 state、OAuth 根回调、面板流取消、CodeArts 启停、统一注销 |

运行：`npm test`（Node 26，无需额外 npm 依赖；测试脚本使用 `--test-concurrency=1` 串行执行测试文件，避免 Windows 下多组 Python/Go Worker 与 DPAPI 并发造成资源竞争和误报超时）。CodeArts Worker 二进制不存在时由测试/脚本用本机 Go 构建。

## 2. 唯一端口与监听验收

- 启动完整 Gateway（四个真实 Worker，隔离数据目录）。
- 用 PowerShell 枚举 Gateway 进程及其全部后代进程，取 `Get-NetTCPConnection -State Listen`。
- 断言：整个 Gateway 进程树只有 Gateway 自己的 1 个监听端口，Worker PID 无任何 LISTEN；禁止 7866/8788/8789/8790/8791/8792/8802-8805 被 Worker 监听。
- 代码层检查：`src/` 与 `workers/` 内核 Worker 不通过 HTTP 访问本地后端端口；Worker 使用 stdio IPC；Python Worker 用 `socketpair`，Go Worker 用 `ServeStdio`。
- **本地 Runtime 边界**：Runtime 是外部进程，自身在 loopback 监听（默认 11434/1234/8000/8080）；端口验收区分 Gateway 对外入口与 Runtime 内部依赖，不宣称启用 Runtime 时全系统只有一个 Listener。Mock Runtime 测试在测试进程内运行，不用于“进程树单监听”断言。

## 3. 统一 SSO 验收

1. 未登录访问 `/admin/workbuddy/`、`/admin/qoder/`、`/admin/trae/`、`/admin/codearts/`（浏览器导航）→ 302 `/login?returnTo=...`；AJAX/API → 401 JSON。
2. 一次登录获取统一 Cookie（`Path=/; HttpOnly; SameSite=Strict`）与 CSRF token。
3. 同一 Cookie 访问四个面板 → 200；`panel/status.authenticated=true`；CodeArts overview/models 无 Authorization 头 200 且不含 Worker Key。
4. 原面板管理 POST（Trae OAuth start/cancel）带 Gateway CSRF 成功；无 CSRF → 403。
5. 注销后所有面板导航 302、管理 API 401。
6. 伪造 `X-AIGW-*` / `X-Panel-Token` / 错误 HMAC 不能绕过；native 模式保留原认证。

## 4. Provider / Runtime 验收

- Provider：配置保存/密钥引用/加密/不回显；Bearer、x-api-key、api-key、自定义 Header；模型发现/手动模型；路由/协议拒绝；SSE/取消/超时/错误分类；Anthropic 转换。
- Runtime：连接/健康/模型列表/Chat/SSE/取消/离线/恢复；LM Studio 模型管理能力；vLLM/llama.cpp 可选协议；非 loopback 拒绝。
- 所有云厂商与本地 Runtime 真实端点验证需在具备真实 Key / 真实 Runtime 后单独执行，不自动发起计费推理。

## 5. 真实推理/SSE 验收边界

当前本机隔离数据中 Qoder/Trae/CodeArts 账号池为空；WorkBuddy 使用空数据目录测试，未启动真实账号快照（避免触碰旧 8788 服务与上游 token）。因此：

- 已实测：真实 Worker 的 `/v1/models`（WorkBuddy/Qoder/CodeArts）通过 Gateway 返回；CodeArts `/v1/chat/completions` 到达 Worker 返回无账号 503；四面板 SSO/状态/健康/overview/models/Trae OAuth start+cancel。
- 未实测：真实账号下的 chat 成功、真实上游 SSE、真实上游取消、真实面板账号业务操作；由测试 Worker/Mock 覆盖协议/流式/取消/崩溃路径。**不把 Mock 通过写成真实端点通过。**

## 6. 手动验收（本机 8788）

1. 停掉占用 8788 的旧 WorkBuddy 进程（避免新旧 WorkBuddy 共享账号冲突）。
2. 双击 `start.cmd`（或 `node server.mjs`）；确认日志只监听 `127.0.0.1:8788`。
3. 打开 `http://127.0.0.1:8788/`，用 `data/secrets.json` 的 `adminPassword` 登录管理。
4. 直接访问 `/admin/workbuddy/`、`/admin/qoder/`、`/admin/trae/`、`/admin/codearts/`，确认不再要求第二次登录。
5. 在「模型来源」添加 Provider / 本地 Runtime，测试连接、同步模型；确认 API Key 只显示已配置。
6. 配置客户端 Base URL `http://127.0.0.1:8788/v1` 与 `data/secrets.json` 的 `gatewayApiKey`，请求 `/v1/models` 与 chat。
7. 退出管理后确认四面板和管理 API 要求重新登录；`stop.cmd` 优雅停止且无残留 Worker。
