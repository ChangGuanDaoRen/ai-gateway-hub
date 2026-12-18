# 官方云厂商 Provider 支持矩阵

日期：2026-12-18
范围：`src/providers/cloud/*`、`src/providers/provider-registry.mjs`。
测试口径：**Mock HTTP Server 自动化测试通过** ≠ 真实官方端点已用真实 Key 验证。本轮没有使用任何真实云厂商 Key 发起推理请求；未产生计费调用。

## 1. 总表

| 预设 ID | 厂商 | 默认 Base URL | 默认认证 | 已实现协议 | 模型发现 | 连接测试 | Mock 测试 | 真实官方端点 |
|---|---|---|---|---|---|---|---|---|
| `openai` | OpenAI | `https://api.openai.com/v1` | `Authorization: Bearer` | `chat.completions`, `responses` | `GET /models`（API） | 非计费 models | 通过（同 OpenAI-compatible 适配器；测试用 mock Base URL） | ❌ 未用真实 Key 验证 |
| `anthropic` | Anthropic | `https://api.anthropic.com` | `x-api-key` + `anthropic-version: 2023-06-01` | `messages`（原生）, `chat.completions`（协议转换） | `GET /v1/models`（API） | 非计费 models | ✅ 原生 messages、chat 转换、SSE 回译、错误路径 | ❌ 未用真实 Key 验证 |
| `gemini` | Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai/` | `Authorization: Bearer`（可改） | `chat.completions`（OpenAI-compatible 入口） | `GET /models`（API，兼容 `/models/` 前缀归一化） | 非计费 models | ✅ 使用 mock OpenAI-compatible 端点 | ❌ 未用真实 Key 验证；未实现 Gemini 原生 generateContent |
| `deepseek` | DeepSeek | `https://api.deepseek.com` | `Authorization: Bearer` | `chat.completions` | `GET /models`（API） | 非计费 models | ✅；验证 `/v1/messages` 返回 `protocol_not_supported` | ❌ 未用真实 Key 验证 |
| `dashscope` | 阿里云 DashScope / Qwen | CN: `https://dashscope.aliyuncs.com/compatible-mode/v1`；INTL: `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | `Authorization: Bearer` + 可选 `X-DashScope-WorkSpace` | `chat.completions` | `GET /models`（API） | 非计费 models | ✅ 地域/Workspace/计费方案字段、Base URL 冲突拒绝、mock 请求头校验 | ❌ 未用真实 Key 验证；计费方案仅配置/提示，不代替官方账号校验 |
| `zhipu` | 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4/` | `Authorization: Bearer` | `chat.completions` | `GET /models`（API） | 非计费 models | ⚠️ 预设/配置加载已覆盖；同一 OpenAI-compatible 适配器；未单独 mock 该 preset 端点 | ❌ 未用真实 Key 验证 |
| `moonshot` | Moonshot Kimi | `https://api.moonshot.ai/v1` | `Authorization: Bearer` | `chat.completions` | `GET /models`（API） | 非计费 models | ⚠️ 预设/配置加载已覆盖；同一 OpenAI-compatible 适配器；未单独 mock 该 preset 端点 | ❌ 未用真实 Key 验证 |
| `minimax` | MiniMax | `https://api.minimax.io/v1` | `Authorization: Bearer` | `chat.completions` | `GET /models`（API；如账号无此接口可切 manual） | 非计费 models；manual 可探测 | ⚠️ 预设/配置加载已覆盖；同一 OpenAI-compatible 适配器；未单独 mock 该 preset 端点 | ❌ 未用真实 Key 验证 |
| `azure-openai` | Azure OpenAI | 由 `endpoint` 派生（`https://<resource>.openai.azure.com`） | `api-key` Header | `chat.completions`（可选 `responses` 需版本支持） | 默认 manual；API 模式 `/openai/models?api-version=` | 探测 `/openai/models?api-version=...` | ✅ endpoint/apiVersion/deployment/URL/`api-key` 头校验 | ❌ 未用真实 Azure 资源验证 |
| `custom-openai` | 自定义 OpenAI-Compatible | 管理员配置（要求 https；测试允许 loopback http） | 可配置：bearer / x-api-key / api-key / 自定义 header / none | `chat.completions`, `responses` | `GET /models`（API）或 manual/static | 非计费 models | ✅ bearer、自定义 Header、手动模型、超时、错误分类、SSE/取消 | 取决于配置的自定义服务，未用真实第三方服务验证 |

