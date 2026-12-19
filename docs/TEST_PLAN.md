# 测试计划

## 1. 自动化测试文件

| 文件 | 覆盖 |
|---|---|
| `tests/ipc/frame-codec.test.mjs` | 二进制帧往返、二进制 payload、分块/粘包、截断、超长、非法 JSON、非法 header 长度、版本 |
| `tests/ipc/rpc-python.test.mjs` | Python Worker：ready、并发、5 MiB 分块请求、慢消费者背压、SSE 即时/顺序、取消、响应缓冲上限、崩溃恢复、启动失败 stderr |
| `tests/ipc/rpc-go.test.mjs` | Go Worker：ready、并发、2 MiB 请求、SSE、取消、崩溃恢复 |
| `tests/ipc/http-adapter.test.mjs` | Python `BaseHTTPRequestHandler` 经 socketpair：JSON/POST/头、close-delimited SSE、chunked 解码、取消后 Worker 仍可用 |
| `tests/api/gateway.test.mjs` | 单端口/静态首页、Host/路径校验、认证分离、模型命名空间（含 raw ID 斜杠）、三协议路由与 Worker Key 注入、SSE、模型禁用、SSO 管理面板代理/HTML shim/头剥离/重定向/Cookie、Worker 启停/重启/日志、停止后模型不进入 Agent 列表 |
| `tests/api/security.test.mjs` | 默认端口 18787/autoStartWorkers=false 配置校验、loopback/唯一 id/前缀/stdio、SecretStore、管理员会话 Cookie、日志脱敏 |
| `tests/api/sso.test.mjs` | 统一登录 Cookie/returnTo/全局保护/CSRF/Origin/注销；native Worker 原认证；managed Worker 伪造/跨路径签名拒绝与合法 HMAC |
| `tests/api/providers.test.mjs` | Preset/配置校验/CSRF/明文 Key 禁止；DPAPI 加密/不回显/模型发现/路由/SSE/取消/Key 轮换/手动模型/删除；Anthropic 原生+转换+SSE；自定义 Header/Gemini/DeepSeek/DashScope/Azure；超时/错误分类；非破坏性迁移 |
| `tests/api/runtimes.test.mjs` | Ollama/LM Studio/vLLM/llama.cpp Mock Runtime 连接/发现/推理/SSE/取消/模型管理/离线恢复/可选协议/回环限制 |
| `tests/api/lifecycle.test.mjs` | 默认按需启动、autoStart 恢复、单实例启停、Cloud/Runtime 生命周期隔离、模型目录可用性/同 raw ID/含 `/` ID/别名/禁用/协议拒绝、Runtime 进程托管与端口冲突/外部进程安全、详情页 SSO/CSRF/注销、端口冲突失败、配置默认值 |
| `tests/integration/real-workers.test.mjs` | 四个真实 Worker 经 stdio 启动、唯一监听检查（Gateway 进程树）、聚合模型、CodeArts 协议拒绝、四面板一次登录 SSO、Trae OAuth 无本地监听/未知 state、OAuth 根回调、面板流取消、CodeArts 启停、统一注销 |
| `tests/api/http-client.test.mjs` | 正常/分块/恰好限制 JSON；超限流式中止（含非 2xx 错误体）；正文读取超时；SSE 首包/空闲超时；长流；客户端取消；背压；错误脱敏 |
| `tests/api/provider-retry.test.mjs` | Provider 刷新失败冷却、`/v1/models`/推理不风暴、指数退避与熔断、手动绕过与并发去重、单 Provider 故障隔离、缓存保留 stale |
| `tests/api/transactions.test.mjs` | Secret Store 写入/删除失败回滚与损坏保护；Provider CRUD/autoStart/enabled 配置与密钥跨文件回滚/partial_failure；Worker State 写失败回滚/损坏保留；Provider 配置损坏阻止覆盖与无效记录保留 |
| `tests/api/process-lifecycle.test.mjs` | Worker 启动/IPC/身份失败失败态与清理；停止拒绝失败态；Hosted Runtime 身份捕获失败/拒绝退出 cleanupPending/外部不杀；Gateway 关闭排空/SSE 强关统计/幂等 |
| `tests/api/auth.test.mjs` | 首次初始化默认 `admin` 密码与随机 Key；默认密码登录；渐进限速/自动解除/来源隔离；Session 过期/注销；429 与脱敏日志 |
| `tests/api/config-validation.test.mjs` | 严格 JSON 布尔、有限数字/范围（port/timeout/limits/hosting 等）、托管敏感明文拒绝 |
| `tests/api/oauth-state.test.mjs` | Trae 并发 state 隔离/一次性/过期/重复；通用 OAuth artifact 路由与重复拒绝；公开回调不被 Session 拦截 |
| `tests/e2e/ui.e2e.test.mjs` | 真实 Chrome headless/CDP 管理面板 E2E（登录/退出、主题、导航、Worker 启停、Provider 增删改、Runtime 连接/断开、模型筛选/别名、API 复制、详情刷新、前进后退、表单轮询保持、stale、响应式、无障碍基础） |

