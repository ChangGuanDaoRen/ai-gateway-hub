# 第九轮：运行时 Bug 定点修复 — 交付报告

- 仓库：`ChangGuanDaoRen/ai-gateway-hub`
- 基线：`25e8df297cbb5b67dfb7cf2caacc94db6771e55e`（第八轮交付）
- 日期：2026-12-21
- 结论：**ChatGPT 第九轮 5 项问题全部在 `25e8df2` 上复现成立，全部已修复。未 commit、未 push。**

---

## 一、核实结论：5 项全部成立

修复前逐项写脚本实测（`temp/v9-*.mjs`），不是读代码推断。

| 项 | 修复前实测读数 |
|---|---|
| P1 背压无法被超时解除 | `res.write()` 恒 `false` 且不 drain 时，**6 秒后 `tryInference` 仍未返回**（永久挂住） |
| P2 心跳被误判空闲超时 | 上游每 100ms 发注释心跳，idle 设 500ms → **665ms 就报 `upstream_idle_timeout`**，有效内容 `hi` 未送达 |
| P3 提前 EOF 伪装成功 | 上游发部分内容后正常 EOF（无 `message_stop`）→ **`tryInference` 返回 200，客户端无 error 无 `[DONE]`** |
| P4 超时分支缺 `[DONE]` | idle 超时 → 客户端收到 error 事件，**但缺 `[DONE]`** |
| P5 lastGood 跨配置复用 | 改 baseUrl 后 → **`/v1/models` 仍暴露 `m-old`**；删除后同 ID 重建 → **新 p1 继承了 `m-old`** |

---

## 二、修复位置与做法

### P1 背压等待可被取消 — `src/official/manager.mjs`

- `writeChunk(res, chunk, signal)`：新增第三个参数，背压等待同时监听 `drain` / `close` / `error`
  **以及 `signal` 的 `abort`**。任一触发即解除等待并清理全部监听；已 abort 时直接返回 `false`。
- 新增 `tryWriteErrorEvent(res, payload)`：**只尝试一次同步写入**，写不进去就返回 `false`。
  超时路径不再 `await writeChunk(...)` 写错误事件——那会在背压下二次挂死。
- `_forwardPassthrough()`：`writeChunk(..., ac.signal)`；超时分支改为
  「能写就写 error + `[DONE]`，写不进去就 `res.destroy()`」。
- `_forwardTranslatedAnthropicChat()`：同样传 `ac.signal`，同样改 `tryWriteErrorEvent`。

### P2 空闲计时改由上游原始数据驱动 — `src/official/manager.mjs`

- 新增 `observeChunks(iterable, onChunk)`：在原始 body 与转换器之间插一层，
  **每收到一个上游数据块就回调 `armIdle()`**。
- Anthropic 分支改为：
  ```js
  const observedBody = observeChunks(upstream.body, () => { if (armIdle) armIdle(); });
  const translated = translateAnthropicSse(observedBody, model);
  ```
  注释心跳、被拆成多块的事件都能重置空闲计时；真正无数据时超时仍然生效。

### P3 提前 EOF 不再伪装成功 — `src/official/anthropic-translate.mjs` + `manager.mjs`

- `translateAnthropicSse()` 改为普通函数返回带 `sawMessageStop` getter 的迭代器
  （内部 `runAnthropicSse(bodyIterable, model, state)`）。
- 收到 `message_stop` 后置位并 **`return`，不再继续消费上游**（避免等后续数据）。
- `_forwardTranslatedAnthropicChat()` 在 `for await` 正常结束后检查
  `translated.sawMessageStop`：为 `false` 且未 abort/未销毁时，写
  `incomplete_upstream_stream` error 事件 + `[DONE]`，`logCtx.status = 502`。
- 因此**不会出现 `[DONE]` 之后再追加超时 error**：正常完成走 `sawMessageStop` 分支，
  超时走 catch 分支，两者互斥。

### P4 超时分支补 `[DONE]` — `src/official/manager.mjs`

catch 分支：`tryWriteErrorEvent(error)` 成功则紧接着 `tryWriteErrorEvent('data: [DONE]\n\n')`，
失败则 `res.destroy()`。

### P5 lastGood 加配置指纹 — `src/official/manager.mjs` + `src/model-catalog.mjs`

- `manager.mjs` 新增 `discoveryFingerprint(provider, preset)`：
  用 `presetId` / `baseUrl` / `modelDiscovery.mode` / `modelDiscovery.path` / 排序后的 `protocols`
  做 sha256 取前 16 位。**不含 API Key、不含 name/models**。
- `listLiveModels()` 每条结果带 `configFingerprint`。
- `model-catalog.mjs`：source 携带 `configFingerprint`；`_sourceKey()` 改为
  `` `${kind}:${id}\u0000${fingerprint}` ``（无指纹的内核源仍只用 id）。
- 效果：改 `baseUrl` / 换预设 / 删后同 ID 重建 → 指纹变化 → 旧 `lastGood` 不匹配 → 不复用；
  同一配置上游抖动 → 指纹相同 → 继续复用并标 `stale`。

---

## 三、新增回归测试（`tests/audit-round9.test.mjs`，14 项）

全部用真实 HTTP Mock Server + 真实 HTTP 客户端断言客户端实际收到的内容。

