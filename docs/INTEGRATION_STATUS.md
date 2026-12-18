# 集成状态

更新时间：2026-12-18（第三轮改造后）

口径严格区分：未开始 → 已审计 → 已实现 → 自动化/Mock 测试通过 → 真实环境验证 → 完整验收通过。未实测项保持未完成。

## 1. 第三轮交付状态

| 模块 | 实现 | 自动化测试 | 真实环境验证 |
|---|---|---|---|
| 启动策略分离（default 只启动 Gateway；Worker/Provider/Runtime 独立 autoStart 持久化） | ✅ | ✅ `lifecycle.test.mjs`：默认不启动 Worker；autoStart=true 自动启动/连接；false 保持停止；重启恢复；单实例启停隔离 | ✅ 真实四 Worker 仅用于既有 autoStart 集成路径（隔离空账号数据） |
| 统一生命周期状态（enabled / autoStart / desiredState / runtimeState / healthy / modelsAvailable） | ✅ | ✅ 三类管理单元状态断言；停止/断开/禁用/失败状态 | ⚠️ 仅真实 Worker（空数据）；云/Runtime 为 Mock |
| Cloud Provider 逻辑启停/启用停用/多实例/失败隔离 | ✅ | ✅ `lifecycle.test.mjs` 与 `providers.test.mjs` | ❌ 无真实云 API Key |
| Local Runtime 连接/断开/禁用启用/autoStart | ✅ | ✅ `runtimes.test.mjs` + `lifecycle.test.mjs` | ❌ 未安装/未真实连接 |
| Local Runtime 可选进程托管（PID/日志/退出原因/身份校验/端口冲突/环境引用） | ✅ | ✅ `lifecycle.test.mjs` Node fixture 进程：启动/停止/日志/自有进程停止；外部 host/stop 拒绝；端口冲突；明文 env 拒绝 | ❌ 未用真实 Ollama/vLLM/llama.cpp/LM Studio 可执行文件验证 |
| 管理界面分类导航与详情页 `/kernels/{id}/`、`/providers/{id}/`、`/runtimes/{id}/` | ✅ | ✅ 路由保护/统一登录/CSRF/注销/统一页面/详情 API 200；HTML 导航/详情容器/自动化字段断言 | ❌ 未做真实浏览器逐按钮 E2E |
| 模型目录实时可用性（/v1/models 仅当前可用；stale/unavailable；单实例刷新；别名） | ✅ | ✅ `lifecycle.test.mjs` 多来源合并/同 raw ID 不冲突/含 `/` ID/停止断开禁用后不可用/恢复同步/禁用模型/协议拒绝/无密钥泄露/别名；`gateway.test.mjs` | ⚠️ 真实内核模型聚合；真实云/Runtime 未测 |
| 默认端口迁移 18787 + 端口冲突明确失败（不换端口/不杀进程） | ✅ | ✅ 配置默认/示例/脚本/运行时文件无旧端口；自定义端口与 `--port 0` 配置；占用端口启动拒绝并保持占用进程存活 | ✅ 本机端口冲突实测（测试占用服务） |
| 安全与密钥（SSO/CSRF/内部 HMAC/DPAPI/AES/引用/回显/脱敏） | ✅ | ✅ `sso/gateway/providers/security/lifecycle` 测试 | ✅ Windows DPAPI 加密/解密临时目录；真实四 Worker 内部 HMAC |
| 日志与诊断（实例 ID/类型/操作/状态/错误码/耗时/时间；脱敏） | ✅ | ✅ Provider/API/Worker 日志断言与脱敏 | ✅ 本地测试输出 |
| 文档同步（README/架构/路由/状态/测试/支持矩阵/未完成） | ✅ | — | — |

## 2. 四个内核状态（真实 Worker，隔离数据）