运行：

- `npm test`：全量串行回归（包含真实 Worker 集成与浏览器 E2E；`--test-concurrency=1` 避免 Windows 下 Python/Go Worker、托管进程、DPAPI 与浏览器并发资源竞争）。
- `npm run test:e2e`：仅真实 Chrome E2E；使用临时 profile，不依赖/不污染日常 Chrome profile，不新增运行时依赖。
- 真实 Worker 二进制不存在时由测试/脚本用本机 Go 构建。

## 2. 默认启动与生命周期验收

- 默认 `gateway.autoStartWorkers=false`；所有 Worker/Provider/Runtime `autoStart=false` 时 Gateway 启动后不启动任何 Worker、不连接 Runtime、不探测官方 API。
- 仅 `autoStart=true` 的来源在 Gateway 启动时启动/连接；启动失败由独立 `allSettled` 隔离，不影响 Gateway 与其他来源。
- 单独启动/停止/重启 Worker 不影响其他 Worker；停止 Worker 后 `/v1/models` 不含其模型、管理员目录保留 stale；重启并同步后恢复。
- Cloud Provider 独立逻辑启动/停止/启用/停用；停止/禁用后禁止路由；失败 Provider 不影响其他 Provider；Gateway 重启后按持久化 autoStart 恢复（Worker `data/worker-state.json`；Provider/Runtime `data/providers.json`）。
- Local Runtime 独立连接/断开；断开不杀外部进程；托管模式 `host/start`/`host/stop` 仅操作 Gateway 自有并验证身份的进程；端口冲突明确错误；外部进程 host/stop 拒绝。
- 模型刷新：单实例刷新、手动全部仅活动来源、并发去重；每 Provider 独立退避/抖动/熔断/自动重试预算；失败保留缓存标 stale、不阻塞其他来源；自动来源惰性 TTL 刷新不探测未启动/熔断冷却中的来源；手动 test/refresh 绕过自动冷却。
- 操作结果统一 `{ok,action,status,entity,error}` 且 HTTP 状态一致；失败不会返回 200。

## 3. 唯一端口与监听验收

- 启动完整 Gateway（四个真实 Worker，隔离数据目录）。
- 用 PowerShell 枚举 Gateway 进程及其全部后代进程，取 `Get-NetTCPConnection -State Listen`。
- 断言：整个 Gateway 进程树只有 Gateway 自己的 1 个监听端口，Worker PID 无任何 LISTEN；禁止 Worker 监听 18787/8789-8792/8802-8805 等端口。
- 默认端口验收：`config/gateway.example.json` 与 `normalizeConfig` 默认 port=18787；`src/server/config.mjs`、`server.mjs`、`scripts/init-local.mjs`、`public/index.html`、`public/js/app.js` 不残留旧默认端口；自定义端口配置与 `--port 0` 正常；占用端口时启动返回 `PORT_IN_USE` 明确错误，不换端口、不杀占用进程。
- 本地 Runtime 边界：Runtime 是外部/托管进程，自身在 loopback 监听（默认 11434/1234/8000/8080）；端口验收区分 Gateway 对外入口与 Runtime 内部依赖，不宣称启用 Runtime 时全系统只有一个 Listener。

