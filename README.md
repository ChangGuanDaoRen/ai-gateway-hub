# AI Gateway Hub

本机运行的统一 AI 接入与管理中心：把三类模型来源整合到同一个管理面板与同一个推理入口：

```text
管理面板：http://127.0.0.1:8788/
统一 API：http://127.0.0.1:8788/v1
```

三类来源：

1. **内核 Worker（原有反代）**：WorkBuddy2API-Hub、Qoder2API-Hub、Trae2API-Hub、CodeArts2API。
2. **官方云厂商 API**：OpenAI、Anthropic、Google Gemini、DeepSeek、阿里云 DashScope / Qwen、智谱 GLM、Moonshot Kimi、MiniMax、Azure OpenAI、自定义 OpenAI-Compatible。
3. **本地模型 Runtime**：Ollama、LM Studio、vLLM、llama.cpp（仅允许回环地址）。

所有 Agent / 客户端只需要配置一次：

```text
Base URL = http://127.0.0.1:8788/v1
API Key  = Gateway API Key
Model    = provider/raw-model-id
```

> 当前本机 `127.0.0.1:8788` 可能仍被旧 `C:\tools\workbuddy-hub` 服务占用；启动本 Gateway 前请先停止旧进程。不要同时运行旧 WorkBuddy 与 Gateway 内的 WorkBuddy Worker（共享账号池可能冲突）。本项目为自包含目录，运行时不依赖其他反代部署目录。

## 核心能力

- **一次管理员登录（全局 SSO）**：一个 Gateway 管理员密码、一个 HttpOnly Session Cookie（`Path=/; SameSite=Strict`），保护 `/api/gateway/*`、`/admin/*`、`/providers/*`、`/api/providers/*`、`/api/models/manage/*`、`/api/runtime/*`。
- **四个原面板免二次登录**：WorkBuddy / Qoder / Trae / CodeArts 通过 Gateway-managed 内部认证自动继承管理员身份；原页面、原业务 Handler 保留，不再要求各面板密码或 CodeArts 浏览器 API Key。
- **统一 Provider 抽象**：`KernelProvider`（内核 Worker）、`CloudProviderAdapter`（Node 直连 HTTPS 官方 API）、`LocalRuntimeAdapter`（loopback 本地 Runtime）面向同一接口。
- **统一模型目录与路由**：模型记录区分 `providerType`（`kernel-worker` / `cloud-api` / `local-runtime`）、`vendor`、`rawModelId`、`publicModelId`、协议、能力、元数据来源、启用状态；不使用 `split('/')` 猜来源。
- **密钥安全**：Provider API Key 只存后端，使用 Windows 当前用户 DPAPI 加密（非 Windows 使用显式配置的 AES-256-GCM），配置文件只保存 `vault:...` 引用；旧 `data/secrets.json` 支持非破坏性迁移（默认 dry-run，迁移前备份）。
- **原内核单端口**：四个内核 Worker 继续通过 **stdio 二进制帧 IPC** 运行，不启动 HTTP Server、不监听 TCP 端口。
- **本地 Runtime 边界透明**：Ollama / LM Studio / vLLM / llama.cpp 的外部进程本身会在 loopback 上监听各自端口（默认 11434 / 1234 / 8000 / 8080）；这是 Gateway 的内部推理依赖，不是 Agent 入口，也不应暴露到局域网。

## 架构

```text
浏览器 / Agent
   │  http://127.0.0.1:8788
   ▼
Node.js 26 Gateway（单 http.Server；默认 127.0.0.1:8788）
   ├── /                         统一首页（原生 HTML/CSS/JS，无前端框架）
   ├── /login                    统一登录页（支持 returnTo）
   ├── /api/gateway/*            管理 API（Session + CSRF）
   │     ├── /providers...       官方厂商 Provider 配置/测试/模型同步
   │     ├── /runtimes...        本地 Runtime 连接/断开/模型同步/模型管理
   │     └── /models...          统一模型目录/刷新/启停
   ├── /admin/{id}/*             原管理面板（Gateway SSO + 内部 HMAC 认证）
   ├── /providers/*              受保护的 Provider/Runtime 页面入口
   ├── /oauth/*                  OAuth 回调（state 校验 + 原 Handler）
   └── /v1/*                     统一推理 API（Gateway API Key）
          │
          ├── stdio IPC（无 TCP Listener）
          │     ├── WorkBuddy Worker（Python 3.13，原 wb_proxy.Handler）
          │     ├── Qoder Worker（Python 3.13，原 qoder_proxy.Handler）
          │     ├── Trae Worker（Python 3.13，原 trae_proxy.Handler）
          │     └── CodeArts Worker（Go 1.27，--stdio-worker）
          ├── 官方云厂商 API（Node 主进程直接 HTTPS 请求，不新增 Worker）
          └── 本地 Runtime（Node 主进程连接 loopback HTTP；Runtime 为外部进程）
```

