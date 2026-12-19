# 未完成事项清单

日期：2026-12-18（第五轮结束后）
说明：以下为截至本轮结束仍未实现、未实测或仅有 Mock/fixture 验证的事项；不把 Mock/局部验证写成真实完成。

## 1. 真实账号与真实上游验证

- **四个内核真实账号推理/SSE/取消未验证**：隔离测试中 WorkBuddy 使用空数据目录，Qoder/Trae/CodeArts 账号池为空；未触碰真实 `data/workbuddy` 等账号数据，也未启动旧外部 WorkBuddy 服务。真实内核 chat 成功、真实上游 SSE/取消仍需可用账号实测。
- **原面板真实账号业务操作未逐项验证**：账号增删、签到/额度领取、配置保存、OAuth 完整回调完成等未用真实账号验证；已验证页面加载、SSO、健康、ping、CodeArts overview/models、Trae OAuth start/cancel。
- **真实浏览器 E2E 已做（Mock/隔离环境）**：使用本机 Chrome headless + CDP、独立临时 profile 完成完整管理面板工作流（`tests/e2e/ui.e2e.test.mjs`）；未对真实云 API、真实本地 Runtime 二进制或真实账号原面板业务做浏览器点击。
- **WorkBuddy Go 原生内核未作为 Worker 接入**：当前仍使用 Python 经典内核；Go 源码/说明保留。

## 2. 官方云 API Provider

- **未用真实官方 API Key 验证**：OpenAI、Anthropic、Gemini、DeepSeek、DashScope、Zhipu、Moonshot、MiniMax、Azure OpenAI 均只通过 Mock HTTP Server 测试；未发起真实推理或计费调用。
- **Gemini 原生协议未实现**：仅 OpenAI-compatible `chat.completions` 入口；未实现原生 `generateContent` 转换。
- **Anthropic 转换边界**：Chat Completions → Messages 支持文本、system、基础 tools/tool_choice、SSE 文本/tool 增量；`image_url` 返回 `protocol_translation_error`；不支持 `responses`。
- **Zhipu / Moonshot / MiniMax 无单独 Mock 用例**：共用 OpenAI-compatible 适配器；预设/配置加载已覆盖，但未单独 mock 厂商端点、未用真实 Key 验证模型列表差异。
- **DashScope 计费方案无法服务端校验**：已实现地域/Base URL 冲突、Workspace Header、billingPlan 字段；无法确认 Key 与计费方案归属。
- **Azure 真实 `/openai/models` 未验证**：模型发现默认 manual；测试连接探测 `/openai/models?api-version=...`，真实资源响应未验证。
- **SSE 已开始后不重试**：按设计不盲目切换 Provider 重试；未实现跨 Provider 自动故障转移。

## 3. 本地模型 Runtime 与进程托管

- **未安装/未真实连接任何本地 Runtime**：本机无 `ollama` / `llama-server`；Ollama、LM Studio、vLLM、llama.cpp 仅 Mock Runtime 测试；未做真实本地模型推理/SSE/取消。
- **真实 Runtime 进程托管未验证**：托管生命周期（启动/日志/PID/身份校验/停止/端口冲突/外部进程拒绝停止/envRefs）仅用 Node fixture 进程验证；未用真实 Ollama/vLLM/llama.cpp/LM Studio 可执行文件验证启动参数、就绪检测、退出原因。
- **LM Studio `/api/v0/models/load|unload` 未在真实版本验证**：按 v0 REST API 约定实现。
- **Ollama 下载/加载/卸载未实现**：只实现连接、`/api/tags`、`/api/show`、Chat/SSE/取消；UI 不显示不支持操作。
- **`/v1/embeddings` 未实现**：统一路由仍只有 `chat.completions`、`responses`、`messages`；调用 `/v1/embeddings` 返回 404。
- **可选协议需显式启用**：vLLM Responses、llama.cpp Responses/Messages、LM Studio Messages 需管理员勾选；未启用返回 `protocol_not_supported`；真实版本支持未验证。
- **embedded-runtime 零 TCP Listener 未实现**：Runtime 自身 loopback Listener 是外部依赖或 Gateway 托管进程；不宣称全系统单一 Listener。
- **Worker 自动重启策略为可选配置**：`restartPolicy` 支持有限次数/退避，但默认关闭；未用真实崩溃循环做长时验证。

## 4. 其他

