# 源码审计记录（P0）

- 审计日期：2026-12-18
- 审计对象：`third_party/upstream/` 下四个隔离副本（来源与 commit 见 `third_party/UPSTREAM.md`）
- 方法：静态阅读实际源码 + 本地运行时检查；凡未实际运行验证的结论标记「待 POC 验证」。
- 统一约束：常态只监听 `127.0.0.1:18787`；Worker 使用 stdio 二进制帧 IPC；不保留各项目原 HTTP Listener；不重写账号池/模型适配核心；管理面板经 `/admin/{id}/` 同源访问。

## 0. 环境与本地来源

| 项 | 实测值 |
|---|---|
| 项目目录 | `C:\tools\ai-gateway-hub`（新建） |
| 工作区 cwd | `C:\central\committee`（非项目目录） |
| Node / npm | `v26.13.1` / `11.20.0` |
| Python | `3.13.17`（`%USERPROFILE%\scoop\apps\python313\current\python.exe`） |
| Go | `go1.27.4 windows/amd64` |
| Rust | `rustc 1.100.0`（四个上游均不需要 Rust） |
| Git | `2.56.1.windows.1` |
| 上游源码副本 | `third_party/upstream/{workbuddy-hub,qoder2api-hub,trae2api-hub,codearts2api}`（项目内自包含副本；运行时不依赖外部目录） |
| 端口基线 | 第三轮将 Gateway 默认端口改为 18787；旧外部 WorkBuddy 服务使用其独立端口，未启动/停止；自动化测试使用临时端口 |

## 1. WorkBuddy2API-Hub（`niyouqianma/workbuddy2api-hub` v2.7.8）

### 实际结构

- 源码根：`third_party/upstream/workbuddy-hub/wb-proxy/`（Python 标准库，无第三方运行时依赖；已用系统 Python 3.13.17 导入 `wb_proxy` 成功，`running_version() == 2.7.8`）。
- 运行入口：`wb_proxy.py`
  - `Handler(HttpTransport, ManagementRoutes, RequestAuth, GatewayDispatch, WebRoutes, ModelRoutes, McpRoutes, AudioEmbeddingRoutes, MediaRoutes, ResponsesRoutes, MessagesRoutes, ChatRoutes, ProviderRoutes, BaseHTTPRequestHandler)`（约 469 行）；`server_version = "wb-proxy/2.7.8"`。
  - `main()`（约 553 行）→ `_parse_cli_args()`（`wb_gateway_cli.py`）→ `_apply_cli_overrides()` → `_bootstrap_runtime()` → `_serve_forever(args)`。
  - `_serve_forever()` 默认进入 `wb_gateway_manager.Manager`（会启动/管理混合/Go 内核与私有内部监听器）；`_serve_forever_python()` 直接创建 `GatewayServer((args.host, args.port), Handler)`。
  - `GatewayServer(ThreadingHTTPServer)` 在 `wb_proxy.py` 约 755 行；`request_queue_size = 128`。
- HTTP 路由：
  - `wb_http_dispatch.py`：`GatewayDispatch.do_OPTIONS/do_GET/do_POST`，按 `self.path` 分发；`wb_http_models.py` / `wb_management_http.py` / `wb_classic_*_http.py` 提供具体路由。
  - 推理 API：`GET /v1/models`、`POST /v1/chat/completions`、`POST /v1/responses`、`POST /v1/messages`、`/v1/messages/count_tokens`、`/v1/completions`、`/v1beta/models/*`（Gemini 原生入口）、`/v1/tools/*`、媒体任务等。
  - 管理/健康：`GET /`（返回 `dashboard.html`）、`/dashboard`、`/ui`、`GET /health`、`/health/live`、`/panel/status`、`/panel/login`（`wb_management_panel.py`）、`/accounts/*`、`/settings/*`、`/codearts/*`、`/raccoon/*` 等。
- 管理前端：`dashboard.html`（单文件约 1.8 MB，内联 CSS/JS），通过 `wb_management_http._get_dashboard()` 读取 `app.DASHBOARD_HTML`（由 `wb_http_access.initialize` 用 `wb_layout.FRONTEND / "dashboard.html"` 定位）。另有 `web/` 面板资源（`wb_panel_assets.py`）。
- 登录认证：
  - 面板：`X-Panel-Token` 请求头（`wb_http_auth.py:270` `_panel_token`、`:278` `_panel_ok`；`wb_management_panel.py` 的 `/panel/login` 校验 `panel_password` 后签发 token；token 存于浏览器 `localStorage`）。源码未发现 `Set-Cookie` 使用。
  - 推理 API：`API_KEY`/`--api-key`/`WB_PROXY_KEY` 或面板 `api_keys`（`auth_required()` / `configured_keys()`，见 `wb_http_auth.py`、`wb_settings.py`）。
- 路径/前端：dashboard 内 `fetch` 主要使用根相对路径（如 `/panel/login`、`/panel/status`、`/accounts/export`、`/health`、`/v1/media/models`）；`window.open('/dashboard?tab=logs')`；使用 `history.replaceState(..., window.location.pathname + qs)`。无 `<script src>` 根路径资源（单文件内联）。
- 流式/特殊请求：支持 SSE（`wb_classic_sse.py` 等）；`wb_http_core.HttpTransport` 有请求体上限 `MAX_PAYLOAD_BYTES`（默认 16 MB，可由 `WB_MAX_PAYLOAD_BYTES` 覆盖）；`protocol_version = "HTTP/1.1"`；`disable_nagle_algorithm = True`；使用 `self.rfile`/`self.wfile`。
- OAuth：
  - WorkBuddy 自身账号登录/刷新由 `wb_accounts.py` 的 `AccountPool.start_login` 等处理（实际协议待 POC 验证；当前账号池在 `data/workbuddy` 中可复用）。
  - CodeArts 出口：`wb_codearts.oauth_start(config, port=18787)` 生成 `redirect_uri=http://127.0.0.1:<port>/oauth/callback`；`wb_http_dispatch.py` 的 `GET /oauth/callback` 调用 `wb_management_providers.get_codearts_oauth_callback`；`_public_address()` 从 `self.server.server_address` 取端口。Gateway 需要让 `server_address` 为 `('127.0.0.1', 18787)`，并在根路径 `/oauth/callback` 路由到 WorkBuddy Worker。
  - Raccoon 出口：`wb_raccoon.oauth_start(cfg, port=18787)` 生成 `redirect=http://127.0.0.1:<port>/auth/callback`；Gateway 根路径 `/auth/callback` 路由到 WorkBuddy Worker。
