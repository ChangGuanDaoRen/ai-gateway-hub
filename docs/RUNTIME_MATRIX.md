# Local Runtime 支持矩阵

日期：2026-12-18（第三轮：统一生命周期、可选进程托管、可用模型目录）
范围：`src/providers/local/*`、`src/providers/local/runtime-process.mjs`、`src/providers/provider-registry.mjs`。
测试口径：**Mock Runtime / Mock 托管进程自动化测试通过** ≠ 真实 Ollama / LM Studio / vLLM / llama.cpp 已连接或推理。本机未安装 `ollama` / `llama-server`，默认端口 11434 / 1234 / 8000 / 8080 空闲；本轮未安装任何 Runtime，未做真实本地模型推理。

## 1. 总表

| Runtime | 预设 ID | 默认地址（可修改，仅回环） | 认证 | 已实现协议 | 模型发现 | 健康/连接测试 | 模型管理能力 | 进程托管 | Mock 测试 | 真实 Runtime |
|---|---|---|---|---|---|---|---|---|---|---|
| Ollama | `ollama` | `http://127.0.0.1:11434` | 默认无；可配置 | `chat.completions` | `GET /api/tags` | `GET /api/tags` | 列表/详情（`POST /api/show`）；不提供下载/加载/卸载 | 可选：配置可执行文件/参数/目录/envRefs 后由 Gateway 启动并监控 | ✅ 连接、发现、信息、Chat、SSE/取消、离线/恢复；load 返回 `RUNTIME_ACTION_UNSUPPORTED`；托管进程启停 fixture | ❌ 未安装/未真实连接 |
| LM Studio | `lmstudio` | `http://127.0.0.1:1234` | 默认无；可配置 | `chat.completions`；可选 `messages`（显式启用） | `GET /v1/models` | `GET /v1/models` | `/api/v0/models` 状态、详情、load/unload；不提供下载 | 可选（同上） | ✅ 发现（含 `/` 原始 ID）、状态、详情/加载/卸载、可选 messages | ❌ 未安装/未真实连接；`/api/v0` 管理端点未在真实版本验证 |
| vLLM | `vllm` | `http://127.0.0.1:8000` | 默认无；支持可选 Bearer Key（加密库） | `chat.completions`；可选 `responses`（显式启用） | `GET /v1/models` | `GET /health` | 仅列表；无加载/卸载/下载 | 可选；托管 fixture 使用本预设通过 | ✅ 连接（Bearer）、发现、Chat、可选 Responses、协议拒绝；托管进程启动/停止/端口冲突 | ❌ 本机未安装；Windows 需 WSL2/Docker |
| llama.cpp | `llamacpp` | `http://127.0.0.1:8080` | 默认无；可配置 | `chat.completions`；可选 `responses`/`messages`（显式启用） | `GET /v1/models` | `GET /health` | 仅列表；无加载/卸载/下载 | 可选（同上） | ✅ 连接、发现、Chat/Responses/Messages、SSE/取消、外部 Runtime 不托管时 host/stop 拒绝 | ❌ 未安装/未真实连接 |

## 2. 生命周期与进程托管

- **状态分离**：`enabled`、`autoStart`（持久化 `autoStart` 自动连接）、`desiredState`（connected/disconnected）、`runtimeState`（disabled/disconnected/connecting/connected/stopping/failed）、`runtimeConnected`、`healthy`、`modelsAvailable`。
- **默认按需**：Gateway 启动只自动连接 `enabled && autoStart` 的 Runtime；默认 false 不连接、不探测、缓存模型标 stale/不可用；单个连接失败不影响其他 Runtime。
- **连接**：`connect` → `connecting` → 健康检查（托管模式等待就绪）/测试 → `connected` → 刷新模型；失败 `failed`、`runtimeConnected=false`、返回明确错误码，不杀掉外部 Runtime。
- **断开**：`disconnect` → `disconnected`、模型 unavailable/stale、路由返回 `runtime_disconnected`；默认不结束外部 Runtime；`disconnect` 带 `stopHosted:true` 时仅当进程为 Gateway 自有并身份验证通过才安全停止。
- **进程托管（可选）**：配置 `hosting.enabled=true`、`command`、`args`、`cwd`、`env`（仅非敏感字面值）、`envRefs`（密钥库引用）、`readyTimeoutMs`、`stopTimeoutMs`。
  - 仅 `local-runtime` 且 `baseUrl` loopback；云 Provider 配置 hosting 被拒绝。
  - 启动前端口预检查；占用返回 `409`/`RUNTIME_PORT_IN_USE`，不结束占用进程；托管进程使用 `spawn` 无 shell、参数数组、环境白名单。
  - Gateway 监控 PID、日志、退出码/退出原因；停止前校验 PID + 可执行路径 + 创建时间；身份不符拒绝停止；外部进程 `/host/stop` 返回 `409 RUNTIME_PROCESS_NOT_OWNED`。
  - Gateway shutdown 只停止自己拥有的托管进程。
  - 托管能力复用同一 Runtime adapter（健康/模型/推理），不伪造特定 Runtime 不支持的加载/卸载/下载能力；是否能用某个真实 Runtime 的可执行文件启动需按实际安装与参数验证。
