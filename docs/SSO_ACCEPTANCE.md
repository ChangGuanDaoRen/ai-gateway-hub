# SSO 验收报告（第二轮）

日期：2026-12-18
环境：Windows 10 LTSC 19044 x64；Node v26.13.1；Python 3.13.17；Go 1.27.4；项目根 `C:\tools\ai-gateway-hub`。
范围：`tests/api/sso.test.mjs`、`tests/api/gateway.test.mjs`、`tests/integration/real-workers.test.mjs` 实测；未使用真实账号数据。

## 1. 结论

统一管理员登录（全局 SSO）已实现并通过自动化测试：

- 唯一管理登录入口 `POST /api/gateway/login`；一个全局 HttpOnly Session Cookie（`Path=/; SameSite=Strict`）保护首页、管理 API、四个原面板、`/providers/*` 与管理别名路径。
- 四个真实内核 Worker（WorkBuddy / Qoder / Trae / CodeArts）在 gateway-managed 模式下通过 Gateway 内部 HMAC 认证自动继承管理员身份，不需要第二次输入面板密码或 CodeArts API Key。
- 注销后所有 `/admin/*` 页面与管理 API 立即要求重新登录。
- Worker 原生独立运行模式（无 `AIGW_MANAGED=1`）仍保留原认证机制。
- 客户端伪造 `X-AIGW-*`、`X-Panel-Token` 或 `X-AIGW-Internal-Auth` 不能绕过 Gateway/Worker 认证。

## 2. 验收项与读数

| 验收项 | 结果 | 证据 |
|---|---|---|
| 未登录访问 `/admin/workbuddy/`、`/admin/qoder/`、`/admin/trae/`、`/admin/codearts/` → 302 登录页 | 通过 | `real-workers.test.mjs` 断言 302 且 `Location=/login?returnTo=%2Fadmin%2F<id>%2F` |
| 未登录 AJAX/API 请求 → 401 JSON（不返回登录 HTML） | 通过 | `sso.test.mjs` 对 `/api/gateway/status`、`/api/providers`、`/api/runtime`、`/api/models/manage`、`/admin/test/panel/status` 断言 401 + JSON；`Accept: application/json` 的 `/admin/test/` 也 401 |
| 登录一次获取统一 Cookie；Cookie 属性 `Path=/`、`HttpOnly`、`SameSite=Strict` | 通过 | `sso.test.mjs` 检查 `Set-Cookie`；`admin-auth.test` 单元检查 |
| 同一个 Cookie 访问四个真实面板成功 | 通过 | `real-workers.test.mjs`：四个 `/admin/{id}/` 均 200；HTML 注入 `__AIGW_ADMIN_PREFIX__` / `__AIGW_SSO__` / `__AIGW_CSRF__` |
| 原面板管理 API 不需要第二次登录 | 通过 | WorkBuddy/Qoder/Trae `/panel/status` 返回 `authenticated:true`；CodeArts `/admin/api/overview` 与 `/v1/models` 无 `Authorization` 头 200；Trae `/v1/models` 无 Key 200 且 `qoder_count=0` |
| 原面板不再要求上游 Key | 通过 | CodeArts 页面 HTML 与 `/admin/api/overview` 响应不包含测试 Worker Key；面板 HTML 注入隐藏 `#loginView` / `#btnLogout` 的 CSS |
| 面板 POST 管理操作（Trae OAuth start/cancel）带 Gateway CSRF 成功，无额外面板 Token | 通过 | `real-workers.test.mjs` Trae OAuth start/cancel 200；Gateway 记录 state→owner 映射；进程树仍只有 Gateway 1 个 LISTEN |
| 写操作 CSRF 防护 | 通过 | `sso.test.mjs`：无 CSRF / 错误 CSRF → 403 `csrf_invalid`；正确 CSRF → 200；面板代理 POST 无 CSRF 也 403 |
| Origin / 跨站校验 | 通过 | `sso.test.mjs`：非法 Origin → 403 `invalid_origin`；`Sec-Fetch-Site: cross-site` → 403 |
| 浏览器无法伪造内部管理员认证头 | 通过 | `gateway.test.mjs`：无 Cookie 带 `x-aigw-admin`/`x-aigw-internal-auth`/`x-panel-token` → 401；有 Cookie 时客户端这些头被剥离，Worker 只收到 Gateway 重新签名的凭据；`sso.test.mjs` 直接启动 managed fixture：伪造签名、跨路径签名、客户端 `x-aigw-trusted-admin`/`x-panel-token` 均 401；合法签名 200 |
| Worker 原生独立运行模式保留原认证 | 通过 | `sso.test.mjs`：无 `AIGW_MANAGED` 启动 fixture：`/panel/status.authenticated=false`，`/panel/protected` 无 token 401，`/panel/login`（testpass）后带 token 200 |
| 注销后全部 `/admin` 页面要求重新登录，管理 API 401 | 通过 | `real-workers.test.mjs` 末尾测试 + `sso.test.mjs`：注销后 `/api/gateway/status` 401、`/admin/*/` 302、`/admin/*/panel/status` 401 |
| 管理操作不能绕过 Gateway 登录 | 通过 | 所有 `/admin/*`、`/providers/*`、`/api/gateway/*`（除 login/session）、别名路径在 `router.mjs` 分发前调用 `enforceAdminAccess`；无 Cookie 的伪造内部头请求返回 401 |
| 四个 Worker 无 TCP Listener | 通过 | `real-workers.test.mjs` 枚举 Gateway 进程树 `Get-NetTCPConnection -State Listen`：仅 Gateway 自己 1 个临时测试端口，Worker PID 无 LISTEN |
| OAuth 外部回调仍工作 | 通过（边界见下） | `real-workers.test.mjs`：WorkBuddy/CodeArts/Raccoon 根回调路由返回 400/200 非 404；Trae OAuth start 返回 Gateway 回调、无临时监听、cancel 成功；未知 Trae state 返回 400 `oauth_state_unknown` |

