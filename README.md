# AI Gateway Hub

本机单端口 AI 反代网关：把 WorkBuddy2API-Hub、Qoder2API-Hub、Trae2API-Hub、CodeArts2API 四个独立内核整合到一个入口：

```text
http://127.0.0.1:8788/
```

- 唯一常态 TCP Listener：Gateway（Node.js 26，ES Modules，零第三方运行时依赖）。
- 四个 Worker 各自独立进程，通过 **stdio 二进制帧 IPC** 调用各自**原有 HTTP Handler**；Worker 不启动 HTTP Server、不监听任何 TCP 端口。
- 原管理面板保留原貌：`/admin/workbuddy/`、`/admin/qoder/`、`/admin/trae/`、`/admin/codearts/`（同源、当前标签页导航，不用 iframe）。
- 统一推理 API：`http://127.0.0.1:8788/v1`，模型 ID 为 `provider/raw-model-id`。

> 本机当前 `127.0.0.1:8788` 可能仍被旧 `C:\tools\workbuddy-hub` 服务占用。启动 Gateway 前请先停止旧 8788 进程；不要同时运行旧 WorkBuddy 与 Gateway 内的 WorkBuddy Worker（共享账号池可能冲突）。本项目未修改旧 `C:\tools\workbuddy-hub` 与 `C:\tools\relay-hub`。

## 架构

```text
浏览器 / Agent
   │  http://127.0.0.1:8788
   ▼
Node Gateway（server.mjs + src/server/*）
   ├── /                 统一首页（状态/模型目录/事件/启停/日志）
   ├── /api/gateway/*    管理员 API（独立密码 + HttpOnly session cookie）
   ├── /admin/{id}/*     去前缀 → Worker → 原管理页面/登录/API
   ├── /oauth/*          OAuth 回调映射（Trae 已改为 Gateway 回调）
   └── /v1/*             统一 API Key → 模型路由 → Worker
          │ stdio 二进制帧（无 TCP）
          ├── WorkBuddy Worker（Python 3.13；原 wb_proxy.Handler；Python 经典内核）
          ├── Qoder Worker（Python 3.13；原 qoder_proxy.Handler）
          ├── Trae Worker（Python 3.13；原 trae_proxy.Handler；QODER_DISABLE=1）
          └── CodeArts Worker（Go 1.27 编译；原 internal/server.Handler；--stdio-worker）
```

详细设计见 `docs/ARCHITECTURE.md`、`docs/ROUTING.md`、`docs/RPC_PROTOCOL.md`；源码审计见 `docs/INTEGRATION_AUDIT.md`；状态见 `docs/INTEGRATION_STATUS.md`；测试见 `docs/TEST_REPORT.md`。

## 环境依赖

- Windows 10+（本机实测 Windows 10 LTSC 19044 x64）
- Node.js **>= 26**（实测 v26.13.1），无需 `npm install`（无第三方运行时依赖）
- Python **3.13**（实测 3.13.17，用于 WorkBuddy/Qoder/Trae Worker；只需标准库）
- Go **1.27**（仅构建 CodeArts Worker 时需要；已构建时可只带 `data/codearts/bin/codearts2api.exe`）
- Git（可选，用于本地版本管理；本项目未提交/未推送）

## 目录与数据

| 路径 | 说明 |
|---|---|
| `server.mjs` / `start.cmd` / `stop.cmd` | 入口与启停脚本 |
| `src/` | Gateway、IPC、Worker 管理、路由、安全、进程身份 |
| `workers/` | Python Worker 启动器与公共 IPC/HTTP 适配库 |
| `third_party/upstream/` | 四个上游隔离源码副本（来源/commit 见 `third_party/UPSTREAM.md`，许可证保留） |
| `patches/` | 对上游的最小修改 patch（CodeArts stdio 模式、Trae OAuth 回调） |
| `config/gateway.example.json` | 配置示例（env refs；不含真实秘密） |
| `config/gateway.json` | 本机正式配置（已被 `.gitignore` 忽略） |
| `data/secrets.json` | 本机 Gateway/Worker 密钥（已被忽略；不要提交/外发） |
| `data/workbuddy/` | WorkBuddy 账号/usage/catalog/pricing（从 relay-hub 快照复制的隔离副本） |
| `data/qoder/` | Qoder accounts/usage/logs（当前无账号） |
| `data/trae/` | Trae accounts/usage（当前无账号） |
| `data/codearts/` | CodeArts `config.json`（api_key 留空，环境变量注入）、`auths/`、`data/`、`bin/` |
| `data/models.json` | 模型目录缓存（标记 stale 时不伪装实时） |
| `logs/` | 预留日志目录；Worker stderr 也进入环形日志供首页查看 |

## 安装/初始化