- **详情页**：`/runtimes/{id}/` 显示连接/期望/autoStart/健康/模型可用数/托管状态（PID/owned/退出原因）/最近错误/日志/模型/操作按钮；外部 Runtime 不显示可停止其进程的操作（只可断开）。

## 3. 通用能力与安全边界

- **回环限制**：`local-runtime` 强制 `127.0.0.1` / `localhost` / `::1`，拒绝局域网/公网；测试验证 `http://192.168.1.20:11434` 返回 `400 LOCAL_RUNTIME_LOOPBACK_ONLY`。
- **推理安全**：推理请求不能动态指定任意上游 URL；Base URL 来自管理员配置；不跟随重定向；密钥只存加密库/引用，不进 URL Query 或命令行参数（托管敏感环境变量用 `envRefs`）。
- **协议能力**：默认仅 `chat.completions`；可选 Responses/Messages 必须管理员显式勾选启用，未启用返回 `400 protocol_not_supported`，不伪造兼容；`/v1/embeddings` 未实现。
- **模型管理按钮**：按 `capabilities.modelManagement` 显示；Ollama/vLLM/llama.cpp 不提供加载/卸载；任何 Runtime 不提供下载/显存控制。
- **SSE/取消**：逐块转发，客户端断开传播取消；Mock 测试验证流式顺序与取消后上游连接关闭。
- **Windows**：vLLM 通常通过 WSL2/Docker 运行；本版只实现 loopback HTTP 客户端与通用进程托管，不假定 Windows 本机原生安装可用。
- **监听边界**：Gateway 唯一对外 HTTP Listener 默认 `127.0.0.1:18787`；Worker 为 stdio IPC 无 TCP Listener；启用本地 Runtime 时 Runtime 自身在 loopback 监听，属于内部依赖，不是 Agent 入口。**不能宣称此时全系统只有一个 TCP Listener**；不存在 embedded-runtime 零监听实现。

## 4. 测试覆盖

- `tests/api/runtimes.test.mjs`（5 项）：Ollama/LM Studio/vLLM/llama.cpp Mock Runtime 连接/发现/推理/SSE/取消/模型管理/可选协议/回环限制/离线失败恢复。
- `tests/api/lifecycle.test.mjs`：Runtime 独立连接/断开/禁用启用/autoStart 重启恢复、模型目录可用性、同 raw ID 多来源、含 `/` ID、别名、禁用模型/不支持协议、托管进程启动/停止/日志/PID 所有权、外部 Runtime host/stop 拒绝、端口冲突、环境变量明文密钥拒绝、托管进程退出清理。

## 5. 未验证 / 未完成

- 未安装或真实连接任何 Local Runtime；未做真实本地模型推理、SSE、取消。
- 未用真实 Ollama/vLLM/llama.cpp/LM Studio 可执行文件验证托管启动参数与就绪行为；本轮托管用 Node fixture 进程验证 Gateway 生命周期、身份校验与端口冲突守卫。
- LM Studio `/api/v0` 管理端点未在真实版本验证；Ollama 下载/加载/卸载未实现；`/v1/embeddings` 未实现；可选协议实际版本支持未验证。

## 4. 第四轮可靠性补充（2026-12-18）
- **HostedRuntimeProcess 清理边界**：spawn 后立即注册 error/exit 监听；身份捕获失败通过直接 ChildProcess 句柄 SIGTERM→SIGKILL 并等待真实退出；若仍拒绝退出保留 `cleanupPending` + PID/句柄，禁止再次启动该 Runtime；`shutdown()`/`forceStopSync()` 只清理 Gateway 自有进程，外部 Runtime 永不被结束；管理界面/API 明确区分“断开连接”与“停止托管进程”。
- **重试与事务**：Runtime 刷新失败同样遵守每实例退避/熔断；配置/密钥更新事务化并回滚；配置严格校验 `hosting.enabled`/`readyTimeoutMs`/`stopTimeoutMs` 等类型/范围。
- **管理面板**：Runtime 卡片/详情显示 Base URL、连接/健康、模型、托管开关、是否自有进程、PID、启动时间、退出原因、日志；删除/停止托管进程需要明确确认。
- **验证**：`tests/api/process-lifecycle.test.mjs`、`tests/api/http-client.test.mjs`、`tests/api/transactions.test.mjs`、`tests/api/config-validation.test.mjs`、`tests/e2e/ui.e2e.test.mjs` 通过；真实 Ollama/LM Studio/vLLM/llama.cpp 仍未安装，真实二进制托管未验证。