详细文档：

- [架构](docs/ARCHITECTURE.md)
- [路由与认证](docs/ROUTING.md)
- [SSO 验收报告](docs/SSO_ACCEPTANCE.md)
- [官方 Provider 支持矩阵](docs/PROVIDER_MATRIX.md)
- [Local Runtime 支持矩阵](docs/RUNTIME_MATRIX.md)
- [未完成事项清单](docs/INCOMPLETE.md)
- [集成状态](docs/INTEGRATION_STATUS.md)
- [测试计划](docs/TEST_PLAN.md) / [测试报告](docs/TEST_REPORT.md)
- [P0 源码审计](docs/INTEGRATION_AUDIT.md) / [RPC 协议](docs/RPC_PROTOCOL.md)

## 环境依赖

- Windows 10+（本机实测 Windows 10 LTSC 19044 x64）；DPAPI 使用系统自带 PowerShell `System.Security.Cryptography.ProtectedData`，无额外组件。
- Node.js **>= 26**（实测 v26.13.1），零第三方运行时依赖，无需 `npm install`。
- Python **3.13**（用于 WorkBuddy/Qoder/Trae Worker；仅标准库）。
- Go **1.27**（仅重新构建 CodeArts Worker 时需要；`data/codearts/bin/codearts2api.exe` 为构建产物，已被 `.gitignore` 忽略）。
- 可选：本机 Ollama / LM Studio / vLLM / llama.cpp（未安装也可先完成配置，连接测试会明确失败）。

## 目录

| 路径 | 说明 |
|---|---|
| `server.mjs` / `start.cmd` / `stop.cmd` | Gateway 入口与启停脚本 |
| `src/server/` | Gateway、路由、管理中间件接入、管理面板代理、Provider/Runtime API |
| `src/security/` | 管理员 Session/CSRF、内部 HMAC、API Key、SecretStore、DPAPI ProviderSecrets、日志脱敏 |
| `src/providers/` | Provider 抽象、Preset、云厂商适配器、本地 Runtime 适配器、KernelProvider、ProviderManager |
| `src/routing/` | 协议能力、模型注册表（含三类来源）、模型路由 |
| `src/workers/` / `workers/` | Worker 生命周期、Python stdio IPC 运行时与 HTTP 适配、四个 Worker 启动器 |
| `third_party/upstream/` | 四个上游隔离源码副本（许可证保留；来源见 `third_party/UPSTREAM.md`） |
| `patches/` | 上游最小 patch（CodeArts stdio、CodeArts SSO 内部认证、Trae OAuth 回调） |
| `public/` | 原生首页、登录页、CSS、JS |
| `config/gateway.example.json` | 配置示例（只含 secret 引用，不含明文） |
| `config/gateway.json` | 本机正式配置（`.gitignore` 忽略） |
| `data/secrets.json` | 本机旧格式 Gateway/Worker 密钥（忽略；勿提交/外发） |
| `data/provider-secrets.json` | Provider 加密密钥库（忽略；Windows DPAPI / AES-256-GCM） |
| `data/providers.json` | Provider/Runtime 实例配置（忽略；只含 secret 引用） |
| `data/workbuddy/`、`data/qoder/`、`data/trae/`、`data/codearts/` | 各 Worker 数据目录（忽略；不要提交） |
| `data/models.json` | 模型目录缓存（忽略；stale 不伪装实时） |
| `logs/` | 预留日志目录（忽略） |

## 安装/初始化

1. 确认运行时：`node --version`、`python --version`、`go version`。
2. 初始化本地配置与密钥（幂等；不覆盖已有文件）：
   ```bat
   node scripts\init-local.mjs
   npm run build:codearts
   ```
3. 启动/停止：
   ```bat
   start.cmd
   ```
   或 `node server.mjs`（默认读取 `config/gateway.json`，监听 `127.0.0.1:8788`；`--port 0` 可用于临时测试）。
   ```bat
   stop.cmd
   ```
   `stop.cmd` 通过管理员登录 + CSRF 调用 `/api/gateway/shutdown` 优雅停止 Gateway 与全部 Worker，不盲目 kill 进程。

