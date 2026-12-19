# 架构（AI Gateway Hub）

更新时间：2026-12-18（第四轮：可靠性事务、HTTP 流式超时/响应限制、Provider 熔断退避、登录限速、优雅关闭、管理面板重构）

## 1. 总体结构

```text
浏览器 / Agent 客户端
        │
        │ Gateway 唯一对外 TCP HTTP 入口：http://127.0.0.1:18787（默认，可配置 loopback 端口）
        ▼
Node.js 26 Gateway（server.mjs / src/server/*）
  ├── /                              统一首页（原生 HTML/CSS/JS）
  ├── /login                         统一登录页（支持 returnTo；唯一管理员登录入口）
  ├── /api/gateway/session|login     公共会话 / 登录接口
  ├── /api/gateway/*                 管理 API（Session + CSRF）
  │     ├── /workers...              内核 Worker 启停/重启/日志/autoStart/单实例刷新/详情
  │     ├── /providers...            官方 API 实例 CRUD/test/start/stop/enable/disable/autoStart/刷新/日志
  │     ├── /runtimes...             本地 Runtime connect/disconnect/test/刷新/托管进程 host-start/host-stop/日志/模型管理
  │     ├── /models...               统一模型目录/筛选/刷新/启停/别名
  │     └── /shutdown                优雅停止
  ├── /admin/{id}/*                  四个原管理面板（Gateway SSO + 内部 HMAC 认证）
  ├── /kernels/{id}/                 内核详情页（同一 Session）
  ├── /providers/{instance-id}/      官方 API 实例详情页（同一 Session）
  ├── /runtimes/{id}/                本地 Runtime 详情页（同一 Session）
  ├── /providers/{preset}            兼容旧入口：打开对应预设新增编辑器（不冒充实例详情）
  ├── /oauth/*                       OAuth 回调（state 校验 + 原 Handler）
  └── /v1/*                          统一推理 API（Gateway API Key）
        │
        ├── stdio 二进制帧 IPC（无 TCP Listener）
        │     ├── WorkBuddy Worker（Python 3.13，原 wb_proxy.Handler）
        │     ├── Qoder Worker（Python 3.13，原 qoder_proxy.Handler）
        │     ├── Trae Worker（Python 3.13，原 trae_proxy.Handler）
        │     └── CodeArts Worker（Go 1.27，--stdio-worker）
        │
        ├── 官方云厂商 API（Node 主进程直接 HTTPS；无额外 OS 进程）
        │     ├── OpenAICompatibleProvider（OpenAI/DeepSeek/DashScope/Zhipu/Moonshot/MiniMax/Gemini/Custom）
        │     ├── AnthropicProvider（原生 messages + chat.completions 转换）
        │     └── AzureOpenAIProvider（endpoint/deployment/api-version/api-key）
        │
        └── 本地 Runtime（loopback HTTP；外部进程或 Gateway 自有托管进程）
              ├── Ollama（默认 127.0.0.1:11434）
              ├── LM Studio（默认 127.0.0.1:1234）
              ├── vLLM（默认 127.0.0.1:8000）
              └── llama.cpp（默认 127.0.0.1:8080）
```

三类模型来源都作为**独立管理单元**由 Gateway 统一管理；统一的是管理抽象，不是强制所有来源成为独立 OS 进程。Kernel Worker 继续 stdio IPC；官方 API 是 Node 主进程内逻辑生命周期；Local Runtime 默认连接已有 loopback 服务，可选由 Gateway 托管进程。

## 2. 启动与按需生命周期

