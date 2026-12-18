# 架构（AI Gateway Hub）

## 1. 总览

```text
浏览器 / Agent 客户端
        |
        | 唯一 TCP HTTP 入口：http://127.0.0.1:8788
        v
Node.js 26 Gateway（server.mjs / src/server/*）
  ├── /                    统一首页（原生 HTML/CSS/JS）
  ├── /api/gateway/*       管理员 API（独立密码 + HttpOnly session cookie）
  ├── /admin/{id}/*        转发到对应 Worker，保留原管理面板
  ├── /oauth/*             OAuth 回调映射到 Worker
  ├── /v1/models           聚合模型目录
  └── /v1/{chat/completions,responses,messages}
        |
        | stdio 二进制帧 IPC（无 TCP 监听）
        ├── WorkBuddy Worker（Python 3.13，原 wb_proxy.Handler）
        ├── Qoder Worker（Python 3.13，原 qoder_proxy.Handler）
        ├── Trae Worker（Python 3.13，原 trae_proxy.Handler）
        └── CodeArts Worker（Go 1.27 编译，原 internal/server.Handler）
```

- Gateway 只创建一个 `http.Server`，监听配置的 loopback 地址（默认 `127.0.0.1:8788`）；不接受 `0.0.0.0` 配置。
- Worker 不创建 HTTP Server / 不 `bind` / 不 `listen`；所有 HTTP 语义通过 IPC 帧复用原 Handler。
- 统一首页不重复实现账号管理；点击“管理”直接进入 `/admin/{id}/`，由原项目页面/登录/API 处理。
- Gateway API Key（推理）与 Gateway 管理员密码（首页管理）分离；上游 Worker API Key 由 Gateway 从本机 secret store 注入，不暴露给浏览器。

## 2. 目录职责

| 路径 | 职责 |
|---|---|
| `server.mjs` | 入口：加载配置、启动 Gateway、PID 文件、信号与管理员 API 关闭 |
| `src/server/config.mjs` | 配置默认值、校验（loopback、adminPrefix、stdio） |
| `src/server/gateway.mjs` | Gateway 应用对象：HTTP Server、Worker 管理、模型注册、事件与状态 |
| `src/server/router.mjs` | 顶层路由、静态首页、管理员 API、/admin、/oauth、/v1 分发 |
| `src/server/admin-router.mjs` | 管理面板代理：去前缀、Cookie/Location 改写、HTML shim 注入 |
| `src/server/admin-rewrite.mjs` | 前缀 shim、Set-Cookie Path、Location 改写 |
| `src/server/api-router.mjs` | 统一 `/v1` API：Key 校验、模型路由、流式转发、取消 |
| `src/server/http-utils.mjs` | Host/路径校验、有界读体、头过滤、JSON 错误 |
| `src/ipc/*` | 二进制帧编解码、RPC 客户端、请求管理器 |
| `src/workers/*` | Worker 配置适配器、BaseWorker 生命周期、WorkerManager |
| `src/routing/*` | 协议能力、模型注册表（命名空间）、模型路由 |
| `src/security/*` | API Key、管理员会话、secret store、日志脱敏 |
| `src/process/*` | 进程身份校验（PID/可执行路径/创建时间）、安全停止 |
| `workers/_lib/*` | Python stdio IPC 运行时、socketpair HTTP Handler 适配 |
| `workers/{workbuddy,qoder,trae}/worker.py` | 三个 Python 内核的 Worker 启动器 |
| `third_party/upstream/*` | 四个上游隔离源码副本（见 `third_party/UPSTREAM.md`） |
| `patches/` | 对上游的最小修改 patch（CodeArts stdio 模式、Trae OAuth 回调） |
| `public/` | 统一首页静态文件 |
| `config/` | `gateway.example.json`（示例）与本地 `gateway.json`（gitignore） |
| `data/` / `logs/` | 本地运行数据/日志（gitignore） |
| `tests/` | IPC、网关、安全、真实内核集成测试 |
| `docs/` | 审计、状态、协议、路由、测试计划/报告 |

## 3. 生命周期与状态

每个 Worker 状态区分：

- `process`: `stopped | starting | running | stopping | failed`
- `ipc`: `disconnected | connecting | ready | error`
- `api`: `unknown | ok | error`（来自 Worker 健康端点）
- `accounts`: `unknown | empty | available`（仅当健康端点返回可确认的账号数量/数组时；不猜测）
- `routes`: `unknown | ok | error`（模型目录同步结果与数量）

启动流程：`spawn`（结构化 argv、`shell:false`、环境白名单+secret refs）→ `worker.ready` 握手 → 捕获进程身份（PID/可执行路径/创建时间）→ 健康检查 → 模型同步。停止流程：关闭 stdin 等待优雅退出；超时后只有通过进程身份校验才允许结束进程；身份不符拒绝 kill 并记录错误。Worker 异常退出时 pending 请求全部失败，状态转为 `failed` 并展示退出码/stderr 尾部；模型缓存标记为 stale。

