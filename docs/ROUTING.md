# 路由与认证说明

更新时间：2026-12-18（第四轮：登录限速、OAuth 显式回调/state 关联、统一操作结果；默认端口 18787）

## 1. 公共入口（无需管理员 Session）

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| GET | `/`、`/index.html`、`/css/app.css`、`/js/app.js` | 无 | 首页静态资源；不包含密钥；未登录显示登录表单 |
| GET | `/login` | 无 | 统一登录页，支持 `?returnTo=...` 站内路径校验 |
| GET | `/healthz` | 无 | Gateway 健康检查（不含秘密） |
| GET | `/api/gateway/session` | 可选 Session Cookie | 返回 `{authenticated, csrfToken, expiresAt}` |
| POST | `/api/gateway/login` | 管理员密码 + Origin 校验 + 来源限速 | 唯一管理员登录入口；返回 `csrfToken` 并设置全局 Cookie；失败按来源渐进延迟（429 `login_rate_limited` + `Retry-After`，可自动解除，不永久锁死）；日志不记录密码/Cookie/Session/CSRF |
| GET/POST | `/oauth/workbuddy/callback`、`/oauth/codearts/callback`、`/auth/callback` | OAuth 自身 state/ticket 校验 | 显式 provider-specific 回调，分别固定转发 WorkBuddy `/oauth/callback`、CodeArts `/oauth/callback`、WorkBuddy `/auth/callback`（Raccoon） |
| GET/POST | `/oauth/callback` | Gateway OAuth artifact state 映射 + Worker ticket/code 校验 | 优先按 OAuth start 响应捕获的 state/ticket_id/session_id 映射发起 Worker；一次性消费，重复返回 `409 oauth_callback_reused`，过期返回 `400 oauth_state_expired`；未捕获的旧根回调按稳定配置默认路由（不依赖哪个 Worker 正在运行）：带 `secret+redirect` 默认 CodeArts（未配置则 WorkBuddy），其余默认 WorkBuddy（未配置则 CodeArts） |
| GET | `/oauth/trae/authorize` | Gateway state 一次性映射校验 | 校验 Trae OAuth state；未知返回 `400 oauth_state_unknown`、重复返回 `409 oauth_callback_reused`、过期返回 `400 oauth_state_expired`；通过后带内部 HMAC 转发 Worker；并发 state 隔离 |
| GET/POST | `/v1/models`、`/v1/chat/completions`、`/v1/responses`、`/v1/messages` | Gateway API Key | 统一推理 API；管理员 Cookie 不能调用 |

## 2. 受统一管理员 Session 保护的页面与路径

以下路径进入处理函数前必须经过 `src/security/admin-middleware.mjs`：

```text
/api/gateway/*（/api/gateway/login 与 /api/gateway/session 除外）
/admin/*            四个原管理面板（继续兼容）
/kernels/*          内核 Worker 详情页（/kernels/{id}/）
/providers/*        官方 API / 旧预设入口页面（/providers/{instance-id}/、/providers/{preset}）
/runtimes/*         本地 Runtime 详情页（/runtimes/{id}/）
/api/providers/*    别名
/api/models/manage/* 别名
/api/runtime/*      别名
```

- 浏览器导航（GET/HEAD，`Accept` 包含 `text/html`，或 `/admin/{id}/`、`/kernels/{id}/`、`/providers/...`、`/runtimes/{id}/` 等页面入口）未登录：`302 /login?returnTo=<编码后的原路径>`。
- AJAX/API（`Accept: application/json`、XHR、`Sec-Fetch-Mode: cors/same-origin` 等）未登录：`401` JSON（`no_session`/`invalid_session`/`expired_session`），不返回登录 HTML。
- 登录 Cookie：`aigw_admin_session`，`Path=/; HttpOnly; SameSite=Strict`；一个 Cookie 对整个 Gateway 同源路径有效。
- 注销：`POST /api/gateway/logout`（需 Session + CSRF）立即失效并清 Cookie；所有页面与管理 API 立即要求重新登录。
- 所有 POST/PUT/PATCH/DELETE 管理请求必须带 `X-AIGW-CSRF`；缺失/错误返回 `403 csrf_invalid`。
- 跨站 `Sec-Fetch-Site: cross-site` 或非法 Origin 返回 `403 invalid_origin`。

## 3. 管理 API 路由（第三轮）

