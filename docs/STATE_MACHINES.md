# 生命周期状态机与并发协调（第六轮）

实现：`src/providers/state-machine.mjs`、`src/providers/lifecycle-coordinator.mjs`、`src/providers/provider-manager.mjs`、`src/workers/worker-manager.mjs`、`src/workers/base-worker.mjs`。

## 1. Cloud Provider（`cloud-api`）

状态集合：`disabled` / `stopped` / `starting` / `running` / `failed` / `degraded`

| from \ to | disabled | stopped | starting | running | failed | degraded |
|---|---|---|---|---|---|---|
| disabled | ✓ | ✓ | ✓ | ✓ | ✓ | – |
| stopped | ✓ | ✓ | ✓ | ✓ | ✓ | – |
| starting | ✓ | ✓ | ✓ | ✓ | ✓ | – |
| running | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| failed | ✓ | ✓ | ✓ | ✓ | ✓ | – |
| degraded | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

非法迁移（例如 `stopped → connected`、或出现非本 kind 的状态）由 `assertTransition()` 抛 `INVALID_STATE_TRANSITION`。

## 2. Local Runtime（`local-runtime`）

状态集合：`disabled` / `disconnected` / `connecting` / `connected` / `disconnecting` / `failed`

| from \ to | disabled | disconnected | connecting | connected | disconnecting | failed |
|---|---|---|---|---|---|---|
| disabled | ✓ | ✓ | ✓ | ✓ | – | ✓ |
| disconnected | ✓ | ✓ | ✓ | ✓ | – | ✓ |
| connecting | ✓ | ✓ | ✓ | ✓ | – | ✓ |
| connected | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| disconnecting | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| failed | ✓ | ✓ | ✓ | ✓ | – | ✓ |

典型流程：`disconnected → connecting → connected`；断开 `connected → disconnecting → disconnected`；失败 `connecting → failed`；手动停止/删除托管进程前先停进程再持久化（第五轮语义保留）。`running` 等 cloud 状态对 local-runtime 非法。

## 3. desiredState / observedState / healthState / reconciliationState / lastOperation

- `desiredState`：**持久化**在 `data/providers.json` 的 `desiredState` 字段；cloud-api 合法值 `running|stopped`，local-runtime `connected|disconnected`。旧配置缺失时按 `enabled` 迁移（enabled cloud → `running`；其余 → `stopped`/`disconnected`）；`enabled=false` 时 runtime 观测值为 `disabled`。
- `observedState`：真实观测状态（原 `runtimeState`，摘要中同时保留 `runtimeState` 兼容字段）。
- `healthState`：`healthy|unhealthy|unknown`（来自 `entry.health.ok`，与状态分离）。
- `reconciliationState`：`idle|reconciling|retrying`（starting/connecting/disconnecting → reconciling；desired 活跃但 observed=failed 或处于退避 → retrying）。
- `lastOperation` / `activeOperation`：来自协调器的最新/进行中操作摘要（含 `operationId`）。
- 显式 `stop`/`disconnect`/`disable` 写入对应的期望停止值；只有 `desiredState` 活跃且处于 failed 时才允许按 `providerRetry` 的指数退避、jitter、`maxAutoRetries` 预算有限恢复（`ProviderManager.ensureFresh` → Gateway 后台刷新调度）。显式停止后不会自动重启；预算耗尽后停止自动探测。

## 4. Worker（`kernel-worker`）

`BaseWorker.status()` 暴露 `desiredState`、`observedState`、`healthState`、`revision`；`_setState()` 仅在 `process` 变化（关键生命周期变化）时递增 `revision`（避免健康/API 细粒度刷新导致模型同步栅栏误伤）。`WorkerManager.start/stop/restart/setAutoStart` 全部通过协调器。

## 5. Lifecycle Coordinator

- `run(options, fn)` / `runSync(options, fn)`：资源键 `${resourceType}:${resourceId}`，同一资源同时仅一个操作；冲突抛 `PROVIDER_OPERATION_CONFLICT`（409，带 `activeOperationId`/`activeAction`）。
- 同资源嵌套（如 enable→refresh、connect→refresh）通过 `AsyncLocalStorage` 识别为同一操作内部调用，不再重复加锁。
- `idempotencyKey`：进行中的同 key 返回同一 Promise；完成结果按 TTL（10 分钟）缓存重放。
- `coalesce: true`（refresh/test）：进行中的同类操作直接复用结果（模型刷新 in-flight 去重）。
- 操作记录字段：`operationId/idempotencyKey/resourceType/resourceId/action/status/stage/startedAt/updatedAt/endedAt/deadline/cancelRequested/cancellable/errorCode/errorMessage/resultSummary`。
- 状态：`accepted → running → (waiting_upstream | reconciling) → succeeded | failed | partial_failure | cancelled`；`cancelRequested` 后进入 `cancelling`。
- 取消语义：`cancel(operationId)` 仅置取消请求并 abort `ctx.signal`；**只有执行函数确实因中止结束**才记 `cancelled`，否则按真实结果记 `succeeded/failed`。`cancellable=false` 的操作取消返回 `operation_not_cancellable`。当前模型刷新把 `signal` 透传到适配器 `listModels`；其他进程型操作（hosted start/stop）不声明可取消。
- 关闭：`coordinator.beginShutdown()` 后新操作（含同步 config 变更）返回 `gateway_shutting_down`（503）；嵌套清理仍可在已有操作上下文内完成。
- 超时：`deadlineMs` 到期 abort；执行函数因 abort 失败时错误码 `operation_timeout`。
- 锁释放：`finally` 路径释放 active 键；进行中/已完成记录有界（协调器 500 条、OperationManager 默认 200 条环形），异常/超时不会留下永久死锁。

## 6. 资源占用与并发矩阵（摘要）

| 操作 | 资源键 | 与同资源其他操作 | 可取消 | 备注 |
|---|---|---|---|---|
| create/update/delete/enable/disable/auto-start/start/stop/test/connect/disconnect/host-start/host-stop/add-model/remove-model | `provider:<id>`（worker 用 `worker:<id>`） | 冲突 409；refresh/test 进行中可按 coalesce 复用 | 否（refresh 可） | 路由层统一映射状态码 |
| refresh-models | `provider:<id>` / `worker:<id>`（refresh-models 走 provider） | 同资源 in-flight 去重；与删除/更新/启停冲突 | 是（透传 signal） | 后台自动刷新另受调度器并发/队列/预算约束 |

## 7. 非法状态保护

- `ProviderManager._setObservedState()` 为唯一观测状态写入入口；`summary()` 不再直接改写观测状态。
- 若迁移非法则抛 `INVALID_STATE_TRANSITION`；补偿路径中如发生异常状态，用 try/catch 记录失败并保留可诊断信息，不伪造成功。
