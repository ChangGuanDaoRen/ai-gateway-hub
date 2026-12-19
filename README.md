# AI Gateway Hub

本机运行的统一 AI 接入与管理中心：把三类模型来源作为**独立管理单元**，由同一个 Gateway、同一个管理登录、同一个对外 API 入口和同一个 Gateway API Key 统一管理：

```text
管理面板：http://127.0.0.1:18787/
统一 API：http://127.0.0.1:18787/v1
```

三类模型来源：

1. **内核 Worker（原有反代）**：WorkBuddy2API-Hub、Qoder2API-Hub、Trae2API-Hub、CodeArts2API；继续使用 stdio IPC，不改成独立 TCP HTTP 服务。
2. **官方 API Provider**：OpenAI、Anthropic、Google Gemini、DeepSeek、阿里云 DashScope / Qwen、智谱 GLM、Moonshot Kimi、MiniMax、Azure OpenAI、自定义 OpenAI-Compatible；同一厂商可创建多个独立实例（如 `openai-main`、`openai-secondary`），逻辑生命周期在 Node 主进程内管理，不创建独立 OS 进程。
3. **本地模型 Runtime**：Ollama、LM Studio、vLLM、llama.cpp；仅允许 loopback 地址。支持连接已有服务，也可选配 Gateway 托管的 Runtime 进程。

所有 Agent / 客户端只需要配置一次：

```text
Base URL = http://127.0.0.1:18787/v1
API Key  = Gateway API Key
Model    = 公开模型 ID（provider/raw-model-id）
```

> 默认端口为 `18787`，与旧外部服务端口分离。旧 `C:\tools\workbuddy-hub` 服务如仍在运行不要与 Gateway 内的 WorkBuddy Worker 同时使用同一账号池；本项目为自包含目录，运行时不依赖其他反代部署目录。
>
> **默认管理员密码**：首次安装通过 `scripts/init-local.mjs` 创建的 `data/secrets.json` 中 `adminPassword` 为 `admin`。这是明确要求的默认值，存在弱口令风险；请登录后在 `data/secrets.json` 中修改管理员密码并重启 Gateway，不要把密钥文件提交或外发。已有安装只同步 `adminPassword` 时会先创建带时间戳备份，其他密钥保持不变。

## 核心能力

