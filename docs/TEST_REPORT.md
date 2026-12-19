# 测试报告



## 第六轮测试结果（2026-12-19，版本 0.5.0）

- `npm test`：**133 tests / 133 pass / 0 fail / 0 skipped**（约 158 秒；`--test-concurrency=1`）。
- `npm run test:e2e`：**3 tests / 3 pass / 0 fail / 0 skipped**（约 60 秒；真实 Chrome headless/CDP；新增第三场景：命令面板、服务端操作恢复、模型分页/批量、390px 无溢出）。
- 新增测试文件：`tests/api/instance-lock.test.mjs`（7）、`tests/api/lifecycle-coordinator.test.mjs`（11）、`tests/api/resilience-observability.test.mjs`（10）；`tests/e2e/ui.e2e.test.mjs` 增加第 3 个场景。
- `npm run test:stress`：实跑结果见 `docs/STRESS_REPORT.md`（单次短时 Mock：非流式 240 请求 p50/p95/p99=45/134/197ms；SSE 48 请求 p50/p95/p99=87/102/102ms，全部完整；混合 120 请求 p99=46ms；故障隔离 15/15 失败仅限故障 Provider，健康 Provider 全部成功；关闭排空 10/10 在途请求完成）。
- 以上自动化与压力测试均为 Mock 上游/本地 fixture/真实子进程锁测试，不代表真实云 API、真实本地 Runtime 二进制或真实内核账号推理已经验证；边界见 `docs/INCOMPLETE.md`。

### 第六轮改动文件（摘要）

- 新增：`src/process/instance-lock.mjs`、`src/providers/state-machine.mjs`、`src/providers/lifecycle-coordinator.mjs`、`src/providers/network-policy.mjs`、`src/routing/refresh-scheduler.mjs`、`src/server/concurrency.mjs`、`src/server/operation-manager.mjs`、`src/observability/metrics.mjs`、`public/js/core/*`、`public/js/components/*`、`public/js/views/*`、`tests/api/instance-lock.test.mjs`、`tests/api/lifecycle-coordinator.test.mjs`、`tests/api/resilience-observability.test.mjs`、`tests/stress/stress.mjs`、`docs/AUDIT_ROUND6.md`、`docs/ADR-ROUND6.md`、`docs/STATE_MACHINES.md`、`docs/OBSERVABILITY.md`、`docs/STRESS_REPORT.md`。
- 修改：`server.mjs`、`src/server/config.mjs`、`src/server/gateway.mjs`、`src/server/router.mjs`、`src/server/api-router.mjs`、`src/server/provider-router.mjs`、`src/providers/provider-config.mjs`、`src/providers/provider-manager.mjs`、`src/providers/http-client.mjs`、`src/providers/cloud/openai-compatible.mjs`、`src/routing/model-registry.mjs`、`src/workers/base-worker.mjs`、`src/workers/worker-manager.mjs`、`public/js/app.js`、`public/index.html`、`public/css/app.css`、`package.json` 及本报告/README/ARCHITECTURE/TEST_PLAN/TROUBLESHOOTING/INCOMPLETE 等文档。
日期：2026-12-18（第五轮完成后）
环境：Windows 10 LTSC 19044 x64；Node v26.13.1；Python 3.13.17；Go 1.27.4；Chrome 159（headless/CDP）；项目根 `C:\tools\ai-gateway-hub`。

## 1. 自动化测试结果

命令：`npm test`（包含 API/IPC/真实 Worker 集成与浏览器 E2E；串行 `--test-concurrency=1`）

结果：**104 tests / 104 pass / 0 fail / 0 skipped**（约 130 秒；随机器负载、DPAPI 调用与浏览器启动波动）。

