# 压力测试报告（第六轮，本机 Mock）

脚本：`tests/stress/stress.mjs`（`npm run test:stress`）
执行时间：2026-12-19T01:21:01Z（UTC，取自报告 startedAt）
环境：Windows 10 LTSC / Node v26.13.1 / 单进程 Gateway + 三个本机 Mock HTTP 上游（无真实云 API、无真实 Runtime 二进制）
配置：`maxConcurrentRequests=512`，`maxAdminConcurrentRequests=32`，`providerMaxConcurrentRequests=24`，`providerMaxConcurrentSse=12`，`maxConcurrentSse=32`，`providerQueueMax=128`，`modelRefreshMaxConcurrent=2`。

> 这是**单次短时**本地 Mock 压力读数，用来验证并发隔离、资源上限和恢复语义，不能据此宣称长时间稳定性。未做数小时浸泡/内存泄漏曲线。

## 读数

| 阶段 | 请求数 | 并发 | 错误/非2xx | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) |
|---|---|---|---|---|---|---|---|
| 非流式 chat（fast/slow 混合） | 240 | 24 | 0 | 45 | 134 | 197 | 201 |
| SSE 流式 chat（5 chunk + [DONE]） | 48 | 12 | 0 | 87 | 102 | 102 | 102 |
| 混合：/v1/models + 管理 status + chat | 120 | 16 | 0 | 16 | 43 | 46 | 47 |
| └ /v1/models p99 | 40 | – | 0 | – | – | 26 | – |
| └ /api/gateway/status p99 | 40 | – | 0 | – | – | 25 | – |

- SSE 全部收到完整 `c0` 与 `[DONE]`（`allSseComplete=true`）。
- 最大并发（客户端观察）：24（阶段1）、12（SSE）、16（混合）；Mock 上游观测峰值 fast=12、sse=12、slow=16（17 为推理闸记录峰值）。
- 失败隔离：fast 被设为 503 后 15 个 fast 请求全部 502（`provider_upstream_error`），同期 15 个 sse 请求全部成功（p99=24ms）；fast 恢复后单请求 200。
- 并发手动刷新突发：同一 Provider 12 个并发 refresh 请求全部 200（由协调器 in-flight 合并为一次实际刷新；`refreshScheduler` 只统计后台自动刷新，故其计数为 0）。
- 优雅关闭：关闭请求发出时 10 个在途 slow chat 全部完成后返回 200（`inFlightCompleted=10`，`drained=true`，abortedRequests=0）；关闭后 `/readyz` 语义为 `ready:false`，reasons 含 `not_started`/`shutting_down`。
- 内存（含测试客户端同进程内分配）：RSS 70.1 → 116.9 MB（+46.8 MB），heapUsed 13.9 → 33.5 MB（+19.6 MB）。注意：压力客户端与 Gateway 同进程，该增量不等于 Gateway 服务端泄漏；未做长期趋势结论。
- 结束后：推理闸各 Provider `active=0`、`sseActive=0`、`queued=0`、`totalRejected=0`；无残留活动操作（operationsActive=0）。

## 复现

```bash
npm run test:stress
# 结果同时写入 temp/stress-report.json
```

## 已知限制

- 全部为本机 Mock 上游；真实 TLS、DNS、代理、上游限速与真实模型延迟未覆盖。
- 单次短跑；没有多轮小时级浸泡、无 GC 强制统计、无多进程同时压测。
