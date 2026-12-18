# 集成状态

更新时间：2026-12-18（第五轮改造后）

口径严格区分：未开始 → 已审计 → 已实现 → 自动化/Mock 测试通过 → 真实环境验证 → 完整验收通过。未实测项保持未完成。

## 1. 第三轮交付状态

| 模块 | 实现 | 自动化测试 | 真实环境验证 |
|---|---|---|---|
| 启动策略分离（default 只启动 Gateway；Worker/Provider/Runtime 独立 autoStart 持久化） | ✅ | ✅ `lifecycle.test.mjs`：默认不启动 Worker；autoStart=true 自动启动/连接；false 保持停止；重启恢复；单实例启停隔离 | ✅ 真实四 Worker 仅用于既有 autoStart 集成路径（隔离空账号数据） |
| 统一生命周期状态（enabled / autoStart / desiredState / runtimeState / healthy / modelsAvailable） | ✅ | ✅ 三类管理单元状态断言；停止/断开/禁用/失败状态 | ⚠️ 仅真实 Worker（空数据）；云/Runtime 为 Mock |
| Cloud Provider 逻辑启停/启用停用/多实例/失败隔离 | ✅ | ✅ `lifecycle.test.mjs` 与 `providers.test.mjs` | ❌ 无真实云 API Key |
| Local Runtime 连接/断开/禁用启用/autoStart | ✅ | ✅ `runtimes.test.mjs` + `lifecycle.test.mjs` | ❌ 未安装/未真实连接 |
| Local Runtime 可选进程托管（PID/日志/退出原因/身份校验/端口冲突/环境引用） | ✅ | ✅ `lifecycle.test.mjs` Node fixture 进程：启动/停止/日志/自有进程停止；外部 host/stop 拒绝；端口冲突；明文 env 拒绝 | ❌ 未用真实 Ollama/vLLM/llama.cpp/LM Studio 可执行文件验证 |
| 管理界面分类导航与详情页 `/kernels/{id}/`、`/providers/{id}/`、`/runtimes/{id}/` | ✅ 第四轮重构 | ✅ 路由/SSO/CSRF/注销/详情 API + 真实 Chrome headless/CDP E2E（主题、侧栏、Operations、stale、表单保持、响应式、无障碍） | ✅ 浏览器 E2E（Mock 云/Runtime/fixture Worker） |
| 模型目录实时可用性（/v1/models 仅当前可用；stale/unavailable；单实例刷新；别名） | ✅ | ✅ `lifecycle.test.mjs` 多来源合并/同 raw ID 不冲突/含 `/` ID/停止断开禁用后不可用/恢复同步/禁用模型/协议拒绝/无密钥泄露/别名；`gateway.test.mjs` | ⚠️ 真实内核模型聚合；真实云/Runtime 未测 |
| 默认端口迁移 18787 + 端口冲突明确失败（不换端口/不杀进程） | ✅ | ✅ 配置默认/示例/脚本/运行时文件无旧端口；自定义端口与 `--port 0` 配置；占用端口启动拒绝并保持占用进程存活 | ✅ 本机端口冲突实测（测试占用服务） |
| 安全与密钥（SSO/CSRF/内部 HMAC/DPAPI/AES/引用/回显/脱敏） | ✅ | ✅ `sso/gateway/providers/security/lifecycle` 测试 | ✅ Windows DPAPI 加密/解密临时目录；真实四 Worker 内部 HMAC |
| 日志与诊断（实例 ID/类型/操作/状态/错误码/耗时/时间；脱敏） | ✅ | ✅ Provider/API/Worker 日志断言与脱敏 | ✅ 本地测试输出 |
| 文档同步（README/架构/路由/状态/测试/支持矩阵/未完成） | ✅ | — | — |

## 1.1 第四轮可靠性/界面状态（2026-12-18）

