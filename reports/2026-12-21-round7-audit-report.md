# Round 7 审计修复交付报告

日期：2026-12-21

## 结论

17 项审计任务中 14 项确认成立并已修复；3 项按用户决定处理（任务 7 仅声明 Windows 支持范围、任务 9 不更换既有凭据、任务 17 已同步 README）。测试 60 项全部通过，网关与四个内核在真机验证正常。

## 修改文件清单

| 文件 | 修改目的 |
| --- | --- |
| `src/model-catalog.mjs` | 模型目录缓存（TTL 60s、stale 300s、singleflight、`invalidate()`）；发现失败时保留官方手动模型并可路由 |
| `src/util.mjs` | `readTextLimited()` 按字节流式限读；`readBody()` 增加读取超时 |
| `src/official/manager.mjs` | 推理总超时/流空闲超时；客户端断开记 499；发现失败保留手动模型；协议转换错误显式返回 |
| `src/official/anthropic-translate.mjs` | 非法工具 `arguments` 抛 `PROTOCOL_TRANSLATION_ERROR`，不再静默成 `{}` |
| `src/official/store.mjs` | 损坏 `official.json` 备份为 `.corrupt-<ts>`；写入前留 `.bak` |
| `src/kernel-manager.mjs` | CodeArts 运行时 `api_key` 统一为网关 Key；Python 内核密钥改环境变量传递；`stopAll()` 返回结构化结果并核验端口/进程 |
| `src/gateway.mjs` | SSE 统一幂等清理（含定时器）；SSE 连接上限；推理并发上限；请求体超时错误码 |
| `server.mjs` | 退出码反映真实停止结果；网关端口显式校验；默认凭据告警；缓存失效挂钩 |
| `kernels/launch_kernel.py` | HMAC nonce 防重放（含过期清理、格式校验）；`AIGW_KERNEL_API_KEY` 环境变量优先；同请求内重复认证检查不自伤（缓存成功结果到每请求实例） |
| `config/gateway.json` | 新增 5 个可调的缓存/超时/限流参数 |
| `README.md` | 平台范围、Node/Python 版本、首次凭据、缓存策略、超时限流、内部认证、密钥传递、关停失败处理 |
| `tests/audit-round7.test.mjs` | 新增 29 个回归测试 |

## 确认修复的 Bug

1. **模型目录缓存**：连续 5 次 `resolve()` 由触发 5 次内核/官方发现降为各 1 次；真机 4.7 秒窗口内 3 次推理的内核模型发现增量为 0。
2. **官方推理超时**：上游永不响应时 800ms 返回 `504 upstream_timeout`；流式卡死返回 `504 upstream_idle_timeout` 且已发数据块不丢；客户端断开返回 `499`。
3. **响应体限读**：`await res.text()` 后截断改为读取过程按字节累计，2MB 上限在 2162681 字节处中止。
4. **CodeArts Key 一致性**：原始配置 `api_key` 非空时也会被统一为网关 Key，启动日志记录迁移告警（不打印完整 Key）。
5. **手动模型失效**：模型发现失败不再导致 `provider_unavailable`，手动配置模型仍可路由并出现在 `/v1/models`。
6. **SSE 生命周期**：写失败时清理心跳定时器与客户端元数据；新增 SSE 连接上限 503；状态事件持续推送验证通过。
7. **关停结果报告**：`stopAll()` 返回 `{ok, stopped, failed}`，部分失败时 `server.mjs` 退出码为 1 并输出残留 pid/端口。
8. **请求资源控制**：慢请求体触发 `408`；并发推理超出上限返回 `503 too_many_concurrent_requests`；非法网关端口启动即报可读错误。
9. **HMAC nonce 防重放**：首次有效、同 nonce 重放被拒、篡改签名/过期时间戳/非法长度被拒；同一 HTTP 请求内多次 `_panel_ok/_panel_token/_key_ok` 调用复用缓存结果，不会误伤面板授权。
10. **密钥暴露**：Python 内核命令行不再包含 `--api-key`，改用 `AIGW_KERNEL_API_KEY` 环境变量。
11. **协议转换**：非法工具参数返回明确协议转换错误。
12. **持久化保护**：损坏的 `official.json` 会生成 `.corrupt-<ts>` 备份，覆盖前保留 `.bak`。

## 新增测试运行结果

- 网关 `node --test`：60 pass / 0 fail。
- trae 内核 `python -m unittest discover -p "test_*.py"`：322 pass / 0 fail。
- 真机端到端：`/healthz` 200；内核 18801/18802/18803/18804 均正常；`/v1/models` 返回 111 个模型（缓存刷新后）；面板 `/admin/{qoder,trae,workbuddy}/accounts` 均 200 且账号数 1/6/6。

## 尚未解决 / 边界

- 任务 7 跨平台：仅支持 Windows，README 已明确说明。
- 任务 9：按用户要求不更换既有凭据，仅缺字段时生成并在默认值启动时告警。
- 请求体摘要绑定 HMAC 签名：未做（需要 Node/Python 两端同时升级，避免破坏兼容）。
- Windows 下 POSIX 文件权限位无效（实测 `0o600` 读回 `666`），已如实写入 README，依赖 NTFS ACL。
- `status=499` 日志为长期存在现象（客户端主动取消），非本次引入。

## 兼容性风险

- 目录缓存 TTL 60 秒：服务商通过面板增删改会立即失效，但上游自己新增模型最多延迟 60 秒出现。
- 并发推理上限默认 32、请求体超时默认 120 秒，均可通过配置调整。
- CodeArts 配置文件中自定义 `api_key` 将不再生效，需改 `data/secrets.json` 的 `workerKeys.codearts`。
- 非法工具参数从此前静默成功变为明确 400。

## 事故记录：面板 401 与修复

2026-12-21 00:06 重启后，Qoder/Trae/WorkBuddy 面板出现 `unauthorized`。原因：`launch_kernel.py` 的 HMAC nonce 防重放被同一 HTTP 请求内的第二次 `_trusted_admin()` 调用误判为重放（qoder/trae 的 `_panel_ok` 与 `_panel_token` 都调用、workbuddy 的 `_panel_ok` 与 `_key_ok` 都调用）。修复：将认证成功结果按请求实例缓存，同一 handler 实例重复调用直接返回成功；跨请求仍会因 nonce 已用被拒。已补回归测试并真实重启验证面板恢复 200。