- **统一控制面，三类独立管理单元**：每个 Kernel Worker、官方 API Provider 实例、Local Runtime 实例都有自己的配置、状态、生命周期、模型目录与诊断信息；单个实例启动失败或停止不影响其他实例。
- **全局管理员 SSO 与登录限速**：一个管理员密码、一个 HttpOnly Session Cookie（`Path=/; SameSite=Strict`），保护 `/api/gateway/*`、`/admin/*`、`/kernels/*`、`/providers/*`、`/runtimes/*` 及别名 API；写操作要求 `X-AIGW-CSRF`。连续登录失败按来源逐步增加延迟（有上限、可自动解除、不永久锁死），失败/限速写入脱敏安全日志；管理员默认密码为 `admin`（见上方风险提示），Gateway 只允许绑定回环地址。
- **四个原面板免二次登录**：WorkBuddy / Qoder / Trae / CodeArts 通过 Gateway-managed 内部 HMAC 自动继承管理员身份；原页面、原业务 Handler 保留，不恢复各面板密码或 CodeArts 浏览器 API Key。原 `/admin/{id}/` 地址继续兼容。
- **默认按需启动**：Gateway 启动时默认只启动 Gateway 自身；`gateway.autoStartWorkers=false`，每个 Worker 独立 `autoStart`（默认 false），每个 Provider / Runtime 独立 `autoStart`（默认 false）。只有明确设置为 `autoStart=true` 的来源才在 Gateway 启动时自动启动/连接；启动时只刷新实际启动/连接的来源，不探测未启动来源。
- **生命周期状态分离**：统一暴露 `enabled`、`autoStart`、`desiredState`、`runtimeState`、`healthy`、`modelsAvailable`；不再把启用配置当作运行状态。
- **统一模型目录与路由**：模型记录显式保存 `providerId`、`providerType`、`vendor`、`rawModelId`、`publicModelId`、协议、能力、元数据来源、`enabled`、可用/`stale` 状态、`alias`（可选显示别名）；绝不使用 `split('/')` 猜来源。`GET /v1/models` 只返回当前实际可用且启用的模型，stale/停止/断开/禁用来源的模型不会伪装成实时可用。
- **密钥安全**：Provider API Key 只存后端，使用 Windows 当前用户 DPAPI 加密（非 Windows 使用显式配置的 AES-256-GCM）；配置文件只保存 `vault:` 引用，前端不回显；Provider Keys 不使用 URL Query 或命令行参数传递。
- **本地 Runtime 进程托管（可选）**：可配置可执行文件、参数、工作目录和 `envRefs`（密钥引用）。Gateway 只停止自己启动并验证 PID + 可执行路径 + 创建时间的进程；外部已有 Runtime 进程永不结束；非 loopback 地址拒绝；端口冲突明确报错。
- **端口冲突明确失败**：启动前检查目标 loopback 端口；占用时输出绑定地址/端口与 `EADDRINUSE`/`PORT_IN_USE` 错误，不偷偷换端口、不结束占用进程。`--port 0` 保留给自动化测试。
- **Provider 刷新熔断与退避**：每个 Cloud API/Local Runtime 独立记录 `lastRefreshAttempt`、`consecutiveFailures`、`circuitState`、`nextRetryAt`；失败后指数退避+抖动+有限自动重试预算，连续失败熔断并保留最后一个已知模型目录（标 stale/不可用）；自动请求不会每次探测失效来源；管理员“测试连接/同步模型”可绕过冷却并去重并发刷新；单 Provider 失败不影响其他来源。
- **HTTP Client 可靠流式读取**：JSON 请求超时覆盖连接/响应头/响应正文/解析前读取全过程，按 chunk 累计字节并在超过 `maxResponseBytes` 时立即中止响应流（非 2xx 错误体同样限制）；流式生成使用首包超时 + 流式空闲超时，区分客户端取消（`client_cancelled`）与上游故障，支持背压与取消。
- **事务化持久化**：Provider/Secret Store/Worker State 写入使用临时文件、校验、备份与原子替换；跨配置与密钥库的更新失败时回滚原配置/密钥/内存状态，回滚失败明确报 `partial_failure`；损坏的 Provider 配置或 Worker 状态文件保留原文件并阻止覆盖写入，在日志与管理界面报告。
- **优雅关闭**：收到 `SIGINT`/`SIGTERM`/`SIGHUP`/`SIGBREAK` 或管理员关闭接口后先进入 `shuttingDown` 拒绝新请求（503），停止接受新连接、在可配置 `gateway.shutdownDrainTimeoutMs` 内排空活动请求/SSE，超时强制关闭并记录被中止连接数，随后停止 Worker/Provider/自有托管 Runtime；关闭流程幂等。
- **第四轮管理面板**：左侧分组导航（236px，可折叠/移动端抽屉）+ 顶部工具栏/面包屑 + 独立详情页；统一设计 token 的浅色（默认）、深色、暖色（纸感经典）主题并记忆到浏览器；中文状态标签/状态点；Operation Center（操作对象、阶段、实际耗时、成功/失败/错误、可取消等待）；轮询失败保留最后成功数据并显示 stale 提示，不再轮询重绘模型表或覆盖正在编辑的表单；响应式与键盘/屏幕阅读器基础支持。
- **第五轮运行一致性与交互**：托管 Runtime 禁用/删除先停进程再持久化、失败补偿并保留 PID/cleanupPending；运行中修改关键托管配置返回 `RUNTIME_STOP_REQUIRED`；模型搜索防抖+请求序号+取消，旧响应不覆盖新结果；详情轮询在编辑时只更新状态字段不重建 DOM；统一 Modal Controller（焦点陷阱/inert/焦点恢复）与危险操作确认弹窗；Operation Center 区分成功/失败/部分完成/取消等待/等待确认/stale；移动端抽屉键盘与焦点管理；新增 `npm run migrate:admin-password -- --apply` 显式迁移脚本。
- **原内核单端口**：四个内核 Worker 通过 **stdio 二进制帧 IPC** 运行，不启动 HTTP Server、不监听 TCP 端口。

## 架构

```text
浏览器 / Agent
   │  http://127.0.0.1:18787
   ▼
Node.js 26 Gateway（单 http.Server；默认 127.0.0.1:18787；端口可配置）
   ├── /                         统一首页（原生 HTML/CSS/JS，无前端框架）
   ├── /login                    统一登录页（支持 returnTo）
   ├── /api/gateway/*            管理 API（Session + CSRF）
   │     ├── /workers...         内核 Worker 启停/重启/日志/autoStart/单实例刷新/详情
   │     ├── /providers...       官方 API 实例 CRUD/test/start/stop/enable/disable/auto-start/刷新
   │     ├── /runtimes...        本地 Runtime 连接/断开/test/刷新/托管进程启停/日志/模型管理
   │     └── /models...          统一模型目录/筛选/刷新/启停/别名
   ├── /admin/{id}/*             原管理面板（Gateway SSO + 内部 HMAC 认证）
   ├── /kernels/{id}/            内核详情页（同一管理员 Session）
   ├── /providers/{instance-id}/ 官方 API 实例详情页（同一管理员 Session）
   ├── /runtimes/{id}/           本地 Runtime 详情页（同一管理员 Session）
   ├── /oauth/*                  OAuth 回调（state 校验 + 原 Handler）
   └── /v1/*                     统一推理 API（Gateway API Key）
          │
          ├── stdio IPC（无 TCP Listener）
          │     ├── WorkBuddy Worker（Python 3.13，原 wb_proxy.Handler）
          │     ├── Qoder Worker（Python 3.13，原 qoder_proxy.Handler）
          │     ├── Trae Worker（Python 3.13，原 trae_proxy.Handler）
          │     └── CodeArts Worker（Go 1.27，--stdio-worker）
          ├── 官方云厂商 API（Node 主进程直接 HTTPS 请求，无额外 OS 进程）
          └── 本地 Runtime（Node 主进程连接 loopback HTTP；Runtime 是外部/托管进程）
```