单独运行浏览器 E2E：`npm run test:e2e` → **2 tests / 2 pass / 0 fail / 0 skipped**（真实 Chrome headless 独立临时 profile，两个场景合计约 55–60 秒：第四轮完整工作流 + 第五轮交互深度场景）。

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
| `tests/api/lifecycle.test.mjs` | 7 | 默认按需启动/单实例启停/Worker autoStart 持久化；显式 autoStart=true；Cloud 逻辑启停/enable-disable/失败隔离/autoStart 重启；Runtime connect/disconnect/目录可用性/别名/同 raw ID/含 `/` ID/禁用模型/协议拒绝/autoStart 重启；Runtime 进程托管（自有进程启停/日志/身份安全停止、外部 host/stop 拒绝、端口冲突、明文 env 拒绝）；详情页 SSO/CSRF/注销/导航结构/无旧默认端口；端口冲突明确失败且不杀占用进程 |
| `tests/integration/real-workers.test.mjs` | 8 | 真实四 Worker 启动/单监听/模型聚合；一次登录四面板 SSO；Trae OAuth Gateway 回调/无 listener/state；OAuth 根回调 + 未知 state；面板流取消；CodeArts 启停恢复；统一注销 |
| `tests/api/http-client.test.mjs` | 7 | **第四轮新增**：小/分块/恰好等于限制 JSON；流式 chunk 大小限制（含非 2xx 错误体）与提前关流；响应正文阶段超时；首包/流式空闲超时区分与长流；客户端取消 `client_cancelled`；慢消费者/背压；认证头不泄漏 |
| `tests/api/provider-retry.test.mjs` | 2 | **第四轮新增**：首次刷新失败后冷却；连续 `/v1/models` 与推理不重复探测；指数退避、阈值熔断、`nextRetryAt`、stale 目录保留、单 Provider 故障隔离；手动同步/测试绕过冷却且同实例并发去重 |
| `tests/api/transactions.test.mjs` | 6 | **第四轮新增/第五轮扩展**：Secret Store set/delete 失败回滚磁盘/缓存、损坏库不覆盖；Provider create/update/remove/setAutoStart/setEnabled 配置/密钥写入失败回滚；回滚失败 `PROVIDER_TRANSACTION_PARTIAL_FAILURE`；Worker State 写失败回滚与损坏保留；Provider 配置顶层损坏阻止覆盖与无效记录保留报告 |
| `tests/api/process-lifecycle.test.mjs` | 7 | **第四轮新增/第五轮扩展**：Worker 启动失败/IPC 超时/身份捕获失败返回非 2xx 并清理子进程；停止拒绝保留 PID/identity 并报 500；Hosted Runtime 身份失败清理真实子进程、cleanupPending 阻止重启、外部 Runtime 不杀；Gateway 活跃请求排空、长 SSE 超时强关统计、关闭幂等 |
| `tests/api/auth.test.mjs` | 5 | **第四轮新增/第五轮扩展**：`init-local` 首次安装 admin 密码且 API/Worker Key 随机；默认密码 admin 登录；渐进限速自动解除不永久锁死、来源隔离；Session 过期与注销失效；Gateway 429 与脱敏日志不含密码/CSRF |
| `tests/api/config-validation.test.mjs` | 2 | **第四轮新增**：严格 JSON 布尔与有限数字范围（port/limits/worker/restartPolicy/Provider timeout/hosting/timeoutMs 等）；Provider 布尔/数值/托管明文环境拒绝 |
| `tests/api/oauth-state.test.mjs` | 3 | **第四轮新增**：Trae 多 state 隔离、一次性消费、过期/重复错误；provider-specific OAuth artifact（state/ticket/session）路由、重复拒绝；公开 OAuth 回调不被管理员 Session 拦截 |
| `tests/e2e/ui.e2e.test.mjs` | 2 | **第四轮新增/第五轮扩展**：真实 Chrome/CDP 完整管理面板工作流 + 第五轮交互深度场景（见第 2 节） |
| `tests/api/runtime-consistency.test.mjs` | 5 | **第五轮新增**：托管 Runtime 禁用停止失败不静默成功；补偿失败 `partial_failure` 保留 PID/cleanup；删除持久化失败补偿、运行中修改关键字段 `RUNTIME_STOP_REQUIRED`、并发更新/删除冲突 `PROVIDER_OPERATION_CONFLICT` |

## 2. 浏览器 E2E 实测（真实 Chrome headless，独立临时 profile）

