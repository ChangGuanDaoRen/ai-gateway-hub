# 可观测性说明（第六轮）

实现：`src/observability/metrics.mjs`、`src/server/gateway.mjs`、`src/server/router.mjs`、`src/server/api-router.mjs`。

## 1. 端点与语义

| 路径 | 认证 | 语义 |
|---|---|---|
| `/healthz` | 无 | **存活**检查：`{ok, service, version, pid, uptimeMs}`（不再暴露 Worker/模型细节） |
| `/readyz` | 无 | **就绪**检查：`200 {ready:true}`；未启动/关闭中/provider 配置不可读/worker 状态不可读时 `503 {ready:false, reasons:[...]}` |
| `/api/gateway/metrics` | 管理会话 | 进程、HTTP、推理闸、刷新调度、Provider、Worker、操作汇总 |
| `/api/gateway/operations` | 管理会话 | 服务端权威操作列表（`GET`，支持 `status/resourceId/resourceType/limit`）；`POST` 接受 `{resourceType,resourceId,action,params,idempotencyKey}` 分派白名单操作并返回 `operationId` |
| `/api/gateway/operations/:id` | 管理会话 | 单操作详情（`404 operation_not_found`） |
| `/api/gateway/operations/:id/cancel` | 管理会话 | 取消请求：`200 {ok:true,status:'cancelling'}` / `409 operation_already_finished` / `409 operation_not_cancellable` |
| `/api/gateway/status` | 管理会话 | 既有状态接口新增 `readiness`、`operations`（最近 50 条）、`refreshScheduler`、`inferenceGate`，Provider 摘要新增生命周期字段与 `metrics` |

## 2. requestId 与日志

- 每个入站 HTTP 请求生成 `crypto.randomUUID()`，写入响应头 `x-request-id`，并挂到 `req.requestId`。
- `/v1` 推理日志包含 `reqId=`；Provider/Worker 生命周期日志包含 `operationId`（协调器日志 `[ops] <operationId> <resource> <action> -> <status>`）。
- 所有日志继续经过 `redactString`；操作记录只保存脱敏元数据和摘要，不保存请求体、API Key、Token、Cookie、Session、CSRF。

## 3. 指标清单

HTTP（`http` 段，`MetricsRegistry`）：

- `http_requests_total{route,method,status_class,outcome}`：route 归类为 `api_models|api_inference|admin|health|other`；outcome=`completed|aborted|overloaded`。
- `http_request_duration_ms{route}`：固定桶直方图（5ms…300000ms），含 `count/sum/avg/min/max/bucketCounts`。
- `http_requests_aborted_total{route}`。
- `sse_connections_total`、`sse_requests_cancelled_total`、`sse_active_streams`（gauge）。
- `provider_rate_limited_total{provider}`、`provider_request_errors_total{provider,code}`、`provider_inference_duration_ms{provider}`。

Gateway 段：`activeRequests`、`adminActiveRequests`、`connections`、`sseActive`、`shuttingDown`、`shutdownStats`。

推理闸（`inferenceGate`）：`sseActive/maxConcurrentSse/perProviderMax/perProviderSseMax/queueMax/queueWaitMs/rejected/timedOut`，每 Provider `{active,sseActive,queued,peakActive,totalRequests,totalRejected}`；每 Provider 内部还记录 `metrics:{requests,errors,rateLimited,activeRequests,activeStreams,totalLatencyMs,lastSuccessAt,lastFailureAt}`。

刷新调度（`refresh`）：`active/queuedManual/queuedAuto/inFlight/retryBudgetRemaining/retryBudget/counters{started,completed,failed,rejected,skipped,saturated}` 以及每来源 `{consecutiveFailures,nextAttemptAt,lastSuccessAt,lastFailureAt,lastErrorCode,permanent,blockedReason}`。

进程段（`process`）：`memory{rss,heapTotal,heapUsed,external,arrayBuffers}`（采样值）、`uptimeSec`、`eventLoopLagMsMean`（`monitorEventLoopDelay` 20ms 分辨率）、`activeHandles`（仅采样数量）。

操作段（`operations`）：active 数、记录数、按状态计数。

标签基数：每个 label key 最多保留 64 个不同值，超出归并到 `_other`；不把任意模型 ID/请求 ID 作为标签。

## 4. 已知边界

- 指标为进程内内存态，重启清零；不接入外部 TSDB/OTel Collector。
- 直方图为固定桶近似，p50/p95 由桶边界估算（压力脚本另用客户端真实延迟排序计算 p50/p95/p99）。
- `activeHandles`/`connections` 是采样读数，不是精确长期趋势；无外部日志聚合。