详细文档：

- [架构与生命周期](docs/ARCHITECTURE.md)
- [路由与认证](docs/ROUTING.md)
- [SSO 验收报告](docs/SSO_ACCEPTANCE.md)
- [官方 Provider 支持矩阵](docs/PROVIDER_MATRIX.md)
- [Local Runtime 支持矩阵](docs/RUNTIME_MATRIX.md)
- [未完成与未验证事项](docs/INCOMPLETE.md)
- [集成状态](docs/INTEGRATION_STATUS.md)
- [测试计划](docs/TEST_PLAN.md) / [测试报告](docs/TEST_REPORT.md)
- [故障排查](docs/TROUBLESHOOTING.md)
- [P0 源码审计与历轮审计](docs/INTEGRATION_AUDIT.md) / [RPC 协议](docs/RPC_PROTOCOL.md)

## 环境依赖

- Windows 10+（本机实测 Windows 10 LTSC 19044 x64）；DPAPI 使用系统自带 PowerShell `System.Security.Cryptography.ProtectedData`。
- Node.js **>= 26**（实测 v26.13.1），零第三方运行时依赖，无需 `npm install`。
- Python **3.13**（WorkBuddy/Qoder/Trae Worker；仅标准库）。
- Go **1.27**（仅重新构建 CodeArts Worker 时需要；`data/codearts/bin/codearts2api.exe` 为构建产物，已被 `.gitignore` 忽略）。
- 可选：本机 Ollama / LM Studio / vLLM / llama.cpp（未安装也可先配置；连接测试会明确失败）。

## 目录

| 路径 | 说明 |
|---|---|
| `server.mjs` / `start.cmd` / `stop.cmd` | Gateway 入口与启停脚本 |
| `src/server/` | Gateway、路由、管理中间件接入、Worker/Provider/Runtime API |
| `src/security/` | Session/CSRF、内部 HMAC、API Key、SecretStore、DPAPI ProviderSecrets、日志脱敏 |
| `src/providers/` | Provider 抽象、Preset、云适配器、本地 Runtime 适配器、KernelProvider、ProviderManager、Runtime 进程托管 |
| `src/routing/` | 协议能力、模型注册表、模型路由 |
| `src/workers/` / `workers/` | Worker 生命周期、Python stdio IPC 与 HTTP 适配、四个 Worker 启动器 |
| `third_party/upstream/` | 四个上游隔离源码副本（许可证保留；来源见 `third_party/UPSTREAM.md`） |
| `patches/` | 上游最小 patch（CodeArts stdio、CodeArts SSO 内部认证、Trae OAuth 回调） |
| `public/` | 原生首页、登录页、CSS、JS |
| `config/gateway.example.json` | 配置示例（默认端口 18787、autoStartWorkers=false、只含 secret 引用） |
| `config/gateway.json` | 本机正式配置（`.gitignore` 忽略；本机端口已迁至 18787/autoStartWorkers=false） |
| `data/secrets.json` | 本机旧格式 Gateway/Worker 密钥（忽略；勿提交/外发） |
| `data/provider-secrets.json` | Provider 加密密钥库（忽略；Windows DPAPI / AES-256-GCM） |
| `data/providers.json` | Provider/Runtime 实例配置（忽略；只含 secret 引用，含 enabled/autoStart/hosting） |
| `data/worker-state.json` | Worker autoStart 策略持久化（忽略；原子写） |
| `data/workbuddy/`、`data/qoder/`、`data/trae/`、`data/codearts/` | 各 Worker 数据目录（忽略；不要提交/操作真实账号数据） |
| `data/models.json` | 模型目录缓存（忽略；启动时缓存项标 stale，直到来源实际刷新） |
| `src/security/atomic-file.mjs` / `src/providers/retry-policy.mjs` | 原子写/备份校验工具、Provider 退避与抖动策略 |
| `tests/e2e/ui.e2e.test.mjs` | 真实 Chrome（CDP headless）浏览器 E2E 测试（不新增运行时依赖） |

## 安装/初始化

1. 确认运行时：`node --version`、`python --version`、`go version`。
2. 初始化本地配置与密钥（幂等；不覆盖已有文件）：
   ```bat
   node scripts\init-local.mjs
   npm run build:codearts
   ```
   - 首次初始化：`data/secrets.json` 的 `adminPassword` 固定为 `admin`（明确要求；`gatewayApiKey` 和各 Worker Key 仍随机生成）；**登录后请尽快修改默认管理员密码并注意弱口令风险**。
   - 已有安装同步管理员密码：先确认 `data/secrets.json` 是合法 JSON、备份为带时间戳文件，再以临时文件校验+原子替换仅修改 `adminPassword` 为 `admin`，保留 `gatewayApiKey`/`workerKeys` 等所有其他字段；解析或备份失败时保留原文件并停止。
   - 让用户主动执行迁移：`npm run migrate:admin-password -- --apply`（只把已有安装 `adminPassword` 设为 `admin`，先备份、严格校验、原子替换、校验其他字段不变、失败保留原文件、不打印密钥；不带 `--apply` 只打印说明不改文件）。`init-local.mjs` 不会重置用户已修改的密码。
   - 配置文件校验严格：`enabled`/`autoStart`/`autoStartWorkers`/`hosting.enabled` 必须是 JSON 布尔，数值配置必须是有限且在范围内的数字（不使用 `Boolean("false")` 或 `Number("NaN")` 之类隐式转换）；`gateway.host` 只允许 `127.0.0.1`/`::1`/`localhost`，非回环直接拒绝启动。