- 默认：`gateway.autoStartWorkers=false`；每个 Worker 配置 `autoStart`（缺省 fallback 到 `gateway.autoStartWorkers`，兼容旧配置），每个 Provider/Runtime 配置 `autoStart`（默认 false）。
- Gateway 启动顺序：
  1. 校验配置与 loopback host，预检查目标端口可用（占用时明确 `PORT_IN_USE` 失败，不换端口、不杀占用进程）。
  2. 创建唯一 `http.Server` 并监听配置地址。
  3. `workers.startAuto()` 仅启动 `enabled && autoStart` 的 Worker；仅对已运行 Worker 刷新模型。
  4. `providers.startAuto()` 仅对 `enabled && autoStart` 的 Cloud Provider 执行逻辑启动、仅对 `enabled && autoStart` 的 Local Runtime 自动连接；单个失败由 `Promise.allSettled` 隔离，不影响其他来源。
  5. `markInactiveSourcesUnavailable()` 将未启动/未连接来源的缓存模型标 stale/不可用。
- 管理员可独立启动/停止/重启任一实例；停止一个实例不影响其他实例。
- 状态分离：
  - Worker：`enabled`、`autoStart`、`desiredState`（running/stopped）、`runtimeState`（disabled/stopped/starting/running/degraded/stopping/failed）、`healthy`、`modelsAvailable`，保留 `process`/`ipc`/`api` 兼容字段。
  - Cloud Provider：`enabled`（权限/目录路由开关）、`autoStart`、`desiredState`（running/stopped）、`runtimeState`（disabled/stopped/starting/running/failed）、`healthy`、`modelsAvailable`；`start`/`stop` 是逻辑生命周期，不创建 OS 进程。
  - Local Runtime：`enabled`、`autoStart`、`desiredState`（connected/disconnected）、`runtimeState`（disabled/disconnected/connecting/connected/stopping/failed）、`runtimeConnected`、`healthy`、`modelsAvailable`。
- `autoStart` 持久化：Worker 存 `data/worker-state.json`（原子写）；Provider/Runtime 存 `data/providers.json`（原子写）。刷新浏览器/重新登录不丢；Gateway 重启按持久化策略恢复。

## 3. 生命周期实现

### Kernel Worker（`src/workers/base-worker.mjs`、`worker-manager.mjs`）
- 保留 stdio 二进制帧 IPC、原 Handler、自签内部 HMAC 认证。
- `start()` 防重复启动（running/starting 直接返回）；`stop()` 校验 PID + 可执行路径 + 创建时间；`restart()` 只重启该 Worker；`stop` 不影响其他 Worker。
- 可选 `restartPolicy`：`enabled` 默认 false，`maxRestarts` 默认 3、`delayMs` 默认 500ms；仅对非预期退出且 `desiredState=running` 尝试有限次退避重启，显式停止不重启；达到上限记录日志并停在 failed。
- `stop` 后 Gateway 标记其模型 unavailable/stale；restart 后重新同步模型。

### Cloud Provider（`src/providers/provider-manager.mjs`）
- 配置创建时启用实例视为逻辑 running（管理员显式创建），Gateway 重启时仅 `autoStart=true` 恢复 running，其余为 stopped。
- `start`：enabled 检查 → `starting` → 刷新模型（非计费发现接口）→ 成功 running；失败 failed 并写诊断，不自动发起推理。
- `stop`：`runtimeState=stopped`，标记模型 unavailable/stale，路由返回 `provider_stopped`。
- `enable/disable`：`enabled` 写配置；disable 时 runtimeState=disabled、模型不可用，路由返回 `provider_disabled`；同一厂商多个实例完全独立。
- 创建/更新/删除配置均为原子写；删除清理模型与对应加密密钥引用。

### Local Runtime（`src/providers/local/runtime-process.mjs` + ProviderManager）
- 默认连接已有服务：`connect` 设置 `connecting` → 健康检查/测试 → `connected` → 刷新模型；失败 `failed` 且 `runtimeConnected=false`，返回明确错误码。
- `disconnect` 设置 `disconnected`、模型 unavailable/stale；不杀死外部 Runtime 进程。
- 进程托管（`hosting`）：只允许 `local-runtime` + loopback；启动前检查端口（`RUNTIME_PORT_IN_USE`）；`spawn` 无 shell，参数数组，环境白名单 + 非敏感 `env` + 密钥引用 `envRefs`；记录 PID/身份（可执行路径+创建时间）/日志/退出码/退出原因；`host/stop` 只在 `owned && identity` 校验通过后发送 SIGTERM（必要时再次校验后 SIGKILL）；外部进程或身份不符拒绝结束并返回 `RUNTIME_PROCESS_NOT_OWNED`/identity mismatch；Gateway shutdown 只清理自己拥有的托管进程。

