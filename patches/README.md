# 上游 Patch 说明

所有上游源码副本已内置并隔离在 `third_party/upstream/`；本项目运行时自包含，不依赖外部部署目录。

| 文件 | 上游 | 修改 | 说明 |
|---|---|---|---|
| `codearts2api.patch` | HITZY2002/codearts2api `4047d1f` | `cmd/server/main.go` 新增 `--stdio-worker`；新增 `internal/server/stdio.go` | 复用原 `server.Handler`，用自定义 `http.ResponseWriter`/流式 body 经 stdio 帧处理请求；不创建 `http.Server`；原 HTTP 模式保留 |
| `codearts2api-sso.patch` | HITZY2002/codearts2api `4047d1f` | `internal/server/handler.go` 的 `withAuth` | gateway-managed 模式下校验 Gateway 签名的短期 HMAC 内部凭据（`X-AIGW-Internal-Auth`，绑定 workerId/method/path/query/时间/nonce）；无 `AIGW_MANAGED=1` 或校验失败时仍走原 `api_key` Bearer 认证；原面板/管理 Handler 保留 |
| `trae2api-hub.patch` | shuishuipingan/trae2api-hub `c53f13c` | `trae_proxy.py` 两处 | `/accounts/login/start` 传显式 `redirect_uri=os.environ["AIGW_TRAE_OAUTH_REDIRECT"]`（若设置）；`/accounts/login/callback` 接受该 Gateway 路径。用于消除 Trae OAuth 临时本地 TCP 监听；未设置环境变量时保持原行为 |

WorkBuddy、Qoder、Trae 的上游源码仅 Trae 有上述两处 OAuth 回调 patch；托管模式认证通过 `workers/*/worker.py` 在运行时 monkeypatch 原 Handler 的 `_panel_ok`/`_key_ok`/`_panel_token` 完成（不修改上游 .py）。CodeArts 的 SSO 修改见 `codearts2api-sso.patch`。所有上游 LICENSE 保留在各副本目录。
