# ADR：第六轮控制面升级

日期：2026-12-18　状态：已采纳　范围：`C:/tools/ai-gateway-hub`

## ADR-1 单实例锁（数据目录独占）

- 决策：新增 `src/process/instance-lock.mjs`。锁文件 = `data/gateway.pid`（沿用文件名以兼容运维脚本），内容为 JSON owner：`{version, pid, instanceToken, cwd, processCreatedAt, processExe, acquiredAt, host, port, state}`。
- 获取：`fs.openSync(lockFile, 'wx')` 原子独占创建；`EEXIST` 时读取并解析 owner，用 `getProcessIdentity`（PID+可执行路径+创建时间）校验 owner 是否仍存活；PID 不存活或身份不匹配（PID 重用）才判定陈旧。
- 恢复：只对确认陈旧的锁执行"重命名到 `gateway.pid.stale-<ts>` 再 `wx` 重建"，保留现场；解析失败/无法判断/身份查询失败时拒绝启动并给出诊断，不覆盖。
- 释放：仅当当前文件 `instanceToken` 等于自己时 `unlink`；启动失败（端口冲突等）不删别人的锁；进程退出/信号路径同样走 owner 校验。
- 端口启动成功后 `updatePort` 刷新 owner 的 `port`；`--port 0` 也受锁约束（锁在监听之前获取）。
- 兼容性：`data/gateway.pid` 从 `{pid, startedAt}` 变为更完整 JSON，`pid` 字段仍保留；外部脚本若只读 `pid` 不受影响。

## ADR-2 生命周期协调器与状态机

- 决策：新增 `src/providers/lifecycle-coordinator.mjs`：
  - 资源 key = `${resourceType}:${resourceId}`；同一 key 同时只允许一个操作，冲突抛 `PROVIDER_OPERATION_CONFLICT`（409）。
  - 相同 `idempotencyKey` 的重复提交返回同一进行中 Promise / 缓存结果（保留 10 分钟、上限 500）。
  - 使用 `AsyncLocalStorage` 支持同资源嵌套调用（如 enable→refresh）不重复加锁。
  - 每个操作记录 `operationId/resourceType/resourceId/action/status/stage/startedAt/updatedAt/endedAt/deadline/cancelRequested/cancellable/errorCode/errorMessage/resultSummary`，状态：`accepted/queued/running/waiting_upstream/reconciling/succeeded/failed/partial_failure/cancelling/cancelled/unknown`。
  - 取消：`cancel(operationId)` 只置 `cancelRequested` 并 abort 传入的 AbortSignal；只有执行函数确认被中止才转 `cancelled`，否则保持原结果（不把客户端取消等待当成服务端已取消）。
  - `shutdown()` 后新操作返回 `gateway_shutting_down`（503）。
- 接入：`ProviderManager` 的 `start/stop/setEnabled/update/remove/connectRuntime/disconnectRuntime/startHosted/stopHosted/runtimeModelAction/refreshModels/test` 全部经协调器；`WorkerManager.start/stop/restart/setAutoStart` 经协调器。内部互调走 `_impl` 方法。
- 状态机：`ProviderManager` 以 `_setObservedState(entry, next)` 统一迁移并校验迁移表（cloud-api/local-runtime），非法迁移抛 `INVALID_STATE_TRANSITION`（500 记录，不写坏状态）；Worker 用 `BaseWorker._setRuntimeState` 校验。表见 `docs/STATE_MACHINES.md`。
- desiredState：持久化在 `data/providers.json` 的 `desiredState` 字段（合法值按 kind：cloud-api `running|stopped`；local-runtime `connected|disconnected`；disabled 视为 `stopped/disconnected`）。旧配置缺省迁移：enabled cloud-api → `running`；enabled local-runtime → `disconnected`；disabled → 对应停止值。显式 `stop/disconnect/disable` 写入期望值，自动启动/恢复只在 `desiredState` 为运行/连接时进行并受现有退避/重试预算约束。
- 状态字段：`summary()`/`status()` 新增 `desiredState`（持久化值）、`observedState`（实际）、`healthState`（healthy/unhealthy/unknown）、`reconciliationState`（idle/retrying/reconciling）、`lastOperation`。

## ADR-3 revision/epoch 与异步栅栏