## 访问与认证

| 用途 | 地址 |
|---|---|
| 统一首页 | `http://127.0.0.1:8788/` |
| 统一登录页 | `http://127.0.0.1:8788/login` |
| WorkBuddy 原面板 | `http://127.0.0.1:8788/admin/workbuddy/` |
| Qoder 原面板 | `http://127.0.0.1:8788/admin/qoder/` |
| Trae 原面板 | `http://127.0.0.1:8788/admin/trae/` |
| CodeArts 原面板 | `http://127.0.0.1:8788/admin/codearts/` |
| 官方厂商 API 页面 | `http://127.0.0.1:8788/providers/openai`（或其他 preset） |
| 本地 Runtime 页面 | `http://127.0.0.1:8788/providers/ollama` 等 |
| 统一推理 API | `http://127.0.0.1:8788/v1` |

### 一次管理员登录（SSO）

- 首次访问 `/admin/{id}/` 或 `/providers/...` 未登录时，浏览器导航 302 跳转到 `/login?returnTo=...`；登录成功后自动返回原地址。
- AJAX/API 请求未登录时返回 JSON 401，不返回登录 HTML。
- 登录成功后设置全局 Cookie：`aigw_admin_session`，`Path=/; HttpOnly; SameSite=Strict`。
- 写操作（POST/PUT/PATCH/DELETE）必须携带 `X-AIGW-CSRF`（值由 `/api/gateway/session` 返回；原面板 HTML shim 会自动注入并加到同源 fetch/XHR 请求）。
- 原面板页面通过 Gateway 代理时，Gateway 删除客户端提供的 `X-AIGW-*`、`X-Panel-Token`、`Authorization` 等头，使用每个 Worker 独立的内部密钥签名短期凭据（`X-AIGW-Internal-Auth`，HMAC-SHA256 绑定 workerId/method/path/query/时间戳/nonce）；Worker 验证后进入原 Handler。CodeArts Go Worker 同样校验内部 HMAC；浏览器不再需要填写 CodeArts API Key。
- 原面板前端注入 `window.__AIGW_SSO__ = true`、`window.__AIGW_CSRF__`、隐藏重复登录闸门/登录表单/独立注销按钮，并显示「← 返回 AI Gateway Hub」；真正权限控制在 Gateway + Worker 后端。
- 统一注销后所有 `/admin/*`、`/providers/*`、管理 API 立即失效，无需逐个退出四个内核。

### 密钥位置（只记位置，不在此写值）

- Gateway 推理 API Key：`data/secrets.json` 的 `gatewayApiKey`（`security.apiKeyRef` 引用）。
- Gateway 管理员密码：`data/secrets.json` 的 `adminPassword`（`security.adminAuthRef` 引用）。
- Worker 内部 API Key：`data/secrets.json` 的 `workerKeys.{workbuddy,qoder,trae,codearts}`（Worker 启动时由环境变量注入）。
- Provider API Key：`data/provider-secrets.json` 加密存储，Provider 配置只保存 `vault:providerKeys.<id>` 引用；页面保存后只显示「API Key：已配置」。
- 原面板密码（仅 Worker 原生独立运行模式仍使用）：各 Worker 自己的数据目录；Gateway-managed 模式下浏览器无需输入。

### Provider 密钥迁移

`data/secrets.json` 仍按原格式保留（不破坏现有引用）。新增 Provider 密钥默认使用加密库。可把旧明文 secrets 非破坏性迁移到加密库：

```bat
node scripts\migrate-secrets.mjs            :: 默认 dry-run，只列出条目名/引用，不写文件
node scripts\migrate-secrets.mjs --apply    :: 加密写入 data/provider-secrets.json；已存在则先备份
```

迁移不会修改源明文文件；`--apply` 会先备份源文件（及已有加密库）；输出不包含任何密钥值。可加 `--update-config config/gateway.json` 在备份配置后把匹配的 `local:<path>` 引用改写为 `vault:migrated.<path>`；Provider 配置也可使用 `vault:migrated.<path>`。

## 官方厂商 Provider

管理入口：首页「模型来源 → 官方厂商 API」，或 `/providers/openai` 等。

