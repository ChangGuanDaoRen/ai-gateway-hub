# 架构（AI Gateway Hub）

更新时间：2026-12-18（第二轮改造：全局 SSO / 官方 Provider / 本地 Runtime）

## 1. 总览

```text
浏览器 / Agent 客户端
        │
        │ 唯一对外 TCP HTTP 入口：http://127.0.0.1:8788（默认）
        ▼
Node.js 26 Gateway（server.mjs / src/server/*）
  ├── /                              统一首页（原生 HTML/CSS/JS）
  ├── /login                         统一登录页（支持 returnTo）
  ├── /api/gateway/session|login     公共会话接口 / 唯一管理员登录入口
  ├── /api/gateway/*                 管理 API（Session + CSRF）
  ├── /api/gateway/providers...      官方 Provider 配置 / 测试 / 模型同步 / 手动模型
  ├── /api/gateway/runtimes...       本地 Runtime 连接 / 断开 / 模型同步 / 模型管理
  ├── /api/gateway/models...         统一模型目录 / 刷新 / 启停
  ├── /providers/*                   受保护的 Provider/Runtime 页面入口
  ├── /admin/{id}/*                  原管理面板（SSO + Worker 内部 HMAC 认证）
  ├── /oauth/*                       OAuth 回调（state 校验 + 原 Handler）
  └── /v1/*                          统一推理 API（Gateway API Key）
        │
        ├── stdio 二进制帧 IPC（无 TCP Listener）
        │     ├── WorkBuddy Worker（Python 3.13，原 wb_proxy.Handler）
        │     ├── Qoder Worker（Python 3.13，原 qoder_proxy.Handler）
        │     ├── Trae Worker（Python 3.13，原 trae_proxy.Handler）
        │     └── CodeArts Worker（Go 1.27，原 internal/server.Handler，--stdio-worker）
        │
        ├── 官方云厂商 API（Node 主进程直接 HTTPS，不新增 Worker）
        │     ├── OpenAICompatibleProvider（OpenAI/DeepSeek/DashScope/Zhipu/Moonshot/MiniMax/Gemini/Custom）
        │     ├── AnthropicProvider（原生 messages + chat.completions 转换）
        │     └── AzureOpenAIProvider（endpoint/deployment/api-version/api-key）
        │
        └── 本地 Runtime（Node 主进程连接 loopback HTTP；Runtime 是外部进程）
              ├── Ollama（默认 127.0.0.1:11434）
              ├── LM Studio（默认 127.0.0.1:1234）
              ├── vLLM（默认 127.0.0.1:8000）
              └── llama.cpp（默认 127.0.0.1:8080）
```

### 监听边界

- Gateway 只创建一个 `http.Server`，监听配置的 loopback 地址（默认 `127.0.0.1:8788`）；`normalizeConfig` 拒绝非 loopback host。
- 四个内核 Worker 不创建 HTTP Server、不 `bind`、不 `listen`；所有 HTTP 语义通过 IPC 帧复用原 Handler（Python 用 socketpair，Go 用 `ServeStdio`）。
- 本地 Runtime 是外部进程，Ollama / LM Studio / vLLM / llama.cpp 的 Server 模式自身使用 HTTP Listener；第一版按真实可用方式连接它们的 loopback 地址。**不能宣称启用 Runtime 时整个机器只有一个 TCP Listener**：Gateway 对外仍只有一个入口，Runtime 的 loopback 监听属于内部推理依赖。所有 Agent 仍只配置 Gateway Base URL。
- 若未来要做到本地推理进程也完全无 TCP Listener，应作为独立 embedded-runtime 研究，不在本版范围。

## 2. 认证与 SSO

### 2.1 管理员 Session 与 CSRF