| 模块 | 实现 | 自动化测试 | 真实环境验证 |
|---|---|---|---|
| 默认管理员密码（`init-local` 首次 `admin`；已有安装备份+原子仅改 `adminPassword`） | ✅ | ✅ `auth.test.mjs` 临时目录首次初始化/默认密码登录/幂等；本机真实 `data/secrets.json` 已备份同步 | ✅ 本机文件验证（不打印密钥） |
| 登录失败来源限速（渐进延迟/最大 30s/自动解除/不永久锁死/脱敏日志） | ✅ | ✅ `auth.test.mjs` 渐进延迟、来源隔离、429、日志不含密码/CSRF；`sso.test.mjs` CSRF/Origin/注销 | ✅ 本地测试 |
| 严格配置校验（布尔/有限数字/回环/Provider/托管） | ✅ | ✅ `config-validation.test.mjs`、`security.test.mjs`、`providers.test.mjs` | ✅ 本地测试 |
| Provider 独立重试/退避/抖动/熔断/预算/手动绕过/并发去重/单故障隔离 | ✅ | ✅ `provider-retry.test.mjs`（Mock 上游计数/退避/熔断/stale） | ❌ 无真实云 API Key |
| HTTP Client 流式响应大小限制/正文超时/SSE 空闲超时/背压/取消/脱敏 | ✅ | ✅ `http-client.test.mjs`（真实本地 HTTP/SSE Mock） | ✅ 本地 HTTP 实测 |
| Provider/Secret/Worker State 事务持久化、回滚、partial_failure、损坏配置保护 | ✅ | ✅ `transactions.test.mjs` 故障注入；`lifecycle.test.mjs` 状态切换 | ✅ 临时目录故障注入 |
| Worker/Provider/Runtime 统一操作结果与 HTTP 状态一致 | ✅ | ✅ `process-lifecycle.test.mjs`、`lifecycle.test.mjs`、`providers/runtimes` 更新断言 | ✅ 本地测试 |
| 优雅关闭排空/SSE 强关/统计/幂等；HostedRuntime cleanupPending | ✅ | ✅ `process-lifecycle.test.mjs` 真实活跃 HTTP/SSE + 模拟 refused exit | ✅ 本地 HTTP/进程实测 |
| OAuth 显式回调/state 关联/过期/重复/公开路径 | ✅ | ✅ `oauth-state.test.mjs`；`real-workers.test.mjs` Trae/OAuth 根回调 | ⚠️ 真实账号 OAuth 完整回调未测 |
| 面板整体改版（侧栏/顶栏/主题/Operation Center/stale/详情轮询/响应式/无障碍） | ✅ | ✅ 真实 Chrome E2E `ui.e2e.test.mjs`；`lifecycle.test.mjs` 静态/路由断言 | ✅ Chrome headless 临时 profile；未做真实云/Runtime/真实账号面板点击 |
| 文档同步（README/架构/路由/矩阵/SSO/测试/排查/未完成） | ✅ | — | — |

## 1.2 第五轮运行一致性与交互状态（2026-12-18）
| 项目 | 实现 | 验证 | 真实环境边界 |
|---|---|---|---|
| 托管 Runtime 禁用/删除事务（先停进程再持久化、失败补偿、partial_failure、保留 PID/cleanupPending） | ✅ `provider-manager.mjs` | ✅ `runtime-consistency.test.mjs`（5 项）+ `transactions.test.mjs`（删除部分失败） | ⚠️ 真实 Runtime 进程停止失败用注入模拟，未用真实二进制验证 |
| 运行中修改托管关键配置 `RUNTIME_STOP_REQUIRED` | ✅ 拒绝保存 baseUrl/command/args/cwd/env/envRefs/enabled 变更 | ✅ E2E + 单测 6 类字段 | ⚠️ 真实 Runtime 未安装 |
| 模型搜索竞态（防抖/请求序号/AbortController/忽略旧响应） | ✅ `app.js` | ✅ E2E（旧请求晚返回/取消失败不覆盖） | — |
| 详情轮询输入保持 + 局部状态更新 | ✅ 焦点/脏/草稿/展开/滚动保护 | ✅ E2E（跨两次轮询+失焦同步） | — |
| 手动刷新结果对象 + 统一操作结果判断（ok/skipped/error/partial_failure/cancelled_wait） | ✅ | ✅ E2E（ok:false、失败、部分失败、取消后重读） | — |
| 统一 Modal Controller + 确认弹窗 + 移动端抽屉键盘 | ✅ inert/焦点陷阱/焦点恢复/栈 | ✅ E2E（1920/1440/1024/768/390、纯键盘、焦点） | — |
| 默认管理员密码显式迁移脚本 `migrate:admin-password -- --apply` | ✅ 只改密码+备份+校验+原子+不输出密钥 | ✅ `auth.test.mjs` | ⚠️ 未对本机真实 secrets 执行（当前已是 admin） |

## 2. 四个内核状态（真实 Worker，隔离数据）