1. 确认 Node/Python/Go 可用：
   ```bat
   node --version
   python --version
   go version
   ```
2. 初始化本地配置与密钥（幂等；不会覆盖已有文件）：
   ```bat
   node scripts\init-local.mjs
   npm run build:codearts
   ```
   - `config/gateway.json` 使用 `local:gatewayApiKey`、`local:adminPassword`、`local:workerKeys.*` 引用 `data/secrets.json`。
   - 如从零搭建：把 `config/gateway.example.json` 复制为 `config/gateway.json` 并配置 `security.apiKeyRef`/`adminAuthRef` 与各 Worker `secretRefs`（支持 `env:NAME`、`local:path.to.key`、`file:path#json.path`）。
3. 准备 `data/codearts/config.json`（`api_key` 可留空，由 Gateway 通过 `CA2A_API_KEY` 环境变量注入；`listen` 写 `127.0.0.1:8788` 用于生成 OAuth 回调端口；`auth_dir`/`state_file` 指向 `data/codearts/...`）。
4. 账号数据：本项目不会自动复制账号。需要复用时，从 `C:\tools\relay-hub` 对应目录复制到 `data/<worker>/`（WorkBuddy 已复制一份快照；Qoder/Trae/CodeArts 当前为空）。**不要同时运行旧 WorkBuddy（8788）和 Gateway 内的 WorkBuddy Worker。**

## 启动/停止

- 启动（前台窗口，关窗即停）：双击 `start.cmd`，或：
  ```bat
  node server.mjs
  ```
  默认读取 `config/gateway.json`，监听 `127.0.0.1:8788`；可用 `--port 0` 临时测试（端口由系统分配），`--config <path>` 指定配置。
- 停止（优雅停止 Gateway 与全部 Worker）：
  ```bat
  stop.cmd
  ```
  等价 `node scripts/stop-gateway.mjs`：通过管理员 API 登录后调用 `/api/gateway/shutdown`，不盲目 kill 进程。

启动后查看日志中的 `listening`、各 Worker `process/ipc/api/version`；若 8788 被占用会报 `EADDRINUSE`，请先停旧服务。

## 访问地址

| 用途 | 地址 |
|---|---|
| 统一管理首页 | `http://127.0.0.1:8788/` |
| WorkBuddy 原面板 | `http://127.0.0.1:8788/admin/workbuddy/` |
| Qoder 原面板 | `http://127.0.0.1:8788/admin/qoder/` |
| Trae 原面板 | `http://127.0.0.1:8788/admin/trae/` |
| CodeArts 原面板 | `http://127.0.0.1:8788/admin/codearts/` |
| 模型列表 | `http://127.0.0.1:8788/v1/models` |
| 统一 API | `http://127.0.0.1:8788/v1` |

### 认证说明

- **首页管理**：用 `data/secrets.json` 的 `adminPassword` 登录；`adminAuthRef` 指向它。登录后获得 HttpOnly session cookie；与推理 API Key 完全分离。
- **统一 API Key**：`data/secrets.json` 的 `gatewayApiKey`；客户端用 `Authorization: Bearer <gatewayApiKey>`（或 `x-api-key`）。
- **上游面板**：
  - WorkBuddy：沿用 `data/workbuddy/accounts/settings.json` 中旧面板密码（快照复制；非默认 `admin`）；测试用空数据目录时为默认 `admin`。
  - Qoder：面板密码沿用本地 `data/qoder/accounts/settings.json` 中的面板密码哈希（从本机 relay-hub 部署复制）。
  - Trae：默认 `admin`（可在面板修改）。
  - CodeArts：面板/API 用本地 `api_key`，即 `data/secrets.json` 的 `workerKeys.codearts`（`CA2A_API_KEY` 注入）。
- 以上密钥只存在本地忽略文件；不要在日志/Issue/聊天中粘贴。Gateway 转发 `/v1/*` 时会自动注入各 Worker 自己的 Key；浏览器访问 `/admin/*` 时 Gateway 不会注入 Worker Key（保留原面板认证）。

## 模型与协议

- 统一模型 ID：`workbuddy/<raw>`、`qoder/<raw>`、`trae/<raw>`、`codearts/<raw>`；原始 ID 可含 `/`，注册表显式映射，不用 `split('/')`。
- `/v1/models` 聚合各 Worker 模型；未知能力为 `"unknown"`，不按模型名猜测；Worker 停止/同步失败时模型标为 `stale`。
- 支持协议按 Worker 实际能力：
  - WorkBuddy / Qoder / Trae：`chat.completions`、`responses`、`messages`
  - CodeArts：`chat.completions`（`/v1/messages` 等返回 400 `protocol_not_supported`）