测试脚本 `tests/e2e/ui.e2e.test.mjs` 使用本机 Chrome（`--headless=new --remote-debugging-port=0 --user-data-dir=<temp>`）与原生 WebSocket CDP，不新增运行时依赖。结果：通过（页面无未捕获异常）。

覆盖并通过的场景：

- 登录页（不直接显示密码）、使用默认密码 `admin` 登录、退出登录、注销后旧 Cookie 调管理 API 返回 401。
- 总览 KPI/来源卡片、左侧分组导航 8 项、顶部工具栏/面包屑/状态、主题切换（light → dark → classic）与刷新后持久化。
- Worker 启动/停止、自动启动勾选持久化、详情页刷新恢复、返回来源列表。
- Provider 新增（ui-provider）、同步模型期间 Operation Center 显示阶段/耗时并在完成后显示成功、编辑显示名、测试连接、自动启动切换、删除确认；Runtime 新增、连接、断开（外部 Mock 服务仍存活）、重新连接、删除确认。
- 模型目录来源筛选/搜索、模型禁用/启用、显示别名 prompt 与保存。
- API 接入页 Base URL 与 Gateway API Key 不回显/已配置状态、一键复制（剪贴板权限校验/Toast）。
- 浏览器前进/后退；缺失详情错误页提供返回来源列表与重试入口。
- 详情页 5 秒轮询刷新状态（外部修改 autoStart 后勾选框更新）；打开 Provider 编辑器输入内容等待轮询后不被重置；Esc 关闭编辑器。
- 轮询失败（CDP 阻断 `/api/gateway/status`）时显示 stale 提示并保留最后成功来源列表，解除阻止后手动重试恢复。
- 1024px / 768px / 390px 视口无页面横向溢出；390px 菜单按钮与抽屉开合；图标按钮/导航项/表单控件具有 label/title/aria-label；页面无未捕获异常。

### 第五轮浏览器 E2E 场景（同一文件第二个 test）
- 统一 Modal Controller：打开后焦点进入初始控件、背景 `inert`、Tab/Shift+Tab 在弹窗内循环、Esc 关闭并恢复触发元素焦点；未保存修改关闭时确认弹窗（默认焦点取消、下层弹窗 inert、Esc 取消返回编辑字段）。
- 模型搜索竞态：拦截 `/api/gateway/models` 让旧查询晚于新查询返回（含请求取消失败场景），最终仅显示最新查询的结果，旧请求不覆盖成功、不制造 stale。
- 详情页输入保持：Runtime 详情模型输入框跨两次 5 秒轮询保留值、光标位置、焦点、滚动与诊断展开状态；失焦后同步渲染仍保留草稿；详情模型搜索/筛选/复制、日志独立刷新保留滚动。
- 手动刷新真实性：并发刷新时返回明确结果，失败显示错误 Toast 与 stale、保留旧数据，不误报成功。
- 操作结果判断：HTTP 200 但 `{ok:false}` 显示失败；`RUNTIME_STOP_FAILED` 停用失败保留启用状态；`PROVIDER_TRANSACTION_PARTIAL_FAILURE` 显示“部分完成”；取消客户端等待后重新读取真实状态。
- 运行中托管 Runtime 修改 `baseUrl` 返回 `RUNTIME_STOP_REQUIRED` 且保留用户输入、不显示保存成功；非关键字段可保存；停止托管/删除均通过统一确认弹窗并再次校验状态。
- 移动端抽屉（390px）：焦点进入导航、背景 inert、`aria-expanded/controls`、Esc 关闭并恢复焦点、遮罩点击关闭、导航后自动关闭。
- 视口 1920/1440/1024/768/390 无横向溢出；纯键盘与焦点行为通过；页面无未捕获异常。

## 3. 第四轮专项实测结论

