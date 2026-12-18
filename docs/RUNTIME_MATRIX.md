# Local Runtime 支持矩阵

日期：2026-12-18
范围：`src/providers/local/*`、`src/providers/provider-registry.mjs`。
测试口径：**Mock Runtime 自动化测试通过** ≠ 真实 Ollama / LM Studio / vLLM / llama.cpp 已连接或推理。本机实测未安装 `ollama` / `llama-server`，默认端口 11434 / 1234 / 8000 / 8080 均空闲；本轮未安装任何 Runtime，也未用真实本地模型推理。

## 1. 总表

| Runtime | 预设 ID | 默认地址（可修改，仅回环） | 认证 | 已实现协议 | 模型发现 | 健康/连接测试 | 模型管理能力 | Mock 测试 | 真实 Runtime |
|---|---|---|---|---|---|---|---|---|---|
| Ollama | `ollama` | `http://127.0.0.1:11434` | 默认无；可配置 | `chat.completions` | `GET /api/tags` | `GET /api/tags` | 列表/详情（`POST /api/show`）；不提供下载/加载/卸载 | ✅ 连接、模型列表、模型信息、Chat、SSE、取消、离线/恢复；load 返回 `RUNTIME_ACTION_UNSUPPORTED` | ❌ 未安装/未真实连接 |
| LM Studio | `lmstudio` | `http://127.0.0.1:1234` | 默认无；可配置 | `chat.completions`；可选 `messages`（需版本支持，显式启用） | `GET /v1/models` | `GET /v1/models` | 列表（`/api/v0/models`）、详情（`GET /api/v0/models/{id}`）、加载（`POST /api/v0/models/load`）、卸载（`POST /api/v0/models/unload`）；不提供下载 | ✅ 连接、模型列表（含 `/` 原始 ID）、模型状态、详情/加载/卸载、可选 `/v1/messages` | ❌ 未安装/未真实连接；`/api/v0` 管理端点按 LM Studio v0 REST 约定实现，未在本机真实版本验证 |
| vLLM | `vllm` | `http://127.0.0.1:8000` | 默认无；支持可选 Bearer Key（存入加密库） | `chat.completions`；可选 `responses`（需版本支持，显式启用） | `GET /v1/models` | `GET /health` | 仅列表；无加载/卸载/下载 | ✅ 连接（Bearer 校验）、模型列表、Chat、可选 Responses、协议不支持拒绝 | ❌ 本机未安装；Windows 需 WSL2/Docker，本版不假定原生可用 |
| llama.cpp | `llamacpp` | `http://127.0.0.1:8080` | 默认无；可配置 | `chat.completions`；可选 `responses`、`messages`（需实际支持，显式启用） | `GET /v1/models` | `GET /health` | 仅列表；无加载/卸载/下载 | ✅ 连接、模型列表、Chat、可选 Responses/Messages、SSE/取消 | ❌ 本机未安装/未真实连接 |

## 2. 通用能力与安全边界

- **回环限制**：`normalizeProviderConfig` 对 `local-runtime` 强制 `baseUrl` 主机为 `127.0.0.1` / `localhost` / `::1`，拒绝局域网/公网地址；测试验证 `http://192.168.1.20:11434` 返回 `400 LOCAL_RUNTIME_LOOPBACK_ONLY`。
- **连接/断开**：`POST /api/gateway/runtimes/{id}/connect` 测试连接并同步模型；`disconnect` 只标记断开/模型 stale，不终止外部 Runtime 进程；连接失败记录 `lastError` 与 `runtimeConnected=false`；Runtime 恢复后可重新连接。
- **协议能力**：默认只启用基础 `chat.completions`；Responses / Messages 等列为 `optionalProtocols`，必须管理员显式勾选启用，未启用时 `/v1/responses` 或 `/v1/messages` 返回 `400 protocol_not_supported`，不伪造兼容。
- **模型管理按钮**：UI 只在 `capabilities.modelManagement` 为真时显示模型信息/加载/卸载按钮；Ollama/vLLM/llama.cpp 不显示加载/卸载；任何 Runtime 都不显示下载/显存控制按钮。
- **SSE/取消**：推理经 `openUpstreamStream` 逐块转发；客户端断开向 Runtime HTTP 请求传播取消；Mock 测试验证流式顺序与取消后上游连接关闭。
- **Windows 说明**：vLLM 通常通过 WSL2 或 Docker 运行；本版只实现 loopback HTTP 客户端，不假定 Windows 本机原生安装一定可用。
- **vLLM 安全提示**：vLLM 自身的 API Key 并不能保护其所有管理和推理路径；只应通过 Gateway 内部 loopback 连接使用，不能直接向局域网暴露。Gateway 的 Provider 配置界面只接受 loopback 地址，但不会也无法控制外部 Runtime 的启动参数；部署者需自行确保 Runtime 只绑定 127.0.0.1。
- **监听边界**：Gateway 对外只监听 `127.0.0.1:8788`；启用本地 Runtime 时，Runtime 外部进程自身会在 loopback 上监听（默认 11434/1234/8000/8080）。因此**不能宣称整个系统只有一个 TCP Listener**；Agent 仍只配置 Gateway `/v1`。本版没有实现 embedded-runtime，也没有用假实现冒充零监听。

## 3. 测试覆盖明细

`tests/api/runtimes.test.mjs`（5 项）实测（Mock Runtime HTTP Server 运行在测试进程内，仅作为外部 Runtime 的替代）：

1. **Ollama**：connect、`/api/tags` 模型发现、`/api/show` 模型信息、Chat、SSE、`load` 不支持返回 400、模型目录记录 `providerType=local-runtime` / `vendor=ollama` / `metadataSource=runtime-api`；
2. **LM Studio**：connect、`/v1/models` 发现（含 `org/model-v1` 原始 ID 含 `/`）、可选 `messages`、`/api/v0/models` 状态、`/api/v0/models/{id}`、load/unload；
3. **vLLM**：可选 Bearer 认证、`/health` 探测、默认仅 chat、`/v1/responses` 未启用返回 `protocol_not_supported`、启用后 refresh 并成功 Responses；
4. **llama.cpp**：connect、Chat/Responses/Messages、手动模型、SSE 取消传播；
5. **离线/恢复**：`disconnect` 后推理返回 `503 runtime_disconnected`；关闭 Mock Server 后 `connect` 返回 `ok:false`、`runtimeConnected:false`；同端口重启 Mock Server 后 `connect` 成功并恢复推理；`/api/runtime` 别名可用。

## 4. 未验证 / 未完成

- 未安装或真实连接 Ollama / LM Studio / vLLM / llama.cpp；未做真实本地模型推理、真实 SSE、真实取消。
- LM Studio `/api/v0/models/load|unload` 路径按 v0 REST API 约定实现，但未在本机真实 LM Studio 版本验证；若版本路径不同需按官方当前文档调整。
- Ollama 模型下载/卸载/加载未实现（UI 不显示）；仅实现模型列表与 `/api/show` 信息。
- `/v1/embeddings` 未纳入统一路由，因此 llama.cpp/vLLM/Ollama 的 Embeddings 能力未实现。
- 未实现本地 Runtime 的显存/并发/加载状态实时监控；只读取 Runtime API 返回的模型状态（LM Studio）。
- 未实现 embedded-runtime 零 TCP Listener 方案（明确列为独立研究方向）。
