# SSO 验收报告（第二、三轮）

日期：2026-12-18
环境：Windows 10 LTSC 19044 x64；Node v26.13.1；Python 3.13.17；Go 1.27.4；项目根 `C:\tools\ai-gateway-hub`。
范围：`tests/api/sso.test.mjs`、`tests/api/gateway.test.mjs`、`tests/api/lifecycle.test.mjs`、`tests/integration/real-workers.test.mjs` 实测；未使用真实账号数据。

## 1. 结论

统一管理员登录（全局 SSO）已实现并通过自动化测试：

- 唯一管理登录入口 `POST /api/gateway/login`；一个全局 HttpOnly Session Cookie（`Path=/; SameSite=Strict`）保护首页、管理 API、四个原面板、`/kernels/*`、`/providers/*`、`/runtimes/*` 与管理别名路径。
- 四个真实内核 Worker（WorkBuddy / Qoder / Trae / CodeArts）在 gateway-managed 模式下通过 Gateway 内部 HMAC 认证自动继承管理员身份，不需要第二次输入面板密码或 CodeArts API Key。
- 统一注销后所有页面与管理 API 立即要求重新登录。
- Worker 原生独立运行模式（无 `AIGW_MANAGED=1`）仍保留原认证机制；客户端伪造 `X-AIGW-*`、`X-Panel-Token` 或 `X-AIGW-Internal-Auth` 不能绕过认证。
- 所有管理写操作（含新详情页/生命周期接口）要求 CSRF；详情页 `/kernels/{id}/`、`/providers/{instance-id}/`、`/runtimes/{id}/` 使用同一登录，不新增登录入口。

## 2. 验收项与读数

| 验收项 | 结果 | 证据 |
|---|---|---|
| 未登录访问 `/admin/{id}/`、`/kernels/{id}/`、`/providers/{id}/`、`/runtimes/{id}/` 浏览器导航 → 302 登录页 | 通过 | `real-workers.test.mjs`、`lifecycle.test.mjs` 断言 302 且 `Location=/login?returnTo=...` |
| 未登录 AJAX/API 请求 → 401 JSON（不返回登录 HTML） | 通过 | `sso.test.mjs`、`lifecycle.test.mjs` |
| 登录一次获取统一 Cookie；`Path=/`、`HttpOnly`、`SameSite=Strict` | 通过 | `sso.test.mjs`、`admin-auth` 单元测试 |
| 同一个 Cookie 访问四个真实原面板成功 | 通过 | `real-workers.test.mjs`：四个 `/admin/{id}/` 均 200，HTML 注入 `__AIGW_ADMIN_PREFIX__`/`__AIGW_SSO__`/`__AIGW_CSRF__` |
| 同一个 Cookie 访问三类详情页 200 且返回统一管理页面 | 通过 | `lifecycle.test.mjs`：`/kernels/w1/`、`/providers/cloud-a/`、`/runtimes/rt-a/` 均返回首页与 `/js/app.js`；对应详情 API 200 |
| 原面板管理 API 不需要第二次登录 | 通过 | WorkBuddy/Qoder/Trae `/panel/status` authenticated=true；CodeArts overview/models 无 Key 200；Trae OAuth start/cancel 无面板 Token |
| 原面板不再要求上游 Key / 隐藏重复登录 UI | 通过 | CodeArts 页面/响应不含测试 Worker Key；shim 隐藏登录/退出 UI 并清除旧 `_panel_api_key` 存储 |
| 写操作 CSRF 防护（含新 auto-start/alias/启停等） | 通过 | `sso.test.mjs`、`lifecycle.test.mjs`：无 CSRF → 403 `csrf_invalid`；正确 CSRF → 200 |
| Origin / 跨站校验 | 通过 | `sso.test.mjs`：非法 Origin / `Sec-Fetch-Site: cross-site` → 403 `invalid_origin` |
| 客户端伪造内部认证头无效 | 通过 | `gateway.test.mjs`、`sso.test.mjs`：无 Cookie 401；managed fixture 伪造/跨路径签名 401；合法 HMAC 200；客户端头被剥离 |
| Worker 原生独立模式保留原认证 | 通过 | `sso.test.mjs`：无 `AIGW_MANAGED` 时 panel 未认证/无 token 401/登录后 200 |
| 统一注销后全部管理页面/API 失效 | 通过 | `real-workers.test.mjs`、`lifecycle.test.mjs`：四面板 302、三详情页 302、管理 API 401 |
| 四个 Worker 无 TCP Listener | 通过 | `real-workers.test.mjs` 枚举 Gateway 进程树：仅 Gateway 自己 1 个临时测试端口 |
| 原 `/admin/{id}/` 地址兼容 | 通过 | 真实四 Worker 集成测试继续通过 |
| OAuth 回调 & Trae state 校验 | 通过 | 四面板集成：Trae OAuth start/cancel、无临时监听、未知 state 400 `oauth_state_unknown`；根回调显式非 404 |

