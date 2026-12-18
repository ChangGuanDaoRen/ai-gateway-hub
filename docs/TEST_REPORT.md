# 测试报告

日期：2026-12-18
环境：Windows 10 LTSC 19044 x64；Node v26.13.1；Python 3.13.17；Go 1.27.4；项目根 `C:\tools\ai-gateway-hub`。

## 1. 自动化测试结果

命令：`npm test`

结果：**58 tests / 58 pass / 0 fail / 0 skipped**（串行测试；最近实测约 46 秒，DPAPI 加密调用耗时随机器负载变化）。

明细：

| 测试文件 | 数量 | 覆盖 |
|---|---:|---|
| `tests/ipc/frame-codec.test.mjs` | 5 | 二进制帧往返、分块/粘包、截断、超长、非法 JSON/header/版本 |
| `tests/ipc/rpc-python.test.mjs` | 11 | Python Worker ready、并发、5MiB 分块、背压、SSE、取消、缓冲上限、崩溃恢复、启动失败 |
| `tests/ipc/rpc-go.test.mjs` | 3 | Go Worker ready、并发、SSE、取消、崩溃恢复 |
| `tests/ipc/http-adapter.test.mjs` | 4 | Python BaseHTTPRequestHandler socketpair：JSON/POST/头、close-delimited SSE、chunked、取消后恢复 |
| `tests/api/gateway.test.mjs` | 9 | 单端口/静态、Host/路径、认证分离、模型命名空间（含 `/`）、三协议路由 + Worker Key、SSE、模型禁用、SSO 管理面板代理/shim/头剥离/重定向/Cookie、Worker 停启/日志 |
| `tests/api/security.test.mjs` | 4 | 配置 loopback/唯一性、SecretStore、AdminAuth Cookie、日志脱敏 |
| `tests/api/sso.test.mjs` | 3 | 登录 Cookie/returnTo/全局保护/CSRF/Origin/注销；native Worker 原认证；managed Worker 伪造/跨路径签名拒绝与合法 HMAC |
| `tests/api/providers.test.mjs` | 6 | Preset/配置校验/CSRF/明文 Key 禁止；DPAPI 加密/不回显/模型发现/路由/SSE/取消/Key 轮换/手动模型/删除；Anthropic 原生 + chat 转换 + SSE；自定义 Header/Gemini/DeepSeek/DashScope/Azure；超时/错误分类；非破坏性迁移 |
| `tests/api/runtimes.test.mjs` | 5 | Ollama/LM Studio/vLLM/llama.cpp Mock Runtime 连接/发现/推理/SSE/取消/模型管理/离线恢复/可选协议/回环限制 |
| `tests/integration/real-workers.test.mjs` | 8 | 真实四 Worker 启动/单监听/模型聚合；一次登录四面板 SSO；Trae OAuth Gateway 回调/无 listener/state；OAuth 根回调 + 未知 state；面板流取消；CodeArts 启停恢复；统一注销 |

## 2. 统一 SSO 实测（真实四 Worker，隔离数据）

- 未登录导航 `/admin/{workbuddy,qoder,trae,codearts}/` → 302 `/login?returnTo=...`；未登录 AJAX/API → 401 JSON。
- 一次登录后同一 Cookie 访问四个面板全部 200；HTML 注入 `__AIGW_ADMIN_PREFIX__` / `__AIGW_SSO__` / `__AIGW_CSRF__`。
- WorkBuddy/Qoder/Trae `/panel/status` 返回 `authenticated:true`，无面板密码/Token；CodeArts `/admin/api/overview` 与 `/v1/models` 无 Authorization 头 200，页面/响应不含测试 Worker Key。
- Trae OAuth start/cancel 仅需 Gateway Cookie + CSRF；无临时 loopback listener；未知 state 400 `oauth_state_unknown`。
- 统一注销后四面板导航 302、管理 API 401。
- Worker 进程树监听检查：Gateway 进程树只有 Gateway 自己 1 个临时测试端口，四个 Worker 无 TCP LISTEN。
- 内部认证：无 Cookie 带伪造 `X-AIGW-*`/`X-Panel-Token` 仍 401；managed fixture 伪造/跨路径签名 401，合法 HMAC 200；native fixture 保留原密码登录。

## 3. Provider / Runtime Mock 测试明细

### 官方 Provider（Mock HTTP Server）