- 数据目录：
  - 默认由 `wb_layout.py` 解析：`DATA = APP`（源码/便携目录）；支持 `--accounts-dir`、`--usage-dir`；catalog/media/subbridge 支持环境变量 `WB_PROXY_CATALOG_DIR`、`WB_MEDIA_DIR`、`WB_SUBBRIDGE_DATA_DIR`。
  - 本项目数据目录 `data/workbuddy/` 为隔离副本（Git 忽略；运行时不读取外部反代部署目录）。
- 双内核：
  - README/CHANGELOG 明确：Python 经典内核「稳定·推荐」；Go 原生内核「性能好、仍可能少量 Bug、稳定性不如 Python」；Go 代码位于独立仓库 `niyouqianma/workbuddy2api-hub-go`，本便携包内 `bin/` 为可选原生桥/Go 网关二进制（本次未复制 bin，不改变 Python 内核）。
  - 第一版 Worker 复用 **Python 经典内核**（`wb_proxy.py` + 原 Handler），不启动 Go 原生内核/混合管理器；Go 原生内核不丢弃，源码/文档保留，后续可作为独立 Worker 适配（记录为未完成项）。

### 改造方式（最小）

- 新增 `workers/workbuddy/worker.py`（不修改上游 `.py` 业务文件，除非 POC 发现必须 patch）：
  1. 把协议 stdout 与日志 stdout 分离（`os.dup` 保存协议 fd，`fd 1 -> stderr`）。
  2. 导入 `wb_proxy`，设置 `sys.argv` 参数（`--host 127.0.0.1 --port 18787 --api-key <injected> --accounts-dir ... --usage-dir ...`），设置 `WB_PROXY_CATALOG_DIR`、`WB_MEDIA_DIR`、`WB_SUBBRIDGE_DATA_DIR` 指向 `data/workbuddy/*`。
  3. Monkeypatch `wb_proxy._probe_running_instance`（返回 False）、`wb_proxy._report_first_run`（返回 False）、`wb_proxy._serve_forever`（替换为 stdio IPC 事件循环）；调用 `wb_proxy.main()` 完成原有 `_bootstrap_runtime()`（加载账号池、设置、调度器等），然后由 IPC harness 通过 `Handler` 处理请求。
  4. 请求复用原 `Handler`：每个请求创建独立 socketpair，将 HTTP/1.1 原始请求（已去前缀）写入一端，读取另一端响应；不创建任何 TCP listener。
  5. 后台线程：`_bootstrap_runtime` 在非 managed 模式下启动 `SCHEDULER`、catalog 刷新、pricing、credits 等原有线程；POC 需验证这些线程不产生 TCP 监听且不因测试数据触发上游刷新（测试用隔离空数据；生产数据用 `data/workbuddy` 副本）。
- 待 POC 验证：`wb_proxy.main()` 在 monkeypatch 下的初始化副作用、dashboard 内 `fetch` shim 对根路径的适配、SSE 流式响应经 socketpair 的逐块转发、取消时上游请求是否能及时中止、`/v1/models` 在带 API Key 下的行为、CodeArts/Raccoon OAuth 回调经 Gateway 根路径的完整链路。

## 2. Qoder2API-Hub（`shuishuipingan/qoder2api-hub` v1.10.8）

### 实际结构

- 源码根：`third_party/upstream/qoder2api-hub/`（Python 标准库，零第三方依赖；`qoder_proxy.py` 约 77 万字节，多模块）。
- 运行入口：`qoder_proxy.py`
  - `Handler(BaseHTTPRequestHandler)`（约 11609 行）；`do_OPTIONS` / `do_GET` / `do_POST`（`_do_POST`）按 `self.path` 分发。
  - `main()`（约 15739 行）：解析参数（`--host`、`--port` 默认 8790、`--api-key`/`API_KEY`/`QD_PROXY_KEY`、`--usage-dir`、`--accounts-dir`、`--panel-password`、`--pid-file` 等）→ 端口探活（`_probe_health`/`classify_existing_instance`）→ 初始化 `POOL = qoder_accounts.AccountPool(...)`、`SCHEDULER.start()`、`CREDITS_USAGE_REFRESHER.start()` → `_ExclusiveHTTPServer((host, port), Handler)`（约 16089 行）→ `server.serve_forever()`；启动后还有模型预热线程。
  - `_ExclusiveHTTPServer(ThreadingHTTPServer)`（约 359 行）禁用端口复用；`_ACTIVE_SERVER` 用于面板关闭网关。
- HTTP 路由：
  - 推理：`GET /v1/models`、`POST /v1/chat/completions`、`/v1/chat`、`/v1/completions`、`/v1/responses`、`/v1/messages`、`/v1/messages/count_tokens`、`/v1/usage` 等。
  - 管理/探针：`GET /`（dashboard.html 约 590 KB 单文件）、`/panel/status`、`POST /panel/login`、`/panel/logout`、`/panel/password`、`/health`、`/healthz`、`/ping`、`/accounts/*`（含 `/accounts/login/start`、`/accounts/login/poll`、`/accounts/export`、`/accounts/import/pat` 等）、`/admin/*`、`/settings/*`、`/usage/*` 等。
- 管理前端：`dashboard.html`（单文件内联）；无 `<script src>`/`<link href>` 根路径资源；`fetch` 使用根相对路径（`/panel/login`、`/panel/status`、`/credits/probe`、`/accounts/export` 等）。
- 登录认证：
  - 面板：`POST /panel/login` 校验 `qoder_settings.verified_panel_password_binding`，返回 JSON `{ok, token}`；前端存 `localStorage`，后续用 `X-Panel-Token` 头；无 `Set-Cookie`。
  - 推理 API：`API_KEY` 或面板保存的 `api_key_override`；`/health` 显示 `api_key_required`。
- 路径/特殊请求：无 `self.server` 直接引用（面板关闭接口通过模块级 `_ACTIVE_SERVER` 的 `shutdown`，需在 Worker 中处理为停止 Worker 或安全返回，POC 验证）；SSE 由 Handler 直接写 `self.wfile`；支持 `Content-Length` 读取；OAuth 设备授权（见下）。
- OAuth：
  - `qoder_accounts.AccountPool.start_login()`（约 4887 行）构造 `https://…/device/selectAccounts?...` 设备授权 URL（CN `redirect_uri=qoder-work-cn://`，Intl `qoder://aicoding.aicoding-agent/login-success`，`send_redirect_uri` 按区配置）；`poll_login()` 轮询 `/api/v1/deviceToken/poll`；**不使用本地 HTTP 回调监听器**。Gateway 只需把面板 API 原样经 IPC 转发，无需额外 `/oauth/qoder/callback` 监听。
