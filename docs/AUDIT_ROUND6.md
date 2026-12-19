# 第六轮系统审计报告（Phase A）

日期：2026-12-18　基线：`1374a8073d8683138d570ed169ec6f9a4e29bcc8`（main = origin/main，工作区干净）

本报告结论均对应具体源码位置；"新发现"指相对第五轮交付状态在本轮审计中新识别的问题。

## 1. 当前系统架构

```
浏览器（管理面板 SPA  public/index.html + public/js/app.js）
      │  HTTP（同源，127.0.0.1:18787，session cookie + X-AIGW-CSRF）
      ▼
┌──────────────────────────────────────────────────────────────┐
│ Gateway（server.mjs → src/server/gateway.mjs）               │
│  http.createServer → handleRequest (src/server/router.mjs)   │
│   ├─ /healthz /login /api/gateway/session|login              │
│   ├─ /v1/*          src/server/api-router.mjs (Bearer API Key)
│   ├─ /api/gateway/providers|runtimes|models  provider-router │
│   ├─ /api/gateway/{workers,status,models,shutdown,...}       │
│   ├─ /admin/<worker>/*  admin-router.mjs → 反向代理到 Worker │
│   ├─ /oauth/*            router.mjs → Worker 回调            │
│   └─ 静态页/SPA 路由                                          │
│  ProviderManager (provider-manager.mjs)                      │
│  WorkerManager   (workers/worker-manager.mjs)                │
│  ModelRegistry   (routing/model-registry.mjs)                │
│  ProviderSecrets (security/provider-secrets.mjs, DPAPI/AES)  │
│  SecretStore     (security/secret-store.mjs)                 │
└───────┬──────────────────────┬───────────────────────────────┘
        │ stdio framed IPC     │ https（内置 fetch）
        ▼                      ▼
 4 个 Worker 进程          Cloud API（OpenAI/Anthropic/Gemini/Azure…）
 workbuddy/qoder/trae/     Local Runtime（loopback HTTP：Ollama/LM Studio/
 codearts（独立进程）        vLLM/llama.cpp；可选 Gateway 托管子进程）
```

## 2. 进程关系

- `server.mjs`：单进程入口；创建 `Gateway`，当前自己写 `data/gateway.pid`（问题见 §11-1）。
- Gateway 进程内：HTTP Listener + ProviderManager + WorkerManager + Registry。
- Worker 子进程：由 `BaseWorker.start()` 通过 `child_process.spawn` 启动（`src/workers/base-worker.mjs:199`），经 `src/ipc/rpc-client.mjs`/`request-manager.mjs` 走 stdio 帧。
- Hosted Runtime 子进程：由 `HostedRuntimeProcess.start()` 启动（`src/providers/local/runtime-process.mjs:238`），PID+身份记录在实例内，停止前 `verifyProcessIdentity` 校验（`src/process/process-identity.mjs:65`），外部 Runtime 不受管理。

## 3. Gateway 请求链路

`server.mjs → Gateway.start()` 创建 `http.createServer` → `handleRequest(app, req, res)`：
`validateHostHeader` → `safePathname` → 静态/登录/会话 → OAuth → `/v1`（API Key）→ 管理路径 `isAdminProtectedPath` → `enforceAdminAccess` → `handleProviderRoute` → `/api/gateway/*` → SPA 路由 → `/admin/*`。
审计发现：`handleRequest` 无 requestId、无全局并发上限、无请求指标（`router.mjs:487`）。

## 4. Worker 生命周期

`BaseWorker`: `start()` → spawn → 等待 ready/health → 状态 `_process/_ipc/_api`；`restart()` → stop+start；`stop()`；自动重启 `_scheduleAutoRestart()` 仅当 `restartPolicy.enabled`。`WorkerManager`（`worker-manager.mjs`）只做 `startAll/startAuto/setAutoStart/shutdown`，**没有 keyed 互斥**：路由层 `POST /api/gateway/workers/:id/start|stop|restart` 直接 `await app.workers.start(id)`（`router.mjs:347-352`），并发请求可同时进入。`BaseWorker._desiredState` 只是内存字符串（`base-worker.mjs:38`）。

## 5. Cloud Provider 生命周期

`ProviderManager`（`provider-manager.mjs`）保存 `entries` Map；运行时状态 `entry.runtimeState` 在 create/update/setEnabled/start/stop/refresh 中直接赋值。`_lifecycleBusy` 仅覆盖 `remove`、`setEnabled` 和 `_assertNotBusy` 的 `update/setAutoStart`，**start/stop/refreshModels/test/connect 等未纳入**。

## 6. Local Runtime 生命周期

`connectRuntime()`（`provider-manager.mjs:1150`）先置 `runtimeState='connecting'`，按 `hosting.enabled` 决定 `hosted.start()` + `_waitForRuntimeReady()` 还是 `adapter.testConnection()`；`disconnectRuntime()`/`startHosted()`/`stopHosted()` 同样直接改写 `runtimeState`，无统一协调。`HostedRuntimeProcess` 自身有身份校验与子进程清理（`_cleanupSpawnedChild`）。

## 7. 模型发现与路由链路

