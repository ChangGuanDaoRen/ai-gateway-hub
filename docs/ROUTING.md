# 路由与认证说明

## 1. 对外路由

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| GET | `/`、`/css/app.css`、`/js/app.js` | 无 | 统一首页静态文件（页面本身不含敏感数据） |
| GET | `/healthz` | 无 | Gateway 健康检查（不含 Worker 秘密） |
| POST | `/api/gateway/login` | 管理员密码 | 返回 HttpOnly `aigw_admin_session` cookie |
| POST | `/api/gateway/logout` | cookie | 清除会话 |
| GET | `/api/gateway/session` | cookie | 返回是否已登录 |
| GET | `/api/gateway/status` | 管理员会话 | Gateway/Worker/模型/事件状态 |
| GET | `/api/gateway/workers` | 管理员会话 | Worker 状态列表 |
| POST | `/api/gateway/workers/{id}/{start,stop,restart}` | 管理员会话 | Worker 生命周期 |
| GET | `/api/gateway/workers/{id}/logs?lines=N` | 管理员会话 | 脱敏环形日志 |
| GET | `/api/gateway/models?provider=&q=&enabled=1` | 管理员会话 | 模型目录（含 stale） |
| POST | `/api/gateway/models/refresh` | 管理员会话 | 立即同步运行中 Worker 模型 |
| POST | `/api/gateway/models/toggle` | 管理员会话 | `{publicModelId, enabled}` 启/禁模型 |
| POST | `/api/gateway/shutdown` | 管理员会话 | 优雅停止 Gateway 与全部 Worker |
| GET | `/admin/{id}/`、`/admin/{id}/*` | 原面板自身认证 | 转发到对应 Worker（去前缀） |
| GET | `/oauth/callback`、`/oauth/workbuddy/callback`、`/auth/callback` | OAuth 自身校验 | WorkBuddy 回调 |
| GET | `/oauth/codearts/callback` | OAuth 自身校验 | CodeArts 回调 |
| GET | `/oauth/trae/authorize` | OAuth state + Gateway 映射 | Trae 回调转发到 Worker `/accounts/login/callback` |
| GET | `/v1/models` | Gateway API Key | 聚合模型列表（仅启用模型） |
| POST | `/v1/chat/completions` | Gateway API Key | 路由到支持 `chat.completions` 的 Worker |
| POST | `/v1/responses` | Gateway API Key | 路由到支持 `responses` 的 Worker |
| POST | `/v1/messages` | Gateway API Key | 路由到支持 `messages` 的 Worker |

其他 `/v1/*` 返回 404 JSON；错误方法返回 405；不支持协议返回 400 `protocol_not_supported`。

## 2. 认证隔离

- **Gateway API Key**：`security.apiKeyRef` 解析（`env:` / `local:` / `file:`），客户端用 `Authorization: Bearer <key>` 或 `x-api-key`。只用于 `/v1/*`。
- **Gateway 管理员密码**：`security.adminAuthRef` 解析；登录后签发随机 session cookie（HttpOnly/SameSite=Strict/Path=/，内存保存）。只用于 `/api/gateway/*`（登录/会话接口除外）。
- **上游面板认证**：原样由 Worker 处理（Qoder/Trae/WorkBuddy 的 `X-Panel-Token`；CodeArts 的 Bearer `api_key`）。Gateway 管理员 cookie 不转发给 Worker。
- **Worker API Key**：每个 Worker 的 `secretRefs` 映射到子进程环境变量（`API_KEY` / `CA2A_API_KEY`）；Gateway 仅在转发 `/v1/*` 时注入，不在前端/日志中暴露；CodeArts 面板登录需要该 Key，位置为 `data/secrets.json` 的 `workerKeys.codearts`。

## 3. 安全校验

- 仅允许 `127.0.0.1` / `::1` / `localhost` 绑定；默认 `127.0.0.1:8788`。
- 校验 `Host` 头必须为 loopback，否则 421 `invalid_host`。
- 拒绝路径中的 `.`/`..` 段、反斜杠、NUL、非法百分号编码（400）。
- 管理 POST 若带 `Origin`，必须是 loopback origin，否则 403。
- Worker 启动使用结构化 argv、`shell:false`、环境变量白名单 + 显式 secret refs；不执行客户端提供的命令/URL。
- 停止 Worker 前校验 PID + 可执行文件路径 + 创建时间；身份不符拒绝结束进程。
- 日志/事件脱敏 Authorization、Cookie、Token、API Key、密码等字段/模式；不记录完整请求头或凭据。
- 响应头过滤 hop-by-hop；管理面板 `Set-Cookie` 去掉 Domain 并限定 Path；`Location` 指向本机其他端口时改写回 Gateway。