- 唯一管理员登录入口：`POST /api/gateway/login`（校验 `Origin` / `Sec-Fetch-Site`）。
- 登录成功：随机 session token 存内存；设置 Cookie `aigw_admin_session`，`Path=/; HttpOnly; SameSite=Strict; Max-Age=...`；返回 `csrfToken`。
- `GET /api/gateway/session`：返回 `{authenticated, csrfToken}`（未登录不泄露 token）。
- 所有写操作（POST/PUT/PATCH/DELETE）需要 `X-AIGW-CSRF` 与当前 session 的 `csrfToken` 一致。
- `POST /api/gateway/logout`：使当前 session 立即失效并清 Cookie；所有管理页面/API 重新要求登录。
- 原面板 HTML shim 注入 `window.__AIGW_SSO__ = true`、`window.__AIGW_CSRF__`；包装 `fetch` / `XMLHttpRequest`，对同源非 GET 请求自动添加 `X-AIGW-CSRF`；隐藏重复登录闸门/登录表单/独立注销按钮，并添加「← 返回 AI Gateway Hub」。
- 前端 shim 只负责隐藏重复登录入口；真正授权在 Gateway 中间件和 Worker 后端。

### 2.2 统一认证中间件 `src/security/admin-middleware.mjs`

保护路径：

```text
/api/gateway/*（login/session 除外）
/admin/*
/providers/*
/api/providers/*
/api/models/manage/*
/api/runtime/*
```

职责：

1. 校验 Origin / `Sec-Fetch-Site`（拒绝跨站与非法 Origin）。
2. 校验管理员 Session；未登录时：
   - 浏览器导航（GET/HEAD，`Accept: text/html` 或面板/provider 入口）→ `302 /login?returnTo=<原路径>`；
   - AJAX/API（`Accept: application/json`、XHR、`Sec-Fetch-Mode: cors/same-origin` 等）→ JSON `401`。
3. 校验写操作 CSRF；失败 → `403 csrf_invalid`。
4. 处理过期/无效 session（返回 401/跳转，清理 Cookie）。
5. 记录必要的安全事件（登录失败、未认证拒绝、CSRF/Origin 失败、注销；不记录密码/令牌）。

所有管理路由在进入实际处理函数前调用 `enforceAdminAccess`；`handleAdminApi` 不再自行重复认证。

### 2.3 Gateway-managed Worker 内部认证

Worker 配置默认 `gatewayManaged: true`（`mode: 'native'` 可显式保留原生独立模式）。

启动时：

- `BaseWorker` 生成每 Worker 独立随机内部密钥（`crypto.randomBytes(32).toString('hex')`），仅通过环境变量注入子进程：
  - `AIGW_MANAGED=1`
  - `AIGW_WORKER_ID=<workerId>`
  - `AIGW_INTERNAL_KEY=<per-worker random key>`
- 内部密钥不写入配置、不落盘、不出现在状态/日志。

处理 `/admin/{id}/*` 时：

1. Gateway 先经过统一管理员 Session + CSRF 校验。
2. Gateway 删除客户端提供的所有 `X-AIGW-*` 头、`X-Panel-Token`、`Authorization`、`x-api-key`、`api-key`；只移除 Gateway 自己的 Cookie，不转发管理员 Cookie 给 Worker。
3. Gateway 用该 Worker 的内部密钥生成短期 HMAC 凭据：
   `X-AIGW-Internal-Auth: v1.<timestamp>.<nonce>.<hmac-sha256>`
   签名 payload：`v1\n<workerId>\n<METHOD>\n<path>\n<query>\n<timestamp>\n<nonce>`（时间窗口 60 秒）。
4. Gateway 通过 stdio IPC 将请求与凭据发给 Worker。

Worker 端：

- Python `workers/_lib/http_worker.py`：仅在 `AIGW_MANAGED=1` 时校验 HMAC（绑定 method/path/query/时间）；校验通过才添加内部标记 `X-AIGW-Trusted-Admin: 1` 并移除 `x-panel-token`；伪造/过期/跨路径签名一律拒绝，且清理客户端 `X-AIGW-*` 头。
- 三个 Python Worker（`workers/{workbuddy,qoder,trae}/worker.py`）在导入上游后 monkeypatch 原 Handler：
  - WorkBuddy：`RequestAuth._panel_ok` / `_key_ok` 对可信内部请求返回 True；否则走原实现。
  - Qoder / Trae：`Handler._panel_ok` 对可信请求返回 True；`_panel_token` 对可信请求返回兼容 owner 标识（保证 Trae OAuth `owner` 在 start/callback 一致）；否则走原实现。