- **根 `/oauth/callback` 旧回调兼容边界**：已提供显式 `/oauth/workbuddy/callback`、`/oauth/codearts/callback`、`/auth/callback`，并捕获 OAuth start 响应中的 state/ticket_id/session_id 映射到发起 Worker（一次性/过期明确错误）；未捕获的旧根回调按稳定配置默认路由（不依赖运行中 Worker），若同时存在多个未捕获的并发旧式回调仍需使用显式 provider-specific 回调。
- **Provider/Runtime 模型管理并发锁**：单 Gateway 进程内状态 + 原子写文件/事务备份回滚；未做多进程同时管理写锁。
- **浏览器 E2E 依赖本机 Chrome**：使用 `Chrome/Edge` 可执行文件启动 headless/CDP（当前本机 `Chrome 159` 通过）；无浏览器可执行文件的 CI 环境需安装 Chrome 或跳过 `npm run test:e2e`。未增加 Playwright 等 devDependency。
- **第五轮改动未 push**：第四轮三个提交已推送到 `origin/main`；第五轮按本轮明确要求不执行 `git push`、不创建远程提交/Release，代码与文档仅保留在本地工作区。
- **默认管理员密码风险**：按明确要求默认 `admin`；本机真实 `data/secrets.json` 已备份并仅同步 `adminPassword`，尚未改为用户自定义强口令（请用户自行修改并重启）。第五轮新增 `npm run migrate:admin-password -- --apply`（用户主动执行才把已有安装密码设为 admin，只改该字段、先备份、原子替换、不输出密钥）。
- **真实本地 Runtime 进程托管身份捕获失败/拒绝退出的真机验证**：自动化用 Node fixture 与模拟拒绝退出路径验证；真实 Ollama/LM Studio/vLLM/llama.cpp 二进制仍未安装。
- **真实 `data/secrets.json` 未执行 Provider 密钥迁移**：已按用户要求备份并仅同步 `adminPassword='admin'`，其他字段保持；`scripts/migrate-secrets.mjs --apply` 未对真实安装执行；如需切换由用户执行并先备份。
- **本机旧 WorkBuddy 服务未停止**：未启动/停止旧外部服务；Gateway 新默认端口 18787，避免与旧服务端口冲突；不要同时运行旧 WorkBuddy 与 Gateway 内 WorkBuddy Worker（共享账号池风险）。
- **真实 `data/codearts/config.json` 未改动**：其中既有 `listen` 字段属于本地真实配置，未自动改写；若使用 CodeArts OAuth 回调，请将其中虚拟 listen 端口与 Gateway 当前端口对齐（示例/初始化脚本新默认 18787）。
- **已脱敏提交并推送 GitHub；未创建 Release**：第三轮与窗口启停改造已按用户要求提交推送；真实账号/用量数据目录与备份保持在本地 `data/`（Git 忽略），未进入仓库；未在真实账号上发起推理请求。
- **既有 CI 不稳定历史项**：my-agent/agent-toolkit 的既有 CI 抖动与本项目无关，仍保留。

## 第六轮补充（2026-12-18/19，0.5.0）

- **前端只完成模块化拆分的第一阶段**：`public/js/app.js` 仍是主要视图编排文件（约 3000 行），已拆出 `core/`（formatters、store、event-bus、poller、api-client）、`components/`（modal、toast、operation-center）、`views/`（models、overview）；视图级业务拆分（workers/providers/runtimes/详情独立 view 模块）尚未完成，未引入框架。
- **模型批量操作仅覆盖启用/禁用与导出**：批量别名修改、按能力/协议批量筛选后的批量操作、虚拟滚动（当前为 20 条/页分页）未实现。
- **OperationManager 为内存记录**：重启后历史操作记录清空（浏览器刷新可恢复当前运行中/近期记录）；未持久化操作审计日志或接入外部 TSDB/OTel。
- **DNS Rebinding 防护边界**：`enforceOutboundPolicy` 在请求前对主机名做一次 DNS 解析并检查所有地址、禁止自动重定向、并拒绝 URL 中嵌入凭据；Node 内置 fetch 不支持注入自定义 lookup，未做到解析地址与连接地址强绑定，不能宣称完全消除 DNS rebinding。DNS 查询失败时交由 HTTP 客户端正常报网络错误（离线/测试环境的 mock fetch 行为保持不变）。
- **SSRF 测试仅覆盖 URL 语法/特殊地址/IPv4/IPv6 分类与可控 lookup 结果**，未在真实外网 DNS 或企业内网环境实测。
- **真实云 API / 真实 Runtime / 真实内核账号仍全部未用真实凭据或二进制验证**；本轮所有新增自动化均为 Mock/fixture/真实子进程（锁）与真实 Chrome（E2E）。
- **压力测试为单次短时本机 Mock 运行**（约 400+ 请求，见 `docs/STRESS_REPORT.md`）；未做长时间浸泡、内存曲线、真实代理/TLS 延迟或跨进程同时压测；进程内与客户端同进程内存增量不能等同于服务端泄漏结论。
- **启动过程仍会等待自动启动源**：`Gateway.start()` 保留等待 `_startAutoSources()` 以兼容既有行为；模型发现对 `/v1/models` 与推理请求的阻塞已解除，但"启动时完全异步初始化模型目录"仅以定时后台刷新 + 显式触发实现，未把 auto-start 本身改为完全后台。
- **单实例锁基于本机文件系统原子 `O_EXCL`/rename**：适用于本机单数据目录；网络共享文件系统或跨主机并发不在保证范围。
- **第六轮改动尚未提交/推送**（按本轮要求不自行 `git push`、不创建 Release）；工作区修改与新增文件等待用户决定。