3. 启动/停止：
   ```bat
   start.cmd
   ```
   或 `node server.mjs`（默认读取 `config/gateway.json`，默认监听 `127.0.0.1:18787`；`--port <port>` 覆盖端口，`--port 0` 用于临时测试）。
   - **窗口生命周期**：`start.cmd` 在当前命令行窗口前台运行 Gateway，窗口保持打开；直接关闭该命令行窗口（或 Ctrl+C / Ctrl+Break）会触发 `SIGHUP`/`SIGBREAK`/`SIGINT` 优雅停止 Gateway、Worker 与 Gateway 自有托管 Runtime 进程，并清理子进程。可将 `start.cmd` 创建为 Windows 快捷方式使用。
   - `stop.cmd` 仍保留为可选的优雅停止方式：通过管理员登录 + CSRF 调用 `/api/gateway/shutdown`；不盲目 kill 进程。

## 访问与认证

| 用途 | 地址 |
|---|---|
| 统一首页 | `http://127.0.0.1:18787/` |
| 统一登录页 | `http://127.0.0.1:18787/login` |
| WorkBuddy 原面板 | `http://127.0.0.1:18787/admin/workbuddy/` |
| Qoder 原面板 | `http://127.0.0.1:18787/admin/qoder/` |
| Trae 原面板 | `http://127.0.0.1:18787/admin/trae/` |
| CodeArts 原面板 | `http://127.0.0.1:18787/admin/codearts/` |
| 内核详情页 | `http://127.0.0.1:18787/kernels/workbuddy/` 等 |
| 官方 API 详情页 | `http://127.0.0.1:18787/providers/<instance-id>/`（如 `openai-main`） |
| 本地 Runtime 详情页 | `http://127.0.0.1:18787/runtimes/<instance-id>/` |
| 旧版预设快速新增地址（兼容） | `http://127.0.0.1:18787/providers/openai`（或其他 preset，打开新增编辑器） |
| 统一推理 API | `http://127.0.0.1:18787/v1` |

### 一次管理员登录（SSO）与登录安全

- 默认管理员密码为 `admin`（见安装说明）；管理员登录失败按来源限速，失败后逐步增加短暂延迟（最大 30 秒，失败窗口自动过期，不永久锁死），超限返回 `429 login_rate_limited` + `Retry-After`。失败/限速事件写入脱敏安全日志，不记录密码、Cookie、Session Token、CSRF Token。
- 首次访问受保护页面未登录：浏览器导航 `302 /login?returnTo=...`；AJAX/API 返回 JSON `401`。
- 登录成功设置全局 Cookie `aigw_admin_session`（`Path=/; HttpOnly; SameSite=Strict`），响应返回 `csrfToken`。
- 所有管理写操作（POST/PUT/PATCH/DELETE）必须带 `X-AIGW-CSRF`；原面板 HTML shim 自动注入并添加到同源 fetch/XHR。
- Gateway 代理原面板时删除客户端 `X-AIGW-*`、`X-Panel-Token`、`Authorization` 等头，使用每 Worker 独立内部密钥签名短期 HMAC（`X-AIGW-Internal-Auth`，绑定 workerId/method/path/query/时间戳/nonce，60 秒窗口）；Worker 验证后进入原 Handler。CodeArts Go Worker 同样校验。
- 统一注销后所有 `/admin/*`、`/kernels/*`、`/providers/*`、`/runtimes/*` 与管理 API 失效。

### 密钥位置（只记位置，不写值）

- Gateway 推理 API Key：`data/secrets.json` 的 `gatewayApiKey`（`security.apiKeyRef` 引用）。
- Gateway 管理员密码：`data/secrets.json` 的 `adminPassword`。
- Worker 内部 API Key：`data/secrets.json` 的 `workerKeys.{workbuddy,qoder,trae,codearts}`。
- Provider API Key：`data/provider-secrets.json` 加密存储，配置只保存 `vault:providerKeys.<id>` 引用；页面只显示「已配置」。
- 原面板密码（仅 Worker 原生独立运行模式仍使用）：各 Worker 数据目录；Gateway-managed 模式浏览器无需输入。

### Provider 密钥迁移

`data/secrets.json` 仍按原格式保留（不破坏现有引用）。新增 Provider 密钥默认使用加密库。可非破坏性迁移：

```bat
node scripts\migrate-secrets.mjs            :: 默认 dry-run，只列出条目名/引用，不写文件
node scripts\migrate-secrets.mjs --apply    :: 加密写入 data/provider-secrets.json；已存在则先备份
```