- 数据目录：
  - 默认 `ACCOUNTS_DIR = <app>/accounts`、`USAGE_DIR` 由 `qoder_logpaths.resolve_usage_dir(<app>)` 解析；`--accounts-dir`/`--usage-dir` 可覆盖；`BASEPROMPT_PATH` 位于源码目录 `baseprompt.json`。
  - 本项目 `data/qoder/accounts` 为隔离副本（含 `settings.json` 面板密码 hash 与调度器目录；无账号凭据，空池）。
- 改造方式：新增 `workers/qoder/worker.py`：
  1. 保存协议 stdout、重定向 fd1 到 stderr；
  2. 导入 `qoder_proxy`，Monkeypatch `qoder_proxy._ExclusiveHTTPServer` 为非绑定 FakeServer（`server_address=('127.0.0.1', 18787)`、`serve_forever()` 进入 stdio IPC 循环、`server_close()` 清理）；Monkeypatch 端口探活相关函数/用 `--port` 不冲突端口避免实际探测（或设置 `--port 0`）；调用 `qoder_proxy.main()` 完成原有初始化（POOL、调度器、设置、日志）；
  3. IPC 请求通过原 `Handler` + socketpair 复用原路由；不创建 TCP Listener。
- 待 POC 验证：`qoder_proxy.main()` 中 `_probe_health`/端口冲突检查在 `--port 0` 的行为；`/panel/shutdown` 等控制路由的 `_ACTIVE_SERVER` 处理；SSE/取消；模型列表需账号（当前空池）返回内容；面板登录 token 经 Gateway 前缀后的 cookie/localStorage 行为。

## 3. Trae2API-Hub（`shuishuipingan/trae2api-hub` v1.11.0）

### 实际结构

- 源码根：`third_party/upstream/trae2api-hub/`（Python 标准库；`trae_proxy.py` 约 58 万字节）。
- 运行入口：`trae_proxy.py`
  - `Handler(BaseHTTPRequestHandler)`（约 9562 行）；`do_OPTIONS`/`do_GET`/`do_POST`。
  - `main()`（约 12697 行）：参数 `--host`、`--port` 默认 8791、`--api-key`/`API_KEY`/`TRAE_PROXY_KEY`、`--usage-dir`、`--accounts-dir`、`--panel-password`；`probe_existing_gateway()` 端口探活 → 初始化 `POOL = trae_accounts.AccountPool(...)`、`SCHEDULER.start()`、`trae_stats.configure` → `ThreadingHTTPServer((host, port), Handler)`（约 12914 行）→ `serve_forever()`。
- HTTP 路由：
  - 推理：`GET /v1/models`、`POST /v1/chat/completions`、`/v1/chat`、`/v1/completions`、`/v1/responses`、`/v1/messages`、`/v1/messages/count_tokens`、`/v1/agent/chat`、`/v1/usage`、`/v1/quota` 等。
  - 管理/探针：`GET /`（dashboard.html 约 605 KB）、`/health`、`/healthz`、`/ping`、`POST /panel/login`、`/panel/status`、`/accounts/login/start`、`/accounts/login/callback`、`/accounts/login/poll`、`/accounts/login/cancel`、`/accounts/import/pat`、`/accounts/export`、`/admin/*`、`/settings/*`、`/config/export?download=1` 等。
- 管理前端：`dashboard.html` + `dashboard-v3.css`/`dashboard-v3.js`/`dashboard-charts.js`（注意：`dashboard.html` 可能内联或引用？已复制全部静态文件；需核对引用路径）。`fetch` 根相对路径（`/panel/login`、`/accounts/login/start`、`/config/export?download=1` 等）；`window.open('about:blank',...)` 弹窗 OAuth。
- 登录认证：
  - 面板：`/panel/login` → JSON token → `X-Panel-Token`；无 `Set-Cookie` 命中。
  - 推理 API：`API_KEY`/`TRAE_PROXY_KEY`/面板 `api_key_override`。
- 内置 Qoder 通道：
  - `trae_proxy.qoder_enabled()`（约 3109 行）：`QODER_DISABLE=1` 时直接返回 False；否则读取 `QODER_CN_TOKEN`/`QODER_CN_UID`/`QODER_CN_MACHINE_ID` 或显式 `QODER_DESKTOP_IMPORT=1`；`qoder/` 前缀模型由 `_handle_qoder_chat` 处理（约 11019/12465 行）。
  - 因为本项目单独接入 Qoder Worker，Trae Worker 配置 `QODER_DISABLE=1`，避免重复账号/模型/路由；不修改 Trae 源码。
- OAuth：
  - `trae_accounts.AccountPool.start_login()` 调用 `trae_oauth.OAuthManager.start()`；未显式传 `redirect_uri` 时 `trae_oauth.OAuthManager.start()`（约 540–680 行）会创建 `_CallbackServer(("127.0.0.1", 0), _CallbackHandler)`（`ThreadingHTTPServer`，随机本地端口）并启动线程；这是唯一会新增临时 TCP 监听的路径。
  - `trae_proxy.py` 已有 `POST /accounts/login/callback`（约 11572 行）用于手动完成，要求面板 token、`callback_url` 的 host 为 `127.0.0.1` 且 path 为 `/authorize`、state 匹配；`trae_oauth._validate_redirect_uri()` 允许显式 `https` 或 `http://127.0.0.1` redirect。
  - 结论：**P0 发现临时本地回调监听限制**；已于 2026-12-18 实施 patch（`patches/trae2api-hub.patch`）：`/accounts/login/start` 传显式 `redirect_uri=${GATEWAY_URL}/oauth/trae/authorize`，callback 校验接受该 Gateway 路径；Gateway 保存 state→panel token 并转发到 Worker `/accounts/login/callback`。集成测试实测 OAuth start 后进程树无临时 loopback listener（见 §8）。
- 数据目录：默认 `<app>/accounts`、`<app>/usage`；`--accounts-dir`/`--usage-dir` 覆盖；`pricing/` 在源码目录；项目复制到 `data/trae/`。
- 改造方式：新增 `workers/trae/worker.py`，同 Qoder 的 FakeServer + monkeypatch `ThreadingHTTPServer`/端口探活，调用 `main()` 完成初始化；设置 `QODER_DISABLE=1`；IPC 复用原 `Handler`。
- 待 POC 验证：OAuth 临时监听改造；`dashboard-v3.*` 静态资源经 Gateway 前缀；SSE/取消；`probe_existing_gateway` 在 `--port 0` 行为。

