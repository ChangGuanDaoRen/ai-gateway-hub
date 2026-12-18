# 上游 Patch 说明

所有上游源码副本位于 `third_party/upstream/`；未修改 `C:\tools\relay-hub` 原目录。

| 文件 | 上游 | 修改 | 说明 |
|---|---|---|---|
| `codearts2api.patch` | HITZY2002/codearts2api `4047d1f` | `cmd/server/main.go` 新增 `--stdio-worker`；新增 `internal/server/stdio.go` | 复用原 `server.Handler`，用自定义 `http.ResponseWriter`/流式 body 经 stdio 帧处理请求；不创建 `http.Server`；原 HTTP 模式保留 |
| `trae2api-hub.patch` | shuishuipingan/trae2api-hub `c53f13c` | `trae_proxy.py` 两处 | `/accounts/login/start` 传显式 `redirect_uri=os.environ["AIGW_TRAE_OAUTH_REDIRECT"]`（若设置）；`/accounts/login/callback` 接受该 Gateway 路径。用于消除 Trae OAuth 临时本地 TCP 监听；未设置环境变量时保持原行为 |

WorkBuddy 与 Qoder 的上游源码未修改；改造通过 `workers/*/worker.py` 在运行时 monkeypatch 服务器类/启动函数、复用原 Handler 完成。所有上游 LICENSE 保留在各副本目录。
