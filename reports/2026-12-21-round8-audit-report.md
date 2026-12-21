# 第八轮：运行时 Bug 定点修复 — 交付报告

- 仓库：`ChangGuanDaoRen/ai-gateway-hub`
- 基线：`6f4ce95220711616f3dbc596f09e6643bfdf054c`（第七轮交付）
- 日期：2026-12-21
- 结论：**ChatGPT 第八轮 10 项问题全部在 6f4ce95 上复现成立，全部已修复；未提交未推送。**

---

## 一、核实结论：10 项全部成立

修复前逐项写脚本复现（脚本在 `temp/v8-*.mjs`），不是看代码推断。

| 项 | 现象 | 修复前实测读数 |
|---|---|---|
| P1 内核推理无超时 | `forwardKernelJson` 无任何定时器 | 内核永不返回响应头 → **15 秒后仍不返回**（挂死） |
| P2 官方 SSE 超时静默截断 | 内部 504，客户端 200 | 内部 `504 upstream_idle_timeout`，客户端 **HTTP 200** + 一块数据 + **无 error 事件** |
| P3 `readErrorBody` 吞异常 | 非 `BODY_TOO_LARGE` 全 `return ''` | HTTP 200 体写一半 → **`ok=true`, `models=[]`** 假成功 |
| P4 同上（AbortError 路径） | 同上 | HTTP 200 + 超时 → **`ok=true`, 0 模型** |
| P5 缓存失败覆盖 | `_refreshShared` 无条件覆盖 | 先成功路由 `m1`，上游 503 后 → **`provider_unavailable`** |
| P6 `invalidate` 无版本号 | 只清 `_snap` | 慢刷新中途 invalidate → 最终目录是 **`gen1`**（旧数据复活） |
| P7 `stopAll` 与启动竞争 | 无 child/pid 就提前返回 | 启动未完成时 `stopAll` **0ms 返回 `ok=true`** |
| P8 非 2xx 定时器泄漏 | 该分支无 `clearTimers()` | 30 次非 2xx → 活跃 Timeout **0 → 30** |
| P9 Anthropic idle 起点过晚 | 首个转换输出后才 `armIdle` | 上游只发注释行 → idle 400ms **完全没生效**，20s 后被总超时结束 |
| P10 取消竞态 | resolve 后不查 `res` | `res.destroyed=true` 时仍**向上游发了 1 次推理请求** |

---

## 二、改动清单（7 个源文件 + 1 个新测试文件）

### `src/util.mjs`（P3/P4 地基）

- `readTextLimited()`：读取出错**不再返回 `''`**，改为抛错并带 `code`：
  `BODY_READ_ABORTED` / `BODY_READ_TIMEOUT` / `BODY_READ_FAILED`。
  `BODY_TOO_LARGE` 语义不变（调用方可降级为截断提示）。
- 新增内部 `wrapReadError()` 做错误归一。

### `src/official/manager.mjs`（P2/P3/P4/P8/P9/P10）

- `readErrorBody()`：只对 `BODY_TOO_LARGE` 降级，其余**抛错**。
- 新增 `readErrorDetail()`：专供**非 2xx** 场景——状态码已是结论，错误体读不到只记
  `[错误响应体读取失败：<code>]`，不让读取失败盖掉状态码。
- `_discoverModels()`：2xx 但响应体不完整 → 抛 `MODEL_DISCOVERY_FAILED`；空体同样抛错；
  `JSON.parse(text)` 不再用 `text || '{}'` 兜底。
- 2xx 非流式体读不完整 → 502 `incomplete_upstream_response`（不再 parse 成 `{}`）。
- 非 2xx 分支补 `clearTimers()`（P8 的 30 个泄漏）。
- 新增 `_streamFailureMessage()`：把超时原因翻译成 OpenAI 兼容 error 对象；
  客户端主动断开返回 `null`（不写）。
