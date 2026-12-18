# 官方云厂商 Provider 支持矩阵

日期：2026-12-18（第三轮：统一生命周期、独立实例详情页、按需启动、可用模型目录）
范围：`src/providers/cloud/*`、`src/providers/provider-registry.mjs`、`src/providers/provider-manager.mjs`。
测试口径：**Mock HTTP Server 自动化测试通过** ≠ 真实官方端点已用真实 Key 验证。本轮没有使用任何真实云厂商 Key 发起真实推理请求；未产生计费调用。

## 1. 总表

| 预设 ID | 厂商 | 默认 Base URL | 默认认证 | 已实现协议 | 模型发现 | 连接测试 | Mock 测试 | 真实官方端点 |
|---|---|---|---|---|---|---|---|---|
| `openai` | OpenAI | `https://api.openai.com/v1` | `Authorization: Bearer` | `chat.completions`, `responses` | `GET /models`（API） | 非计费 models | 通过（OpenAI-compatible 适配器；mock Base URL） | ❌ 未用真实 Key 验证 |
| `anthropic` | Anthropic | `https://api.anthropic.com` | `x-api-key` + `anthropic-version: 2023-06-01` | `messages`（原生）, `chat.completions`（协议转换） | `GET /v1/models`（API） | 非计费 models | ✅ 原生 messages、chat 转换、SSE 回译、错误路径 | ❌ 未用真实 Key 验证 |
| `gemini` | Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai/` | `Authorization: Bearer`（可改） | `chat.completions`（OpenAI-compatible 入口） | `GET /models`（API，兼容 `/models/` 前缀归一化） | 非计费 models | ✅ 使用 mock OpenAI-compatible 端点 | ❌ 未用真实 Key 验证；未实现 Gemini 原生 generateContent |
| `deepseek` | DeepSeek | `https://api.deepseek.com` | `Authorization: Bearer` | `chat.completions` | `GET /models`（API） | 非计费 models | ✅；验证 `/v1/messages` 返回 `protocol_not_supported` | ❌ 未用真实 Key 验证 |
| `dashscope` | 阿里云 DashScope / Qwen | CN: `https://dashscope.aliyuncs.com/compatible-mode/v1`；INTL: `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | `Authorization: Bearer` + 可选 `X-DashScope-WorkSpace` | `chat.completions` | `GET /models`（API） | 非计费 models | ✅ 地域/Workspace/计费方案字段、Base URL 冲突拒绝、mock 请求头校验 | ❌ 未用真实 Key 验证；计费方案仅配置/提示，不代替官方账号校验 |
| `zhipu` | 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4/` | `Authorization: Bearer` | `chat.completions` | `GET /models`（API） | 非计费 models | ⚠️ 预设/配置加载已覆盖；同一 OpenAI-compatible 适配器；未单独 mock 该 preset 端点 | ❌ 未用真实 Key 验证 |
| `moonshot` | Moonshot Kimi | `https://api.moonshot.ai/v1` | `Authorization: Bearer` | `chat.completions` | `GET /models`（API） | 非计费 models | ⚠️ 预设/配置加载已覆盖；同一 OpenAI-compatible 适配器；未单独 mock 该 preset 端点 | ❌ 未用真实 Key 验证 |
| `minimax` | MiniMax | `https://api.minimax.io/v1` | `Authorization: Bearer` | `chat.completions` | `GET /models`（API；账号无此接口可切 manual） | 非计费 models；manual 可探测 | ⚠️ 预设/配置加载已覆盖；同一 OpenAI-compatible 适配器；未单独 mock 该 preset 端点 | ❌ 未用真实 Key 验证 |
| `azure-openai` | Azure OpenAI | 由 `endpoint` 派生（`https://<resource>.openai.azure.com`） | `api-key` Header | `chat.completions`（可选 `responses` 需版本支持） | 默认 manual；API 模式 `/openai/models?api-version=` | 探测 `/openai/models?api-version=...` | ✅ endpoint/apiVersion/deployment/URL/`api-key` 头校验 | ❌ 未用真实 Azure 资源验证 |
| `custom-openai` | 自定义 OpenAI-Compatible | 管理员配置（https；测试允许 loopback http） | 可配置：bearer / x-api-key / api-key / 自定义 header / none | `chat.completions`, `responses` | `GET /models`（API）或 manual/static | 非计费 models | ✅ bearer、自定义 Header、手动模型、超时、错误分类、SSE/取消 | 取决于配置的自定义服务，未用真实第三方服务验证 |

## 2. 实例与生命周期（第三轮）

- **同厂商多实例**：每个实例独立 ID（如 `openai-main`、`openai-secondary`），独立配置、密钥引用、模型命名空间、健康/错误、启停状态；创建/更新/删除互不影响。
- **逻辑生命周期**：`enabled`（参与权限）、`autoStart`（Gateway 启动时自动逻辑启动，持久化到 `data/providers.json`）、`desiredState`、`runtimeState`（`disabled`/`stopped`/`starting`/`running`/`failed`）、`healthy`、`modelsAvailable`。官方 API 不创建 OS 进程。
- **默认按需**：Gateway 启动只自动启动 `enabled && autoStart` 的实例；默认 `autoStart=false`，不探测外部 API；其余保持 `stopped`，缓存模型标 stale/不可用。
- **独立启停**：`POST /api/gateway/providers/{id}/start|stop`（逻辑启停）、`enable|disable`（配置权限/模型目录与路由门控）、`auto-start`（持久化启动策略）。停止/禁用后 `/v1` 返回 `provider_stopped`/`provider_disabled`，`/v1/models` 不再列出；单个 Provider 失败不阻塞/不影响其他 Provider。
- **详情页**：`/providers/{instance-id}/` 显示逻辑生命周期、健康、模型、最近错误、日志、测试/同步/启停/停用/autoStart、API Key 仅「已配置/未配置」不回显。
- **测试连接**：默认只调用模型列表/健康等非计费接口；不自动发起推理；manual/static 模式按需探测配置的 models 路径；不泄露 Key。