## 4. 认证与 OAuth 验收

1. 首次初始化 `data/secrets.json`：`adminPassword='admin'`；`gatewayApiKey`/Worker Key 随机；已有安装同步仅修改 `adminPassword` 且先备份。
2. 默认密码 `admin` 可登录；错误密码失败；连续失败按来源渐进延迟（最大 30s、自动解除、不永久锁死）；限速期间 429 + Retry-After；正常密码在解除后恢复；日志不含密码/Cookie/Session/CSRF。
3. 未登录访问管理/详情页浏览器导航 302，AJAX/API 401；CSRF 错误/Origin 错误/跨站操作 403；Logout 后旧 Session 401；Session 到期返回 `expired_session`。
4. 四原面板 SSO 同 Cookie 200；Trae/通用 OAuth 状态隔离、一次性、过期/重复明确错误；provider-specific 回调与 legacy 根回调不依赖运行中 Worker；公开 OAuth 路径不被管理员 Session 拦截。

## 5. Provider / Runtime / 事务 / HTTP Client 验收

- Provider：配置保存/密钥引用/加密/不回显；Bearer、x-api-key、api-key、自定义 Header；模型发现/手动模型；路由/协议拒绝；SSE/取消/超时/错误分类；Anthropic 转换；多实例独立生命周期；重试/熔断/手动绕过。
- Runtime：连接/健康/模型列表/Chat/SSE/取消/离线/恢复；LM Studio 模型管理能力；vLLM/llama.cpp 可选协议；非 loopback 拒绝；托管进程启停/身份安全/端口冲突/外部进程不杀；身份失败清理与 cleanupPending。
- HTTP Client：超时覆盖正文读取；按 chunk 限制响应大小（含非 2xx）；大响应提前关流；SSE 空闲超时/长流/背压/取消错误码。
- 事务：Provider/Secret/Worker State 模拟写入/替换失败回滚；回滚失败 `partial_failure`；损坏 JSON 保留原文件不覆盖；无效 Provider 记录保留并报告。
- 配置严格校验：布尔必须 JSON boolean；数值有限且在范围；非回环 host 拒绝。

## 6. 管理面板 E2E 验收（真实 Chrome）

- 登录/退出、总览、8 项左侧导航、顶部工具栏/面包屑、主题切换（浅/深/暖）刷新持久化。
- Worker 单独启动/停止/自动启动/详情刷新恢复；Provider 新增/编辑/测试/同步/删除/自动启动；Runtime 连接/断开（外部进程不杀）/重连/删除确认；模型目录过滤/启停/别名。
- API 接入展示 Base URL/Key 掩码状态/一键复制；详情页刷新与 5 秒轮询状态更新；浏览器前进/后退；错误页回退入口。
- 轮询期间表单输入不被重置、模型表不重绘；网络失败保留最后成功数据并显示 stale 提示，可手动重试。
- 1024/768/390 宽度无页面横向溢出、小屏导航抽屉；图标按钮/导航/表单控件有可访问标签；页面无未捕获异常。

## 7. 手动验收（本机 18787）

1. 如旧外部 WorkBuddy 仍在运行，避免同时与 Gateway 内 WorkBuddy Worker 共用同一账号池；不要删除/修改真实账号数据。
2. 双击 `start.cmd`（或 `node server.mjs`）；确认命令行窗口保持打开且日志只监听 `127.0.0.1:18787`；端口被占用应明确报 `PORT_IN_USE` 不换端口；关闭窗口停止 Gateway 与 Worker/自有托管进程，端口释放；`stop.cmd` 仍可作为可选优雅停止方式。
3. 打开 `http://127.0.0.1:18787/`，使用管理员密码（首次安装默认 `admin`，登录后尽快修改）登录管理；确认主题切换、Operation Center、stale 提示、详情页刷新。
4. 总览确认默认未启动任何 Worker/Provider/Runtime；逐个启动/连接需要来源，确认其他来源保持原状。
5. 进入三类详情页确认状态、模型、日志/错误；配置客户端 Base URL `http://127.0.0.1:18787/v1` 与 `gatewayApiKey`，请求 `/v1/models` 与 chat。
6. 停止来源后确认 Agent `/v1/models` 不再列出其模型、路由返回明确错误；恢复后重新同步恢复。