## 2. 通用能力

- **认证适配**：`bearer`、`x-api-key`、`api-key`、`header`（自定义 Header 名）、`none`；预设额外头（如 `anthropic-version`）与自定义非认证头；密钥不进入 URL Query。
- **模型发现**：`api` / `manual` / `static`；手动模型通过 API/UI 添加，`metadataSource=manual`；API 发现为 `provider-api`；不使用伪造的实时发现。
- **测试连接**：默认调用模型列表/健康类非计费接口；不自动发起推理；测试失败返回 `{ok:false, error:{code,status,message}}`；不泄露 Key。
- **错误分类**：401/403 → `provider_auth_error`；404 → `provider_model_not_found`；429 → `provider_rate_limited`；400/422 → `provider_bad_request`；5xx → `provider_upstream_error`；3xx → `provider_redirect_blocked`；超时 → `provider_timeout`；连接失败 → `provider_unreachable`；非法 JSON → `provider_invalid_json`。
- **流式/取消**：`openUpstreamStream` 使用 Node fetch + AbortController；SSE 逐块转发；客户端断开向上游传播取消；超时在响应头到达前生效；非流式请求超时覆盖完整读取。
- **DashScope 防混用**：配置校验拒绝 `region=intl` 与 CN Base URL 这类已知地域/Base URL 冲突；Workspace 通过 Header 传递；`billingPlan` 仅记录/提示，无法从服务端验证 Key 所属计费方案，UI 提示用户确认 Key 与方案一致。
- **Azure**：支持 `endpoint`、`apiVersion`、`deployment`；`deployment` 留空时使用模型 ID 作为 deployment；模型发现默认 manual（可通过测试连接探测 `/openai/models`）。
- **Anthropic 转换边界**：当前 Chat Completions → Messages 支持文本、system、基础 tools/tool_choice、非流式与 SSE 文本/tool 增量；`image_url` 明确返回 `protocol_translation_error`，不假装支持图片；不支持 `responses`。

## 3. 测试覆盖明细

`tests/api/providers.test.mjs`（6 项）实测：

- Preset 列表、认证类型、禁止明文 Key 字段、CSRF、DashScope 地域冲突拒绝、本地 Runtime 非 loopback 拒绝、重复 ID 冲突；
- Provider 配置/加密密钥/API Key 不回显、配置只含 `vault:` 引用、模型发现、`/v1/models` 聚合、含 `/` 原始模型 ID 路由、Responses、SSE 增量/顺序/`[DONE]`、取消传播、Key 轮换、模型目录过滤与启停、删除清理模型与密钥；
- Anthropic x-api-key、原生 `/v1/messages`、Chat 非流式转换、Chat SSE 回译；
- 自定义 Header 认证、Gemini（mock OpenAI-compatible）、DeepSeek、DashScope 地域/Workspace、Azure endpoint/apiVersion/deployment/api-key；
- 超时（504 `provider_timeout`）、401/429/500/400 错误分类、Provider 删除；
- `ProviderSecrets` DPAPI 加密/解密、非破坏性迁移、备份、输出不含明文。

## 4. 真实端点验证清单（未完成）

- 未使用真实 OpenAI / Anthropic / Gemini / DeepSeek / DashScope / Zhipu / Moonshot / MiniMax / Azure Key 调用真实端点或推理。
- 未验证真实厂商模型列表字段差异、限流/错误原文、真实 SSE 细节、真实 Anthropic 工具调用/流式事件完整集合。
- 未验证真实 DashScope 地域/Workspace/计费方案组合；仅实现配置校验与请求头。
- 未验证 Azure 真实 `/openai/models` 可用性；manual 模式可正常手动添加模型。
- 官方文档链接保留在各 Preset `docsUrl`，实现按提供的默认 Base URL 与公开接口约定编写；上线真实 Key 前应按官方当前文档复核字段/模型名。