`--apply` 先备份源明文文件与已有加密库；可加 `--update-config config/gateway.json` 在备份配置后把匹配的 `local:<path>` 引用改写为 `vault:migrated.<path>`；输出不含任何密钥值。本轮未对真实 `data/secrets.json` 执行 `--apply`。

## 生命周期管理

### 状态概念

| 字段 | 含义 |
|---|---|
| `enabled` | 是否允许参与模型目录与路由 |
| `autoStart` | Gateway 启动时是否自动启动/连接；持久化（Worker 存 `data/worker-state.json`，Provider/Runtime 存 `data/providers.json`） |
| `desiredState` | 管理员期望状态（Worker/Cloud：`running`/`stopped`；Local Runtime：`connected`/`disconnected`） |
| `runtimeState` | 实际状态：`disabled`/`stopped`/`starting`/`running`/`degraded`/`stopping`/`failed`；Runtime 另有 `connecting`/`connected`/`disconnected` |
| `healthy` | 最近健康检查/同步状态是否健康；不把配置存在当作健康 |
| `modelsAvailable` | 当前实际可用且启用的模型数 |

### 三类管理单元行为

- **Kernel Worker**：启动创建对应 stdio Worker 进程；停止安全停止对应 Worker（PID + 可执行路径 + 创建时间校验）；重启只重启该 Worker；支持单实例模型刷新、日志、autoStart 持久化；可选 `restartPolicy`（默认关闭；支持 `maxRestarts` 上限与退避，不明目张胆无限重启，显式停止不自动重启）。
- **官方 API Provider**：逻辑生命周期（Node 主进程内，无多余 OS 进程）；`start`/`stop` 与 `enable`/`disable` 分离；停止/停用后禁止路由并标记模型不可用；同厂商多实例独立；测试连接只调用非计费模型列表/健康接口；不自动发起计费推理；重启 Gateway 时仅 `autoStart=true` 的实例自动恢复运行。
- **Local Runtime**：`connect` 连接已有服务（健康检查 + 模型同步）；`disconnect` 标记断开并停止路由，不结束外部 Runtime 进程；即使配置了进程托管，`disconnect` 默认也不结束进程，只有 `host/stop` 或 `POST .../disconnect` 带 `stopHosted:true` 才安全停止 Gateway 自有进程。

### Runtime 进程托管（可选）

在 Runtime 配置中增加 `hosting`：

```json
{
  "enabled": true,
  "command": "C:\\path\\runtime.exe",
  "args": ["serve"],
  "cwd": ".",
  "env": { "SAFE_SETTING": "value" },
  "envRefs": { "API_KEY": "vault:providerKeys.runtime-key" },
  "readyTimeoutMs": 30000,
  "stopTimeoutMs": 5000
}
```

- 只允许 `local-runtime` 且 `baseUrl` 为 loopback；云 Provider 配置 hosting 会被拒绝。
- `env` 只允许非敏感字面值（敏感名/值拒绝，返回 `PLAINTEXT_SECRET_FORBIDDEN`）；敏感环境变量用 `envRefs` 引用密钥库，不以命令行参数传明文。
- 启动前检查端口是否被占用；冲突返回 `RUNTIME_PORT_IN_USE` 且不动占用进程。
- Gateway 记录 PID、日志、退出原因；停止前校验进程身份；外部已有 Runtime 未由 Gateway 启动，`host/stop` 返回 `409 RUNTIME_PROCESS_NOT_OWNED` 且不会结束它。
- Gateway 关闭时只停止自己启动且仍持有的托管进程；监听边界仍是：Gateway 唯一对外 HTTP Listener + Worker stdio IPC + Runtime 自身 loopback Listener（不宣称全系统单一 TCP Listener）。

### 单独启停示例

```text
POST /api/gateway/workers/workbuddy/start|stop|restart
POST /api/gateway/workers/workbuddy/auto-start      { "autoStart": true }
POST /api/gateway/workers/workbuddy/refresh-models
POST /api/gateway/providers/openai-main/start|stop
POST /api/gateway/providers/openai-main/enable|disable
POST /api/gateway/providers/openai-main/auto-start   { "autoStart": false }
POST /api/gateway/runtimes/ollama-local/connect|disconnect
POST /api/gateway/runtimes/ollama-local/host/start|host/stop
POST /api/gateway/runtimes/ollama-local/auto-start   { "autoStart": true }
```

## 官方 API Provider

