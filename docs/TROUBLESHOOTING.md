# 故障排查

更新时间：2026-12-18（第五轮）

> 不要打印、提交或外发 `data/secrets.json`、`data/provider-secrets.json`、Worker 账号数据、Cookie/Token/CSRF。查看密钥文件时只看键名/状态，不输出值。修改任何配置前先停 Gateway 并备份 `data/` 与 `config/gateway.json`。

## 1. 管理员登录

### `429 login_rate_limited` / 登录被限速
- 原因：首次安装默认管理员密码为 `admin`，连续失败会按来源渐进延迟（默认前 2 次失败免费，第 3 次后从 250ms 起指数增长，最大 30s；5 分钟失败窗口自动过期，不永久锁死）。
- 处理：等待 `Retry-After` 秒后重试；若密码已忘记/改错，停止 Gateway 后修复 `data/secrets.json` 的 `adminPassword`（保留其他字段）再启动；若要把已有安装密码显式设回默认 `admin`，执行 `npm run migrate:admin-password -- --apply`（只改该字段、先备份、原子替换、不打印密钥），不要用脚本暴力尝试。
- 日志：查看管理面板“日志与诊断”或控制台 `[admin-auth] login failed/rate limited`，日志不含密码、Cookie、Session Token、CSRF Token。

### 默认密码风险
- 首次安装 `node scripts/init-local.mjs` 生成的 `data/secrets.json` 中 `adminPassword` 为 `admin`；登录后请修改为自定义密码并重启 Gateway。已有安装同步 `adminPassword` 前应备份原文件（本轮本机已生成带时间戳备份）。

### 无法启动：`gateway.host must be loopback`
- Gateway 只允许绑定 `127.0.0.1` / `::1` / `localhost`；配置 `0.0.0.0`、局域网 IP、公网 IP 会被拒绝。改回回环地址。

## 2. 配置/密钥/状态文件损坏

### Provider 配置或 Worker 状态文件不可读（`PROVIDER_CONFIG_UNREADABLE` / `WORKER_STATE_UNREADABLE`）
- 行为：保留原文件，不覆盖；ProviderManager 启动不崩但拒绝所有配置修改；管理面板顶部红色横幅、日志与诊断页、设置页显示错误与文件路径。
- 处理：停 Gateway，备份损坏文件，修复 JSON（或参照 `config/gateway.example.json` / 空 `{ "version": 1, "providers": [] }` / `{ "version": 1, "workers": {} }`）；不要直接让程序覆盖损坏文件。
- 单条 Provider 记录无效：诊断显示记录下标/id/错误码；该原始记录保留在文件中，其他实例仍可管理。修复原记录或手动移除后再保存。
- 备份：原子写失败/成功可能在 `data/` 下留下 `*.bak-*` / `*.config-bak-*` 时间戳备份，Git 忽略，不要外发；确认配置正确后按需本地保留。

### 事务失败 `partial_failure`（`PROVIDER_TRANSACTION_PARTIAL_FAILURE`）
- 含义：跨 Provider 配置与密钥库的更新失败，且回滚也遇到文件系统错误；错误含 `rollbackErrors`。
- 处理：立即停止 Gateway，备份 `data/providers.json`、`data/provider-secrets.json` 及其 `.bak-*`，对照最近备份恢复并检查磁盘权限/空间；不要继续写入。

### 密钥库无法解密（`SECRET_CRYPTO_FAILED` / `SECRET_DECRYPT_FAILED`）
- Windows DPAPI 绑定当前用户；换用户/复制到另一台机器无法解密，需要重新录入 Provider Key。非 Windows 需正确设置 `AIGW_SECRET_MASTER_KEY`。不要把明文密钥写入配置。

## 3. 端口与启动

- `PORT_IN_USE` / `EADDRINUSE`：占用端口失败，不会换端口、不会杀占用进程；用 `netstat -ano | findstr :18787` 查占用者，停掉自己的旧 Gateway 或修改配置 `gateway.port`（仍需回环）。不要杀陌生进程。
- 窗口关闭：`start.cmd` 保持窗口前台；关闭窗口应触发优雅停止；若异常残留，检查日志并确认 PID 后由用户处理。

## 4. Provider 失效/熔断/重试

