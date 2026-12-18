# 测试计划

## 1. 自动化测试文件

| 文件 | 覆盖 |
|---|---|
| `tests/ipc/frame-codec.test.mjs` | 二进制帧往返、二进制 payload、分块/粘包、截断、超长、非法 JSON、非法 header 长度、版本 |
| `tests/ipc/rpc-python.test.mjs` | Python Worker：ready、并发、5 MiB 分块请求、慢消费者背压、SSE 即时/顺序、取消、响应缓冲上限、崩溃恢复、启动失败 stderr |
| `tests/ipc/rpc-go.test.mjs` | Go Worker：ready、并发、2 MiB 请求、SSE、取消、崩溃恢复 |
| `tests/ipc/http-adapter.test.mjs` | Python `BaseHTTPRequestHandler` 经 socketpair：JSON/POST/头、close-delimited SSE、chunked 解码、取消后 Worker 仍可用 |
| `tests/api/gateway.test.mjs` | 单端口/静态首页、Host/路径校验、认证分离、模型命名空间（含 raw ID 斜杠）、三协议路由与 Worker Key 注入、SSE、模型禁用、SSO 管理面板代理/HTML shim/头剥离/重定向/Cookie、Worker 启停/重启/日志、停止后模型不进入 Agent 列表 |
| `tests/api/security.test.mjs` | 默认端口 18787/autoStartWorkers=false 配置校验、loopback/唯一 id/前缀/stdio、SecretStore、管理员会话 Cookie、日志脱敏 |
| `tests/api/sso.test.mjs` | 统一登录 Cookie/returnTo/全局保护/CSRF/Origin/注销；native Worker 原认证；managed Worker 伪造/跨路径签名拒绝与合法 HMAC |
| `tests/api/providers.test.mjs` | Preset/配置校验/CSRF/明文 Key 禁止；DPAPI 加密/不回显/模型发现/路由/SSE/取消/Key 轮换/手动模型/删除；Anthropic 原生+转换+SSE；自定义 Header/Gemini/DeepSeek/DashScope/Azure；超时/错误分类；非破坏性迁移 |
| `tests/api/runtimes.test.mjs` | Ollama/LM Studio/vLLM/llama.cpp Mock Runtime 连接/发现/推理/SSE/取消/模型管理/离线恢复/可选协议/回环限制 |
| `tests/api/lifecycle.test.mjs` | 默认按需启动、autoStart 恢复、单实例启停、Cloud/Runtime 生命周期隔离、模型目录可用性/同 raw ID/含 `/` ID/别名/禁用/协议拒绝、Runtime 进程托管与端口冲突/外部进程安全、详情页 SSO/CSRF/注销、端口冲突失败、配置默认值 |
| `tests/integration/real-workers.test.mjs` | 四个真实 Worker 经 stdio 启动、唯一监听检查（Gateway 进程树）、聚合模型、CodeArts 协议拒绝、四面板一次登录 SSO、Trae OAuth 无本地监听/未知 state、OAuth 根回调、面板流取消、CodeArts 启停、统一注销 |

运行：`npm test`（Node 26，无需额外 npm 依赖；测试脚本使用 `--test-concurrency=1` 串行执行测试文件，避免 Windows 下多组 Python/Go Worker、托管进程与 DPAPI 并发造成资源竞争和误报超时）。CodeArts Worker 二进制不存在时由测试/脚本用本机 Go 构建。

## 2. 默认启动与生命周期验收

- 默认 `gateway.autoStartWorkers=false`；所有 Worker/Provider/Runtime `autoStart=false` 时 Gateway 启动后不启动任何 Worker、不连接 Runtime、不探测官方 API。
- 仅 `autoStart=true` 的来源在 Gateway 启动时启动/连接；启动失败由独立 `allSettled` 隔离，不影响 Gateway 与其他来源。
- 单独启动/停止/重启 Worker 不影响其他 Worker；停止 Worker 后 `/v1/models` 不含其模型、管理员目录保留 stale；重启并同步后恢复。
- Cloud Provider 独立逻辑启动/停止/启用/停用；停止/禁用后禁止路由；失败 Provider 不影响其他 Provider；Gateway 重启后按持久化 autoStart 恢复（Worker `data/worker-state.json`；Provider/Runtime `data/providers.json`）。
- Local Runtime 独立连接/断开；断开不杀外部进程；托管模式 `host/start`/`host/stop` 仅操作 Gateway 自有并验证身份的进程；端口冲突明确错误；外部进程 host/stop 拒绝。
- 模型刷新：单实例刷新、手动全部仅活动来源、并发去重、失败保留缓存标 stale、不阻塞其他来源；无后台高频轮询（按 TTL 惰性刷新活动来源）。