## 3. 通用能力与安全

- **认证适配**：`bearer`、`x-api-key`、`api-key`、`header`、`none`；预设额外头（如 `anthropic-version`）；extraHeaders 禁止认证类头与 `x-aigw-*`；密钥不进 URL Query。
- **模型发现**：`api` / `manual` / `static`；手动模型 `metadataSource=manual`；API 发现 `provider-api`；不伪造实时发现。
- **错误分类**：401/403 → `provider_auth_error`；404 → `provider_model_not_found`；429 → `provider_rate_limited`；400/422 → `provider_bad_request`；5xx → `provider_upstream_error`；3xx → `provider_redirect_blocked`；超时 → `provider_timeout`；连接失败 → `provider_unreachable`；非法 JSON → `provider_invalid_json`。
- **流式/取消**：`openUpstreamStream` 使用 Node fetch + AbortController；SSE 逐块转发；客户端断开向上游传播取消；超时在响应头到达前生效；非流式超时覆盖完整读取；SSE 已开始后不盲目切换 Provider 重试。
- **SSRF/URL**：仅管理员配置 Base URL；云 Provider 非 loopback 必须 https，禁止 URL 凭据/fragment；`redirect:'manual'` 阻断重定向；推理请求不能动态指定上游 URL。
- **DashScope 防混用**：拒绝已知地域/Base URL 冲突；Workspace 通过 Header；`billingPlan` 仅记录/提示，无法从服务端验证 Key 所属方案。
- **Azure**：endpoint/apiVersion/deployment；deployment 留空使用模型 ID；模型发现默认 manual。
- **Anthropic 转换边界**：Chat Completions → Messages 支持文本、system、基础 tools/tool_choice、非流式与 SSE 文本/tool 增量；`image_url` 返回 `protocol_translation_error`；不支持 `responses`。
- **删除/禁用清理**：删除清理配置、模型目录项与加密密钥引用；禁用/停止/自动刷新失败正确把模型标 stale/unavailable，并保留最近错误与诊断。
- **原子持久化**：`data/providers.json` tmp+rename；密钥只存加密库 `data/provider-secrets.json` 与 `vault:` 引用；不使用明文字段（`apiKey` 输入被提取加密，持久化配置不允许明文 Key 字段）。

## 4. 测试覆盖

`tests/api/providers.test.mjs`（6 项）+ `tests/api/lifecycle.test.mjs`（7 项中云端部分）覆盖：Preset/配置校验/CSRF/明文禁止/非 loopback/地域冲突；加密密钥/不回显/模型发现/含 `/` 原始 ID 路由/Responses/SSE/取消/Key 轮换/手动模型/删除清理；Anthropic 原生+转换+SSE；自定义 Header/Gemini/DeepSeek/DashScope/Azure；超时/错误分类；DPAPI 迁移；多实例独立启停/启用停用/失败隔离/autoStart 重启恢复/模型目录可用性/别名。

## 5. 未验证 / 未完成

- 真实官方端点与真实 Key 全部未验证（OpenAI、Anthropic、Gemini、DeepSeek、DashScope、Zhipu、Moonshot、MiniMax、Azure、自定义第三方）。
- Zhipu/Moonshot/MiniMax 无单独 Mock 端点用例（共用通用适配器）。
- Gemini 原生 `generateContent` 未实现；Anthropic 转换不支持图片/responses；DashScope billingPlan 无法服务端校验；Azure 真实 `/openai/models` 未验证。
- `/v1/embeddings` 未实现。

## 4. 第四轮可靠性补充（2026-12-18）
- **每实例重试/熔断**：记录 `lastRefreshAttempt`/`consecutiveFailures`/`circuitState`/`nextRetryAt`/`health`；失败指数退避 + 随机抖动 + 总自动重试预算（可配置 `providerRetry`），连续失败熔断并保留 stale 目录；自动 `/v1/models` / 推理请求不再反复探测失效实例；手动 test/refresh 绕过自动冷却且同实例并发去重。
- **HTTP Client**：JSON 超时覆盖响应正文读取；流式按 chunk 限制 `maxResponseBytes`（包含非 2xx）；流式生成使用首包超时与空闲超时，客户端取消标 `client_cancelled`，不误报 Provider 故障；错误输出经脱敏。
- **事务持久化**：Provider 配置与加密密钥库跨文件更新快照/回滚；失败恢复原配置与密钥引用；回滚失败明确 `partial_failure`；损坏 Provider 配置保留原文件并阻止覆盖写入，单条无效记录保留并报告。
- **管理面板**：Provider 卡片/详情显示逻辑状态、健康、熔断/等待重试、最近尝试/同步/测试、密钥已配置（不回显）、操作日志；取消/失败操作在 Operation Center 留有错误结果。
- **验证**：`tests/api/provider-retry.test.mjs`、`tests/api/http-client.test.mjs`、`tests/api/transactions.test.mjs`、`tests/api/config-validation.test.mjs`、`tests/e2e/ui.e2e.test.mjs` 均通过（Mock 云 API；无真实云 Key 计费调用）。