- 预设：`openai`、`anthropic`、`gemini`、`deepseek`、`dashscope`、`zhipu`、`moonshot`、`minimax`、`azure-openai`、`custom-openai`。
- 同厂商多个实例：创建时指定不同实例 ID，例如 `openai-main`、`openai-secondary`。
- 每实例独立保存：实例 ID、显示名称、厂商、API Key 引用、Base URL、协议、厂商特定参数、启用状态、autoStart、逻辑运行状态、健康状态、最近模型同步时间、最近刷新尝试、连续失败次数、熔断状态、下次自动重试时间、模型列表、最近错误。
- **刷新与熔断**：默认 `providerRetry` 为 `failureThreshold=3`、`baseDelayMs=500`、`maxDelayMs=30000`、`jitterRatio=0.2`、`maxAutoRetries=5`、`budgetWindowMs=600000`（可在 Gateway 配置根级 `providerRetry` 覆盖）。失败后指数退避并加随机抖动；连续失败达到阈值进入 `open` 熔断，冷却后才允许半开探测；达到自动重试预算后等待窗口重置。熔断期间保留已知模型列表在管理员目录但标 stale/不可用，Agent `/v1/models` 不返回、路由返回明确错误；管理员手动“测试连接/同步模型”可立即绕过冷却，同实例并发操作去重。
- 测试连接只调用非计费模型列表/健康接口；若厂商无模型列表接口可切换 `manual` 并手动添加模型 ID，元数据来源标记 `manual`。
- DashScope 支持地域（`cn`/`intl`）、`workspaceId`、`billingPlan` 校验；Azure 支持 `endpoint`/`apiVersion`/`deployment`；Anthropic 支持原生 `/v1/messages` 与 Chat Completions 转换及 SSE 回译。
- 支持矩阵与未验证项见 [docs/PROVIDER_MATRIX.md](docs/PROVIDER_MATRIX.md)。

## 本地模型 Runtime

| Runtime | 默认地址（可修改，仅回环） | 已实现 |
|---|---|---|
| Ollama | `http://127.0.0.1:11434` | `/api/tags` 发现、`/api/show` 信息、Chat Completions、SSE/取消；不提供下载/加载/卸载 |
| LM Studio | `http://127.0.0.1:1234` | `/v1/models`、Chat、可选 `messages`、`/api/v0/models` 状态/详情/加载/卸载（需实际版本支持） |
| vLLM | `http://127.0.0.1:8000` | `/health`、`/v1/models`、Chat、可选 Responses（显式启用）、SSE/取消、可选 Bearer |
| llama.cpp | `http://127.0.0.1:8080` | `/health`、`/v1/models`、Chat、可选 Responses/Messages、SSE/取消 |

- 所有本地 Runtime `baseUrl` 强制校验 loopback；拒绝非 loopback 地址；推理请求不能动态指定任意上游 URL；上游重定向被阻止。
- 支持连接、断开、测试、模型同步、手动模型、离线/恢复；仅当 Runtime 能力声明支持时才显示加载/卸载/详情按钮；未实现 `/v1/embeddings`。
- **监听边界**：Gateway 对外只有 `127.0.0.1:18787`（可配置 loopback 端口）；启用本地 Runtime 时，Runtime 进程自身会在 loopback 监听其端口，属于内部依赖，不是 Agent 入口，也不能宣称全系统只有一个 TCP Listener。详见 [docs/RUNTIME_MATRIX.md](docs/RUNTIME_MATRIX.md)。

## 统一模型目录与 API

- 公开模型 ID：`provider/raw-model-id`；原始 ID 可含 `/`；显式保存映射，绝不 `split('/')`。管理员可设置可选显示别名 `alias`，不改变公开 ID / 原始 ID 映射。
- 模型记录字段：`providerId`、`providerType`、`vendor`、`rawModelId`、`publicModelId`、`alias`、`protocols`、`capabilities`、`enabled`、`status`、`available`、`stale`、`lastSeen`、`metadataSource`。
- **可用性**：`GET /v1/models` 只返回 `enabled && available && !stale` 且来源当前实际运行/连接的模型；停止 Worker、断开 Runtime、停用/停止 Provider 后模型立即从 Agent 列表消失并标 stale/不可用（管理员目录仍可看到缓存与诊断）。刷新失败保留缓存但标 stale；恢复来源重新同步后恢复可用。
- 刷新：单个 Worker/Provider/Runtime 可独立刷新；手动刷新全部仅刷新当前活动来源；同一实例并发刷新去重；模型目录更新原子提交；无后台高频轮询（`/v1/models` 按 `limits.modelCacheTtlMs` 惰性刷新活动来源，可配置 TTL；不自动探测未启动来源）。Provider 自动刷新遵守每实例冷却/熔断/总重试预算，失败不会造成每个 Agent 请求反复探测上游；`/v1/models` 与推理入口在失败 Provider 冷却期不发起网络请求。
- API：
  - `GET /v1/models`（Gateway API Key；仅当前可用模型）
  - `POST /v1/chat/completions`
  - `POST /v1/responses`
  - `POST /v1/messages`
- 认证：`Authorization: Bearer <gatewayApiKey>` 或 `x-api-key: <gatewayApiKey>`；管理员 Session 不能调用 `/v1/*`。
- 错误：不支持协议 `400 protocol_not_supported`；模型禁用 `409 model_disabled`；Worker 停止 `503 worker_unavailable`；Runtime 断开 `503 runtime_disconnected`；Provider 停止 `503 provider_stopped`；Provider 禁用 `503 provider_disabled`；stale `503 model_stale`；模型不存在 `404 model_not_found`；已完成响应头后不会盲目切换 Provider 重试。
- SSE 逐块转发、不整包缓存、保持事件顺序与 `[DONE]`；客户端断开传递取消信号。

## 管理 API 摘要