## 4. 模型目录与路由

- `src/routing/model-registry.mjs`：显式映射 `providerId + rawModelId -> publicModelId`；原始 ID 可含 `/`；保存 `alias`、协议、能力、`metadataSource`、`enabled`、`available`、`stale`、`lastSeen`；刷新使用下一份完整 Map 原子替换后原子写缓存；失败保留缓存但标 stale/available=false。
- `/v1/models`：仅返回 `enabled && available && !stale` 且来源实际运行/连接的模型；不泄露密钥或内部配置。
- `/v1/*` 路由门控：模型存在 → 未禁用 → 协议支持 → 来源 enabled/运行/连接 → 模型未 stale；错误码明确：`model_not_found`、`model_disabled`、`protocol_not_supported`、`worker_unavailable`、`provider_stopped`、`provider_disabled`、`runtime_disconnected`、`model_stale` 等。
- 刷新：单 Worker/Provider/Runtime 接口、手动全部（仅活动来源）、活动来源惰性 TTL 刷新；同实例重复刷新共用 Promise；无后台高频轮询；一个来源失败不阻塞/不影响其他来源；SSE 响应头发出后不盲目切换 Provider 重试。

## 5. 安全与监听边界

- Gateway 只绑定 loopback（`127.0.0.1`/`::1`/`localhost`），Host 头校验；单 `http.Server`。
- 管理面受统一 SSO Session + Origin + CSRF 中间件保护；`/admin/*`、`/kernels/*`、`/providers/*`、`/runtimes/*` 与所有 `/api/gateway/*`（除 login/session）同源；写操作必须 `X-AIGW-CSRF`。
- 四个 Worker 无 TCP Listener；内部 HMAC 由 Gateway 剥离客户端头后重新签名。
- Local Runtime 自身 loopback HTTP Listener 是外部依赖或 Gateway 托管进程；Agent 只访问 Gateway `/v1`，不直连 Runtime/Provider/Worker。
- 密钥只用引用；Provider 密钥加密库；日志脱敏；Provider URL 校验与重定向阻断；Runtime 推理请求不能动态指定上游地址。
- 端口冲突：Gateway 启动前预检查并在 listen 错误转换明确 `PORT_IN_USE` 诊断（含 host:port），不自动换端口、不结束占用进程；`--port 0` 自动化测试保留。

## 5.1 启动脚本与窗口生命周期

- `start.cmd` 在前台启动 `node server.mjs`，保留命令行窗口；不派生后台服务进程。
- `server.mjs` 注册 `SIGINT`、`SIGTERM`、`SIGHUP`、`SIGBREAK`：关闭控制台窗口/Ctrl+C/Ctrl+Break 时调用 `gateway.stop()` 安全停止 Worker、自有托管 Runtime 进程与 HTTP Server；`process.on('exit')` 再做一次仅限自有直接子进程的同步兜底清理（`forceStopSync`，不触碰他人进程）。
- `stop.cmd` 作为可选方式通过管理员登录 + CSRF 调用 `/api/gateway/shutdown`；窗口正常退出码为 0，启动失败窗口会暂停以便读取错误。
- Windows 快捷方式可指向 `start.cmd`；快捷方式在仓库外创建，不包含任何账号数据或密钥。

## 5.2 HTTP Client 可靠性

