# 测试报告

日期：2026-12-18
环境：Windows 10 LTSC 19044 x64；Node v26.13.1；Python 3.13.17；Go 1.27.4；项目根 `C:\tools\ai-gateway-hub`。

## 1. 自动化测试结果

命令：`npm test`

结果：**43 tests / 43 pass / 0 fail / 0 skipped**（约 10.6 秒）。

明细：

- IPC（23）：frame codec 5 项；Python Worker 11 项；Python HTTP socketpair 适配器 4 项（JSON/POST、close-delimited SSE、chunked、取消后恢复）；Go Worker 3 项全部通过。
- Gateway（9）：首页/健康、Host/路径/认证分离、模型命名空间、三协议路由+Worker Key 注入、SSE、模型禁用、管理面板 shim/登录/重定向/Cookie、Worker 停止 stale/恢复/日志、重启。
- Security（4）：配置 loopback/唯一性、secret store、admin session cookie、日志脱敏。
- 真实 Worker 集成（7）：
  1. 四个真实 Worker（WorkBuddy/Qoder/Trae/CodeArts）全部通过 stdio 启动，进程/IPC/健康均为 ready/ok；Gateway 进程树只有一个 LISTEN（Gateway 自己的临时端口），Worker 无任何 TCP 监听；
  2. 统一 `/v1/models` 聚合 `workbuddy/*`、`qoder/*`、`codearts/GLM-5.2` 等；CodeArts 模型 `protocols=['chat.completions']`、能力 `unknown`；`/v1/messages` 对 CodeArts 返回 400 `protocol_not_supported`；CodeArts chat 路由到达 Worker 返回 503（无账号）；
  3. 四个原管理面板通过 `/admin/{id}/` 返回原 HTML：WorkBuddy 控制台（1.89 MB，注入 shim）、Qoder（542 KB，注入 shim）、Trae（557 KB，注入 shim，`dashboard-v3.css/js` 200）、CodeArts（34 KB，原生 BASE）；WorkBuddy/Qoder/Trae 面板登录 + `panel/status` authenticated=true；CodeArts `/admin/api/overview` 与 `/v1/models` 带本地 Key 200；
  4. Trae OAuth 启动返回 `redirect_uri=http://127.0.0.1:<port>/oauth/trae/authorize`，Gateway 记录 state→panel token，进程树仍只有 Gateway 一个监听（无临时 loopback listener），取消成功；
  5. OAuth 根/专用回调路由返回项目自身 400/200，不是 404；
  6. 取消 Qoder 大面板流后 `/admin/qoder/ping` 仍返回 pong；
  7. CodeArts 停止/启动后恢复模型路由，进程树仍只有一个监听。

## 2. 真实内核验证边界（未完成项，不得视为已通过）

- **真实账号推理成功**：未验证。隔离测试数据中 Qoder/Trae/CodeArts 账号池为空；WorkBuddy 使用空数据目录（`data/workbuddy-empty`），未使用含真实账号的 `data/workbuddy` 快照启动，避免触碰旧 8788 服务/刷新上游 token。
- **真实上游 SSE**：未验证；SSE 逐块/顺序/取消由 Python/Go 测试 Worker 与 Gateway 测试 Worker 验证，真实内核 SSE 代码路径已保留但未用真实账号实测。
- **真实上游取消**：未验证；测试 Worker 取消与 Qoder 面板流取消已验证。
- **管理操作全覆盖**：已验证登录、状态、健康、CodeArts overview/models、Trae OAuth start/cancel；账号增删/签到/配置保存等上游管理操作未逐项在真实账号上验证。
- **WorkBuddy Go 原生内核**：第一版只接入 Python 经典内核；Go 原生内核源码/说明保留，未作为 Worker 接入。
- **CodeArts/WorkBuddy 根 `/oauth/callback` 冲突**：默认给 WorkBuddy；独立 CodeArts 使用 `/oauth/codearts/callback` 或面板粘贴回调 URL；两者同时 OAuth 时需人工区分。

## 3. 手动/静态验证

- `C:\tools\relay-hub` 与 `C:\tools\workbuddy-hub` 未修改；本项目数据为复制/隔离副本。
- `config/gateway.json` 默认端口 8788；本机当前 8788 被旧 WorkBuddy 服务占用，未擅自停止该进程；自动化测试使用 `port=0` 临时端口验证唯一监听。
- 未推 GitHub、未创建远程仓库、未提交 Git（按要求本地开发）。