## 4. CodeArts2API（`HITZY2002/codearts2api` commit `4047d1f`）

### 实际结构

- 源码根：`third_party/upstream/codearts2api/`（Go 1.22 module `codearts2api`，无第三方依赖；本机 Go 1.27.4 可编译）。
- 运行入口：`cmd/server/main.go`
  - `main()` 加载配置 `Load(*cfgPath)` → `auth.LoadDir(cfg.AuthDir)` → `pool.New(...)` → `upstream.New(...)` → `scheduler.New(...)` → `server.NewHandler(server.Config{...})` → 启动 `sch.Run(ctx)`、`h.StartAvailabilityProber(ctx)` → `&http.Server{Addr: cfg.Listen, Handler: h}` → `ListenAndServe()`（约 106–121 行）。
  - 配置：`cmd/server/config.go` 的 `Config`、`Default()`、`Load()`；`api_key` 必填（或 `CA2A_API_KEY` 环境变量）；`listen` 默认 `:7866`；`auth_dir`、`state_file`、`default_model`、`oauth_callback_host`、`watch`、`benefit_auto_claim`、`credits_auto_claim` 等。
- HTTP 路由：`internal/server/handler.go`
  - `Handler` 持有 `mux *http.ServeMux`；`NewHandler(cfg)` 注册：
    - `POST /v1/chat/completions`、`GET /v1/models`、`GET /status`（均 `withAuth` Bearer API Key）
    - `GET /healthz`（无鉴权）
    - `GET /{$}`、`/admin`、`/admin/`、`/panel`、`/panel/` → `servePanel`（内嵌 `panel.html`）
    - `GET/POST /admin/api/*`（overview/history/credits/checkin/keepalive/reload/accounts enable/disable/clear-cooldown/delete/oauth start/poll/import-callback，全部 `withAuth`）
    - `GET /oauth/callback`（OAuth 回调）
  - `ServeHTTP(w,r)` 直接交给 mux；无 WebSocket 需求（待 POC 确认）；SSE 通过 `upstream.StreamCaptureWithUsage` 写入 `w` 并调用 `Flush`（`telemetryWriter` 实现 `http.Flusher`）。
- 管理前端：`internal/server/panel.html`（约 34 KB，`//go:embed` 进二进制）；JS 使用 `BASE = location.pathname.replace(/\/+$/, "")`（在 `/admin/codearts/` 下自动得到 `/admin/codearts`），`api()` 自动拼 `BASE + path`（如 `/admin/api/overview`），因此原生支持子路径，不需要响应重写；`localStorage` 存 `codearts2api_panel_api_key`，API 使用 `Authorization: Bearer <本地 api_key>`。`window.open` 打开 OAuth 链接（外部 https）。
- 登录认证：面板与 API 都使用 `config.json` 的 `api_key`（或 `CA2A_API_KEY`）作为 Bearer；无 Cookie；OAuth 回调无鉴权但靠 ticket/secret/PKCE。
- OAuth：
  - `internal/server/oauth.go`：`adminOAuthStart` 用 `h.listenPort()`（从 `cfg.Listen` 解析端口，默认 7866）和 `LoginConfig` 构造授权 URL；`adminOAuthPoll` 轮询 ticket 或等待回调；`oauthCallback` 处理 `GET /oauth/callback`（portal 首次回调 `secret+redirect` 时 307 跳转，之后 `code` 换 token 落盘）。
  - 要让回调经 Gateway 唯一端口，配置 `listen` 为 `127.0.0.1:18787`（Worker 不真正绑定），Gateway 根路径 `/oauth/callback` 转发给 CodeArts Worker。`cmd/server/config.go` 支持 `oauth_callback_host`，但默认 `BuildAuthorizeURL` 使用 listen 端口；POC 验证 `listen=127.0.0.1:18787` 时授权链接与交换请求的 `redirect_uri` 端口一致（`ExchangeCode` 使用 `sess.Port`）。
  - 另有 `cmd/login` 独立登录 CLI（`login.exe`）启动临时本地 HTTP 回调服务；Gateway 第一版使用 WebUI 的 OAuth 流程（不启动 `cmd/login`），独立 CLI 不纳入常驻运行。
- 数据目录：`config.json`、`auths/`、`data/state.json`（及 `.chats.json`/`.history.jsonl`）；`bin/` 为编译产物；项目复制到 `data/codearts/`，`config.json` 本机重新生成（不复制原 secret；使用 Gateway secret store 注入 `CA2A_API_KEY`，`config.json` 可不含 key 或写占位）。
- 改造方式（最小 Patch）：
  1. 新增 `internal/ipc/`（Go 帧协议 + stdio 请求循环）与 `internal/server/stdio.go`（`ServeStdio(ctx, h, in, out)`；自定义 `ResponseWriter` 实现 `WriteHeader/Write/Flush` 并立即发送帧；request body 用 `io.Pipe` 接 `request.data`/`request.end`；`cancel` 取消 context/关闭 pipe）；
  2. `cmd/server/main.go` 增加 `--stdio-worker` flag（或 env `CA2A_STDIO_WORKER=1`）：构建完 `h`、启动 scheduler/prober 后，不创建 `http.Server`/不 `ListenAndServe`，改为运行 `server.ServeStdio(...)`；退出时 `FlushConversationState`；
  3. 编译命令：`go build -buildvcs=false -o data/codearts/bin/codearts2api.exe ./cmd/server`（在副本目录执行）；保留原 `cmd/server` HTTP 模式不受影响（上游兼容）。
- 待 POC 验证：`http.ResponseWriter` 流式 Flush 经 stdio 逐帧转发；取消；`--stdio-worker` 下 scheduler 不产生 TCP listener；`/v1/models` 在无账号时的静态兜底；面板在 `/admin/codearts/` 下的 `BASE` 计算与 OAuth 回调路径。

## 5. 跨项目差异与统一策略