- 配置/密钥：Preset 列表；认证类型；CSRF 必需；明文 Key 字段禁止；Key 只存加密库（配置只含 `vault:providerKeys.<id>`）；API/配置/加密文件/日志无明文；删除 Provider 清理模型与加密 Key。
- 认证：Bearer（OpenAI-compatible/DeepSeek/Gemini/DashScope）、`x-api-key` + `anthropic-version`（Anthropic）、`api-key`（Azure）、自定义 Header（`X-Custom-Key`）。
- 模型发现：`GET /models`、Anthropic `/v1/models`、Azure `/openai/models?api-version=`、手动模型合并；元数据来源 `provider-api` / `manual`。
- 路由：统一 `/v1/models` 聚合；含 `/` 原始模型 ID 不拆分；`chat.completions` / `responses` / `messages` 协议支持检查；不支持协议 400 `protocol_not_supported`。
- Anthropic：原生 `/v1/messages` 透传；`/v1/chat/completions` 非流式转换；SSE 事件回译为 OpenAI chunk + `[DONE]`。
- SSE/取消/超时：SSE 首块及时、顺序保持、以 `[DONE]` 结束；客户端 abort 传播到上游关闭；超时返回 504 `provider_timeout`。
- 错误分类：401 → 502 `provider_auth_error`；429 → 429 `provider_rate_limited`；500 → 502 `provider_upstream_error`；400 → 400 `provider_bad_request`。
- 密钥存储：Windows DPAPI 实际加密/解密（临时目录）；迁移 dry-run/apply/备份；输出不含明文。
- 未测：真实官方 API Key、真实端点、真实计费推理、真实模型列表字段差异。

### 本地 Runtime（Mock Runtime HTTP Server）

- Ollama：连接、`/api/tags` 发现、`/api/show` 信息、Chat、SSE、不支持 load 返回 400。
- LM Studio：连接、`/v1/models`（含 `org/model-v1`）、可选 `/v1/messages`、`/api/v0/models` 状态/详情/加载/卸载。
- vLLM：可选 Bearer 认证、`/health`、默认仅 chat、可选 Responses 启用后成功、未启用返回 `protocol_not_supported`。
- llama.cpp：Chat/Responses/Messages、SSE 取消传播、手动模型。
- 离线/恢复：disconnect 后 503 `runtime_disconnected`；关闭 Mock Server 后 connect 失败 `runtimeConnected=false`；同端口重启后 connect 成功并恢复推理。
- 回环限制：非 loopback 本地 Runtime 配置返回 400 `LOCAL_RUNTIME_LOOPBACK_ONLY`。
- 未测：本机未安装任何真实 Runtime；未做真实本地模型推理/SSE/取消；LM Studio `/api/v0` 加载/卸载端点未在真实版本验证。

## 4. 真实内核验证边界（未完成项，不得视为已通过）

- **真实账号推理成功**：未验证。隔离测试数据中 Qoder/Trae/CodeArts 账号池为空；WorkBuddy 使用空数据目录，未使用含真实账号的 `data/workbuddy` 快照启动，避免触碰旧 8788 服务/刷新上游 token。
- **真实上游 SSE**：未验证；SSE 由测试 Worker、Provider Mock、Runtime Mock 覆盖；真实内核代码路径保留但未用真实账号实测。
- **真实上游取消**：未验证；测试 Worker/Provider Mock/Runtime Mock 与 Qoder 面板流取消已验证。
- **原面板管理操作全覆盖**：已验证登录继承、状态、健康、ping、CodeArts overview/models、Trae OAuth start/cancel；账号增删/签到/配置保存等未逐项真实账号验证。
- **真实浏览器 E2E**：未引入浏览器自动化；UI 通过静态/API/HTML shim 断言验证。
- **WorkBuddy Go 原生内核**：未接入，当前为 Python 经典内核。
- **根 `/oauth/callback` 冲突**：默认给 WorkBuddy；独立 CodeArts 使用 `/oauth/codearts/callback` 或面板粘贴回调 URL；并发 OAuth 需人工区分。

## 5. 手动/静态验证

- 本机 `data/secrets.json` 未被修改；`data/providers.json` / `data/provider-secrets.json` 在真实数据目录未创建（测试使用临时目录）；真实账号快照未启动。
- `config/gateway.json` 默认端口 8788；本机当前 8788 被旧 WorkBuddy 服务占用，未擅自停止；自动化测试使用 `port=0` 临时端口。
- 已按用户要求提交并推送 GitHub；未创建 Release；未修改真实账号数据。