- `_forwardPassthrough()` / `_forwardTranslatedAnthropicChat()` 接收 `timeoutInfo`：
  - 流式且已发头 → 写 `data: {"error":{...}}` + `data: [DONE]`；
  - 非流式且已发头 → `res.destroy()`（状态码改不了，绝不伪装完整）；
  - `finally` 里 `!res.destroyed` 才 `end()`，避免在已断连接上二次写入。
- Anthropic 分支：`armIdle()` 提前到**进入 for-await 之前**（P9）。
- `tryInference()` 入口：`res.destroyed || res.writableEnded` → 直接返回 499，不发上游（P10）。

### `src/proxy.mjs`（P1）

- 新增三个默认常量：`DEFAULT_KERNEL_HEADER_TIMEOUT_MS=120000`、
  `DEFAULT_KERNEL_TOTAL_TIMEOUT_MS=300000`、`DEFAULT_KERNEL_STREAM_IDLE_TIMEOUT_MS=120000`。
- `forwardKernelJson()` 新增三个可覆盖参数 + 三个定时器（header / total / idle）。
- 响应头到达时清 header 计时器；SSE 响应按 `content-type` 判定流式并 `armIdle()`，
  每块数据重置。
- 统一 `onTimeout()` 出口：未发头 → 504；已发 SSE 头 → error 事件 + `[DONE]`；
  已发非流式头 → `destroy()`。
- `finish()` 里 `clearTimers()` + `res.off('close')`，`settled` 幂等。
- 客户端 close 时销毁上游并返回 499。

### `src/gateway.mjs`（P1 配置 / P10）

- `limits` 新增 `kernelHeaderTimeoutMs` / `kernelTotalTimeoutMs` / `kernelStreamIdleTimeoutMs`，
  透传给 `forwardKernelJson`。
- `resolve()` 之后检查 `res.destroyed || res.writableEnded`，已断开则**不发上游、不占名额**。

### `src/model-catalog.mjs`（P5/P6）

- 新增 `_revision`：`invalidate()` 递增，同时清 `_inflight`/`_inflightRev`。
- `_refreshShared()` 记录开始时的 `rev`；完成时 `rev !== _revision` 则丢弃并重拉。
- 新增 `_lastGood`（按 `kind:sourceId` 键）与 `_applyLastGood()`：
  - 发现失败但有上次成功目录 → 用旧目录顶上，标 `stale:true` / `discoveryFailed:true` / `lastSuccessAt`；
  - 旧数据超过 `cacheTtlMs + staleTtlMs` 才真正失效；
  - 服务商手动模型优先，不被旧目录覆盖；
  - 已删除的 source 从 `_lastGood` 清除。

### `src/kernel-manager.mjs`（P7）

- `_spawnKernel()`：`isPortOpen()` await 之后、`spawn()` 之前**再查** `_shuttingDown || _stopping`，
  命中则抛 `START_CANCELLED` 并留 `stopped` 状态。
- `_stopResident()`：**先** `await _startPromises.get(id)`，再判断有无 child/pid。
- `stopAll()`：先 `Promise.allSettled([..._startPromises])`；结束后再等 150ms 做一次
  「端口/状态」最终复查，遗留进程计入 `failed`。
- 对 mock 对象做了防御（`this._startPromises?.get?.()`），不要求测试桩实现新字段。

### `config/gateway.json`

新增 `security.kernelHeaderTimeoutMs=120000`、`kernelInferenceTimeoutMs=300000`、
`kernelStreamIdleTimeoutMs=120000`。

### `tests/audit-round8.test.mjs`（新增，23 项）

全部用**真实 HTTP Mock Server + 真实 HTTP 客户端**断言客户端实际收到的
状态码 / SSE 数据 / 连接终止方式，不只检查函数返回值。

---

## 三、测试结果（真实读数）