- 预设：`openai`、`anthropic`、`gemini`、`deepseek`、`dashscope`、`zhipu`、`moonshot`、`minimax`、`azure-openai`、`custom-openai`。
- 表单自动填充默认 Base URL、认证方式、协议能力；支持认证类型：`Authorization: Bearer`、`x-api-key`、`api-key`、自定义 Header、无认证。
- 测试连接只调用非计费的模型列表/健康接口，不自动发起推理；若厂商没有模型列表接口可切换 `manual` 并手动添加模型 ID，元数据标记为 `manual`，不伪装实时发现。
- DashScope 支持地域（`cn` / `intl`）自动切换 Base URL、Workspace 请求头 `X-DashScope-WorkSpace`、计费方案字段；配置校验阻止已知地域 Base URL 与所选地域错配。
- Azure OpenAI 支持 `endpoint`、`apiVersion`、`deployment` 字段；认证 `api-key`；模型发现默认手动，测试连接探测 `/openai/models?api-version=...`。
- Anthropic 支持原生 `/v1/messages` 透传，以及 `/v1/chat/completions` → Anthropic Messages 的协议转换与 SSE 回译（单独实现并测试）。
- 支持矩阵与未验证项见 [docs/PROVIDER_MATRIX.md](docs/PROVIDER_MATRIX.md)。

## 本地模型 Runtime

管理入口：首页「模型来源 → 本地模型 Runtime」，或 `/providers/ollama` 等。

| Runtime | 默认地址（可修改，仅回环） | 已实现 |
|---|---|---|
| Ollama | `http://127.0.0.1:11434` | `/api/tags` 发现、`/api/show` 模型信息、Chat Completions、SSE/取消；不提供下载/加载/卸载按钮 |
| LM Studio | `http://127.0.0.1:1234` | `/v1/models`、Chat Completions、可选 `/v1/messages`、`/api/v0/models` 状态/加载/卸载/详情（需实际版本支持） |
| vLLM | `http://127.0.0.1:8000` | `/health`、`/v1/models`、Chat Completions、可选 Responses（需版本支持）、SSE/取消；可选 Bearer Key |
| llama.cpp | `http://127.0.0.1:8080` | `/health`、`/v1/models`、Chat Completions、可选 Responses / Anthropic Messages（需实际支持）、SSE/取消 |

- 所有本地 Runtime `baseUrl` 强制校验为 `127.0.0.1` / `localhost` / `::1`，拒绝局域网/公网地址。
- 支持连接、断开（不杀外部 Runtime 进程）、测试、模型同步、手动模型、离线/恢复；仅当 Runtime 能力声明支持时才显示加载/卸载/详情按钮。
- 统一路由暂未实现 `/v1/embeddings`，因此 Embeddings 未纳入支持矩阵（见 [docs/RUNTIME_MATRIX.md](docs/RUNTIME_MATRIX.md) 与 [docs/INCOMPLETE.md](docs/INCOMPLETE.md)）。
- **监听边界**：Gateway 对外仍然只有 `127.0.0.1:8788`；启用本地 Runtime 时，Runtime 进程自身会在 loopback 上监听其端口（如 11434），属于 Gateway 的外部内部依赖，不是 Agent 入口，也不能宣称“所有进程只有一个 TCP Listener”。第一版未做 embedded-runtime，不冒充零监听。

## 统一模型目录与 API

- 统一模型 ID：`provider/raw-model-id`；原始 ID 可含 `/`，注册表显式映射，绝不 `split('/')` 解析。
- 模型记录包含：`providerId`、`providerType`、`vendor`、`rawModelId`、`publicModelId`、`protocols`、`capabilities`（未知为 `unknown`）、`enabled`、`status`、`lastSeen`、`metadataSource`。
- 模型目录支持搜索、来源、类型、协议、能力筛选、启用/禁用、刷新全部；缓存中停止/失败来源的模型标记 `stale`。
- API：
  - `GET /v1/models`（Gateway API Key）
  - `POST /v1/chat/completions`
  - `POST /v1/responses`
  - `POST /v1/messages`
- 认证：`Authorization: Bearer <gatewayApiKey>` 或 `x-api-key: <gatewayApiKey>`；管理员 Session 不能调用 `/v1/*`。
- 不支持协议返回 400 `protocol_not_supported`；模型禁用 409 `model_disabled`；Provider 错误分类包含 `provider_auth_error`、`provider_rate_limited`、`provider_timeout`、`provider_upstream_error` 等；已输出响应后不盲目自动切换 Provider 重试。
- SSE 逐块转发、不整包缓存、保持事件顺序与 `[DONE]`；客户端断开传递取消信号。

## 管理 API 摘要

所有管理 API 均需管理员 Session；写操作需 `X-AIGW-CSRF`；同时支持 `/api/providers/*`、`/api/runtime/*`、`/api/models/manage/*` 别名（同样受统一中间件保护）。