| 项目 | 语言/框架 | 原监听默认 | 复用 Handler 方式 | 认证方式 | 根路径前端适配 | OAuth 本地监听 |
|---|---|---|---|---|---|---|
| WorkBuddy | Python stdlib `BaseHTTPRequestHandler`/`ThreadingHTTPServer` | 18787 | Fake server + socketpair 原 Handler；monkeypatch `_serve_forever` | 面板 `X-Panel-Token`；API Bearer | 注入 fetch/window.open shim | CodeArts/Raccoon 回调由 Gateway 根路径 `/oauth/callback`、`/auth/callback` 转发（无 Worker listener） |
| Qoder | Python stdlib 同上 | 8790 | FakeServer + monkeypatch `_ExclusiveHTTPServer` + 原 Handler | 面板 `X-Panel-Token`；API Bearer | 注入 fetch shim | 设备码轮询，无 listener |
| Trae | Python stdlib 同上 | 8791 | FakeServer + monkeypatch `ThreadingHTTPServer` + 原 Handler | 面板 `X-Panel-Token`；API Bearer | 注入 fetch shim；`QODER_DISABLE=1` | 原逻辑会启动临时 loopback callback listener；计划改 Gateway `/oauth/trae/authorize` 路由（待实现） |
| CodeArts | Go `net/http` | 7866 | 直接调用 `Handler.ServeHTTP` + 自定义流式 ResponseWriter | 面板/API 同一 Bearer（config api_key） | panel 自身用 `location.pathname` 作 BASE | `/oauth/callback` 由 Gateway 根路径转发（`listen=127.0.0.1:18787`） |

## 6. 统一 Gateway 关键约束

- 唯一 TCP Listener：`server.mjs` 仅监听配置的 `gateway.host:gateway.port`（默认 `127.0.0.1:18787`）；Worker 不调用任何 `bind`/`listen`/HTTP Server。
- IPC 协议见 `docs/RPC_PROTOCOL.md`；Node 与 Python/Go 测试 Worker 均需通过 P1 自动化测试后才能接真实内核。
- 管理路由：Gateway 去掉 `/admin/<id>` 前缀后交给 Worker；响应 HTML 注入前缀 shim；`Set-Cookie` 仅对对应项目重写 `Path` 并去掉 `Domain`（按项目验证）。
- 统一 API：`/v1/models` 聚合；`/v1/chat/completions`、`/v1/responses`、`/v1/messages` 按命名空间路由；不支持协议明确返回错误；Gateway Key 与 Worker Key 分离；流式直通不缓存。

## 7. 待 POC / 未验证清单

- [ ] P1：Node↔Python/Go 二进制帧协议、并发、分块大请求、SSE、取消、异常退出、背压。
- [ ] WorkBuddy：`main()` monkeypatch 初始化、dashboard 前缀 shim、SSE/取消、`/v1/models` 带 Key、CodeArts/Raccoon OAuth 根回调。
- [ ] Qoder：FakeServer 启动、面板登录、`/v1/models`（空账号池行为）、SSE/取消、`/panel/shutdown`。
- [ ] Trae：FakeServer 启动、面板登录、`dashboard-v3.*` 静态资源、SSE/取消、OAuth 临时监听改造。
- [ ] CodeArts：`--stdio-worker` 改造、流式 ResponseWriter/Flush、取消、OAuth 回调、`/v1/models`。
- [ ] 唯一端口自动化测试（进程级检查无额外 LISTEN）。
- [ ] 真实上游推理 SSE（需要可用账号；当前 Qoder/Trae/CodeArts 账号池为空，WorkBuddy 使用隔离副本且不触碰原 18787 数据；若无法在不触发上游 token 刷新的前提下实测，将在测试报告如实标为未验证）。

## 8. P3/P4/P5 验证结果（2026-12-18 追加）

- **Worker 启动与唯一端口**：WorkBuddy/Qoder/Trae 通过 `workers/*/worker.py` 在运行时替换 HTTP Server 类/启动函数后调用上游 `main()`，复用原 `Handler`；CodeArts 通过 patch 的 `--stdio-worker` 直接调用 `Handler.ServeHTTP`。集成测试枚举 Gateway 进程树全部后代 PID 的 `Get-NetTCPConnection -State Listen`，只有 Gateway 自己的临时测试端口，Worker 无监听。
- **WorkBuddy**：空隔离数据目录启动成功（约 1.1 秒 ready），`/health` 200、`/v1/models` 200（22 KB 内置目录）、`/` 200（1.89 MB）；经 `/admin/workbuddy/` 注入前缀 shim，`panel/login`（隔离空数据默认 `admin`）→ token，`panel/status` authenticated=true。未用含真实账号的 `data/workbuddy` 快照启动测试（避免触碰旧外部 WorkBuddy 服务与上游 token）。
- **Qoder**：启动成功（约 3.9 秒 ready），`/health` 200、`/ping` pong、`/v1/models` 200（20 KB）、`/` 200（542 KB）；经 `/admin/qoder/` 注入 shim，隔离测试密码登录成功，`panel/status` authenticated=true；大面板流取消后 `ping` 仍 200。
- **Trae**：启动成功（约 1.2 秒 ready），`/health` 200、`/ping` pong、`/v1/models` 200（空账号池 0 模型、`qoder_count=0` 验证 `QODER_DISABLE=1` 生效）、`/` 200（557 KB）、`/dashboard-v3.css` 与 `/dashboard-v3.js` 200；经 `/admin/trae/` 注入 shim，默认 `admin` 登录成功。Patch `trae_proxy.py` 两处（见 `patches/trae2api-hub.patch`）：登录 start 传显式 Gateway `redirect_uri`，callback 校验接受该路径；实测 OAuth start 后进程树仍只有 Gateway 一个监听，无临时 loopback listener；Gateway 记录 state→panel token。
- **CodeArts**：`cmd/server/main.go` 增加 `--stdio-worker` 并新增 `internal/server/stdio.go`（见 `patches/codearts2api.patch`）；Go 1.27.4 编译成功。`/healthz` 200、带本地 Key `/v1/models` 200、`/` 200；经 `/admin/codearts/` 返回原 panel.html（其自身用 `location.pathname` 计算 BASE，无需 shim），`/admin/api/overview` 与 `/v1/models` 带 Key 200；停止/启动后模型路由恢复且单监听不变。`/v1/messages` 对 CodeArts 模型返回 400 `protocol_not_supported`；chat 到达 Worker 因无账号返回 503。
- **统一 API**：`/v1/models` 聚合 WorkBuddy/Qoder/CodeArts 模型（Trae 空池 0 模型）；命名空间保留 raw ID（含斜杠）；能力未知为 unknown；模型禁用/启用与 stale 标记经测试验证。
- **未验证**：真实账号 chat 成功、真实上游 SSE/取消（账号池为空；测试 Worker 覆盖协议/SSE/取消/崩溃）；账号增删/签到/配置保存等管理操作；WorkBuddy Go 原生内核；根 `/oauth/callback` 并发冲突。

---

# 第二轮 P0：基线、认证审计与改造范围（2026-12-18）

## 1. 基线检查