| 命令 | 结果 |
|---|---|
| `node --test`（全量） | **83 pass / 0 fail**（原 60 + 新增 23） |
| `node --test tests/audit-round8.test.mjs` | **23 pass / 0 fail** |
| `trae2api-hub`：`python -m unittest discover -p "test_*.py"` | **322 tests OK** |

### 真机验证（Windows 10 LTSC 19044，本次实际执行）

| 项目 | 读数 |
|---|---|
| 网关重启后 `/healthz` | 200（2s 内） |
| 四个内核健康 | 18801/18802/18803 `/health` = 200；18804 `/healthz` = 200 |
| `/v1/models` | 200，**111** 个（workbuddy 55 / qoder 15 / trae 20 / codearts 21） |
| 内核推理 workbuddy | 200，2540ms |
| 内核推理 trae | 200，6160ms |
| 内核推理 codearts | 200，2039ms |
| 内核推理 qoder | 429（`上游拒绝本次模型额度/套餐权限（112）`，已知账号额度问题，非本次改动） |
| SSE 流式（codearts/Kimi-K3.1-Pro） | 200，`text/event-stream`，3 块，1712ms，含 `[DONE]`，无 error |
| 面板 qoder / trae / workbuddy / codearts | 200 / 200 / 200 / 200（账号数 1 / 6 / 6 / 6） |
| **P7 启动中 stopAll（真实子进程）** | `stopAll` 返回 1081ms，`ok=true`，端口 18899 **已释放**，状态 `stopped`，**无遗留进程** |
| **P7 正常运行后 stopAll（对照）** | 898ms，`ok=true`，端口释放，状态 `stopped` |

### 新增测试覆盖的真实 HTTP 断言

- P1 头超时：客户端**真的收到 504**（不是内部返回值）。
- P1 流卡住：客户端收到 `"error"` + `kernel_stream_idle_timeout` + `[DONE]`。
- P1 持续输出：6 块全到、**无误杀**。
- P1 客户端取消：上游 `close` 事件触发、记 499。
- P2 SSE 超时：客户端 200 + `"error"` + `upstream_idle_timeout`。
- P2 非流式超时：断言**不伪装成完整 JSON**。
- P3 五种响应体场景：完整 / 半截 / >2MB / 503 正常 / 503 中断。
- P5：503 后仍可路由 + `/v1/models` 仍列出 + 恢复后 `stale=false`。
- P5：删除 provider 后 `_lastGood` 清空。
- P6：慢刷新 + invalidate → 最终是 `gen2`。
- P7：`stopAll` 必须等启动完成（`elapsed >= 250ms`）。
- P8：20 次非 2xx，Timeout 增量 ≤ 2。
- P9：Anthropic 只发注释行 → 5s 内触发 `upstream_idle_timeout`。
- P10：`res.destroyed` → 上游命中 **0** 次。

---

## 四、剩余风险

1. **Qoder 429**：账号额度/套餐问题（`code 112`），与本轮改动无关，仍阻塞。
2. **P2 非流式已发头超时**：只能 `destroy()`，客户端看到的是连接中断而不是 504。
   这是 HTTP 协议限制（状态码已发出无法改），已在测试中断言「不伪装成完整 JSON」。
3. **`_lastGood` 的有效期**：默认 `cacheTtlMs + staleTtlMs` = 60s + 300s = 6 分钟。
   上游长时间挂掉超过 6 分钟后，模型会真正从目录消失，路由回到 `provider_unavailable`。
   这是有意的（不能让过期目录无限期骗人）。
4. **`_inflightInference` 释放时机**：超时会先 `destroy()` 上游再释放名额，
   所以释放是安全的；但如果上游内核进程实际上没被立刻杀死，实际并发可能短暂超过上限。
5. **Windows 特有**：`findPidOnPort()` 依赖 `netstat -ano -p tcp`，`_terminateChild()`
   用 `taskkill /T /F`。这两条只在 Windows 验证过，Linux/macOS 未验证（项目本身仅支持 Windows）。