- CodeArts Go：`internal/server/handler.go` 新增 `verifyInternalAdmin`；`withAuth` 先校验 `X-AIGW-Internal-Auth`（要求 `AIGW_MANAGED=1`、内部密钥、method/path/RawQuery/时间窗口、常量时间比较），通过则跳过 API Key；否则继续原 `Authorization: Bearer api_key` 校验。原管理 Handler/页面保留。
- 原生独立模式（无 `AIGW_MANAGED=1`）：内部认证不生效，原面板密码 / `X-Panel-Token` / CodeArts API Key 认证保持原样。

### 2.4 OAuth 回调

- `/oauth/trae/authorize`：Gateway 校验之前 `/accounts/login/start` 保存的 state→panel owner 映射（15 分钟过期），校验失败返回 `400 oauth_state_unknown`；通过后带内部 HMAC 凭据转发到 Trae Worker `/accounts/login/callback`，不创建临时 loopback listener。
- `/oauth/callback`、`/oauth/workbuddy/callback`、`/oauth/codearts/callback`、`/auth/callback`：由 Gateway 路由到对应 Worker 原回调 Handler；上游自身校验 state/ticket/secret。根 `/oauth/callback` 冲突仍在（见未完成清单）。

## 3. Provider 抽象与三类来源

### 3.1 统一接口 `src/providers/base-provider.mjs`

所有 Provider 采用统一接口：

```js
{
  id, kind, providerType, vendor, displayName,
  testConnection(), listModels(), getHealth(), invoke({ protocol, model, request, signal }),
  getCapabilities(), shutdown()
}
```

三类实现：

- `KernelProvider`（`src/providers/kernel/kernel-provider.mjs`）：包装 `WorkerManager` 的 BaseWorker；模型发现走 Worker `/v1/models`；推理通过 stdio IPC 调原 Handler；协议映射 `/v1/chat/completions`、`/v1/responses`、`/v1/messages`。
- `CloudProviderAdapter`（`src/providers/cloud/*`）：Node 主进程直接 `fetch` 上游 HTTPS，不启动额外 Worker；支持 bearer / x-api-key / api-key / 自定义 header / none 认证；支持模型发现、手动模型、SSE 透传、取消、超时、错误分类。
- `LocalRuntimeAdapter`（`src/providers/local/*`）：仅允许 loopback baseUrl；连接外部 Runtime 的 HTTP 接口；模型发现/健康/推理/流式/取消；按能力声明模型管理（加载/卸载/详情）。

### 3.2 Provider 配置与密钥

- `data/providers.json`（忽略）：只存配置与 `auth.secretRef`（如 `vault:providerKeys.deepseek-main`），**禁止明文 Key 字段**（`normalizeProviderConfig` 拒绝 `apiKey/api_key/key/token/password/secret/value/...`）。
- `src/security/provider-secrets.mjs`：
  - Windows：当前用户 DPAPI（PowerShell `ProtectedData.Protect/Unprotect`，明文经 stdin 传入，不出现在命令行参数/日志）。
  - 非 Windows：AES-256-GCM，主密钥来自 `AIGW_SECRET_MASTER_KEY`。
  - 文件：`data/provider-secrets.json`（加密条目 + 版本）；内存缓存解密值以降低推理延迟；set/delete 同步缓存与原子写。
  - 非破坏性迁移：`ProviderSecrets.importPlaintext()` / `scripts/migrate-secrets.mjs` 默认 dry-run；`--apply` 前备份已有加密库；不修改源 `data/secrets.json`；输出不含密钥值。
- `SecretStore` 新增 `vault:` / `dpapi:` 引用，继续支持 `env:` / `local:` / `file:`；现有 `data/secrets.json` 不被覆盖。
- Provider API 永不返回明文 Key；页面只显示 `auth.secretConfigured` 布尔值。

### 3.3 模型注册表与路由

`src/routing/model-registry.mjs`：

