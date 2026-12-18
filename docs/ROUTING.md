# 路由与认证说明

更新时间：2026-12-18（第二轮改造）

## 1. 公共入口（无需管理员 Session）

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| GET | `/`、`/index.html`、`/css/app.css`、`/js/app.js` | 无 | 首页静态资源；页面本身不包含密钥；未登录时显示登录表单 |
| GET | `/login` | 无 | 统一登录页，支持 `?returnTo=/admin/qoder/` 等站内路径 |
| GET | `/healthz` | 无 | Gateway 健康检查（不含秘密） |
| GET | `/api/gateway/session` | 可选 Session Cookie | 返回 `{authenticated, csrfToken, expiresAt}`；未登录返回 `authenticated:false` |
| POST | `/api/gateway/login` | 管理员密码 + Origin 校验 | 唯一管理员登录入口；返回 `csrfToken` 并设置全局 Cookie |
| GET/POST | `/oauth/callback`、`/oauth/workbuddy/callback`、`/oauth/codearts/callback`、`/auth/callback` | OAuth 自身 state/ticket 校验 | 路由到对应 Worker 原回调 Handler |
| GET | `/oauth/trae/authorize` | Gateway state 映射校验 | 校验 Trae OAuth state（15 分钟有效）；未知/过期返回 `400 oauth_state_unknown`；通过后带内部 HMAC 转发 Worker |
| GET | `/v1/models`、`POST /v1/chat/completions`、`/v1/responses`、`/v1/messages` | Gateway API Key | 统一推理 API；管理员 Cookie 不能调用 |

## 2. 受统一管理员 Session 保护的路径

以下路径在进入处理函数前必须经过 `src/security/admin-middleware.mjs`：

```text
/api/gateway/*（/api/gateway/login 与 /api/gateway/session 除外）
/admin/*
/providers/*
/api/providers/*
/api/models/manage/*
/api/runtime/*
```

### 登录与跳转行为

- 浏览器导航（GET/HEAD，`Accept` 包含 `text/html`，或 `/admin/{id}/`、`/providers/...` 入口）未登录：`302 /login?returnTo=<编码后的原路径>`。
- AJAX/API（`Accept: application/json`、XHR、`Sec-Fetch-Mode: cors/same-origin` 等）未登录：`401` JSON `{error:{code:'no_session'|'invalid_session'|'expired_session'}}`，不返回登录 HTML。
- 登录 Cookie：`aigw_admin_session`，`Path=/; HttpOnly; SameSite=Strict`；一个 Cookie 对整个 Gateway 同源路径有效。
- 注销：`POST /api/gateway/logout`（需 Session + CSRF），立即使当前 session 失效并清 Cookie；所有 `/admin/*`、`/providers/*`、管理 API 立即要求重新登录。

### 写操作保护

- 所有 POST/PUT/PATCH/DELETE 管理请求必须带 `X-AIGW-CSRF`，值与登录/session 返回的 `csrfToken` 一致；缺失/错误返回 `403 csrf_invalid`。
- `Origin` 存在时必须与请求 `Host` 同源；`Sec-Fetch-Site: cross-site` 拒绝；非法返回 `403 invalid_origin`。
- 原面板 HTML shim 自动把 `X-AIGW-CSRF` 加到同源非 GET fetch/XHR 请求；原面板自身页面无需知道 CSRF 实现细节。

## 3. 管理 API

所有下列接口均需管理员 Session；写操作需 CSRF。

### Gateway / Worker

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/gateway/status` | Gateway/Worker/Provider/Runtime/模型/事件/安全信息 |
| GET | `/api/gateway/workers` | Worker 状态列表 |
| POST | `/api/gateway/workers/{id}/start|stop|restart` | Worker 生命周期 |
| GET | `/api/gateway/workers/{id}/logs?lines=N` | 脱敏环形日志 |
| POST | `/api/gateway/shutdown` | 优雅停止 Gateway 与全部 Worker |

### 模型目录

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/gateway/models?q=&provider=&type=&vendor=&protocol=&capability=&value=&enabled=1` | 统一模型目录（三类来源，含 stale）；返回 `models/summary/providers` |
| POST | `/api/gateway/models/refresh` | 同步全部运行中 Worker + 已启用 Provider/Runtime 模型 |
| POST | `/api/gateway/models/toggle` | `{publicModelId, enabled}` 启/禁模型 |

### 官方厂商 Provider

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/gateway/provider-presets` | 预设、默认 Base URL/认证/协议/字段、认证类型列表 |
| GET | `/api/gateway/providers` | 实例列表（不含明文 Key；只返回 `auth.secretConfigured`） |
| POST | `/api/gateway/providers` | 新增实例；`apiKey` 输入字段只写入加密库，配置只存 `vault:providerKeys.<id>` |
| GET | `/api/gateway/providers/{id}` | 单个实例摘要 |
| PUT/PATCH | `/api/gateway/providers/{id}` | 更新；`apiKey` 留空保持原 Key，`clearApiKey:true` 清除 |
| DELETE | `/api/gateway/providers/{id}` | 删除配置、模型与该实例的加密 Key |
| POST | `/api/gateway/providers/{id}/test` | 非计费模型列表/健康探测；返回 `{ok, latencyMs, modelCount, error?}` |
| POST | `/api/gateway/providers/{id}/refresh-models` | 拉取模型/合并手动模型并更新模型目录 |
| POST | `/api/gateway/providers/{id}/models` | 手动添加模型 `{id, protocols?, capabilities?}` |
| DELETE | `/api/gateway/providers/{id}/models?model=<raw-id>` | 移除手动模型（原始 ID 可含 `/`） |

### 本地模型 Runtime

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/gateway/runtimes` | 本地 Runtime 实例列表 |
| GET | `/api/gateway/runtimes/{id}` | 单个 Runtime 摘要 |
| POST | `/api/gateway/runtimes/{id}/connect` | 测试连接 + 同步模型；成功后 `runtimeConnected=true` |
| POST | `/api/gateway/runtimes/{id}/disconnect` | 标记断开并让模型 stale；不终止外部 Runtime 进程 |
| POST | `/api/gateway/runtimes/{id}/refresh-models` | 同步 Runtime 模型 |
| POST | `/api/gateway/runtimes/{id}/models/info|load|unload` | 仅当 Runtime 能力声明支持时可用（如 LM Studio）；不支持返回 `400 RUNTIME_ACTION_UNSUPPORTED` |