```text
GET    /api/gateway/status
GET    /api/gateway/workers
GET    /api/gateway/workers/{id}
POST   /api/gateway/workers/{id}/{start,stop,restart,refresh-models}
GET    /api/gateway/workers/{id}/logs
POST   /api/gateway/workers/{id}/auto-start     { autoStart: boolean }

GET    /api/gateway/provider-presets
GET    /api/gateway/providers
POST   /api/gateway/providers
GET    /api/gateway/providers/{id}
PUT    /api/gateway/providers/{id}
DELETE /api/gateway/providers/{id}
POST   /api/gateway/providers/{id}/{start,stop,enable,disable,test,refresh-models}
POST   /api/gateway/providers/{id}/auto-start
GET    /api/gateway/providers/{id}/logs
POST   /api/gateway/providers/{id}/models
DELETE /api/gateway/providers/{id}/models?model=

GET    /api/gateway/runtimes
GET    /api/gateway/runtimes/{id}
POST   /api/gateway/runtimes/{id}/connect
POST   /api/gateway/runtimes/{id}/disconnect    { stopHosted?: boolean }
POST   /api/gateway/runtimes/{id}/host/start
POST   /api/gateway/runtimes/{id}/host/stop
POST   /api/gateway/runtimes/{id}/refresh-models
POST   /api/gateway/runtimes/{id}/models/{info,load,unload}
GET    /api/gateway/runtimes/{id}/logs
POST   /api/gateway/providers/{id}/auto-start   （Runtime 也复用此配置接口）

GET    /api/gateway/models?q=&provider=&type=&vendor=&protocol=&status=&available=1&capability=&value=
POST   /api/gateway/models/refresh
POST   /api/gateway/models/toggle
POST   /api/gateway/models/alias
POST   /api/gateway/shutdown
```

旧别名 `/api/providers/*`、`/api/runtime/*`、`/api/models/manage/*` 继续映射到 `/api/gateway/providers/*`、`/api/gateway/runtimes/*`、`/api/gateway/models/manage/*`，同样受 Session + CSRF 保护。

## 4. 原面板代理与内部认证

- `/admin/{id}/*` 继续代理到原 Worker Handler；客户端 `Authorization`、`X-API-Key`、`X-Panel-Token`、`X-AIGW-*` 被剥离；Gateway 使用每 Worker 独立随机内部密钥（`AIGW_MANAGED=1`/`AIGW_WORKER_ID`/`AIGW_INTERNAL_KEY`）签发 `X-AIGW-Internal-Auth: v1.<ts>.<nonce>.<sig>`。
- OAuth start 响应（`/oauth/start`、`/accounts/login/start` 等）由 Gateway 捕获 state/ticket/session 标识并登记目标 Worker（不落盘、不写日志敏感值、15 分钟过期）；Trae state 只消费一次并保留 used 标记用于区分重复回调。
- Worker/Provider/Runtime 管理操作统一结果：`{ ok: boolean, action, status, worker|provider|runtime, error? }`；HTTP 状态码与 `ok` 一致（校验/未找到/冲突/超时/上游失败对应 400/404/409/504/502/500），失败不伪装成 200。
- `/v1/models` 与 `/v1/chat/completions` 等入口在 Provider 冷却/熔断期间不触发自动上游探测；Provider 重试/熔断状态见 `docs/ARCHITECTURE.md` §5.3。
- HMAC 绑定 `workerId + method + path + query + timestamp + nonce`，60 秒窗口；Python Worker 在 `workers/_lib/http_worker.py` 校验，CodeArts Go Worker 在 `internal/server/handler.go` 的 `verifyInternalAdmin` 校验。
- 原生独立 Worker 模式（无 `AIGW_MANAGED=1`）保留原密码/API Key 认证。
- 原面板 HTML 注入 `window.__AIGW_SSO__`/`__AIGW_CSRF__`/`__AIGW_ADMIN_PREFIX__`，隐藏重复登录 UI，清除并阻止写入 `_panel_api_key` 本地存储，并添加返回统一首页链接。

## 5. `/v1` 模型路由与错误

- `GET /v1/models` 只返回当前实际可用（`available && !stale && enabled` 且来源运行/连接）的模型；不返回密钥、Provider Key、Runtime 地址或内部认证信息。
- 模型记录显式映射 `publicModelId` ↔ `providerId + rawModelId`，不 `split('/')`；`alias` 是可显示别名，不改变映射。
- 路由错误码：
  - `404 model_not_found`
  - `409 model_disabled`
  - `400 protocol_not_supported`
  - `503 worker_unavailable` / `worker_disabled`
  - `503 provider_stopped` / `provider_disabled`
  - `503 runtime_disconnected`
  - `503 model_stale`（来源运行但模型缓存刷新失败/未同步）
  - Provider 错误分类：`provider_auth_error`、`provider_rate_limited`、`provider_timeout`、`provider_upstream_error`、`provider_bad_request`、`provider_unreachable`、`provider_model_not_found`、`provider_invalid_json`、`provider_redirect_blocked`。
- 刷新策略：单实例刷新接口、手动全部（只刷新活动来源）、按 `limits.modelCacheTtlMs` 惰性刷新活动来源；同一实例并发刷新去重；失败保留诊断并标 stale，不阻塞其他来源。
- SSE 逐块转发、不整包缓存、`[DONE]` 保持；客户端断开传递取消信号；响应已开始后不盲目切换 Provider 重试。
- `/v1/embeddings` 仍未实现（404）。