- 统一模型记录字段：`providerId`、`providerType`（`kernel-worker` / `cloud-api` / `local-runtime`）、`vendor`、`rawModelId`、`publicModelId`（`providerId/rawModelId`）、`protocols`、`capabilities`（未知为 `unknown`）、`enabled`、`status`、`stale`、`lastSeen`、`metadataSource`（`upstream` / `provider-api` / `runtime-api` / `manual` / `static-catalog`）。
- 原始模型 ID 可含 `/`，显式映射，不 `split('/')`。
- `syncProvider(provider, models)` 替换该 Provider 的模型并保留用户启用状态；`syncWorker` 兼容包装；`markProviderUnavailable` 将模型标 stale；`removeProvider` 清理；缓存原子写 `data/models.json`（version 2）。

`src/routing/model-router.mjs`：

1. 按 `publicModelId` 查注册表；
2. 检查启用状态；
3. 检查模型协议能力；
4. 按 `providerType` 获取 KernelProvider / Cloud/Local adapter；
5. 检查 Worker ready / Provider enabled / Runtime connected；
6. 返回 `{record, provider, worker}` 给 `/v1` 路由调用 `provider.invoke`。

`src/server/api-router.mjs`：

- Gateway API Key 校验（`Authorization: Bearer` 或 `x-api-key`，与管理员 Session 分离）。
- `/v1/models` 聚合启用模型；`ensureModelsFresh` 触发 Provider/Runtime 缓存刷新（带 TTL 与节流）。
- POST 路由不重写 model 以外字段；KernelProvider/Cloud/Local 各自负责 raw model 重写。
- SSE 逐块转发、背压等待 drain、客户端断开触发 `AbortController` + provider `cancel`；已输出响应后不自动重试/切换。
- Provider 错误映射为 JSON OpenAI 风格错误（`provider_auth_error`、`provider_rate_limited`、`provider_timeout`、`provider_bad_request`、`provider_upstream_error` 等）。

### 3.4 Anthropic 协议转换

- `protocol === 'messages'`：透明转发到 `/v1/messages`。
- `protocol === 'chat.completions'`：`src/providers/cloud/anthropic.mjs` 单独实现：
  - 请求：system 提取、messages 映射、tools/tool_choice 基础映射、max_tokens 默认值、stream；
  - 非流式：Anthropic `message` → OpenAI `chat.completion`（content/tool_calls/usage/finish_reason）；
  - 流式：Anthropic SSE 事件 → OpenAI `chat.completion.chunk` SSE，最后输出 `data: [DONE]`。
- 该转换由 Mock HTTP Server 测试覆盖；真实 Anthropic 端点未用真实 Key 验证（见未完成清单）。

## 4. 管理 API 与界面

### 4.1 管理 API

- 统一前缀 `/api/gateway/*`；别名 `/api/providers/*`、`/api/runtime/*`、`/api/models/manage/*` 经 `provider-router.mjs` 规范化到同一处理逻辑，并全部受 `admin-middleware` 保护。
- Provider：`GET/POST /providers`、`GET/PUT/PATCH/DELETE /providers/{id}`、`POST /providers/{id}/test`、`POST /providers/{id}/refresh-models`、`POST/DELETE /providers/{id}/models`。
- Runtime：`GET /runtimes`、`GET /runtimes/{id}`、`POST /runtimes/{id}/{connect,disconnect,refresh-models}`、`POST /runtimes/{id}/models/{info,load,unload}`（仅能力支持时）。
- 模型：`GET /models`（搜索/来源/类型/协议/能力/启用过滤）、`POST /models/refresh`、`POST /models/toggle`。
- 管理界面（`public/`）：
  - 导航：总览 / 内核管理 / 模型来源（官方厂商 API、本地模型 Runtime）/ 模型目录 / API 接入 / 日志与诊断 / 系统设置。
  - Provider 编辑器由 Preset 驱动动态字段（Base URL、地域、Workspace、计费方案、Endpoint、API Version、Deployment 等）；API Key 保存后只显示「已配置」；支持测试连接、同步模型、手动模型增删、删除确认。
  - Runtime 卡片只显示能力声明支持的模型管理按钮（不显示不支持的下载/卸载/显存控制）。
  - 模型目录统一列出三类来源，支持筛选/启停/刷新。

## 5. 目录职责