## 4. 管理面板路径适配

- Gateway 收到 `/admin/{id}/...` 后按该 Worker 的 `adminPrefix` 去掉前缀，再经 IPC 发给 Worker 原路径（如 `/panel/login`、`/health`）。
- 对使用根相对 URL 的 Python 面板（WorkBuddy/Qoder/Trae）：Gateway 在 HTML `<head>` 内注入脚本，运行时包装 `fetch`/`XMLHttpRequest`/`EventSource`/`window.open`，把以 `/` 开头的同源请求映射到 `/admin/{id}/...`；已带前缀的路径不重复加前缀。注入前强制请求 `Accept-Encoding: identity`，避免向 gzip 字节注入。
- CodeArts 面板自身用 `location.pathname` 计算 BASE，原生支持 `/admin/codearts/` 子路径，不注入 shim。
- `Set-Cookie`：逐条去掉 `Domain`，把 `Path=/` 改写为 `Path=/admin/{id}/`，`Path=/foo` 改写为 `Path=/admin/{id}/foo`；无 Path 时补 `Path=/admin/{id}/`。
- `Location`：根相对地址加前缀；指向本机其他端口的绝对 URL 改写为 Gateway 同源 `/admin/{id}/...`；外部 URL 不改写。
- Gateway 管理员 cookie 不转发给 Worker；上游面板自己的 Cookie/Authorization/X-Panel-Token 原样保留。

## 5. 统一 API 与模型命名空间

- 客户端只配 `http://127.0.0.1:8788/v1` + Gateway API Key（`Authorization: Bearer` 或 `x-api-key`）。
- 模型 ID 为 `<provider>/<raw-model-id>`；注册表显式保存 `providerId`/`rawModelId`/`publicModelId`，不靠 `split('/')` 解析（raw ID 可含 `/`）。
- `/v1/models` 聚合各 Worker `/v1/models`；模型记录含 `protocols`、`capabilities`（未知为 `"unknown"`）、`enabled`、`status`、`lastSeen`、`metadataSource`。缓存落盘 `data/models.json`，同步失败/Worker 停止时模型标为 `stale`，不伪装实时。
- `/v1/chat/completions`、`/v1/responses`、`/v1/messages`：读取请求 JSON（有界 64 MiB），按 `model` 查注册表，检查 Worker 运行与协议支持，改回 `rawModelId`，去掉客户端 Gateway Key，注入该 Worker 自己的 API Key，流式转发 Worker 响应。SSE 不整包缓存；客户端断开向 Worker 发送 `cancel`。
- 不支持的协议（例如 CodeArts 的 `/v1/messages`）在 Gateway 直接返回 400 `protocol_not_supported`，不做不可靠转换。

## 6. OAuth 回调

| 项目 | 回调方式 | Gateway 路由 |
|---|---|---|
| Qoder | 设备授权轮询（无本地 HTTP listener） | 不需要 |
| Trae | 通过 patch 传显式 `redirect_uri=${GATEWAY_URL}/oauth/trae/authorize`，不再启动临时 loopback listener；Gateway 保存 state→面板 token，回调时 POST Worker `/accounts/login/callback` | `/oauth/trae/authorize` |
| CodeArts（独立 Worker） | 配置 `listen=127.0.0.1:8788`，portal 回调 `/oauth/callback`；Gateway 转发 Worker `/oauth/callback` | `/oauth/codearts/callback`（别名）、根 `/oauth/callback`（仅当 WorkBuddy 未运行时默认） |
| WorkBuddy CodeArts/Raccoon | Worker 内原 `/oauth/callback`、`/auth/callback`；Gateway 根路径转发 | `/oauth/callback`、`/auth/callback`、`/oauth/workbuddy/callback` |

已知限制：独立 CodeArts 与 WorkBuddy 的 CodeArts 出口都要求根 `/oauth/callback`；Gateway 默认把根路径给运行中的 WorkBuddy，独立 CodeArts 可走 `/oauth/codearts/callback` 或在面板粘贴回调 URL 完成；两套 OAuth 同时进行时需人工区分。

## 7. 数据与备份

- 数据目录：`data/workbuddy`（账号/usage/catalog/pricing）、`data/qoder`、`data/trae`、`data/codearts`（config.json/auths/data/bin）、`data/secrets.json`、`data/models.json`；日志 `logs/` 与 Worker stderr 环形日志。
- 备份：停 Gateway 后复制 `data/` 与 `config/gateway.json`；不要把 `data/`、`config/gateway.json`、`*.local.json` 提交 Git。
- 原 `C:\tools\relay-hub` 与 `C:\tools\workbuddy-hub` 未被修改；本项目数据是从它们复制/隔离的副本。