- `fetchJson()` 超时计时器覆盖连接建立、等待响应头、流式读取响应正文和 JSON 解析前完整读取；响应正文使用 `Response.body.getReader()` 分块累计字节，任一块使累计超过 `maxResponseBytes` 时立即取消 reader/响应流并抛 `provider_response_too_large`；非 2xx 错误响应体同样上限。
- 错误码：`provider_timeout`（超时 504）、`client_cancelled`（客户端取消 499）、`provider_unreachable` / `provider_network_error`（网络错误 502）、`provider_invalid_json`（无效 JSON 502）、`provider_response_too_large`（响应过大 502）、`provider_redirect_blocked`（重定向 502）、HTTP 分类错误；错误消息经脱敏，不回显请求认证头或密钥。
- `openUpstreamStream()` 区分首包/响应头超时（`timeoutMs`）与流式空闲超时（`streamIdleTimeoutMs`，默认同超时但每收到一个 chunk 重置），正常长文本持续输出不会被总时长截断；客户端断开通过 `cancel`/AbortSignal 取消上游流并标 `client_cancelled`；异步生成器按消费者读取速度产出 chunk，支持下游背压；非 2xx 响应体读取同样受大小上限约束。

## 5.3 Provider 刷新、退避与熔断

- 每个 Provider/Runtime 实例独立维护：`lastSync`、`lastRefreshAttempt`、`lastError`、`lastErrorAt`、`consecutiveFailures`、`nextRetryAt`、`circuitState`（`closed`/`half_open`/`open`）、`health`；自动重试计数与预算窗口按实例保存。
- 失败刷新：`consecutiveFailures++`，按 `providerRetry` 策略计算有限指数退避 + 随机抖动（默认 `failureThreshold=3`、`baseDelayMs=500`、`maxDelayMs=30000`、`jitterRatio=0.2`、`maxAutoRetries=5`、`budgetWindowMs=600000`）；达到阈值进入 `open`；冷却到期后只允许一个半开探测；达到自动重试预算后等待预算窗口重置。
- `ensureFresh()` 只考虑当前活动实例（enabled 且运行/已连接，不含 failed/stopped/disabled），并逐实例检查 `nextRetryAt`、熔断状态和预算；同一实例并发刷新共用 in-flight Promise；失效 Provider 不会在每个 `/v1/models` 或推理请求时重复探测。熔断/失败时保留最后已知模型目录（管理员可见）但标 `stale`/`available=false`，`/v1/models` 过滤，路由返回明确错误；管理员手动 test/refresh 可绕过自动冷却但不绕过同实例并发去重。
- 单 Provider 失败只影响自身模型可用性与状态，不影响其他 Provider/Worker/Runtime、管理面板或 `/v1/models` 整体返回 200（返回仍可用的其他来源模型）。
- Provider/Worker/Runtime 操作返回统一 `{ ok, action, status, worker/provider/runtime, error? }`；失败 HTTP 状态与结果一致（如 Worker 启动非 `running && ipc=ready` 返回非 2xx、停止后进程仍存活返回 500、Provider/Runtime 连接失败返回 502/409 等）。

## 5.4 优雅关闭与进程生命周期

- `Gateway.stop()` 幂等（同一 Promise，重复信号/调用只执行一次）：1) 置 `shuttingDown=true`，新到达请求直接 503 `gateway_shutting_down`；2) 调用 `httpServer.close()` 停止接受新连接并 `closeIdleConnections()`；3) 等待活动请求/SSE 在 `gateway.shutdownDrainTimeoutMs`（默认 10000ms）内排空；4) 超时后调用 `closeAllConnections()` 强制关闭并把被中止的请求数/连接数记录到 `shutdownStats` 与事件日志；5) 排空/强关后停止 Worker、Cloud Provider 和 Gateway 自有托管 Runtime；6) 完成 HTTP 关闭与 PID 清理。
- `HostedRuntimeProcess` spawn 后立即注册 error/exit 监听，身份捕获失败时通过本次 spawn 返回的直接 ChildProcess 句柄清理并等待真实 exit（SIGTERM 后必要时 SIGKILL）；若仍退出失败，保留 `cleanupPending=true` 与 PID/子进程句柄，禁止再次启动该 Runtime，`shutdown()` 继续清理，`forceStopSync()` 覆盖所有已知 Gateway 自有子进程；外部 Runtime 永不被清理。
- Worker 身份捕获失败同样清理直接子进程；失败状态若仍有存活 PID 会保留 PID/句柄与 identity 以便重试 stop/force 清理，不伪报 stopped；停止超时先 SIGTERM 再验证身份的 SIGKILL，仍存活返回失败。