| 路径 | 职责 |
|---|---|
| `server.mjs` | 入口：加载配置、启动 Gateway、PID 文件、信号与管理员 API 关闭 |
| `src/server/config.mjs` | 配置默认值/校验（loopback、adminPrefix、stdio、storage 路径） |
| `src/server/gateway.mjs` | Gateway 应用对象：HTTP Server、Worker/Provider 管理、模型注册、状态、事件 |
| `src/server/router.mjs` | 顶层路由、登录页/会话/登录、OAuth、`/v1`、受保护路由分发 |
| `src/server/admin-router.mjs` | 原面板代理：去前缀、剥离内部/认证头、签名内部凭据、Cookie/Location 改写、shim 注入 |
| `src/server/admin-rewrite.mjs` | 前缀 shim、SSO/CSRF 注入、隐藏登录闸门、Set-Cookie/Location 改写 |
| `src/server/api-router.mjs` | 统一 `/v1` API：Gateway Key、模型路由、流式/取消/背压、错误处理 |
| `src/server/provider-router.mjs` | Provider/Runtime/模型管理 API |
| `src/server/http-utils.mjs` | Host/路径校验、有界读体、头过滤、JSON 错误 |
| `src/security/admin-auth.mjs` | 管理员 Session + CSRF token + Cookie |
| `src/security/admin-middleware.mjs` | 全局管理认证中间件（Session/CSRF/Origin/跳转/401/事件） |
| `src/security/internal-auth.mjs` | Worker 内部 HMAC 凭据生成/校验（Node 侧；Python/Go 实现同构） |
| `src/security/provider-secrets.mjs` | Windows DPAPI / AES-256-GCM Provider 密钥库与迁移 |
| `src/security/secret-store.mjs` | `env:`/`local:`/`file:`/`vault:`/`dpapi:` 引用解析 |
| `src/security/redaction.mjs` | 日志脱敏与环形日志 |
| `src/providers/*` | Provider 接口、Preset、Cloud/Local/Kernel 适配器、ProviderManager、HTTP 客户端 |
| `src/routing/*` | 协议能力、模型注册表、模型路由 |
| `src/workers/*` | Worker 适配器、BaseWorker 生命周期、WorkerManager（内部密钥环境注入） |
| `src/ipc/*` | 二进制帧编解码、RPC 客户端、请求管理器 |
| `workers/_lib/*` | Python stdio IPC 运行时、socketpair HTTP Handler 适配（内部 HMAC 校验） |
| `workers/{workbuddy,qoder,trae}/worker.py` | 三个 Python 内核 Worker 启动器 + 托管模式认证 monkeypatch |
| `third_party/upstream/*` | 四个上游隔离源码副本（见 `third_party/UPSTREAM.md`） |
| `patches/` | 上游最小 patch（CodeArts stdio、CodeArts SSO 内部认证、Trae OAuth 回调） |
| `scripts/migrate-secrets.mjs` | 非破坏性明文密钥迁移工具（默认 dry-run） |
| `public/login.html` | 统一登录页（returnTo） |
| `tests/` | IPC、Gateway、SSO、Provider、Runtime、真实 Worker 集成测试 |

## 6. 安全与兼容性约束

- Gateway API Key 与管理 Session 完全分离；Cookie 不用于 `/v1/*`，API Key 不用于管理 API。
- 原 Worker 原生独立运行模式保留原认证；仅在 `gateway-managed` + 有效内部 HMAC 时跳过二次认证。
- 管理请求不转发管理员 Cookie；客户端伪造 `X-AIGW-*` / `X-Panel-Token` 不能绕过 Gateway 或 Worker。
- CodeArts 浏览器响应/HTML/JS 不包含其本地 API Key；Gateway 内部签名认证，不向浏览器注入 Key。
- Provider 配置不存明文 Key；日志/错误/状态/API 响应不输出 Key；DPAPI 明文不经命令行参数。
- 本地 Runtime 只允许 loopback；Provider URL 只来自管理员配置；禁止 URL 内嵌凭据。
- 停止 Worker 前校验 PID + 可执行路径 + 创建时间；身份不符拒绝结束进程。
- 测试与文档严格区分：已实测 / 仅 Mock / 未验证。
