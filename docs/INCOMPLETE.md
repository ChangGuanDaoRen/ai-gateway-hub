# 未完成事项清单

日期：2026-12-18
说明：以下为截至本轮结束仍未实现、未实测或仅有 Mock 验证的事项；不把 Mock/局部验证写成真实完成。

## 1. 真实账号与真实上游验证

- **四个内核真实账号推理/SSE/取消未验证**：隔离测试中 WorkBuddy 使用空数据目录，Qoder/Trae/CodeArts 账号池为空；未触碰 `data/workbuddy` 真实账号快照，也未启动旧 8788 服务。真实内核 chat 成功、真实上游 SSE、真实上游取消仍需有可用账号后实测。
- **原面板真实账号业务操作未逐项验证**：账号增删、签到/额度领取、配置保存、OAuth 完整回调完成等未用真实账号逐项验证；已验证页面加载、SSO 状态、健康、ping、CodeArts overview/models、Trae OAuth start/cancel。
- **WorkBuddy/Qoder/Trae 面板视觉交互未用真实浏览器逐页点击验证**：已注入 shim/隐藏重复登录 UI 并验证后端授权；未做真实浏览器全按钮验收。
- **WorkBuddy Go 原生内核未作为 Worker 接入**：当前仍使用 Python 经典内核（上游推荐稳定内核）；Go 源码/说明保留。

## 2. 官方云厂商 Provider

- **未用真实官方 API Key 验证**：OpenAI、Anthropic、Gemini、DeepSeek、DashScope、Zhipu、Moonshot、MiniMax、Azure OpenAI 均只通过 Mock HTTP Server 测试；未发起真实计费推理。
- **Gemini 原生协议未实现**：仅实现 Gemini OpenAI-compatible 入口（`chat.completions`）；未实现原生 `generateContent` 协议转换。
- **Anthropic 转换边界**：Chat Completions → Messages 支持文本、system、基础 tools/tool_choice、SSE 文本/tool 增量；不支持图片（`image_url` 明确报错），不支持 `responses`。
- **Zhipu / Moonshot / MiniMax 无单独 Mock 用例**：与通用 OpenAI-compatible 适配器共用实现，预设/配置加载已覆盖；未单独 mock 每个厂商端点，未用真实 Key 验证模型列表接口差异。
- **DashScope 计费方案无法服务端校验**：实现地域/Base URL 冲突拒绝、Workspace Header、billingPlan 字段与 UI 提示；无法从 API 侧确认 Key 与计费方案属于同一方案，需用户自行确认。
- **Azure 真实 `/openai/models` 未验证**：默认 manual 发现；测试连接探测 `/openai/models?api-version=...`，真实 Azure 资源可能返回不同响应，需真实环境验证。

## 3. 本地模型 Runtime

- **未安装/未真实连接任何本地 Runtime**：本机无 `ollama` / `llama-server`；Ollama、LM Studio、vLLM、llama.cpp 全部仅 Mock Runtime 测试；未做真实本地模型推理/SSE/取消。
- **LM Studio `/api/v0/models/load|unload` 未在真实版本验证**：按 v0 REST API 约定实现，实际路径/行为需按当前 LM Studio 官方文档与本机版本核对。
- **Ollama 下载/加载/卸载未实现**：只实现连接、`/api/tags`、`/api/show`、Chat/SSE/取消；UI 不显示不支持的操作。
- **`/v1/embeddings` 未实现**：统一路由仍只有 `chat.completions`、`responses`、`messages`；llama.cpp/vLLM/Ollama 的 Embeddings 未接入；调用 `/v1/embeddings` 返回 404。
- **可选协议需显式启用**：vLLM Responses、llama.cpp Responses/Messages、LM Studio Messages 均需管理员在配置中勾选；未启用时明确返回 `protocol_not_supported`；实际版本支持情况未验证。
- **embedded-runtime 零 TCP Listener 未实现**：启用本地 Runtime 时外部进程自身在 loopback 监听其端口；本版不隐瞒该边界，也未用假实现冒充。

## 4. 其他

- **根 `/oauth/callback` 冲突**：WorkBuddy 的 CodeArts/Raccoon 出口与独立 CodeArts 都需要根回调；默认给运行中的 WorkBuddy，独立 CodeArts 用 `/oauth/codearts/callback` 或面板粘贴回调 URL；并发 OAuth 仍需人工区分。
- **管理 UI 未做完整浏览器端 E2E 测试**：前端原生 JS 功能已实现并做静态/API 测试；未引入浏览器自动化 E2E 测试框架。
- **Provider/Runtime 模型管理并发/锁**：ProviderManager 单进程内存状态 + 原子写文件；未做多进程并发管理写锁（本机单 Gateway 进程运行）。
- **密钥迁移未对真实 `data/secrets.json` 执行 `--apply`**：只实现并在临时目录测试迁移/备份/加密；真实旧密钥文件保持不变；如需切换由用户执行 `node scripts/migrate-secrets.mjs` 先 dry-run 再 `--apply`。
- **本机 8788 仍被旧 WorkBuddy 占用**：本轮未停止旧进程；正式启动默认 8788 前需先停旧服务；自动化测试使用临时端口。
- **未创建 Release**：本轮改动已按用户要求提交并推送到 GitHub；未创建 Release、未推送本地备份分支。
- **既有 CI 不稳定历史项**：my-agent/agent-toolkit 的既有 CI 抖动与本项目无关，仍保留。
