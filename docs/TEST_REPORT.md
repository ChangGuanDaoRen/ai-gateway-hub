# 测试报告

日期：2026-12-18（第三轮完成后）
环境：Windows 10 LTSC 19044 x64；Node v26.13.1；Python 3.13.17；Go 1.27.4；项目根 `C:\tools\ai-gateway-hub`。

## 1. 自动化测试结果

命令：`npm test`

结果：**65 tests / 65 pass / 0 fail / 0 skipped**（串行 `--test-concurrency=1`；最近实测约 44–56 秒（随机器负载波动），随机器负载/DPAPI 调用波动）。

明细：

| 测试文件 | 数量 | 覆盖 |
|---|---:|---|
| `tests/ipc/frame-codec.test.mjs` | 5 | 二进制帧往返、分块/粘包、截断、超长、非法 JSON/header/版本 |
| `tests/ipc/rpc-python.test.mjs` | 11 | Python Worker ready、并发、5MiB 分块、背压、SSE、取消、缓冲上限、崩溃恢复、启动失败 |
| `tests/ipc/rpc-go.test.mjs` | 3 | Go Worker ready、并发、SSE、取消、崩溃恢复 |
| `tests/ipc/http-adapter.test.mjs` | 4 | Python BaseHTTPRequestHandler socketpair：JSON/POST/头、close-delimited SSE、chunked、取消后恢复 |
| `tests/api/gateway.test.mjs` | 9 | 单端口/静态、Host/路径、认证分离、模型命名空间（含 `/`）、三协议路由 + Worker Key、SSE、模型禁用、SSO 管理面板代理/shim/头剥离/重定向/Cookie、Worker 停启/日志；停止 Worker 后 `/v1/models` 不列出模型而管理员目录保留 stale 记录 |
| `tests/api/security.test.mjs` | 4 | 配置默认端口 18787/autoStartWorkers=false/唯一性/loopback/stdio、SecretStore、AdminAuth Cookie、日志脱敏 |
| `tests/api/sso.test.mjs` | 3 | 登录 Cookie/returnTo/全局保护/CSRF/Origin/注销；native Worker 原认证；managed Worker 伪造/跨路径签名拒绝与合法 HMAC |
| `tests/api/providers.test.mjs` | 6 | Preset/配置校验/CSRF/明文 Key 禁止；DPAPI 加密/不回显/模型发现/路由/SSE/取消/Key 轮换/手动模型/删除；Anthropic 原生 + chat 转换 + SSE；自定义 Header/Gemini/DeepSeek/DashScope/Azure；超时/错误分类；非破坏性迁移 |
| `tests/api/runtimes.test.mjs` | 5 | Ollama/LM Studio/vLLM/llama.cpp Mock Runtime 连接/发现/推理/SSE/取消/模型管理/离线恢复/可选协议/回环限制 |
| `tests/api/lifecycle.test.mjs` | 7 | **第三轮新增**：默认按需启动/单实例启停/Worker autoStart 持久化；显式 autoStart=true；Cloud 逻辑启停/enable-disable/失败隔离/autoStart 重启；Runtime connect/disconnect/目录可用性/别名/同 raw ID/含 `/` ID/禁用模型/协议拒绝/autoStart 重启；Runtime 进程托管（自有进程启停/日志/身份安全停止、外部 host/stop 拒绝、端口冲突、明文 env 拒绝）；详情页 SSO/CSRF/注销/导航结构/无旧默认端口；端口冲突明确失败且不杀占用进程 |
| `tests/integration/real-workers.test.mjs` | 8 | 真实四 Worker 启动/单监听/模型聚合；一次登录四面板 SSO；Trae OAuth Gateway 回调/无 listener/state；OAuth 根回调 + 未知 state；面板流取消；CodeArts 启停恢复；统一注销 |

## 2. 真实 Worker 集成实测（隔离空账号数据）

- Gateway 进程树 `Get-NetTCPConnection -State Listen` 只有 Gateway 自己 1 个临时测试端口；四个 Worker 无 TCP LISTEN。
- 未登录导航 `/admin/{workbuddy,qoder,trae,codearts}/` → 302 `/login?returnTo=...`；未登录 AJAX/API → 401 JSON。
- 一次登录后同一 Cookie 访问四个面板全部 200；WorkBuddy/Qoder/Trae `/panel/status` authenticated=true；CodeArts overview/models 无 Authorization 头 200，页面/响应不含测试 Worker Key。
- Trae OAuth start/cancel 仅需 Gateway Cookie + CSRF；无临时 loopback listener；未知 state 400 `oauth_state_unknown`。
- 统一注销后四面板导航 302、管理 API 401；真实模型目录聚合（CodeArts 协议拒绝、含 slash 原始 ID 映射）。
- 未使用真实账号数据，未启动旧外部 WorkBuddy 服务；未触碰真实账号池。

## 3. 第三轮生命周期/目录/托管/端口实测（自动化）

### 生命周期
- 默认启动 Gateway：两 Worker 均 stopped；`workersRunning=0`；`/v1/models` 为空；不偷偷启动/刷新来源。
- 显式 autoStart=true 只启动对应 Worker；单独启动/停止/重启一个 Worker 不影响另一个；停止后模型从 `/v1/models` 消失，重启恢复。
- Worker `autoStart` 经 API 修改后写入临时 `data/worker-state.json`，Gateway 重启后自动启动；`autoStart=false` 保持停止。
- Cloud Provider `cloud-a`/`cloud-b` 独立：stop 后返回 `503 provider_stopped` 且模型被排除，另一实例推理正常；disable 后返回 `503 provider_disabled`；enable 后恢复；启动失败实例 `failed` 不影响其他；`autoStart` 写入 `data/providers.json` 并在 Gateway 重启后仅自动启动该实例。
- Local Runtime `rt-a`/`rt-b` 独立 connect/disconnect；断开后返回 `503 runtime_disconnected`，模型 stale/不可用；恢复连接重新同步；禁用返回 `provider_disabled`；`autoStart` 重启后仅自动连接对应 Runtime。