```text
GET    /api/gateway/status
GET    /api/gateway/workers
POST   /api/gateway/workers/{id}/{start,stop,restart}
GET    /api/gateway/workers/{id}/logs
GET    /api/gateway/models
POST   /api/gateway/models/refresh
POST   /api/gateway/models/toggle
POST   /api/gateway/shutdown

GET    /api/gateway/provider-presets
GET    /api/gateway/providers
POST   /api/gateway/providers
PUT    /api/gateway/providers/{id}
DELETE /api/gateway/providers/{id}
POST   /api/gateway/providers/{id}/test
POST   /api/gateway/providers/{id}/refresh-models
POST   /api/gateway/providers/{id}/models
DELETE /api/gateway/providers/{id}/models?model=<raw-id>

GET    /api/gateway/runtimes
POST   /api/gateway/runtimes/{id}/connect
POST   /api/gateway/runtimes/{id}/disconnect
POST   /api/gateway/runtimes/{id}/refresh-models
POST   /api/gateway/runtimes/{id}/models/{info,load,unload}
```

## 安全边界

- 仅绑定 loopback（`127.0.0.1` / `::1` / `localhost`）；`Host` 头必须是 loopback（否则 421）。
- 管理中间件统一处理 Session、登录跳转/401、Origin/`Sec-Fetch-Site`、CSRF、过期与注销；所有管理路由进入处理函数前都经过它。
- 客户端提交的 `X-AIGW-*` 内部头、`X-Panel-Token`、管理面板 Authorization 在托管代理前被剥离；内部 HMAC 绑定 method/path/query/时间戳/nonce，无法伪造或跨路径重放（时间窗口 60 秒）。
- 原 Worker 原生独立运行模式（无 `AIGW_MANAGED=1`）仍保留原面板密码/API Key 认证；托管模式仅通过可信 Gateway 内部认证跳过二次认证。
- Provider API Key 不进入前端响应、HTML、JavaScript、LocalStorage 或 Git；Provider 配置只存引用；日志脱敏；不以命令行参数传递密钥（DPAPI 通过 stdin 传递明文）。
- 本地 Runtime 只允许 loopback 地址；Provider 上游 URL 来自管理员配置，不从推理请求体读取 URL，禁止 URL 内嵌凭据与非 loopback HTTP（测试 loopback 例外）。
- 停止 Worker 前校验 PID + 可执行路径 + 创建时间；身份不符拒绝结束进程。

## 备份

停 Gateway 后备份：`config/gateway.json`、`data/secrets.json`、`data/provider-secrets.json`、`data/providers.json`、`data/models.json`（可选）、`data/<worker>/`。不要提交/外发；`.gitignore` 已忽略 `data/`、`logs/`、`config/gateway.json`、`config/models.json`、`*.local.json`、`.env*` 等。

## 更新上游内核

1. 获取上游新版本，核对仓库所有者、commit/release、LICENSE。
2. 停 Gateway，备份 `data/` 与 `third_party/upstream/<id>`。
3. 替换源码并重新应用 `patches/` 中对应 patch（CodeArts `--stdio-worker` + `codearts2api-sso.patch`；Trae OAuth 回调）。
4. `npm run build:codearts` 重新构建 CodeArts Worker。
5. 启动 Gateway，检查首页/SSO/模型/测试（`npm test`）。不要覆盖 `data/` 中账号数据。

## 排查

- **8788 被占用**：`netstat -ano | findstr :8788`；先停旧 WorkBuddy 再启动。
- **面板仍弹登录**：确认是通过 `/admin/<id>/` 经 Gateway 访问，且 Gateway 已注入 shim；检查 `panel/status.authenticated=true`；查看 Worker 是否 `gatewayManaged=true`。
- **API 401**：`/v1/*` 用 Gateway API Key；管理 API 用管理员 Cookie + CSRF，不要混用。
- **Provider 测试失败**：看首页卡片最近错误/`lastError`；确认 Base URL、认证 Header、地域/Workspace/Deployment 配置；`manual` 模式不会自动发现模型，需要手动添加。
- **本地 Runtime 连接失败**：确认外部 Runtime 已启动且只监听回环地址；vLLM/llama.cpp 的 Responses/Messages 等可选协议需在配置中显式启用；LM Studio 加载/卸载接口需当前版本支持。
- **未完成/未验证项**：见 [docs/INCOMPLETE.md](docs/INCOMPLETE.md) 与 [docs/TEST_REPORT.md](docs/TEST_REPORT.md)。