| 项目 | 启动/IPC | 原面板 SSO | 管理操作 | 真实账号推理/SSE |
|---|---|---|---|---|
| WorkBuddy v2.7.8（Python 经典内核） | ✅ stdio，无 TCP Listener | ✅ `/admin/workbuddy/` 一次登录，无需面板密码 | ⚠️ 健康/状态/启停已验证；真实账号增删/签到/配置保存未实测 | ❌ 未用真实账号验证 |
| Qoder v1.10.8 | ✅ stdio，无 TCP Listener | ✅ `/admin/qoder/`；panel status/ping | ⚠️ OAuth/账号管理未实测 | ❌ 未用真实账号验证 |
| Trae v1.11.0 | ✅ stdio，无 TCP Listener | ✅ `/admin/trae/`；dashboard 资源 | ✅ OAuth start/cancel（Gateway 回调、无临时 listener、state 校验）；账号管理未实测 | ❌ 未用真实账号验证 |
| CodeArts2API `4047d1f` | ✅ `--stdio-worker`，无 TCP Listener | ✅ `/admin/codearts/`；overview/models 无 Authorization 头 200 | ⚠️ overview/models/启停重启已验证；OAuth 完整回调/账号管理未实测 | ❌ 未用真实账号验证 |

## 3. 本轮验证读数（2026-12-18，第五轮）

- `npm test`：**104 tests / 104 pass / 0 fail / 0 skipped**（串行 `--test-concurrency=1`，含真实 Worker 集成与浏览器 E2E；约 130 秒）。
- `npm run test:e2e`：**2 tests / 2 pass / 0 fail / 0 skipped**（Chrome headless/CDP，两个场景约 55–60 秒）。
  - IPC 23；Gateway 9；Security 4；SSO 3；Providers 6；Runtimes 5；Lifecycle 7；真实 Worker 集成 8；HTTP Client 7；Provider Retry 2；Transactions 6；Process Lifecycle 7；Auth 5；Config Validation 2；OAuth State 3；Runtime Consistency 5；浏览器 E2E 2。
- 默认启动：Gateway 启动后 `workersRunning=0`（两 Worker autoStart=false）；`/v1/models` 为空；autoStart=true 仅启动对应实例；autoStart 修改后重启恢复。
- Cloud Provider：同厂商多实例 `cloud-a`/`cloud-b` 独立；stop/disable 后 `/v1/models` 排除并返回 `provider_stopped`/`provider_disabled`，另一实例照常推理；失败 Provider 不影响其他；`autoStart` 重启恢复。
- Local Runtime：connect/disconnect 独立；停止/断开/禁用后模型不可用，恢复连接/同步后恢复；同 raw ID 在来源间不冲突；含 `/` ID 保留 `rawModelId`；别名保存；禁用模型 409、协议不支持 400；`/v1/models` 不含密钥。
- Runtime 托管：Gateway 启动 Node fixture 进程（自选 loopback 端口）成功，`hosting.owned=true`、PID 记录、日志可读、Gateway 自有进程停止后不再存活；外部 Runtime `host/stop` 返回 409 `RUNTIME_PROCESS_NOT_OWNED` 且外部服务保持存活；占用端口返回 `RUNTIME_PORT_IN_USE` 且占用服务不受影响；明文敏感 env 返回 `PLAINTEXT_SECRET_FORBIDDEN`。
- 详情页/SSO：未登录三类详情页 302；一次登录后三类详情页 200、详情 API 200；写操作无 CSRF 403；注销后全部 302/401；导航 8 项、`#tab-detail`、`provider-hosting-fields`、`provider-auto-start` 存在。
- 端口：`config/gateway.example.json` 默认 18787、`autoStartWorkers=false`；`src/server/config.mjs`、`server.mjs`、`scripts/init-local.mjs`、`public/index.html`、`public/js/app.js` 无旧默认端口；占用端口启动 `PORT_IN_USE` 明确错误且不杀占用进程；自定义端口与 `--port 0` 正常。
- 真实四 Worker 集成（隔离空账号）：Gateway 进程树单临时监听端口，Worker 无 TCP LISTEN；SSO/注销/模型聚合/OAuth 全部通过。

## 4. 未完成与边界

见 [docs/INCOMPLETE.md](docs/INCOMPLETE.md)。核心：真实云 API Key 未验证；本地 Runtime 未安装/未真实连接；Runtime 真实进程托管未用真实 Runtime 验证；真实账号推理/原面板业务操作未验证；浏览器 E2E 已在 Mock/测试 Worker 环境通过；`/v1/embeddings` 未实现；真实 `data/secrets.json` 未迁移；第三轮已提交推送；**第四轮三个提交已推送到 origin/main；第五轮改动仅保留本地工作区（未 push、未创建远程提交/Release）**；旧外部 WorkBuddy 服务未停止；真实 WorkBuddy 数据已本地导入并验证（数据目录 Git 忽略，未发起真实推理）。