## 3. 实现要点

- `src/security/admin-middleware.mjs`：统一 Session/Origin/CSRF/导航跳转/401/安全事件；保护 `/admin/*`、`/kernels/*`、`/providers/*`、`/runtimes/*`、`/api/gateway/*`（除 login/session）及别名前缀。
- `src/security/internal-auth.mjs` + `workers/_lib/http_worker.py` + `third_party/upstream/codearts2api/internal/server/handler.go`：每 Worker 运行时随机密钥 + HMAC-SHA256 短期凭据，绑定 workerId/method/path/query/时间戳/nonce。
- `src/server/admin-rewrite.mjs`：原面板 HTML 注入 SSO/CSRF/前缀/返回链接与 localStorage 保护。
- 第三轮详情页沿用 `src/server/router.mjs` 的同一保护分支；`/kernels/*`、`/providers/*`、`/runtimes/*` 返回统一 `public/index.html`，由前端路由打开对应实例详情。

## 4. 未验证

- 第四轮已补充真实 Chrome headless/CDP 浏览器 E2E（Mock 云/Runtime/测试 Worker 环境）；未对真实账号原面板业务或真实云/Runtime 做浏览器点击。
- 原面板真实账号业务操作（账号增删、签到、额度领取、配置保存、OAuth 完整回调）未逐项实测。
- 未使用真实账号数据；未启动旧外部 WorkBuddy 服务。

## 5. 第四轮认证补充（2026-12-18）
- **默认管理员密码**：`scripts/init-local.mjs` 首次初始化明确设置 `adminPassword='admin'`（Gateway API Key / Worker Key 仍随机）；已有安装同步时先备份合法 JSON，仅修改 `adminPassword` 并使用临时文件校验+原子替换；README/登录提示弱口令风险。
- **登录限速**：按来源记录失败，连续失败后渐进延迟（默认 2 次免费失败后启动 250ms 起指数退避，最大 30s，5 分钟窗口自动过期；不永久锁死），限速期间 `429 login_rate_limited` + `Retry-After`；失败/限速写脱敏安全日志，不记录密码/Cookie/Session/CSRF；成功登录清除失败记录。
- **会话/CSRF/Origin/注销**：原有统一 Session + CSRF + Origin 校验保持；`tests/api/auth.test.mjs` 新增默认密码登录、错误密码、渐进限速自动解除、正常密码恢复、Session 过期、注销后旧 Cookie 401、脱敏日志验证。
- **OAuth 兼容**：`/oauth/workbuddy/callback`、`/oauth/codearts/callback`、`/auth/callback` 显式路由；Trae 与通用 OAuth 状态/票据一次性消费并区分过期/重复；公开回调不被管理员 Session 拦截（`tests/api/oauth-state.test.mjs`）。
- **浏览器 E2E**：真实 Chrome headless 完成登录/退出、主题、导航、详情刷新、表单输入保持、stale 提示、响应式与无障碍基础检查；原四面板 SSO 仍由真实 Worker 集成测试覆盖。