## 8. 真实环境边界

当前本机隔离数据中 Qoder/Trae/CodeArts 账号池为空；WorkBuddy 测试用空数据目录，未启动真实账号快照。官方云 API 无真实 Key；本地 Runtime 未安装；浏览器 E2E 使用 Mock 云/Runtime fixture 与测试 Worker，不等同真实账号/云 API/本地 Runtime 验证。以上均不得标记为真实验证通过。
## 第五轮新增测试文件
- `tests/api/runtime-consistency.test.mjs`（5）：禁用停止失败不静默成功、补偿失败 partial_failure、删除持久化失败补偿、运行中改关键字段 `RUNTIME_STOP_REQUIRED`、并发更新/删除冲突。
- `tests/api/transactions.test.mjs`：新增 Provider 删除事务回滚失败 `partial_failure`。
- `tests/api/process-lifecycle.test.mjs`：新增关闭期间 503 `gateway_shutting_down`、关闭超时强关 SSE 并安全清理托管子进程且幂等。
- `tests/api/auth.test.mjs`：新增 `migrate-admin-password.mjs --apply` 只改密码、备份、保留字段、无效 JSON 不覆盖、不输出密钥。
- `tests/e2e/ui.e2e.test.mjs`：新增第二个 E2E 场景（Modal 焦点/inert、搜索竞态、详情输入保持、刷新真实性、操作失败/部分失败/取消、运行中托管配置保护、移动端抽屉、1920/1440/1024/768/390 视口）。

## 第六轮新增测试计划（已执行）

- `tests/api/instance-lock.test.mjs`（7）：真实 Node 子进程争抢同一数据目录、不同端口/`--port 0`、锁文件字节不变、优雅关闭释放、SIGKILL 后陈旧锁恢复、端口冲突失败不遗留锁、不可读/旧格式锁拒绝、PID 重用判定、并发启动仅一成功。
- `tests/api/lifecycle-coordinator.test.mjs`（11）：状态机合法/非法迁移；同资源冲突、跨资源并行、嵌套调用；idempotency/coalesce/shutdown；诚实取消（忽略取消仍 succeeded）；deadline；desiredState 持久化与显式停止不自动重启；有限自动恢复预算；start/stop/update/delete 冲突；revision 栅栏丢弃旧刷新；Registry epoch tombstone/别名保留；WorkerManager 协调。
- `tests/api/resilience-observability.test.mjs`（10）：调度器并发/去重/队列上限/手动优先/永久错误/429 Retry-After/预算；发现不阻塞 `/v1/models` 与推理；失败保留 stale 目录且不对外可用；每 Provider 过载 429+Retry-After 与管理 API 独立；推理闸队列超时与 SSE 上限；入站超时/慢头/并发上限/requestId/readyz/metrics；Operation API；出站网络策略（IPv4/IPv6/DNS/特殊地址/私网 opt-in）；日志与记录脱敏/标签基数；AdaptivePoller 行为。
- `tests/e2e/ui.e2e.test.mjs` 第 3 场景（真实 Chrome/CDP）：命令面板 Ctrl+K 与输入框不抢快捷键、刷新后服务端操作恢复/忽略、模型目录分页（20/页）、全选与批量禁用确认弹窗、导出、生命周期字段、390px 无横向溢出、零页面异常。
- `tests/stress/stress.mjs`（`npm run test:stress`）：本机 Mock 上游混合压力（非流式/SSE/管理并发/故障隔离/刷新突发/关闭排空），结果见 `docs/STRESS_REPORT.md`。