### 默认管理员密码
- `scripts/init-local.mjs` 临时目录首次运行：`adminPassword === 'admin'`；`gatewayApiKey` 与 4 个 Worker Key 均为随机长字符串且不等于 `admin`；重复运行幂等不覆盖。
- 用生成的配置启动 Gateway，`admin` 可登录；错误密码 401。
- 当前本地真实 `data/secrets.json` 已按备份+校验+原子替换仅更新 `adminPassword` 为 `admin`（其他字段保留；备份文件在 `data/` 下，Git 忽略，不打印密钥）。
- 第五轮新增 `scripts/migrate-admin-password.mjs`（`npm run migrate:admin-password -- --apply`）：用户主动执行才把已有安装 `adminPassword` 设为 `admin`，只改该字段、先备份、严格 JSON 校验、临时文件校验+原子替换、校验其他字段未变、失败保留原文件、不打印任何密钥；无 `--apply` 只打印说明不改文件。测试覆盖首次/备份/字段保留/无效 JSON 不覆盖/不输出密钥。

### 登录限速
- 连续失败触发渐进延迟；延迟随失败增长并受 `maxDelayMs` 上限约束；失败窗口自动解除，正确密码恢复登录；不同来源互不影响；限速期间返回 429 `login_rate_limited` 与 `Retry-After`。
- 事件日志有 `login failed`/`login rate limited`，不包含尝试密码或 CSRF token。

### Provider 重试/熔断与单故障隔离
- 失败仅冷却自身；冷却期内多次 `/v1/models` 与推理请求不触发上游探测（Mock 调用计数不变）；推理返回 `503 model_stale`。
- 第二次失败退避时间大于第一次并进入 `open`；熔断期间不探测；手动 sync 绕过冷却并恢复，失败次数/熔断状态清零；并发手动 refresh 只产生一次上游调用；另一 Provider 始终可用。

### HTTP Client
- 恰好限制成功、超 1 字节失败 `provider_response_too_large`；大响应流被提前关闭；非 2xx 大响应同样受限；正文读取超时 `provider_timeout`；长 SSE 总时长短于总时长但每块间隔小于空闲超时时成功；空闲停顿超时；客户端取消为 `client_cancelled`；慢消费者顺序完整；错误消息不含认证密钥。

### 事务与配置诊断
- Provider 配置写失败回滚 Secret Store/内存/磁盘一致；Secret Store 写/删失败保持旧缓存与旧文件；回滚失败返回 `PROVIDER_TRANSACTION_PARTIAL_FAILURE`（`partial_failure` + `rollbackErrors`）。
- Worker State 写失败回滚 autoStart；损坏/结构错误状态文件保留原字节、`stateStatus=unreadable`、写入被拒绝；Provider 配置顶层损坏保留原文件且禁止修改；单条无效记录在后续保存中保留并显示于 `configDiagnostics`。

### 进程生命周期与关闭
- Worker 启动失败/IPC ready 超时/身份捕获失败返回非 2xx、`ok=false`，子进程被清理；停止拒绝（进程仍存活）返回 500、`process=failed`、PID 保留；
- Hosted Runtime 身份捕获失败清理真实 Node fixture 子进程；模拟拒绝退出保留 `cleanupPending`+PID 并阻止再次启动；外部 HTTP 服务 `stop/shutdown` 返回不拥有、服务仍 200；
- Gateway 关闭：活跃普通请求在 drain 内完成（`drained=true`、`abortedRequests=0`）；长 SSE 超过 `shutdownDrainTimeoutMs` 被强制关闭，记录 `abortedRequests/abortedConnections` 与事件日志；重复 `stop()` 只执行一次；`shutdownDrainTimeoutMs` 可配置。

### 真实 Worker 集成（隔离空账号数据）
- 四个真实 Worker 启动/唯一监听/模型聚合；一次登录四面板 SSO；Trae OAuth Gateway 回调无临时 listener；OAuth 根回调/未知 state；面板流取消；CodeArts 启停恢复；统一注销。未使用真实账号数据。

## 3b. 第五轮专项实测结论