- 卡片显示 `等待重试` / `熔断中` / `连续失败 N 次` 与 `nextRetryAt`：说明自动刷新连续失败，已启用指数退避/有限预算/熔断，冷却期间 `/v1/models` 和推理不会反复探测上游。
- 模型从 Agent `/v1/models` 消失但管理员“模型目录”仍有 stale 记录：这是保护行为，避免伪造可用；检查 Provider 密钥/额度/URL/网络后，点击管理员“测试连接”或“同步模型”可立即绕过冷却；成功后熔断与失败计数清零，模型恢复。
- 手动同步失败：看 Operation Center 错误码与 Provider 详情“最近错误/操作日志”；常见 `provider_auth_error`（401/403）、`provider_rate_limited`（429）、`provider_timeout`（504）、`provider_unreachable`（网络）、`provider_invalid_json`、`provider_response_too_large`。
- `provider_response_too_large`：上游响应超过 `maxResponseBytes`（默认 8MiB JSON/错误体），读流阶段已中止；检查上游或更换端点，不要盲目放大限制。
- 流式生成被中断：区分首包超时 `timeoutMs` 与流式空闲 `streamIdleTimeoutMs`；若正常长输出在空闲期间无任何数据块会触发 `provider_timeout`；若客户端断开是 `client_cancelled`（不是 Provider 故障）。推荐保持 `streamIdleTimeoutMs` 不低于实际模型首字延迟。

## 5. Worker / Runtime

### Worker 启动失败返回 500/502
- 查看 Worker 详情最近错误/日志、Operation Center 错误；常见原因：命令不存在、Python/Go 环境、dataDir 无法创建、ready 超时、IPC 初始化失败、身份捕获失败。启动成功标准是 `process=running && ipc=ready`，失败后可能保留了存活 PID 供安全清理；不要手工杀陌生进程。
- `worker_stop_failed`：停止请求超时后进程仍存活；Gateway 保留 PID/identity 以便重试或以关闭 Gateway 时强制清理。确认进程归属后再处理。

### Runtime 连接失败 / 端口冲突
- `runtime_disconnected`：Runtime 未连接，先在管理面板连接并同步模型。
- `RUNTIME_PORT_IN_USE`：托管启动前检测到目标端口被占用；不会结束占用进程。释放端口或改 Runtime `baseUrl`/参数。
- `RUNTIME_PROCESS_NOT_OWNED`：该 Runtime 服务不是 Gateway 启动的自有进程，拒绝 host/stop；外部服务请自行停止或用 `disconnect` 只断开路由。
- `cleanupPending` / `RUNTIME_PROCESS_BUSY`：上次托管进程身份捕获失败或拒绝退出，Gateway 仍保留其 PID/句柄等待清理；不会启动新进程；检查日志/进程并重启 Gateway 或管理员处理。
- 删除 Runtime：界面确认框说明是否包含 Gateway 自有托管进程；外部进程永不被删除动作结束。

## 6. 轮询/界面

- 顶部/内容区出现 `数据读取失败…页面保留最后一次成功读取的数据`：说明轮询 `/api/gateway/status` 失败，页面故意不剪掉最后成功列表；检查 Gateway 是否仍在、网络/控制台日志，点击“重试读取”。
- 空列表 vs 加载失败：初始加载失败显示错误+重试按钮；真正空来源显示空状态说明。
- 详情刷新：5 秒轮询更新详情；编辑弹窗打开时暂停轮询，不会重置正在输入的表单；模型表不在后台轮询中重绘。
- 主题保存在浏览器 `localStorage` (`aigw-theme`)；清除即可回到浅色默认。
- 小屏：≤900px 侧栏变抽屉，点左上菜单按钮打开，点遮罩关闭；表格在容器内横向滚动。

## 7. 日志与诊断位置

- 管理面板：总览“最近错误/最近活动”、日志与诊断“配置与状态文件诊断”、各实例详情日志、Operation Center 结果。
- 控制台：`start.cmd` 窗口输出；日志经 `src/security/redaction.mjs` 脱敏。
- 本机文件：`logs/`（如启用），`data/*.bak-*`、`data/providers.json`、`data/worker-state.json`（不提交/外发）。


## 第五轮新增故障与处理

### 运行中修改托管 Runtime 配置报 `RUNTIME_STOP_REQUIRED`（409）
- 原因：Gateway 自有托管进程正在运行，修改 `baseUrl`/`hosting.command/args/cwd/env/envRefs`/`enabled` 不会影响已启动的 OS 进程，会导致配置与实际进程不一致。
- 处理：先执行“停止托管进程”（仅 Gateway 自有、验证 PID/路径/创建时间），再修改配置并重启；非关键字段（显示名、超时、模型管理输入）可直接修改。