所有管理 API 均需管理员 Session；写操作需 `X-AIGW-CSRF`；同时支持 `/api/providers/*`、`/api/runtime/*`、`/api/models/manage/*` 别名（统一中间件保护）。Worker/Provider/Runtime 操作统一返回 `{ ok, action, status, worker/provider/runtime, error? }`，失败时 HTTP 状态码与操作结果一致（不会把 `process=failed`、停止后进程仍存活、连接失败等返回 200）。

```text
GET    /api/gateway/status
GET    /api/gateway/workers
GET    /api/gateway/workers/{id}
POST   /api/gateway/workers/{id}/{start,stop,restart,refresh-models}
GET    /api/gateway/workers/{id}/logs
POST   /api/gateway/workers/{id}/auto-start     { "autoStart": true }

GET    /api/gateway/provider-presets
GET    /api/gateway/providers
POST   /api/gateway/providers
GET    /api/gateway/providers/{id}
PUT    /api/gateway/providers/{id}
DELETE /api/gateway/providers/{id}
POST   /api/gateway/providers/{id}/{start,stop,enable,disable,test,refresh-models}
POST   /api/gateway/providers/{id}/auto-start   { "autoStart": true }
GET    /api/gateway/providers/{id}/logs
POST   /api/gateway/providers/{id}/models
DELETE /api/gateway/providers/{id}/models?model=<raw-id>

GET    /api/gateway/runtimes
GET    /api/gateway/runtimes/{id}
POST   /api/gateway/runtimes/{id}/connect
POST   /api/gateway/runtimes/{id}/disconnect    { "stopHosted": false }
POST   /api/gateway/runtimes/{id}/host/start
POST   /api/gateway/runtimes/{id}/host/stop
POST   /api/gateway/runtimes/{id}/refresh-models
POST   /api/gateway/providers/{id}/auto-start
GET    /api/gateway/runtimes/{id}/logs
POST   /api/gateway/runtimes/{id}/models/{info,load,unload}

GET    /api/gateway/models?q=&provider=&type=&vendor=&protocol=&status=&available=1&capability=&value=
POST   /api/gateway/models/refresh
POST   /api/gateway/models/toggle               { "publicModelId": "...", "enabled": false }
POST   /api/gateway/models/alias                { "publicModelId": "...", "alias": "..." }
POST   /api/gateway/shutdown
```

## 安全边界

- 仅绑定 loopback（`127.0.0.1`/`::1`/`localhost`）；`Host` 头必须是 loopback（否则 421）。默认端口 `18787`，配置或 `--port` 可覆盖。
- 管理中间件统一处理 Session/登录跳转/401/Origin/`Sec-Fetch-Site`/CSRF/过期/注销；所有 `/admin/*`、`/kernels/*`、`/providers/*`、`/runtimes/*`、管理 API 均经过它。
- 客户端提交的 `X-AIGW-*`、`X-Panel-Token`、管理面板 Authorization 在代理前被剥离；内部 HMAC 绑定 method/path/query/时间戳/nonce，无法伪造或跨路径重放（60 秒窗口）。原生独立 Worker 模式仍保留原认证。
- Provider Key 不进入前端响应、HTML、JavaScript、LocalStorage 或 Git；Provider 配置只存引用；日志脱敏；DPAPI 通过 stdin 传递明文；Runtime `env` 禁止明文敏感字面值，使用 `envRefs`。
- 本地 Runtime 仅允许 loopback；Cloud Provider URL 来自管理员配置（https，测试 loopback 例外），不从推理请求体读取 URL，不带 URL 凭据，禁止重定向（3xx → `provider_redirect_blocked`）。
- 停止 Worker / Runtime 托管进程前校验 PID + 可执行路径 + 创建时间；身份不符拒绝结束进程；外部 Runtime 进程永不结束。托管进程身份捕获失败时会通过本次 spawn 的直接句柄清理并等待真实退出；若仍拒绝退出，保留 `cleanupPending` 与 PID、禁止重复启动，并在 Gateway shutdown 时继续安全清理。
- 登录限速按回环来源记录，失败窗口自动过期；只记录脱敏日志。HTTP Client 的 `maxResponseBytes` 按流式 chunk 强制执行（包括非 2xx）；流式生成使用空闲超时，不截断正常长文本，客户端取消不被误报为 Provider 故障。
- Provider/Secret/Worker State 写入采用临时文件+备份+原子替换；失败回滚，回滚失败返回 `partial_failure`；损坏配置/状态文件保留原件并阻止覆盖写入（管理面板顶部/诊断页显示）。
- Gateway 关闭顺序：拒绝新请求 → 停止接受新连接 → 排空活动请求/SSE（`gateway.shutdownDrainTimeoutMs`，默认 10000ms）→ 停止 Worker/Provider/自有 Runtime → 清理 PID；超时强制关闭并记录 `abortedRequests`/`abortedConnections`，多次信号/调用只执行一次。

## 备份

停 Gateway 后备份：`config/gateway.json`、`data/secrets.json`、`data/provider-secrets.json`、`data/providers.json`、`data/worker-state.json`、`data/models.json`（可选）、`data/<worker>/`。不要提交/外发；`.gitignore` 已忽略 `data/`、`logs/`、`config/gateway.json`、`config/models.json`、`*.local.json`、`.env*` 等。写入 Provider/Secret/Worker State 时也会在数据目录生成带时间戳的 `.bak-*` 备份；它们同样被 Git 忽略，不要外发。故障排查与恢复见 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)。