## 5.5 事务持久化与配置诊断

- `src/security/atomic-file.mjs`：写入临时文件 → 回读校验 → 创建带时间戳备份 → 原子 rename；支持可注入文件系统用于故障测试。
- Provider/Secret Store 跨文件事务：先校验/构造新配置，快照旧配置文件与加密密钥库原始条目；按顺序提交密钥库与 Provider 配置，任一失败回滚已改文件与本进程内存/缓存；若回滚也失败抛 `PROVIDER_TRANSACTION_PARTIAL_FAILURE`（`partial_failure`，附带 `rollbackErrors`），不静默成功。完成持久化后才提交内存 `entries`/运行状态。
- `ProviderSecrets.set/delete` 不先永久修改内存/缓存，写入成功后才更新 `_data`/cache；失败保持原值；损坏的加密库抛 `SECRET_STORE_UNREADABLE` 且不覆盖。
- `WorkerManager.setAutoStart` 先原子持久化 `worker-state.json` 成功后才修改 `worker.autoStart`，失败抛 `WORKER_STATE_PERSIST_FAILED` 并保持内存不变；状态文件损坏/结构错误/读取失败保留原文件，`stateStatus` 报 `unreadable`，后续写入拒绝（`WORKER_STATE_UNREADABLE`），管理状态返回 `configDiagnostics.workerState`。
- `ProviderManager` 加载配置：缺失/空文件 vs 损坏文件明确区分；顶层损坏抛/记录 `PROVIDER_CONFIG_UNREADABLE`，实例列表为空但启动不崩，所有修改因禁止覆盖而失败并保留原文件；单条记录无法解析时保留原始记录，在 `configDiagnostics.providerConfig.errors`（索引、id、错误码/消息）报告，后续保存保留该原始记录不静默丢失。管理面板顶部横幅、日志与诊断页、设置页均显示配置诊断。
- 配置严格校验：`enabled`/`autoStart`/`autoStartWorkers`/`hosting.enabled` 等必须为 JSON 布尔；`gateway.port`、`timeoutMs`、`streamIdleTimeoutMs`、`maxRequestBodyBytes`、`maxLogLines`、`readyTimeoutMs`、`stopTimeoutMs`、`shutdownDrainTimeoutMs` 等要求有限数字且在合理范围内，拒绝 NaN/Infinity/负数/越界/错误类型。默认管理员密码由 `scripts/init-local.mjs` 首次安装设为 `admin`，实际已有安装以备份+原子替换仅同步 `adminPassword`；登录失败来源级渐进延迟（上限、自动过期、不永久锁死）与脱敏日志拒绝暴力尝试。

## 5.6 管理面板（第四轮）