| 项 | 实测 |
|---|---|
| Git 分支 | `main` |
| 基线提交 | `01e60a6` `初始提交：AI Gateway Hub 单端口网关与四内核 stdio Worker` |
| 工作区状态 | 干净（修改前 `git status --short` 无输出） |
| 保护分支 | 创建本地备份分支 `backup/pre-round2-20261218` 指向基线提交（未推送） |
| 测试基线 | `npm test`：43 tests / 43 pass / 0 fail / 0 skipped |
| `config/gateway.json` | 已检查结构（host/port/workers/secretRefs/storage）；未修改真实文件 |
| `data/secrets.json` | 只读检查结构与引用；未打印值、未修改；未创建真实 `data/providers.json` / `data/provider-secrets.json` |
| 真实账号数据 | `data/workbuddy/` 快照、`data/qoder/`、`data/trae/`、`data/codearts/` 未修改；测试均用临时目录或空数据目录 |
| 其他项目 | 未修改外部反代部署目录；本项目运行时自包含，无外部依赖 |

## 2. 认证位置审计（改造前）

| 项目 | 原有认证位置 | 改造前问题 | 改造方式 |
|---|---|---|---|
| Gateway 首页/API | `src/security/admin-auth.mjs`、`src/server/router.mjs` 的 `requireAdmin` | 只保护 `/api/gateway/*`；`/admin/*` 无统一 Session；无 CSRF | 新增 `admin-middleware.mjs` 全局中间件；Session 绑定 CSRF；登录/跳转/401/注销统一；`/admin`、`/providers`、别名 API 全部保护 |
| WorkBuddy | `wb_http_auth.py` `RequestAuth._panel_ok`（`X-Panel-Token` → `PANEL.valid`）、`_key_ok`、`wb_management_panel.py` `/panel/login` | 浏览器需第二次输入面板密码；`/admin/workbuddy/` 直接暴露原面板认证 | Gateway 剥离客户端 `X-AIGW-*`/`X-Panel-Token`/`Authorization`，签名内部 HMAC；`workers/workbuddy/worker.py` monkeypatch `_panel_ok`/`_key_ok` 对可信请求返回 True；原 Handler 保留；前端 shim 隐藏登录闸门 |
| Qoder | `qoder_proxy.py` `Handler._panel_ok`（`X-Panel-Token` + 密码绑定）、`_key_ok`、`/panel/login` | 浏览器需第二次输入 Qoder 面板密码；`_is_panel_route` 直接 401 | 同上：`workers/qoder/worker.py` monkeypatch `_panel_ok`/`_panel_token`；内部 HMAC 由 `http_worker.py` 校验 |
| Trae | `trae_proxy.py` `Handler._panel_ok`（`X-Panel-Token`）、`_key_ok`、`/panel/login`；OAuth `POOL` 以 `_panel_token()` 作为 owner | 浏览器需第二次登录；OAuth owner 依赖面板 token | 同上：`workers/trae/worker.py` monkeypatch `_panel_ok`/`_panel_token`（可信时返回兼容 owner）；OAuth start/callback 经 Gateway 内部 HMAC 与 state 映射，仍无临时 TCP 监听 |
| CodeArts | `internal/server/handler.go` `withAuth` 校验 `Authorization: Bearer api_key`；`panel.html` 用 `localStorage` 保存 API Key 并显示登录表单 | 浏览器必须输入 CodeArts API Key；Key 可能进入 LocalStorage/前端请求；管理 API 401 | 新增 `patches/codearts2api-sso.patch`：Go `verifyInternalAdmin` 校验 Gateway HMAC，`withAuth` 通过则跳过原 Key 检查；原 Key 检查保留给 native/推理；Gateway 剥离客户端 Authorization，不注入 Worker Key；前端 shim 隐藏 `#loginView`/`#btnLogout`，无 Key 泄露；重新构建 `data/codearts/bin/codearts2api.exe` |
| 四个面板前端 | WorkBuddy/Qoder/Trae `#panelGate`、`panelLogout()`；CodeArts `#loginView`、`#btnLogout` | 二次登录表单/独立注销按钮仍显示 | `admin-rewrite.mjs` 注入 CSS/JS shim：`window.__AIGW_SSO__=true`、`window.__AIGW_CSRF__`、隐藏重复登录入口、自动加 CSRF Header、返回首页链接；不依赖前端变量做安全认证 |

## 3. 改造后新增/修改核心文件

- 新增：`src/security/admin-middleware.mjs`、`src/security/internal-auth.mjs`、`src/security/provider-secrets.mjs`、`src/server/provider-router.mjs`、`src/providers/**`、`public/login.html`、`scripts/migrate-secrets.mjs`、`docs/{SSO_ACCEPTANCE,PROVIDER_MATRIX,RUNTIME_MATRIX,INCOMPLETE}.md`。
- 修改：`src/security/admin-auth.mjs`、`secret-store.mjs`、`src/server/{router,admin-router,admin-rewrite,api-router,config,gateway}.mjs`、`src/workers/base-worker.mjs`、`src/workers/codearts/adapter.mjs`、`src/routing/{model-registry,model-router}.mjs`、`workers/_lib/http_worker.py`、`workers/{workbuddy,qoder,trae}/worker.py`、`third_party/upstream/codearts2api/internal/server/handler.go`、`public/{index.html,js/app.js,css/app.css}`、`scripts/{init-local,stop-gateway}.mjs`、`config/gateway.example.json`、`package.json`、测试文件。
- 未改动真实账号/密钥值；`data/secrets.json` 保持原样；`data/codearts/bin/codearts2api.exe` 为按新 patch 重建的构建产物（忽略在 Git 外）。


## 第三轮：审计与架构优化记录（2026-12-18）

### 修改前审计结论（基线 58 tests / 58 pass）

- 可复用：单端口 Gateway + 统一 SSO/CSRF/内部 HMAC；BaseWorker stdio IPC 与进程身份校验；ProviderManager / 加密密钥库 / 云与本地适配器；ModelRegistry 显式映射与 stale 标记；原生前端页面与 CSRF 封装；现有 58 项测试。
- 不满足第三轮要求：
  1. `gateway.autoStartWorkers` 默认 true，`Gateway.start()` 无条件启动全部 enabled Worker 并全量刷新 Provider；缺少独立 `autoStart` 与 `desiredState/runtimeState/healthy/modelsAvailable`。
  2. 官方 API Provider 缺少逻辑启停/启用停用 API 与路由门控；配置存在被当作运行状态。
  3. Local Runtime 仅支持连接已有服务，无可选进程托管、PID/日志/退出原因/身份安全停止/端口冲突处理。
  4. `/v1/models` 仍返回 stale 模型；模型目录缺少可用状态筛选、显示别名与来源状态联动。
  5. 无 `/kernels/{id}/`、`/providers/{instance-id}/`、`/runtimes/{id}/` 详情路由；主导航与总览运行数量不符合第三轮要求。
  6. 默认端口为旧端口（已统一迁至 18787），启动缺少明确端口冲突诊断；配置/脚本/前端/文档/测试未统一。
  7. Worker autoStart 无持久化；删除/禁用实例与目录清理、日志字段统一不足。