6. **`stopAll` 的 150ms 最终复查**：是经验值，极端慢机器上可能仍漏判。
   但失败会如实进 `failed`，`server.mjs` 会据此退出码 1，不会谎报成功。

---

## 五、Windows 真机待复核项

以下只在 Windows 上验证过，报告中不作为「已跨平台验证」：

- 内核端口占用检测（`netstat -ano -p tcp` 解析）。
- 子进程树终止（`taskkill /PID <pid> /T /F`）。
- 启动中 `stopAll()` 的竞态（本次用真实 `spawn` 子进程验证通过）。
- 文件权限 `mode: 0o600` 在 Windows 上读回 `666`（POSIX 位无效，依赖 NTFS ACL）。


---

## 七、追加修复：重启后 503 粘住（现场故障 P11）

### 现象

网关重启后，pi 面板连续报：

```
Error: 503: {"message":"提供者 trae 当前不可用: Trae 当前不可用","type":"service_unavailable","code":"provider_unavailable"}
```

但 `curl http://127.0.0.1:18803/health` 返回 `{"ok":true,...,"accounts_ready":1}`，内核本身健康。

### 原因（实测复现）

`ModelCatalog` 把「内核启动中 → 发现失败」的**失败快照按 `cacheTtlMs`（60 秒）缓存**。
在这 60 秒内，`resolve()` 直接抛 `provider_unavailable`，走不到 `gateway.mjs:684`
那个会 `waitReady()` 等内核就绪的分支。

复现脚本 `temp/v8-503.mjs` 修复前读数：

```
1) 内核未就绪: provider_unavailable - 提供者 trae 当前不可用: Trae 当前不可用
2) 内核已就绪后路由: 仍然失败 → provider_unavailable
   发现调用次数=1
→ 缓存把「启动中的失败」粘住了（要等 TTL 到期）
```

这个缺陷在第七轮就存在（失败快照一样缓存 60 秒），不是本轮引入；
本轮的 `_lastGood` 只对「曾经成功过」的源有效，重启后没有历史，所以挡不住。

### 修复

`src/model-catalog.mjs`：

1. 新增 `failureRetryMs`（默认 3000ms，配置键 `security.modelCacheFailureRetryMs`）。
2. `_isFresh()`：快照里**存在不可用来源**时，只按 `min(cacheTtlMs, failureRetryMs)` 认新鲜；
   全部成功才按完整 `cacheTtlMs`。
3. `resolve()`：目标来源不可用且非 `manualOnly` 时，**强制重新发现一次**再下结论
   （只重试一次，不循环；真正的等待就绪仍由 `gateway.mjs` 的 `waitReady()` 负责）。

`server.mjs` / `config/gateway.json`：接入 `modelCacheFailureRetryMs: 3000`。

### 验证

复现脚本修复后：

```
1) 内核未就绪: provider_unavailable（如实报错）
2) 内核已就绪后路由: OK
   发现调用次数=3
→ 已恢复
```

真机重启后立即连打 6 次 trae：

```
#1 200 5501ms   ← 首次在等内核就绪
#2 200 1356ms
#3 200 1016ms
#4 200 2938ms
#5 200 1105ms
#6 200 1163ms
```

全部 200，不再出现 503。重启后 `/v1/models` 111 个；
workbuddy 776ms / trae 1545ms / codearts 1551ms 全部 200。

新增测试 2 项（`P11 内核启动中失败一次后，就绪立刻恢复`、
`P11 失败快照只按 failureRetryMs 新鲜，成功快照按完整 cacheTtlMs`）。

---

## 六、Git 状态

```
 M config/gateway.json
 M src/gateway.mjs
 M src/kernel-manager.mjs
 M src/model-catalog.mjs
 M src/official/manager.mjs
 M src/proxy.mjs
 M src/util.mjs
?? tests/audit-round8.test.mjs
```

**未提交、未推送**（按要求）。基线 `6f4ce95` 之上，改动 7 个文件 +373/−36 行，新增 1 个测试文件。