## 测试命令

```bat
npm test           :: 全量自动化回归（Node 串行；包含 API/IPC/真实 Worker 集成与浏览器 E2E）
npm run test:unit  :: API/单元测试（不含真实 Worker 与浏览器）
npm run test:e2e   :: 真实 Chrome headless（CDP）浏览器端到端测试
```

浏览器 E2E 使用本机已安装 Chrome 启动独立临时 profile，不占用日常浏览器 profile；不新增运行时依赖。测试覆盖登录/退出、总览、侧边栏导航、主题记忆、Worker 启停、Provider 增删改、Runtime 连接/断开、模型筛选/别名、API 复制、详情刷新、前进后退、表单输入保持、轮询失败 stale 提示、1024/768/手机宽度、无障碍基础检查。真实云 API Key、真实本地 Runtime 二进制与真实账号推理仍未验证，边界见 [docs/INCOMPLETE.md](docs/INCOMPLETE.md)。

## 更新上游内核

1. 获取上游新版本，核对仓库所有者、commit/release、LICENSE。
2. 停 Gateway，备份 `data/` 与 `third_party/upstream/<id>`。
3. 替换源码并重新应用 `patches/` 中对应 patch（CodeArts `--stdio-worker` + `codearts2api-sso.patch`；Trae OAuth 回调）。
4. `npm run build:codearts` 重新构建 CodeArts Worker。
5. 启动 Gateway，检查首页/SSO/模型/详情页/测试（`npm test`）。不要覆盖 `data/` 中账号数据。

## 第六轮：控制面、状态机、可观测性与模块化

- **单实例锁**：`data/gateway.pid`（可由 `storage.lockFile` 或 `--lock-file` 指定）现在是原子独占创建的数据目录锁，owner 含 PID/创建时间/可执行路径/`instanceToken`/端口；只有当前 token 能释放；陈旧锁（进程死亡或 PID 重用）移到 `*.stale-*` 后安全重建，不可读/无法判定的锁拒绝覆盖。详见 `docs/ADR-ROUND6.md`、`docs/STATE_MACHINES.md`。
- **统一生命周期协调器**：所有 Worker/Provider/Runtime 生命周期操作经 `LifecycleCoordinator`（同资源互斥 `409 PROVIDER_OPERATION_CONFLICT`，刷新/测试 in-flight 合并，跨资源并行，`idempotencyKey` 重放，deadline，诚实取消，shutdown 拒绝）。Provider 摘要新增 `desiredState`（持久化）、`observedState`、`healthState`、`reconciliationState`、`revision`、`lastOperation`、`activeOperation`。
- **revision/epoch 栅栏**：模型刷新结果提交前校验实例 revision 与 Registry epoch，旧响应不会覆盖更新/删除后的状态；`removeProvider` 递增 epoch 作为 tombstone。
- **推理与模型发现解耦**：`/v1/models` 与推理不再等待 `ensureModelsFresh()`；后台 bounded `ModelRefreshScheduler`（全局并发、每来源去重、队列上限、手动优先、永久错误停止、429 Retry-After、退避+重试预算）。推理按 Provider 并发闸隔离（`provider_overloaded` 429 + Retry-After；SSE 上限 503），管理 API 有独立并发池。
- **HTTP 加固**：`gateway.requestTimeoutMs`（默认 30000，非零）、`headersTimeoutMs`、`keepAliveTimeoutMs`、`maxHeadersCount`、`maxRequestsPerSocket`、`maxConcurrentRequests`、`maxAdminConcurrentRequests`、`maxConcurrentSse`；出站网络策略（`network-policy.mjs`）校验 scheme/凭据/特殊 IP 与 DNS 解析结果，私网端点需 `networkPolicy.allowPrivateAddresses: true`，Loopback 测试/Runtime 继续允许，禁止自动跟随重定向。
- **服务端 Operation Center 与可观测性**：`/api/gateway/operations`（列表/详情/取消/白名单分派）、`/api/gateway/metrics`、`/readyz`（存活用精简 `/healthz`）；每请求 `x-request-id`，日志与操作记录脱敏，指标标签基数有界（`_docs/OBSERVABILITY.md`）。
- **前端 ES Modules**：`public/js/{core,components,views}`（formatters、store、event-bus、poller、api-client、toast、modal、operation-center、views/models、views/overview），自适应轮询（活动 2s / 空闲 5s / 失败退避 / 隐藏暂停 / 恢复立即同步）、服务端操作中心刷新恢复、模型目录分页/全选/批量启停/导出、Ctrl+K 命令面板、总览“需要处理”异常列表、生命周期状态字段展示。
- **测试**：`npm test` 133/133；`npm run test:e2e` 3/3（第三场景覆盖命令面板、服务端操作恢复、模型分页/批量、390px）；`npm run test:stress` 输出见 `docs/STRESS_REPORT.md`。
- 版本 `0.5.0`。