### 实施内容

- **P0 生命周期**：`config.mjs` 默认 `port=18787`、`autoStartWorkers=false`、Worker `autoStart` fallback；`WorkerManager` 新增 `data/worker-state.json` 原子持久化、`startAuto/setAutoStart/summary`；`BaseWorker` 新增 `autoStart/desiredState/runtimeState/healthy/modelsAvailable`、有限退避 `restartPolicy`；`Gateway.start()` 改为 `_startAutoSources()`（只启动 autoStart 来源、allSettled 隔离、不全局探测）；`ProviderManager` 新增 `enabled/autoStart/desiredState/runtimeState/healthy/modelsAvailable`、`start/stop/setEnabled/setAutoStart/startAuto/markInactiveUnavailable`、单实例刷新门控、活动来源 refreshAll/ensureFresh、`data/providers.json` 原子持久化。
- **P1 统一管理 API**：`src/server/router.mjs` 新增 Worker 详情/auto-start/refresh-models、模型 alias/status/available 过滤；`provider-router.mjs` 新增 Provider start/stop/enable/disable/auto-start/logs、Runtime host/start|stop/logs、disconnect `stopHosted`、错误码映射；`admin-middleware.mjs` 保护 `/kernels/*`、`/runtimes/*` 与详情导航。
- **P2 管理界面**：`public/index.html` / `public/js/app.js` / CSS 改造：8 项主导航（总览/内核管理/官方 API/本地模型/模型目录/API 接入/日志与诊断/系统设置）、三类独立卡片与详情路由、autoStart/独立启停/托管进程/模型可用状态筛选/别名/最近错误；保留原面板与旧 `/providers/{preset}` 快速新增入口。
- **P3 模型目录**：`ModelRegistry` 原子替换/原子写缓存、`available/alias`、禁用/停止/断开/失败标记 stale/不可用；`model-router` 补齐 `provider_stopped`/`provider_disabled`/`model_stale` 门控；`/v1/models` 只返回活动且可用模型；`api-router` 来源活动校验与日志字段。
- **P4 Runtime 进程托管**：新增 `src/providers/local/runtime-process.mjs`（loopback port precheck、spawn 无 shell、envRefs 密钥引用、PID+身份捕获、日志/退出码/原因、身份校验停止、外部进程拒绝、shutdown 自有进程）；`provider-config.mjs` 增加 `autoStart` 与 `hosting` 校验（敏感 env 明文拒绝、cloud hosting 拒绝）；`ProviderManager` 接入。
- **P5 端口迁移**：`config/gateway.example.json`、本机 `config/gateway.json`（仅端口/autostart，未改密钥引用）、`scripts/init-local.mjs`、`public/`、`server.mjs`、`workers` 虚拟地址、CodeArts stdio Host、测试 fixture、README/docs 统一为 18787；`Gateway.start()` 预检查+listen 错误转换 `PORT_IN_USE`，不换端口/不杀占用进程；`--port 0` 保留。
- **P6 测试/文档**：新增 `tests/api/lifecycle.test.mjs`（7 项）与 `tests/fixtures/local_runtime_fixture.mjs`；更新 security/gateway/integration 测试；更新 README 与 docs 全部相关文档；`npm test` 结果为 **65 tests / 65 pass / 0 fail / 0 skipped**（串行，最近约 44–56 秒（随机器负载波动））。

### 第三轮新增/修改文件

- 新增：`src/providers/local/runtime-process.mjs`、`tests/api/lifecycle.test.mjs`、`tests/fixtures/local_runtime_fixture.mjs`。
- 修改：`src/server/{config,gateway,router,provider-router,api-router}.mjs`、`server.mjs`、`src/workers/{base-worker,worker-manager}.mjs`、`src/providers/{provider-config,provider-manager}.mjs`、`src/routing/{model-registry,model-router}.mjs`、`src/security/admin-middleware.mjs`、`public/{index.html,js/app.js,css/app.css}`、`config/gateway.example.json`、`scripts/init-local.mjs`、`workers/_lib/http_worker.py`、`workers/{workbuddy,qoder,trae}/worker.py`、`third_party/upstream/codearts2api/internal/server/stdio.go`、`patches/codearts2api.patch`、`package.json`、相关测试与文档。
- 未修改旧外部 WorkBuddy 服务；未推送 GitHub、未创建 Release、未本地提交（该节记录时点）。后续按用户要求导入真实 WorkBuddy 数据到本地 `data/workbuddy`（Git 忽略）并完成窗口启停验证，随后脱敏提交推送。

## 9. 第四轮：可靠性、事务、认证限速、生命周期与管理面板重构（2026-12-18）

### 9.1 修复与实现