## 3. 实现要点

- `src/security/admin-middleware.mjs`：统一 Session/Origin/CSRF/导航跳转/401/安全事件。
- `src/security/internal-auth.mjs` + `workers/_lib/http_worker.py` + `third_party/upstream/codearts2api/internal/server/handler.go`：每 Worker 运行时随机密钥 + HMAC-SHA256 短期凭据，绑定 workerId/method/path/query/时间戳/nonce。
- `workers/{workbuddy,qoder,trae}/worker.py`：托管模式 monkeypatch 原 Handler 的 `_panel_ok` / `_key_ok` / `_panel_token`，不改上游 Python 源码。
- `src/server/admin-router.mjs` / `admin-rewrite.mjs`：剥离客户端内部/面板认证头、签名内部凭据、注入 SSO/CSRF shim、隐藏重复登录 UI、添加返回首页链接。
- `src/security/admin-auth.mjs`：Session 绑定随机 CSRF token；Cookie 全局 Path。

## 4. 未验证 / 边界

1. **真实账号下的原面板业务操作未逐项实测**：已验证页面加载、SSO 状态、健康、ping、CodeArts overview/models、Trae OAuth start/cancel；账号增删、签到、额度领取、配置保存、OAuth 完整回调完成未用真实账号逐项验证。
2. **WorkBuddy/Qoder/Trae 原页面视觉交互**：自动化验证了 HTML/CSS shim 注入、隐藏选择器与 `/panel/status` 后端授权；未用真实浏览器逐页点击所有原页面按钮。
3. **CodeArts 真实 OAuth 回调**：仅验证路由/原 Handler 可到达与 SSO 下管理 API 可用；完整华为云 OAuth 需真实账号。
4. **根 `/oauth/callback` 冲突**：WorkBuddy CodeArts/Raccoon 出口与独立 CodeArts 都要求根回调；默认给运行中的 WorkBuddy，独立 CodeArts 使用 `/oauth/codearts/callback` 或面板粘贴回调 URL；并发 OAuth 仍需人工区分。
5. **本机 8788 当前仍被旧 WorkBuddy 占用**（见测试报告），SSO 自动化在临时端口验证；正式切换需先停旧进程。