- 结构：左侧 236px 分组导航（总览 / 来源管理 / 模型与接入 / 运维，可折叠、移动端抽屉）+ 顶部工具栏（面包屑、Gateway 状态、监听地址、会话状态、刷新、主题）+ 主内容；独立详情页 `/kernels/{id}/`、`/providers/{instance-id}/`、`/runtimes/{id}/`，URL 同步 `history.pushState` 并支持前进/后退/刷新恢复；详情返回按钮回到对应来源列表。
- 视觉：`public/css/app.css` 统一 design tokens（背景/面板/侧栏/边框/文本/品牌色/成功/警告/危险/圆角/阴影/间距/字体），默认浅色纸感蓝、深色主题、经典暖色纸感主题；主题写入 `localStorage` 并跨刷新保留；中文状态标签+状态点，区分启用/禁用/运行/停止/启动/连接/健康/异常/降级/不可用/过期/等待重试/熔断。
- 交互：Operation Center 显示当前/最近操作对象、阶段、实际耗时、成功/失败/错误原因，可取消仅客户端等待类操作；Provider/Runtime/Worker 卡片与详情页提供分类操作；Cloud API 明确说明无独立 OS 进程；Runtime 明确区分“断开连接（不停止进程）”与“停止托管进程（仅自有验证进程）”；删除/停止托管进程带明确确认；危险操作/表单有 label/aria-label/title/focus-visible/aria-live。
- 数据读取保护：后台每 5 秒轮询状态/当前详情，轮询不重绘模型筛选/表格，不覆盖已打开编辑器的表单（编辑时暂停轮询），读取失败保留最后一次成功数据并显示 stale 提示与手动重试；初始加载失败与真正空列表区分；详情加载失败页面提供重试与返回来源列表。

## 6. 配置与持久化

- `config/gateway.example.json`：默认 `port=18787`、`autoStartWorkers=false`、`shutdownDrainTimeoutMs=10000`、Worker `autoStart=false`、storage 含 `workerStateFile`；可选根级 `providerRetry`（见 5.3）。
- `config/gateway.json`（Git 忽略）：本机端口迁至 18787、`autoStartWorkers=false`，密钥引用不变。
- `data/providers.json`：版本 1，仅配置与 secret 引用（含 `enabled`、`autoStart`、`hosting`、`streamIdleTimeoutMs`），无明文 Key；事务化临时文件+校验+备份+原子替换，失败回滚。
- `data/provider-secrets.json`：DPAPI/AES-GCM 加密库；写失败保持内存/磁盘原值，保留 `.bak-*` 备份。
- `data/models.json`：模型缓存（version 2）。
- `data/worker-state.json`：Worker autoStart 策略覆盖（version 1）；损坏保留原件并禁止覆盖写入。

## 7. 日志与诊断

- ProviderManager 生命周期日志格式：时间戳 + `[cloud-api|local-runtime]` + `id=...` + `action=...` + `status=...` + `code=` + `ms=`。
- API 日志：时间戳 + `[api]` + `action=` + path + `provider=` + `type=` + `model=` + `status=` + `ms=`。
- Worker 日志/状态事件带时间戳与 workerId；所有日志经 `redactString` 脱敏（API Key、Token、Cookie、Authorization、OAuth 凭据、内部 HMAC）。
- `/api/gateway/status` 返回 `recentErrors`、`recentEvents`、三类管理单元状态、`providerSummary` 与模型汇总；Provider/Runtime 详情页有独立日志/错误显示。


## 5.7 第五轮：运行一致性、异步竞态与交互

- **托管 Runtime 生命周期事务**：`setEnabled(false)` 与 `remove()` 对 Gateway 自有进程改为“先停进程 → 再持久化 → 失败补偿”；停止失败返回 `RUNTIME_STOP_FAILED` 且不改配置；持久化失败尝试重启并验证，补偿失败返回 `RUNTIME_TRANSACTION_PARTIAL_FAILURE`（`partial_failure`）并保留 PID/identity/cleanupPending。外部 Runtime 永不停止。
- **运行中托管配置保护**：`ProviderManager.update()` 检测自有进程存活时，对 `baseUrl`、`hosting.command/args/cwd/env/envRefs`、`enabled` 变更返回 `RUNTIME_STOP_REQUIRED`（409），避免配置与实际 OS 进程不一致；非关键字段仍可编辑；生命周期操作用 `_lifecycleBusy` 去重，冲突返回 `PROVIDER_OPERATION_CONFLICT`。
- **前端异步竞态**：`loadModels()` 递增请求序号、280ms 防抖、AbortController，旧响应/失败忽略；`refreshStatus()` 返回 `{ok, skipped, error}` 并维护 in-flight Promise，跳过不当成功；`performOperation()` 同时检查响应 `ok` 字段，区分 success/failed/partial_failure/cancelled_wait/pending_confirmation/stale。
- **统一 Modal Controller**：焦点进入、Tab/Shift+Tab 循环、Esc 策略关闭、背景 `inert`、焦点栈与恢复、危险操作统一确认弹窗（对象名/ID/影响范围/确认前重查状态）；移动端抽屉键盘与焦点管理。
- **详情局部更新**：编辑/焦点/脏状态期间仅更新状态/健康/PID/错误/时间字段，不重建 DOM，保留输入、光标、滚动、筛选与展开状态；日志独立刷新保留滚动。
- **管理员密码迁移**：`scripts/migrate-admin-password.mjs`（`npm run migrate:admin-password -- --apply`）显式设置 `adminPassword='admin'`，只改该字段、先备份、严格校验、临时文件校验+原子替换、失败保留原文件、不输出密钥；`init-local.mjs` 不重置已有密码。