- **默认密码与认证**：`scripts/init-local.mjs` 首次初始化 `adminPassword='admin'`（Gateway API Key / Worker Key 随机）；本机真实 `data/secrets.json` 先备份合法 JSON，再以临时文件校验+原子替换仅修改 `adminPassword`（其他字段不变，不打印密钥）。`AdminAuth.loginWithRateLimit` 按来源渐进延迟（免费失败后 250ms 起指数退避，上限 30s，5 分钟窗口自动解除，不永久锁死；429 `login_rate_limited` + `Retry-After`）；日志仅记录来源/失败次数/等待时间，不含密码/Cookie/Session/CSRF。
- **严格配置校验**：`config.mjs`/`provider-config.mjs` 拒绝字符串布尔/隐式转换、非有限数/越界（port/limits/timeoutMs/streamIdleTimeoutMs/hosting 超时/restartPolicy/worker autoStart 等）；loopback host 限制保持。新增根级 `providerRetry` 严格配置。
- **Provider 退避/熔断**：`src/providers/retry-policy.mjs` + `ProviderManager` 每实例 `lastRefreshAttempt`/`consecutiveFailures`/`circuitState`/`nextRetryAt`/预算；`ensureFresh` 按实例冷却/熔断/预算过滤，不再将 `failed` 纳入自动刷新；失败保留模型缓存标 stale/不可用，单实例隔离；手动 test/refresh 绕过自动冷却，同实例并发共用 Promise；`/v1/models`/推理在冷却/熔断期不发上游探测。
- **HTTP Client**：`fetchJson` 使用 `Response.body.getReader()` 分块累计并强制 `maxResponseBytes`（含非 2xx 错误体），超限立即取消流；超时覆盖连接/响应头/正文读取；`openUpstreamStream` 区分首包超时与 `streamIdleTimeoutMs`，长 SSE 不因总时长被切断，客户端取消标 `client_cancelled`，错误脱敏。
- **事务持久化**：`atomic-file.mjs` 临时文件→回读校验→备份→原子替换；`ProviderSecrets.set/delete` 不再先改缓存/内存，失败保持原值，新增 snapshot/restore；`ProviderManager` create/update/remove/setEnabled/setAutoStart 使用配置/密钥快照回滚，失败报告原始错误，回滚失败 `PROVIDER_TRANSACTION_PARTIAL_FAILURE`；Provider 配置顶层损坏保留原文件并禁止写入，单条无效记录保留并报告 `configDiagnostics`；Worker State 写入先持久化后改内存，失败 `WORKER_STATE_PERSIST_FAILED` 回滚，损坏文件保留并禁止覆盖。
- **操作结果统一与路由状态**：Worker/Provider/Runtime 操作返回 `{ok,action,status,entity,error}`；Worker start/restart 以 `process=running && ipc=ready` 判成功，stop 以 `process=stopped` 判成功；Provider/Runtime connect/test/refresh 失败返回 502/504/409 等而非 200；catch 也返回统一结构 + entity 状态。
- **生命周期**：`Gateway.stop()` 幂等，顺序为置 `shuttingDown` → 新请求 503 → `httpServer.close()`/`closeIdleConnections()` → 有期限排空活动请求/SSE → 超时 `closeAllConnections()` 记录 `abortedRequests/abortedConnections` → 停止 Worker/Provider/自有 Runtime → 清理；`gateway.shutdownDrainTimeoutMs` 可配置。`HostedRuntimeProcess` spawn 立即注册 error/exit，身份捕获失败直接句柄清理并等待真实退出，拒绝退出保留 `cleanupPending` + PID 并禁重启；Worker 身份失败清理直接子进程，停止拒绝保留 PID/identity 并返回失败；外部 Runtime 永不停止。
- **OAuth 兼容**：显式 `/oauth/workbuddy/callback`、`/oauth/codearts/callback`、`/auth/callback`；通用 Start 响应捕获 state/ticket_id/session_id → Worker 映射（不依赖运行中 Worker，一次性/过期/重复明确；旧根回调按稳定配置默认）。Trae 保留 state→panel token 并区分过期/重复。
- **管理面板重构**：`public/index.html`/`css/app.css`/`js/app.js`/`login.html` 重写为左侧分组导航（236px/可折叠/移动端抽屉）+ 顶部工具栏/面包屑 + KPI/来源卡片/详情页 + Operation Center + 统一 design tokens（浅蓝默认/深色/暖色纸感经典、主题持久化）；中文状态标签/状态点；Cloud 逻辑生命周期与 Runtime 断开/停止托管区别说明；删除/停止自有进程确认；轮询不重绘模型表、不覆盖编辑器表单、保存失败保留输入；轮询失败保留最后成功数据并显示 stale 提示与重试；浏览器前进/后退/详情刷新恢复；响应式与无障碍标签/焦点样式。无新运行时依赖。
- **测试与文档**：新增 8 个测试文件（HTTP Client/Provider Retry/Transactions/Process Lifecycle/Auth/Config Validation/OAuth State/Chrome E2E）共 29 项；`npm test` 94/94 通过（含 Chrome headless E2E），`npm run test:e2e` 1/1；README、ARCHITECTURE、ROUTING、PROVIDER_MATRIX、RUNTIME_MATRIX、SSO_ACCEPTANCE、TEST_PLAN、TEST_REPORT、INTEGRATION_STATUS、INCOMPLETE、TROUBLESHOOTING 同步。

### 9.2 未验证与边界

- 真实云 API Key、真实 Ollama/LM Studio/vLLM/llama.cpp、真实账号推理/OAuth 完整回调仍不可用/未测，均保持未完成口径；浏览器 E2E 使用 Mock 云/Runtime fixture 与测试 Worker。
- 第四轮开始前工作区干净、HEAD `a3c984a` 与 `origin/main` 一致；按本轮要求未执行 git push、未创建远程提交/Release，改动保留本地工作区。


## 10. 第五轮（2026-12-18）

### 10.1 修复与实现
- **运行一致性**：`provider-manager.mjs` 的 `setEnabled(false)`/`remove()` 改为先停 Gateway 自有进程再持久化，失败补偿；补偿失败 `RUNTIME_TRANSACTION_PARTIAL_FAILURE` 保留 PID/cleanupPending；外部 Runtime 不受影响。
- **运行中托管配置保护**：`update()` 检测自有进程存活时拒绝 `baseUrl`/`hosting.command/args/cwd/env/envRefs`/`enabled` 变更（`RUNTIME_STOP_REQUIRED` 409），`_lifecycleBusy` 阻止并发冲突。
- **异步竞态**：模型搜索防抖+请求序号+AbortController；详情轮询编辑时局部更新不重建 DOM；`refreshStatus` 返回明确结果；`performOperation` 检查响应 `ok` 字段并区分六种结果状态。
- **交互**：统一 Modal Controller（焦点陷阱/inert/焦点恢复/栈）、危险操作确认弹窗、详情分区与局部刷新、Operation Center 状态语义、移动端抽屉键盘与焦点、表单必填/字段定位/未保存确认/preset 切换保留输入。
- **迁移**：`scripts/migrate-admin-password.mjs` 显式迁移脚本；`init-local` 不重置已有密码。
- **路由修复**：`/models`、`/api`、`/logs`、`/settings` SPA 路由直接加载纳入 SSO 保护并返回 index.html。

### 10.2 测试与时间线
- `npm test`：**104 tests / 104 pass / 0 fail / 0 skipped**；`npm run test:e2e`：**2 tests / 2 pass / 0 fail / 0 skipped**（真实 Chrome headless）。
- Git 时间线：第四轮三个提交 `6832b21`/`61f7266`/`bcc045d` 已推送到 `origin/main`；第五轮改动按本轮要求未提交/未 push。
- 真实环境边界同第 9.2 节：云 API/Runtime/账号推理未用真实环境验证；第五轮失败路径均为 Mock/故障注入验证。