| 项目 | 启动/IPC | 原面板 SSO | 管理操作 | 真实账号推理/SSE |
|---|---|---|---|---|
| WorkBuddy v2.7.8（Python 经典内核） | ✅ stdio，无 TCP Listener | ✅ `/admin/workbuddy/` 一次登录，无需面板密码 | ⚠️ 健康/状态/启停已验证；真实账号增删/签到/配置保存未实测 | ❌ 未用真实账号验证 |
| Qoder v1.10.8 | ✅ stdio，无 TCP Listener | ✅ `/admin/qoder/`；panel status/ping | ⚠️ OAuth/账号管理未实测 | ❌ 未用真实账号验证 |
| Trae v1.11.0 | ✅ stdio，无 TCP Listener | ✅ `/admin/trae/`；dashboard 资源 | ✅ OAuth start/cancel（Gateway 回调、无临时 listener、state 校验）；账号管理未实测 | ❌ 未用真实账号验证 |
| CodeArts2API `4047d1f` | ✅ `--stdio-worker`，无 TCP Listener | ✅ `/admin/codearts/`；overview/models 无 Authorization 头 200 | ⚠️ overview/models/启停重启已验证；OAuth 完整回调/账号管理未实测 | ❌ 未用真实账号验证 |

## 3. 本轮验证读数（2026-12-18）

- `npm test`：**65 tests / 65 pass / 0 fail / 0 skipped**（串行 `--test-concurrency=1`；最近实测约 44–56 秒（随机器负载波动））。
  - IPC 23；Gateway 9；Security 4；SSO 3；Providers 6；Runtimes 5；Lifecycle 7；真实 Worker 集成 8。
- 默认启动：Gateway 启动后 `workersRunning=0`（两 Worker autoStart=false）；`/v1/models` 为空；autoStart=true 仅启动对应实例；autoStart 修改后重启恢复。
- Cloud Provider：同厂商多实例 `cloud-a`/`cloud-b` 独立；stop/disable 后 `/v1/models` 排除并返回 `provider_stopped`/`provider_disabled`，另一实例照常推理；失败 Provider 不影响其他；`autoStart` 重启恢复。
- Local Runtime：connect/disconnect 独立；停止/断开/禁用后模型不可用，恢复连接/同步后恢复；同 raw ID 在来源间不冲突；含 `/` ID 保留 `rawModelId`；别名保存；禁用模型 409、协议不支持 400；`/v1/models` 不含密钥。
- Runtime 托管：Gateway 启动 Node fixture 进程（自选 loopback 端口）成功，`hosting.owned=true`、PID 记录、日志可读、Gateway 自有进程停止后不再存活；外部 Runtime `host/stop` 返回 409 `RUNTIME_PROCESS_NOT_OWNED` 且外部服务保持存活；占用端口返回 `RUNTIME_PORT_IN_USE` 且占用服务不受影响；明文敏感 env 返回 `PLAINTEXT_SECRET_FORBIDDEN`。
- 详情页/SSO：未登录三类详情页 302；一次登录后三类详情页 200、详情 API 200；写操作无 CSRF 403；注销后全部 302/401；导航 8 项、`#tab-detail`、`provider-hosting-fields`、`provider-auto-start` 存在。
- 端口：`config/gateway.example.json` 默认 18787、`autoStartWorkers=false`；`src/server/config.mjs`、`server.mjs`、`scripts/init-local.mjs`、`public/index.html`、`public/js/app.js` 无旧默认端口；占用端口启动 `PORT_IN_USE` 明确错误且不杀占用进程；自定义端口与 `--port 0` 正常。
- 真实四 Worker 集成（隔离空账号）：Gateway 进程树单临时监听端口，Worker 无 TCP LISTEN；SSO/注销/模型聚合/OAuth 全部通过。

## 4. 未完成与边界

见 [docs/INCOMPLETE.md](docs/INCOMPLETE.md)。核心：真实云 API Key 未验证；本地 Runtime 未安装/未真实连接；Runtime 真实进程托管未用真实 Runtime 验证；真实账号推理/原面板业务操作/真实浏览器 E2E 未验证；`/v1/embeddings` 未实现；真实 `data/secrets.json` 未迁移；已按用户要求脱敏提交并推送 GitHub；未创建 Release；旧外部 WorkBuddy 服务未停止；真实 WorkBuddy 数据已本地导入并验证（数据目录 Git 忽略，未发起真实推理）。