- 管理刷新：`POST /api/gateway/models/refresh` → `Gateway.refreshModels()`（`gateway.mjs:129`）→ Worker `registry.syncWorker()` + `providers.refreshAll()`。
- `/v1/models`（`api-router.mjs:50`）与每个 `/v1/*` 推理请求（`api-router.mjs:117`）都 `await app.ensureModelsFresh()`（`gateway.mjs:142`）→ `providers.ensureFresh(ttl)` + worker `syncWorkerModels()`。**模型发现直接阻塞推理热路径**。
- `routeModel()`（`model-router.mjs:13`）要求记录非 stale 且来源 active。
- `ModelRegistry`（`model-registry.mjs`）只有全量原子替换（`_syncProviderModels` 构造新 Map），没有 generation/epoch 校验：晚到的旧刷新结果会覆盖删除/更新后的新状态。

## 8. 配置与密钥持久化

- Provider 配置：`provider-config.mjs` + `atomic-file.mjs`（临时文件+rename+备份+校验）；写失败有快照回滚（`provider-manager._persistMutation`）。
- 密钥：`SecretStore` 解析 `vault:`/`dpapi:`/`local:`/`env:`/`file:`；`ProviderSecrets` 用 Windows DPAPI 或 AES-256-GCM 加密落盘 `data/provider-secrets.json`。密钥值不进入 `summary()`。
- Worker 状态：`WorkerManager` 用 `atomicWriteJsonFile` 写 `data/worker-state.json`。
- 模型缓存：`ModelRegistry._persist()` 目前是自写 tmp+rename（非 `atomic-file`，无备份校验）。

## 9. 前端状态与操作链路

`public/js/app.js`（3164 行）单文件承载：state、API client、路由、轮询、Modal Controller、Operation Center（浏览器内存 `Map`）、模型列表、详情渲染、移动端抽屉、命令/表单校验。操作结果只在浏览器内存，刷新后丢失；Operation Center 无服务端权威来源。模型列表全量渲染（无分页/虚拟滚动）。`public/index.html` 310 行，`public/css/app.css` 494 行。

## 10. 已知限制（沿用第五轮）

- 真实云 API / 本地 Runtime 二进制 / 真实内核账号推理未在本机验证；自动化测试均为 Mock 或本地 fixture。
- `data/`、`config/gateway.json`、`logs/` 为 gitignore；本轮不读取/提交真实密钥或账号数据。
- 外部 8788 服务不属于本项目，不得停止。

## 11. 本轮新发现问题（按严重度）

| # | 问题 | 位置 | 影响 |
|---|---|---|---|
| 1 | PID 先写后启动、失败/退出无条件 `unlinkSync`；无单实例锁 | `server.mjs:48-83` | 第二个实例抢端口或 `--port 0` 会覆盖/删除第一个实例的 PID；两个 Gateway 可同时写 `data/` |
| 2 | `_lifecycleBusy` 只覆盖少数操作 | `provider-manager.mjs` `start/stop/refreshModels/connectRuntime/...` | 同实例并发启停/刷新/删除竞态 |
| 3 | `desiredState` 由运行时状态反推 | `provider-manager._desiredState`、`base-worker._desiredState` | 无法表达"期望 connected 但当前 failed"，也无法区分用户主动 stop 与异常退出 |
| 4 | 无 revision/generation 栅栏 | `model-registry.mjs`、`provider-manager.mjs` | 慢刷新/晚到响应可覆盖删除/更新后的状态，复活已删除 Provider 模型 |
| 5 | 推理热路径等待模型发现 | `api-router.mjs:50,117`、`gateway.mjs:142` | 单个 Provider 模型同步超时会拖慢全部 `/v1` 请求 |
| 6 | 无入站并发/超时上限 | `gateway.mjs:323-333`（`requestTimeout=0`） | 慢连接/大量并发/SSE 可占满进程，管理面板失去响应 |
| 7 | 出站仅校验 URL 语法，无 DNS/特殊地址策略 | `provider-config.validateProviderBaseUrl`、`http-client.mjs` | 自定义 Provider 可指向元数据/链路本地/私网地址（除非用户显式允许） |
| 8 | 操作中心仅浏览器内存，刷新丢失 | `public/js/app.js` Operation Center | 刷新/多窗口看不到服务端真实任务；无服务端取消 |
| 9 | 无指标/requestId/readiness 语义 | `gateway.mjs`、`router.mjs` | 故障时无法定位延迟/错误/饱和度；`/healthz` 混用 |
| 10 | 前端单文件 3164 行、模型列表无分页 | `public/js/app.js` | 难以维护；大目录（55+ 模型）全量渲染 |
| 11 | 模型缓存非原子写、无损坏校验 | `model-registry._persist` | 崩溃可能留下半写文件（虽有 JSON.parse 保护加载） |

## 12. 改进方案与兼容性风险

见 `docs/ADR-ROUND6.md`。兼容性要点：保留 `/api/providers|runtimes|models/manage` 别名与现有响应字段（新增字段只增不改）；`config/gateway.json` 与 `data/providers.json` 新字段全部有默认值（旧配置无 `desiredState` 时按运行时状态迁移）；默认端口/loopback/四 Worker/SSO 不变；不引入第三方依赖。