- 支持 `GET /v1/models`、`POST /v1/chat/completions`、`POST /v1/responses`、`POST /v1/messages`；SSE 逐块转发、不整包缓存；客户端断开向 Worker 发送 `cancel`。
- 当前模型目录状态：Qoder/WorkBuddy/CodeArts 有模型列表（无账号时来自各自静态/内置目录）；Trae 无账号时 `/v1/models` 为空。真实账号推理成功与真实上游 SSE 尚未实测（见 `docs/TEST_REPORT.md`）。

## 各 Worker 状态

- 首页卡片显示：版本、进程状态、IPC 状态、API 健康、账号状态、模型路由、最近错误、PID、数据目录、日志。
- Worker 启停/重启由 Gateway 管理；停止前校验 PID/可执行路径/创建时间；Worker 崩溃时 pending 请求失败、模型标 stale、可手动重启。
- 当前第一版状态见 `docs/INTEGRATION_STATUS.md`：四个真实内核均已完成启动、IPC、健康、原面板 HTML/登录/状态、统一 `/v1/models` 接入；真实账号推理/SSE 因账号池为空尚未实测。

## 备份

停 Gateway 后备份：

- `config/gateway.json`
- `data/secrets.json`
- `data/workbuddy/`、`data/qoder/`、`data/trae/`、`data/codearts/`（含 config/auths/data）
- `data/models.json`（可选，缓存）

不要备份/提交到公开仓库；不要把 `data/`、`logs/`、`*.local.json` 加入 Git。

## 更新上游内核

1. 从各自上游仓库获取新版本，核对仓库所有者、commit/release、LICENSE。
2. 停 Gateway；备份 `data/` 与当前 `third_party/upstream/<id>`。
3. 替换 `third_party/upstream/<id>` 源码（保留 `UPSTREAM.md` 记录的 commit），重新应用 `patches/` 中对应 patch（CodeArts `--stdio-worker`、Trae OAuth 回调；如上游已变更需重新评估）。
4. 重新构建 CodeArts：`npm run build:codearts`。
5. 启动 Gateway，检查首页状态、原面板、`/v1/models` 与自动化测试（`npm test`）。不要覆盖 `data/` 中的账号数据。

## 排查问题

- **8788 被占用**：`netstat -ano | findstr :8788` 查 PID；先停旧 WorkBuddy，再启动 Gateway。
- **首页 Worker 失败**：展开卡片“诊断信息”或点“查看日志”；看 `lastError`（含启动失败 stderr 摘要）；检查 `data/<id>` 与 `config/gateway.json` 命令/路径。
- **面板打不开/登录失败**：确认 `/admin/<id>/` 带尾斜杠；WorkBuddy/Qoder/Trae 面板登录用各自面板密码（非 Gateway 管理员密码，也不是 Gateway API Key）；CodeArts 用 `workerKeys.codearts`。
- **API 401**：确认 `Authorization: Bearer <gatewayApiKey>`；不是 Worker Key。`/v1/models` 为空时先在首页“同步模型”，并确认对应 Worker 在运行。
- **模型找不到/协议不支持**：`/v1/models` 确认 `publicModelId`；CodeArts 仅 `chat.completions`；模型可在首页禁用/启用。
- **OAuth**：Qoder 设备码轮询（无本地监听）；Trae 通过 `/oauth/trae/authorize` 回 Gateway；WorkBuddy 根 `/oauth/callback`、`/auth/callback`；独立 CodeArts `/oauth/codearts/callback`。根 `/oauth/callback` 默认给运行中的 WorkBuddy（两套 CodeArts 回调冲突时见 `docs/ARCHITECTURE.md`）。
- **测试**：`npm test`；单独：`node --test tests/ipc/*.test.mjs`、`node --test tests/api/*.test.mjs`、`node --test tests/integration/*.test.mjs`。

## 已知限制 / 未完成

1. **真实上游推理与 SSE 未实测**：Qoder/Trae/CodeArts 账号池为空；WorkBuddy 测试用空数据目录，未触碰真实账号快照；真实账号 chat 成功、真实上游 SSE/取消需用户登录账号后补测。
2. **WorkBuddy Go 原生内核未接入**：第一版使用上游推荐的 Python 经典内核；Go 源码/说明保留，后续可做独立 Worker。
3. **根 `/oauth/callback` 冲突**：WorkBuddy CodeArts/Raccoon 与独立 CodeArts 都要求根路径；Gateway 默认给 WorkBuddy，独立 CodeArts 用 `/oauth/codearts/callback` 或面板粘贴回调 URL。
4. **旧 8788 服务**：本机当前被旧 WorkBuddy 占用，开发测试用临时端口；正式启动前需用户停旧服务（本项目未擅自停止）。
5. **未提交/未推送 Git**：按要求本地开发，未配置远程、未 push。