### 模型目录
- 多来源合并（Worker + 两 Cloud + 两 Runtime）；相同原始 ID 不冲突（`cloud-a/mock-chat` 与 `cloud-b/mock-chat`）；含 `/` 原始 ID 保持 `raw_model` 原值；公开 ID/原始 ID 显式映射。
- 禁用模型推理返回 `409 model_disabled`；不支持协议返回 `400 protocol_not_supported`；停止/断开/禁用来源后 `/v1/models` 不含其模型，管理员目录保留 stale/available=false 记录；恢复后重新同步。
- 模型别名 `POST /api/gateway/models/alias` 持久保存并在 `/v1/models` 返回；`/v1/models` 响应不包含测试云端 Key / Worker Key。
- 单 Worker 刷新接口 `POST /api/gateway/workers/{id}/refresh-models` 实测 200；单 Cloud/Runtime 刷新继续可用；刷新按实例去重。

### Runtime 进程托管
- Gateway 启动 Node fixture 进程（仅 loopback，测试自选端口），`connect` 后 `runtimeState=connected`、`hosting.owned=true`、PID 记录；经 Gateway 推理成功；`/runtimes/{id}/logs` 可读。
- `host/stop` 后 Gateway 自有进程不再存活；外部 Runtime `host/stop` 返回 `409 RUNTIME_PROCESS_NOT_OWNED`，外部服务健康检查仍 200（未被杀）；`disconnect` 同样不杀外部服务。
- 占用端口时托管启动返回 `RUNTIME_PORT_IN_USE`，占用服务保持运行；托管 `env` 含明文敏感变量返回 `400 PLAINTEXT_SECRET_FORBIDDEN`。
- 说明：托管测试使用 Node fixture 进程，不是实际 Ollama/vLLM/LM Studio/llama.cpp 二进制；真实 Runtime 托管未验证。

### 详情页 / SSO / 端口
- `/kernels/w1/`、`/providers/cloud-a/`、`/runtimes/rt-a/` 未登录浏览器导航 302；一次登录全部 200（统一管理页面 + `/js/app.js`）；对应详情 API 200。
- 新写接口（worker auto-start、provider auto-start、runtime auto-start、model alias）无 CSRF → 403 `csrf_invalid`；注销后详情页 302、管理 API 401。
- 导航包含 总览/内核管理/官方 API/本地模型/模型目录/API 接入/日志与诊断/系统设置；首页含 `#tab-detail`、`provider-hosting-fields`、`provider-auto-start`。
- 默认配置/示例/脚本/前端运行时文件无旧默认端口；`config/gateway.example.json` port=18787、autoStartWorkers=false；`normalizeConfig` 默认 port=18787、autoStartWorkers=false；自定义端口 19999 与 `--port 0` 配置解析正确。
- 占用端口启动 Gateway 拒绝并返回 `PORT_IN_USE`，错误含 `127.0.0.1:<port>`；占用 HTTP 服务仍返回 200（未被杀）。

## 4. 真实环境边界（未验证）

- **真实云官方 API**：全部未用真实 Key 验证；Mock HTTP Server 只验证适配器协议/认证/错误/流式行为；未产生计费调用。
- **真实本地 Runtime**：Ollama/LM Studio/vLLM/llama.cpp 未安装/未连接/未推理；真实 Runtime 进程托管未验证。
- **真实内核账号推理**：隔离测试账号池为空，未用真实账号验证 chat 成功/真实上游 SSE/取消/原面板业务操作。
- **真实浏览器 E2E**：未运行浏览器自动化逐按钮验收；已做 HTTP/API/静态结构/路由测试。
- **真实 `data/secrets.json` 未执行迁移**：只测试了临时目录迁移/备份；未覆盖真实密钥。
- **未推送 GitHub、未创建 Release、未本地提交**：按本轮用户要求保留本地工作区；未修改真实账号/用量数据。

## 5. 本地手动验收：窗口启停与真实 WorkBuddy 数据导入（不进入 Git）

- 真实数据来源 `workbuddy-hub` 的 `accounts` / `usage` / `catalog` / `pricing` 已按用户明确要求复制到本地 `data/workbuddy`（`data/` 全部被 `.gitignore` 忽略；未提交任何账号、Token、Cookie、用量明细或备份）。导入前已备份旧 `data/workbuddy` 到本地 `data/` 下备份目录。
- 导入文件校验：账号/用量/目录/定价文件复制成功，JSON 与 JSONL 全部可解析；无明文账号/Token 输出到日志或提交。
- 通过 `start.cmd` 在新建命令行窗口启动 Gateway（默认 18787）：WorkBuddy Worker 启动成功，`process=running`、`ipc=ready`、`api=ok`、版本 2.7.8、`healthy=true`；健康检查可读账号信息（仓库中不记录具体数量或详情）；Gateway SSO 面板 `/admin/workbuddy/panel/status` 返回 `authenticated=true`；`/admin/workbuddy/accounts` 200；`/admin/workbuddy/usage/recent` 200；`/v1/models` 返回 `workbuddy/*` 模型目录。未发送任何推理/chat 请求。
- 直接关闭该命令行窗口（`CloseMainWindow`）：Gateway 18787 端口释放；Worker PID 消失；无 `ai-gateway-hub` 残留进程；旧外部 `work-hub` 8788 服务未被停止/修改。
- 上述真实数据导入、账号数量与本地窗口验收属于本机手动验收，真实账号数据不进入 Git；自动化测试仍为 65/65 通过。