- **运行一致性**：禁用带自有托管进程的 Runtime 时先停止进程再持久化；停止失败返回 `RUNTIME_STOP_FAILED` 且不改配置/不返回成功；持久化失败尝试重启补偿，补偿失败返回 `RUNTIME_TRANSACTION_PARTIAL_FAILURE`/`partial_failure` 并保留 PID/cleanupPending。删除流程同序审查。
- **运行中改托管配置**：自有进程存活时修改 `baseUrl`/`hosting.command/args/cwd/env/envRefs`/`enabled` 返回 `RUNTIME_STOP_REQUIRED`（409），提示先停止；非关键字段（显示名、超时、模型管理输入）仍可编辑；并发更新/删除返回 `PROVIDER_OPERATION_CONFLICT`。
- **异步竞态**：模型搜索请求递增序号+防抖+AbortController，旧响应（即使取消失败）被忽略；详情轮询在输入/脏状态只做局部字段更新，不重建 DOM；手动刷新返回 `{ok, skipped, error}`。
- **前端交互**：统一 Modal Controller（焦点陷阱/inert/焦点恢复/栈）、统一确认弹窗（对象名/ID/影响范围/默认取消/危险色/确认前重查状态）、Operation Center 六种结果状态、详情页分区与局部刷新、移动端抽屉键盘操作。
- **配置损坏与真实 Runtime**：均沿用 Mock/隔离环境验证，真实场景边界见第 4 节。

## 4. 真实环境边界（未验证）

- **真实云官方 API**：全部未用真实 Key 验证；Mock HTTP Server 只验证适配器协议/认证/错误/流式行为；未产生计费调用。
- **真实本地 Runtime**：Ollama/LM Studio/vLLM/llama.cpp 未安装/未连接/未推理；真实 Runtime 进程托管未验证（托管仅 Node fixture 进程）。
- **真实内核账号推理**：隔离测试账号池为空，未用真实账号验证 chat 成功/真实上游 SSE/取消/原面板业务操作。
- **真实浏览器 E2E 边界**：使用 Chrome headless + 本地 Mock 云 Provider/Mock Runtime fixture；未对真实云 API/真实本地 Runtime/真实账号面板业务做浏览器点击；原面板 SSO 已有真实 Worker HTTP 集成测试。
- **真实 `data/secrets.json` 未执行 Provider 密钥迁移**：第四轮只同步 `adminPassword`；`scripts/migrate-secrets.mjs --apply` 未对真实安装执行。
- **Git 时间线**：第四轮三个提交（`6832b21`、`61f7266`、`bcc045d`）已推送到 `origin/main`；第五轮改动按本轮要求**未提交/未 push**，保留在本地工作区；未修改真实账号/用量数据/配置（除本地管理员密码同步及备份）。
- **未创建 Release**；旧外部 `work-hub` 服务未启动/停止；未同时运行旧外部 WorkBuddy 与 Gateway 内 WorkBuddy Worker。

## 5. 本地手动验收：窗口启停与真实 WorkBuddy 数据导入（历史记录，不进入 Git）

- 真实数据来源 `workbuddy-hub` 的 `accounts` / `usage` / `catalog` / `pricing` 已按用户明确要求复制到本地 `data/workbuddy`（`data/` 全部被 `.gitignore` 忽略；未提交任何账号、Token、Cookie、用量明细或备份）。导入前已备份旧 `data/workbuddy` 到本地 `data/` 下备份目录。
- 导入文件校验：账号/用量/目录/定价文件复制成功，JSON 与 JSONL 全部可解析；无明文账号/Token 输出到日志或提交。
- 通过 `start.cmd` 在新建命令行窗口启动 Gateway（默认 18787）：WorkBuddy Worker 启动成功，`process=running`、`ipc=ready`、`api=ok`、版本 2.7.8、`healthy=true`；健康检查可读账号信息（仓库中不记录具体数量或详情）；Gateway SSO 面板 `/admin/workbuddy/panel/status` 返回 `authenticated=true`；`/admin/workbuddy/accounts` 200；`/admin/workbuddy/usage/recent` 200；`/v1/models` 返回 `workbuddy/*` 模型目录。未发送任何推理/chat 请求。
- 直接关闭该命令行窗口（`CloseMainWindow`）：Gateway 18787 端口释放；Worker PID 消失；无 `ai-gateway-hub` 残留进程；旧外部 `work-hub` 服务未被停止/修改。
- 上述真实数据导入、账号数量与本地窗口验收属于本机手动验收，真实账号数据不进入 Git。