## 3. 唯一端口与监听验收

- 启动完整 Gateway（四个真实 Worker，隔离数据目录）。
- 用 PowerShell 枚举 Gateway 进程及其全部后代进程，取 `Get-NetTCPConnection -State Listen`。
- 断言：整个 Gateway 进程树只有 Gateway 自己的 1 个监听端口，Worker PID 无任何 LISTEN；禁止 Worker 监听 7866、18787、8789-8792、8802-8805 等端口。
- 默认端口验收：`config/gateway.example.json` 与 `normalizeConfig` 默认 port=18787；`src/server/config.mjs`、`server.mjs`、`scripts/init-local.mjs`、`public/index.html`、`public/js/app.js` 不残留旧默认端口；自定义端口配置与 `--port 0` 正常；占用端口时启动返回 `PORT_IN_USE` 明确错误，不换端口、不杀占用进程。
- 本地 Runtime 边界：Runtime 是外部/托管进程，自身在 loopback 监听（默认 11434/1234/8000/8080）；端口验收区分 Gateway 对外入口与 Runtime 内部依赖，不宣称启用 Runtime 时全系统只有一个 Listener。Mock Runtime 测试运行在测试进程内，不用于“进程树单监听”断言。

## 4. 统一 SSO / 详情页验收

1. 未登录访问 `/admin/workbuddy/`、`/admin/qoder/`、`/admin/trae/`、`/admin/codearts/`、`/kernels/workbuddy/`、`/providers/<id>/`、`/runtimes/<id>/`（浏览器导航）→ 302 `/login?returnTo=...`；AJAX/API → 401 JSON。
2. 一次登录获取统一 Cookie（`Path=/; HttpOnly; SameSite=Strict`）与 CSRF token。
3. 同一 Cookie 访问四面板 → 200；`panel/status.authenticated=true`；CodeArts overview/models 无 Authorization 头 200 且不含 Worker Key。
4. 三类详情页同 Cookie 200，详情 API 200；管理写操作（含 auto-start/alias/启停）无 CSRF → 403；正确 CSRF → 200。
5. 注销后所有面板/详情页导航 302、管理 API 401。
6. 伪造 `X-AIGW-*` / `X-Panel-Token` / 错误 HMAC 不能绕过；native 模式保留原认证。

## 5. Provider / Runtime 验收

- Provider：配置保存/密钥引用/加密/不回显；Bearer、x-api-key、api-key、自定义 Header；模型发现/手动模型；路由/协议拒绝；SSE/取消/超时/错误分类；Anthropic 转换；多实例独立生命周期。
- Runtime：连接/健康/模型列表/Chat/SSE/取消/离线/恢复；LM Studio 模型管理能力；vLLM/llama.cpp 可选协议；非 loopback 拒绝；托管进程启停/身份安全/端口冲突/外部进程不杀。
- Agent：只配置 Gateway Base URL（18787）与一个 Gateway API Key；`/v1/models` 不返回密钥/内部配置；停止/断开/禁用来源不列出模型；同一原始模型 ID 多来源不冲突；含 `/` 原始 ID 正常；禁用模型 409、协议不支持 400、不存在 404。

## 6. 手动验收（本机 18787）

1. 如旧外部 WorkBuddy 仍在运行，避免同时与 Gateway 内 WorkBuddy Worker 共用同一账号池；不要删除/修改真实账号数据。
2. 双击 `start.cmd`（或 `node server.mjs`）；确认命令行窗口保持打开且日志只监听 `127.0.0.1:18787`；若端口被占用应明确报 `PORT_IN_USE` 而不是换端口。直接关闭该命令行窗口应停止 Gateway 与其 Worker/自有托管进程，端口释放；`stop.cmd` 仍可作为可选优雅停止方式。
3. 打开 `http://127.0.0.1:18787/`，用 `data/secrets.json` 的 `adminPassword` 登录管理。
4. 总览确认默认未启动任何 Worker/Provider/Runtime；逐个启动/连接需要来源，确认其他来源保持原状。
5. 进入三类详情页确认状态、模型、日志/错误；配置客户端 Base URL `http://127.0.0.1:18787/v1` 与 `gatewayApiKey`，请求 `/v1/models` 与 chat。
6. 停止来源后确认 Agent `/v1/models` 不再列出其模型、路由返回明确错误；恢复后重新同步恢复。

## 7. 真实环境边界

当前本机隔离数据中 Qoder/Trae/CodeArts 账号池为空；WorkBuddy 测试用空数据目录，未启动真实账号快照。官方云 API 无真实 Key；本地 Runtime 未安装；真实浏览器 E2E 未引入。以上均不得标记为真实验证通过。