| 测试 | 关键断言 |
|---|---|
| P1 背压 + 总超时 | `tryInference` **不能返回 HANG**；`elapsed < 3000ms`；`status===504`；`code==='upstream_timeout'` |
| P1 背压 + 上游中止 | 上游 `close` 事件触发；活跃 `Timeout` 增量 ≤ 2 |
| P1 背压 + 并发名额 | 连续 5 次背压请求各自超时结束，总耗时 `< 6000ms` |
| P2 纯注释心跳 | 心跳 2.5s 期间**不出现** `upstream_idle_timeout`；`hi` 送达；有 `[DONE]` |
| P2 SSE 拆包 | 一个事件拆 6 块（总 900ms > idle 400ms）不被误杀；内容送达 |
| P2 彻底无数据 | 空闲超时仍然触发；含 `upstream_idle_timeout` 与 `[DONE]` |
| P3 正常 message_stop | 有 `[DONE]`、无 error、内容送达 |
| P3 EOF 无 message_stop | 含 `incomplete_upstream_stream`；含 `[DONE]`；`status !== 200` |
| P3 空闲超时补 DONE | 含 `upstream_idle_timeout` 且含 `[DONE]` |
| P3 stop 后异常关闭 | `[DONE]` 只出现 **1 次**；`[DONE]` 之后无 error |
| P5 改 baseUrl | 不复用 `m-old`；`/v1/models` 为空 |
| P5 删后同 ID 重建 | 不继承 `m-old` |
| P5 同配置抖动 | `ok=true`、`stale=true`、保留 `m1,m2`；恢复后 `stale=false` |
| P5 指纹不含凭据 | 换 Key 指纹不变；指纹中不含 `k1`/`k2` |

---

## 四、测试执行结果（真实读数）

| 命令 | 结果 |
|---|---|
| `node --test tests/audit-round9.test.mjs` | **14 pass / 0 fail** |
| `node --test`（全量） | **97 pass / 0 fail**（第八轮 83 + 本轮 14） |
| `trae2api-hub`：`python -m unittest discover -p "test_*.py"` | **322 tests OK** |

### Windows 真机验证（本次实际执行）

| 项目 | 读数 |
|---|---|
| 网关重启后 `/healthz` | 200（2s 内） |
| 四个内核健康 | 18801/18802/18803 `/health` = 200；18804 `/healthz` = 200 |
| `/v1/models` | 200，**111** 个（workbuddy 55 / qoder 15 / trae 20 / codearts 21） |
| workbuddy 推理 | 200，782ms |
| trae 推理 | 200，1246ms |
| codearts 推理 | 200，1447ms |
| SSE 流式（codearts/Kimi-K3.1-Pro） | 200，5 块，1832ms，含 `[DONE]`，无 error |
| 启动中 `stopAll`（真实子进程） | 753ms，`ok=true`，端口释放，状态 `stopped`，无遗留 |
| 正常后 `stopAll`（对照） | 476ms，`ok=true`，端口释放，状态 `stopped` |

---

## 五、未能执行的测试及原因

1. **真实 Anthropic 官方 API 的流式验证**：本机 `providerKeys` 为空（无官方 Key），
   所有 Anthropic 路径只用本地 Mock 验证。Mock 与真实服务在心跳节奏、事件顺序上
   可能有差异，这部分未覆盖。
2. **真实客户端背压**：P1 用「`res.write()` 恒返回 `false`」的桩模拟不读的客户端，
   没有用真实 TCP 窗口塞满的方式复现。两者在 Node 层等价（都是 `write` 返回 `false`
   且无 `drain`），但极端内核行为未验证。
3. **Linux/macOS**：项目本身仅支持 Windows，未在其他平台执行。

---

## 六、尚未解决的运行风险

1. **`tryWriteErrorEvent` 是尽力而为**：背压时写不进去就 `destroy()` 连接，
   客户端看到的是「连接中断」而不是结构化 error。这是有意的取舍——比永久挂住好，
   但客户端拿不到具体错误码。
2. **`observeChunks` 只解决「上游是否在发数据」**：如果上游发的是无效/损坏数据，
   仍会一直重置空闲计时，直到总超时（`inferenceTimeoutMs`）兜底。
3. **配置指纹只覆盖 5 个字段**：如果将来引入其他影响模型发现的配置（例如自定义
   `/models` 路径参数、代理设置），需要同步加进 `discoveryFingerprint()`，
   否则改这些字段后仍会复用旧目录。
4. **`sawMessageStop` 依赖上游正确发送 `message_stop`**：若某上游实现用别的方式
   表示结束（例如只发 `[DONE]`），会被判为不完整。当前 Anthropic 官方协议要求
   `message_stop`，符合规范；但第三方兼容实现可能有偏差。
5. **Qoder 429**（`code 112` 套餐额度）与本轮无关，仍阻塞。

---

## 七、改动文件清单

```
 M src/model-catalog.mjs                |  14 ++++-
 M src/official/anthropic-translate.mjs |  18 +++++-
 M src/official/manager.mjs             | 106 ++++++++++++++++++++++++++++++++---
?? tests/audit-round9.test.mjs          （新增 14 项）
```

合计 3 个文件修改（+128/−10），1 个测试文件新增。

**未 commit、未 push**，等待复核。