### `RUNTIME_TRANSACTION_PARTIAL_FAILURE` / `PROVIDER_OPERATION_CONFLICT`
- `RUNTIME_TRANSACTION_PARTIAL_FAILURE`（`partial_failure`）：禁用/删除托管 Runtime 时进程已停止但配置写入失败，且重启补偿也失败。检查托管卡片的 PID、`cleanupPending`、退出原因与配置/密钥备份；按实际状态处理，不要反复保存覆盖。
- `PROVIDER_OPERATION_CONFLICT`（409）：同一实例正在执行其他生命周期操作。等待 Operation Center 中该实例的操作完成后重试。

### 操作结果显示“失败/部分完成”而不是成功
- 第五轮起所有写操作同时检查 HTTP 状态与响应 `ok` 字段：HTTP 200 但 `{ok:false}` 也显示失败；回滚失败显示部分完成；取消客户端等待显示“已取消等待”并重读真实状态。无需处理即可看到真实结果；按错误码提示的后续动作执行。

### 弹窗/抽屉焦点异常
- 弹窗打开后焦点进入弹窗、Tab/Shift+Tab 在弹窗内循环、Esc 关闭并回到触发元素；背景 `inert` 不可交互。若焦点异常，确认浏览器支持 `inert`（Chrome 159 已支持）；移动端抽屉同理，Esc/遮罩/导航会关闭并把焦点还给菜单按钮。

### 模型搜索结果“跳回旧结果”
- 第五轮起搜索有 280ms 防抖、递增请求序号与 AbortController；旧请求即使晚返回或被取消失败也不会覆盖最新结果。若仍异常，检查浏览器控制台是否有脚本错误，或用详情页模型筛选（局部、无网络竞态）确认。

## 第六轮新增故障排查

- **`INSTANCE_LOCKED`**：同一数据目录已有 Gateway 在运行。诊断行包含占用方 pid/port/cwd/acquiredAt；不要删除锁文件，先停止占用进程（`stop.cmd` 或管理 API `/api/gateway/shutdown`）。
- **`INSTANCE_LOCK_UNRESOLVED`**：锁属主 PID 仍存活但无法验证身份（例如旧格式 `{pid,startedAt}` 或身份查询失败）。确认没有 Gateway 进程后手动移除 `data/gateway.pid` 再启动；`data/gateway.pid.stale-*` 是可恢复的陈旧锁备份，不是活动锁。
- **`PROVIDER_OPERATION_CONFLICT`（409）**：同实例正在执行其他生命周期操作；响应含 `operationId`。在 `/api/gateway/operations` 或 `GET /api/gateway/operations/:id` 查看 `activeAction`。刷新/测试进行中会 in-flight 合并而不是 409。
- **`STALE_REFRESH_RESPONSE`（409）**：模型刷新期间实例被更新/启停/删除或 Registry epoch 变化，旧结果被丢弃（不会复活已删模型）；重新同步即可。
- **`gateway_shutting_down`（503）**：Gateway 正在关闭，生命周期操作与新请求被拒绝；等待现有请求排空后重新启动。
- **`provider_overloaded`（429）/`provider_queue_timeout`（503）**：该 Provider 推理并发/排队或全局 SSE 上限触发，响应带 `Retry-After`；其他 Provider 与管理 API 不受影响。可调整 `limits.providerMaxConcurrentRequests/providerQueueMax/maxConcurrentSse`。
- **`overloaded`（503）**：入站全局并发或管理员池达到上限（`limits.maxConcurrentRequests/maxAdminConcurrentRequests`），带 `Retry-After: 1`。
- **`provider_address_blocked`**：出站地址为特殊用途/私网地址。官方 Provider 与普通自定义 Provider 默认拒绝私网/链路本地/元数据地址；可信私网端点需在 Provider 配置 `networkPolicy.allowPrivateAddresses: true`。
- **`/readyz` 503**：查看 `reasons`（`not_started`/`shutting_down`/`provider_config_unreadable`/`worker_state_unreadable`）；修复配置/状态文件后恢复。
- **刷新后操作中心空白或记录消失**：`GET /api/gateway/operations` 是权威来源；OperationManager 仅保留最近 200 条内存记录（重启清零），前端仅隐藏用户点 ✕ 忽略的条目与 10 分钟前已完成的记录。
- **慢请求/慢头测试**：`gateway.headersTimeoutMs` 与 `requestTimeoutMs` 非零，且 `connectionsCheckingInterval` 自动对齐到头超时的一半（50ms–1000ms），慢头会在超时后被关闭/返回 408/400。