### 别名路径

`/api/providers/*`、`/api/runtime/*`、`/api/models/manage/*` 与上述对应接口等价，经 `provider-router.mjs` 规范化处理，同样受统一中间件保护。

## 4. 原管理面板 `/admin/{id}/*`

- 路由：`/admin/workbuddy/`、`/admin/qoder/`、`/admin/trae/`、`/admin/codearts/`；去前缀后通过 stdio IPC 转发到对应 Worker 原 Handler。
- **SSO**：Gateway 先校验管理员 Session + CSRF，然后：
  - 删除客户端所有 `X-AIGW-*`、`X-Panel-Token`、`Authorization`、`x-api-key`、`api-key` 头；
  - 不转发 Gateway 管理员 Cookie；
  - 用该 Worker 独立内部密钥生成 `X-AIGW-Internal-Auth`（HMAC 绑定 workerId/method/path/query/时间戳/nonce，60 秒有效）；
  - 通过 stdio IPC 发给 Worker。
- Worker 校验内部 HMAC 后进入 gateway-managed 授权：
  - WorkBuddy：`_panel_ok` / `_key_ok` 对可信请求为真；
  - Qoder / Trae：`_panel_ok` 对可信请求为真，`_panel_token` 返回兼容 owner；
  - CodeArts：Go `withAuth` 校验内部 HMAC 后跳过原 API Key 检查；
  - 原 Handler/原业务页面/原账号管理保留。
- 浏览器不再需要输入各内核面板密码或 CodeArts API Key；CodeArts Key 不出现在 HTML/JS/LocalStorage/响应中。
- 原面板 HTML 注入：
  - `window.__AIGW_SSO__ = true`、`window.__AIGW_CSRF__`、前缀 URL 映射；
  - 隐藏重复登录闸门/登录表单/独立注销按钮（CSS + shim）；
  - 「← 返回 AI Gateway Hub」链接。
- 原生独立运行模式（无 `AIGW_MANAGED=1`）：Worker 仍按原面板密码 / `X-Panel-Token` / CodeArts Bearer API Key 认证；Gateway 不参与。
- OAuth：Trae start 经 Gateway 路由；Gateway 记录 state→owner 映射；回调校验 state 并带内部 HMAC 转发 `/accounts/login/callback`；不创建临时 loopback listener。

## 5. 统一推理 `/v1`

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| GET | `/v1/models` | Gateway API Key | 聚合三类来源的启用模型 |
| POST | `/v1/chat/completions` | Gateway API Key | 路由到支持 `chat.completions` 的 Provider |
| POST | `/v1/responses` | Gateway API Key | 路由到支持 `responses` 的 Provider |
| POST | `/v1/messages` | Gateway API Key | 路由到支持 `messages` 的 Provider |

- 认证方式：`Authorization: Bearer <gatewayApiKey>` 或 `x-api-key: <gatewayApiKey>`；与管理员 Session 分离。
- 模型 ID：`providerId/rawModelId`；原始 ID 可包含 `/`，注册表显式查找，不 `split('/')`。
- 协议检查：模型记录 `protocols` 与 Provider 能力必须包含请求协议，否则 `400 protocol_not_supported`。
- 模型禁用：`409 model_disabled`；模型不存在：`404 model_not_found`；Provider 不可用/Worker 未 ready/Runtime 断开：`503`（`worker_unavailable` / `provider_disabled` / `runtime_disconnected` 等）。
- 流式：SSE 逐块转发、背压等待、客户端断开取消上游；保持原始事件顺序和结束标记。
- 错误分类：Provider 适配器区分 `provider_auth_error`、`provider_rate_limited`、`provider_timeout`、`provider_bad_request`、`provider_upstream_error`、`provider_unreachable`、`provider_model_not_found` 等。
- 暂未实现 `/v1/embeddings`；调用返回 404。

## 6. 认证隔离总结

| 认证 | 用途 | 位置 |
|---|---|---|
| 管理员 Session Cookie + CSRF | 管理面板、`/admin/*`、`/providers/*`、管理 API | Gateway 内存 Session |
| Gateway API Key | `/v1/*` 推理 API | `security.apiKeyRef`（本机 `data/secrets.json`） |
| Worker 内部 HMAC | Gateway → gateway-managed Worker 管理请求 | 每 Worker 运行时随机密钥（仅环境变量注入） |
| Worker API Key | Gateway → Worker `/v1/*` 推理请求 | `secretRefs` 注入 Worker 环境；浏览器不可见 |
| Provider API Key | Gateway → 官方 API / 本地 Runtime（可选） | `data/provider-secrets.json`（DPAPI/AES-GCM）；配置只存 `vault:` 引用 |
| 原面板密码 / X-Panel-Token / CodeArts Key | 仅 Worker 原生独立运行模式 | 各 Worker 原数据目录；gateway-managed 模式不要求 |