- 每个 Provider entry 增加单调 `revision`（配置更新、删除、启停、连接/断开、关键状态变化递增）；`ProviderManager._commitRefresh` 仅在 entry 仍是当前对象、`entry.revision === startedRevision`、`entry.config.enabled`、desiredState 允许、未删除时提交 `registry.syncProvider`。
- `ModelRegistry` 增加 per-provider `epoch`：`removeProvider()` 清空并递增 epoch；`syncProvider/syncWorker` 接受 `{epoch, fence}`，提交前校验 epoch 未变且 `fence()` 为真，否则返回 `{stale:true}` 不写。手动模型/别名在合并时保留（沿用 `mergeManualModels` / `prev.alias`）。
- `syncWorkerModels` 以 `worker.revision` 作为 epoch 并校验 worker 仍存在、仍运行。

## ADR-4 后台刷新调度与 Stale-While-Revalidate

- 新增 `src/routing/refresh-scheduler.mjs`：全局最大并发（默认 2）、单 Provider 并发 1、每 Provider in-flight 去重、有界队列（默认 64）、手动优先于自动、per-provider 退避与全局重试预算（复用 `providerRetry` 策略）、永久错误（配置无效/401/403）不自动重试、429 尊重 `Retry-After`。
- `/v1/models` 与 `/v1/*` 推理：不再 `await ensureModelsFresh()`；读取当前 Registry 快照，后台 `scheduleRefresh()`（不阻塞）；模型 stale/unavailable 不参与路由（沿用 `routeModel`）。管理手动刷新仍同步等待真实结果。
- Gateway 启动时自动来源同步保持异步执行并记录状态，不阻塞监听。

## ADR-5 入站 HTTP 加固与出站 SSRF 策略

- 入站：`gateway.requestTimeoutMs`（默认 30000，非零）、`headersTimeoutMs`（默认 15000）、`keepAliveTimeoutMs`（5000）、`maxHeadersCount`（2000）、`maxRequestsPerSocket`（1000）、`maxConcurrentRequests`（256，超出 503+Retry-After）、`maxAdminConcurrentRequests`（32，独立池）、`maxConcurrentSse`（64）。
- 出站：新增 `src/providers/network-policy.mjs`：
  - 所有 Provider URL 在保存与请求前校验（禁止 userinfo、仅 https，loopback 例外仅 local-runtime/测试）。
  - 解析目标主机（`dns.lookup all`），拒绝特殊地址（未指定、链路本地、组播、保留、广播、云元数据 169.254.169.254）；私网地址仅在 Provider 显式 `networkPolicy.allowPrivateAddresses=true` 或 loopback 时允许；官方预设使用默认公网策略。
  - `redirect: 'manual'` 已禁止自动跟随；3xx 返回 `provider_redirect_blocked`（每一跳不自动跟随，因此不会绕回私网）。
  - 已知限制：Node 内置 fetch（undici）不支持注入自定义 lookup；DNS 静态检查 + 禁止重定向降低但不能完全消除 DNS rebinding；文档如实标注。

## ADR-6 服务端 Operation Manager 与可观测性

- 新增 `src/server/operation-manager.mjs`：内存环形（默认保留 200 条），记录操作并暴露 `POST /api/gateway/operations`（查询/创建受限操作）、`GET /api/gateway/operations`、`GET /api/gateway/operations/:id`、`POST /api/gateway/operations/:id/cancel`。管理动作的响应附 `operationId`。
- 新增 `src/observability/metrics.mjs`：计数器/仪表/直方图（有界标签：路由类别、状态类、providerId 白名单长度上限 64、code 截断），采集 HTTP（count/duration/active/4xx/5xx/aborted/sseActive）、Provider（requests/errors/429/retries/circuit/refresh queue/active streams/lastSuccess/lastFailure）、Worker（状态统计/RPC 派生）、进程（memoryUsage/uptime/eventLoopLag）、shutdown drain。`/api/gateway/metrics` 与 `/api/gateway/status` 输出。
- requestId：每个入站请求 `crypto.randomUUID()`，写入 `x-request-id` 响应头与脱敏日志；`/healthz` 仅存活；`/readyz` 反映 started/!shuttingDown/config 可读。
- 前端：`public/js/` 拆分为 ES Modules（core/api-client、core/store、core/event-bus、core/formatters、components/modal、components/toast、components/confirm-dialog、components/operation-center、views/*），`app.js` 作为入口；模型目录加分页；操作中心消费服务端 Operation API 并支持刷新恢复；新增命令面板（Ctrl+K）。