## 5.8 第六轮：控制面升级

- **数据目录单实例锁**（`src/process/instance-lock.mjs`）：`server.mjs` 在创建 Gateway 前用 `O_EXCL` 写 owner 锁（`data/gateway.pid`，含 pid/instanceToken/cwd/processCreatedAt/processExe/port）；启动失败与退出只按 token 释放；陈旧锁移到 `*.stale-*`；不可读/无法判定拒绝启动。
- **Lifecycle Coordinator**（`src/providers/lifecycle-coordinator.mjs`）：keyed lock（`provider:<id>` / `worker:<id>`）+ `AsyncLocalStorage` 重入、idempotencyKey 重放、coalesce 去重、deadline、诚实取消、shutdown 拒绝、有界操作记录；`WorkerManager` 与 `ProviderManager` 全部生命周期方法接入。状态机表与 desired/observed 分离见 `docs/STATE_MACHINES.md`。
- **异步栅栏**：`ProviderManager._assertRefreshFence`（entry 身份、revision、enabled）+ `ModelRegistry` epoch/fence（`syncProvider/syncWorker/markProviderUnavailable` 接受 `{epoch,fence}`；`removeProvider` 递增 epoch 并清空）。Registry 持久化改用 `atomicWriteJsonFile`（临时文件+校验+备份）。
- **后台刷新调度与推理隔离**：`src/routing/refresh-scheduler.mjs`（`maxConcurrent/modelRefreshQueueMax/retryBudget`、`classifyRefreshError`、重试状态）；`Gateway.scheduleBackgroundModelRefresh()` 依据 TTL/失败恢复与 `ProviderManager._canAutoRefresh` 选定候选并在后台调度；`/v1/models` 与 `/v1/*` 立即使用当前 Registry 快照。`src/server/concurrency.mjs` 的 `InferenceGate` 按 Provider 限制并发与 SSE、排队超时，超载 `provider_overloaded`/`provider_queue_timeout`。
- **HTTP 加固**：`Gateway.start()` 设置非零 `requestTimeout/headersTimeout/keepAliveTimeout/maxHeadersCount/maxRequestsPerSocket/connectionsCheckingInterval`；入站计数区分全局与管理员池；每请求 `x-request-id` 与 HTTP 指标；`/healthz` 精简、`/readyz` 按启动/关闭/配置可读性判定。出站 `src/providers/network-policy.mjs` 在每次 `listModels/testConnection/invoke` 前执行（`ProviderManager._enforceNetwork`）。
- **Operation Manager & Metrics**：`src/server/operation-manager.mjs` 与协调器共享；`src/observability/metrics.mjs` 有界标签计数器/仪表/直方图；端点见 `docs/OBSERVABILITY.md`。
- **前端模块化**：`public/js/app.js` 迁移为 ES Module 入口，拆分 `public/js/core/*`、`public/js/components/*`、`public/js/views/*`；`router.mjs` 提供 `/js/*` 与 `/css/*` 静态模块；新增 AdaptivePoller、服务端操作中心、模型分页/批量/导出、命令面板与总览异常列表。
