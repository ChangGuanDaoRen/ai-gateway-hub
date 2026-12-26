# AI Gateway Hub — 常驻内核统一网关

单端口统一网关：管理面板与统一 API 共用 `http://127.0.0.1:18787`。所有反代内核随网关常驻启停，使用侧按 `provider`、`model`、`reasoning_effort` 三个字段请求。

```text
Base URL：http://127.0.0.1:18787/v1
API Key ：见 data/secrets.json 的 gatewayApiKey（缺省为 sk-local，可用 AIGW_API_KEY 临时覆盖）
```

## 运行环境

| 项 | 要求 |
| --- | --- |
| 操作系统 | **仅 Windows**（Windows 10/11 x64）。进程回收、端口占用识别与 `taskkill` 终止树均按 Windows 实现；Linux/macOS 未支持，也不会伪造兼容 |
| Node.js | ≥ 20（实测 26.13.1）。无第三方运行时依赖，只用 Node 内置模块 |
| Python | 3.9+（实测 3.13.17），供 `kernels/launch_kernel.py` 拉起 Python 内核 |

## 首次启动与凭据

- 首次启动时若 `data/secrets.json` 缺失，会自动生成 `gatewayApiKey` 与 `adminPassword`（默认值 `sk-local` / `admin`）。
- **已有值不会被自动覆盖**：改动 `data/secrets.json` 或设置环境变量 `AIGW_API_KEY` / `AIGW_ADMIN_PASSWORD` 后重启生效。
- 仍在用默认值时，启动日志会打印警告（不打印任何完整密钥值）。
- 已接入的客户端（pi、my-agent、agent-toolkit 等）与网关 API Key 必须一致，换 Key 时要同步修改。
- Windows 下 `fs` 的 POSIX 权限位不生效（写 `0o600` 读回仍是 `666`），密钥文件保护依赖用户目录 ACL，不要以为设了 mode 就安全。

## 内核常驻

- WorkBuddy、Qoder、Trae、CodeArts 四个反代内核在网关启动时并发拉起，全部独立运行，不再手动启动/停止/切换。
- 任一内核异常退出后由网关自动按退避重启（2s → 4s → 8s → 16s → 30s）；网关退出时全部停止并核验进程/端口释放。
- 官方 API 不是独立进程，作为「官方 API」卡片常驻可用；服务商配置在官方 API 页面维护。
- 管理首页只保留内核卡片，点击卡片直接进入对应内核管理页面（官方 API 卡片进入服务商配置页）。

## 请求接口

推理接口：`/v1/chat/completions`、`/v1/responses`、`/v1/messages`。请求体顶层使用：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `provider` | 是 | 提供者 ID：`workbuddy` / `qoder` / `trae` / `codearts`，或官方服务商 ID（如 `openai`）；大小写不敏感 |
| `model` | 是 | 该提供者当前实际提供的模型名，必须存在于实时模型清单 |
| `reasoning_effort` | 否 | 思考强度；模型声明了 `reasoning_efforts` 时必须取列表中的值，不传使用上游默认 |

示例：

```bash
curl http://127.0.0.1:18787/v1/chat/completions \
  -H "Authorization: Bearer sk-local" \
  -H "Content-Type: application/json" \
  -d '{
    "provider": "trae",
    "model": "DeepSeek-V4.1-Flash",
    "reasoning_effort": "high",
    "messages": [{"role": "user", "content": "hi"}]
  }'
```

路由规则：

- 指定 `provider` 时只路由到该提供者，不跨提供者回退；`provider` 不存在返回 `404 provider_not_found`，提供者不可用返回 `503 provider_unavailable`，模型不属于该提供者返回 `404 model_not_found`，非法思考强度返回 `400 invalid_reasoning_effort`。
- 转发前删除顶层 `provider` 字段，将规范化后的 `reasoning_effort` 传给内核或官方上游；官方 Anthropic 协议将其映射为 `thinking` 配置。
- 旧的模型别名和 `modelAliases` 已全部删除，不再支持无 `provider` 的旧请求。

### 实时模型清单

`GET /v1/models` 从缓存的模型目录生成，每个条目包含：

- `id`：模型名
- `provider`：所属提供者 ID
- `reasoning`、`reasoning_efforts`、`reasoning_can_disable`、`context_length` 等公开元数据
- `owned_by`：统一为 `ai-gateway-hub`
- `context_window_selected` / `context_window_override`：面板为该模型选定的上下文档位（trae / qoder 内核的 `model_context`）。设置后 `context_length` 与 `max_input_tokens` 取**已选档位**而不是上游默认窗口；未设置则不输出这两个字段。

同名模型属于不同提供者时分别列出，不跨来源合并；不返回端口、进程、路径或密钥。

### 模型目录缓存

推理请求**先查缓存目录**做 `provider`/`model` 校验，不再每次请求都去问所有上游的模型列表接口。

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `security.modelCacheTtlMs` | `60000` | 缓存有效期；期内直接命中，不发任何上游请求 |
| `security.modelCacheStaleTtlMs` | `300000` | 过期后的 stale 窗口；期内先返回旧快照并在后台刷新，不阻塞推理 |
| `security.modelDiscoveryTimeoutMs` | `8000` | 单次上游模型发现超时 |

- 冷启动（无缓存）或超出 stale 窗口时，会同步发现一次。
- 同一时刻只有一次发现在进行（singleflight），并发请求复用同一结果。
- 服务商增删改、刷新模型清单会立即让缓存失效，不必等 TTL 到期。
- 某个提供者发现失败只影响它自己，其他提供者的模型照常可用。
- 官方服务商的**模型发现失败 ≠ 推理不可用**：已配置的手动模型仍然可以路由，`/v1/models` 也会列出它们。

### 上游超时与限流

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `security.bodyReadTimeoutMs` | `120000` | 读取请求体总时长；慢请求体返回 `408 request_timeout` |
| `security.maxConcurrentInference` | `32` | 并发推理上限；超出返回 `503 too_many_concurrent_requests` |
| `security.maxSseClients` | `16` | 状态推送长连接上限；超出返回 `503 SSE_LIMIT_REACHED` |
| `security.maxRequestBodyBytes` | `67108864` | 请求体大小上限 |

官方 API 推理另有网关侧超时（`OfficialManager` 构造参数 `inferenceTimeoutMs` / `streamIdleTimeoutMs`，默认 300s / 120s）：

- 上游永久不响应 → `504 upstream_timeout`；
- 流式输出中途长时间无数据 → `504 upstream_idle_timeout`（持续正常输出不会被误杀）；
- 客户端主动断开 → 立即取消上游，日志记 `499`。

上游响应体读取按**实际字节数**限流（不是字符串长度）：超过上限立即中止读取，不会先把整个响应读进内存再截断。

> 注意：Node 的 `server.requestTimeout` 对「已声明 Content-Length 但不发字节」的连接实测不生效，所以请求体超时由网关自己计时实现。

## 官方 API 服务商

- 支持 OpenAI、Anthropic、Gemini、DeepSeek 等预设及自定义兼容服务商。
- 管理页执行添加、编辑、删除、测试连接、刷新模型；没有“当前服务商”“启动内核”“使用”等单选/启停逻辑。
- 请求通过 `provider` 显式指定服务商 ID；所有配置了 Key 的官方服务商都可直接路由。
- 官方 API 上游请求不转发客户端 Authorization/API Key，只使用网关保存的对应服务商 Key；上游地址限制 https（回环地址允许 http），重定向拒绝。

## 启动与停止

| 操作 | 方式 |
| --- | --- |
| 启动网关 | 双击 `C:\可执行\gateway.lnk`（指向 `start.cmd`），或运行 `node server.mjs` |
| 停止网关 | 关闭启动窗口，或运行 `node scripts/stop.mjs` / `stop.cmd` |
| 打开管理面板 | 双击 `start.cmd` 启动后自动在默认浏览器打开 <http://127.0.0.1:18787> |

- `start.cmd` 在可见命令行窗口前台运行，网关就绪后自动打开一次默认浏览器；关闭窗口会先停止全部常驻内核。
- 设 `AIGW_NO_OPEN_BROWSER=1` 运行 `start.cmd`（或直接用 `node server.mjs`）可不自动打开浏览器。
- 网关已运行时再次启动：核验锁文件和 `/healthz` 后提示已在运行并退出 0，不打开浏览器。
- 命令行参数：`node server.mjs [--config config/gateway.json] [--port 18787] [--lock-file data/gateway/gateway.lock]`。

> ⚠️ 网关是本机所有 Agent（pi、my-agent、agent-toolkit）的模型上游。停掉网关等于断掉这些 Agent 的推理链路；在 Agent 会话里执行 `stop.mjs` 前先想清楚。

### 关闭失败的处理

`stopAll()` 会逐一核验每个内核的最终状态（进程是否退出、端口是否释放），并返回结构化结果：

- 全部停止 → 网关退出码 `0`；
- 任一内核停不下来 → 退出码 `1`，并在 stderr 列出内核名、错误、仍占用的端口和残留 pid。

不会把「部分停止失败」当成正常退出。

## 排障经验

### Trae 反代报4011「账号限流」但官方桌面版正常（2026-12-25，2026-12-26更新）

- **现象**：网关的Trae反代返回4011或面板显示账号限流，但同一账号在官方Trae CN桌面版可正常对话。
- **根因（2026-12-21）**：旧SOLO接口`POST https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat`对普通请求一律返回`HTTP 403 {"code":4011,"message":"access_rejected [U002]"}`，与账号、模型、请求头形态无关；当时官方桌面版走`POST https://api5-normal.mchost.guru/api/agent/v3/create_agent_task`（`agent_type=solo_agent`、AES-256-GCM加密），同一账号正常。网关把上游4011统一映射为429并冷却账号，因此面板误显示「账号限流」。
- **根因（2026-12-26续报）**：上游把`create_agent_task`也按同样的`403 4011 access_rejected [U002]`拒绝，网关所有走agent-v3的CN SOLO模型全部4011；实测`/api/agent/v5/generate`对全部CN SOLO模型（含`deepseek-v4.1-flash-1214`、`glm-5.3`、`Doubao-Seed-Code`、`qwen3.8-flash`等）可用，官方桌面版当前也使用v5/generate。加密体错误时上游返回`400 crypto decrypt failed`，说明4011不是加密或设备号问题，而是上游对旧通道的访问拒绝。
- **根因（2026-12-26续报#45）**：v5/generate 的 MCP 工具为 deferred 模式，请求未声明 `DeferExecuteTool` 时模型只返回 `ToolSearch`，网关旧逻辑会误判为“无 MCP 工具”并返回 502（`v5/generate only exposed ToolSearch without MCP tools`）。修复后 capabilities 声明 `DeferExecuteTool`，`ToolSearch` 由网关合成 `tool_search_output` 自动续传，`DeferExecuteTool` 还原为客户端的真实工具调用。
- **处理**：`trae2api-hub/trae_proxy.py`的`_v5_enabled()`让全部CN SOLO模型默认走`/api/agent/v5/generate`；`deepseek-v4.1-flash-1214`使用`agent_type=solo_agent`，`Doubao-Seed-Code`、`qwen3.8-flash`、`Kuka-T`使用`solo_agent_remote`，其余使用`solo_agent_lite`。`TRAE_V5_DISABLE=1`时回退agent-v3 `create_agent_task`，再设`TRAE_AGENT_V3_DISABLE=1`才用旧`llm_utils_chat`。
- **排查要点**：
  - 先看上游`message`：`access_rejected [U002]`是端点访问被拒，不是余额或频率限流；会话卡死的4011通常只影响某个`conversation_id`，换会话id即可恢复。
  - 旧端点即使把UA、IDE版本、设备品牌换成桌面版取值，或补齐`conversation_id`、`config_source`等字段，仍返回4011；改发加密体则返回`400 base64 decode failed`。
  - 上游可能按日期继续调整通道策略，判断当前可用通道必须实测，不能只凭历史经验；新链路下出现`4044 这条消息的文字太长`是单条消息或上下文超长，不是账号限流。
- **相关记录**：`trae2api-hub/README.md`、`trae2api-hub/CHANGELOG.md`（1.14.3）；社区同类记录见npm包`@magpie-community/opencode-trae-auth`。

## 目录结构

```text
server.mjs               网关入口（配置、密钥、常驻内核启动/停止、单实例锁）
start.cmd / stop.cmd     前台启动与停止入口
config/gateway.json      网关与内核配置
src/gateway.mjs          HTTP 入口、管理接口、SSE 状态推送、/admin 门控与 /v1 三字段路由
src/model-catalog.mjs    模型目录聚合与缓存（TTL + stale-while-revalidate + singleflight）
src/kernel-manager.mjs   常驻内核监督器（并发启停、异常自动重启、模型查询、停止核验）
src/util.mjs             共用工具（限时请求体读取、按字节限流的上游响应读取、脱敏）
src/proxy.mjs            内核面板代理与推理请求转发、错误脱敏
src/official/            官方 API 服务商管理、模型查询与协议转换
public/                  极简管理面板（仅内核卡片与官方服务商配置）
kernels/launch_kernel.py Python 内核启动器（含 HMAC 验证与 nonce 防重放）
scripts/stop.mjs         身份核验后停止网关
tests/                   Node 内置测试（含 audit-round7 回归套件）
```

## 安全边界

- 网关只监听回环地址 `127.0.0.1`，拒绝非回环 Host；写操作要求同源与会话 CSRF 校验，登录带失败限流。
- `/v1/*` 只接受网关 API Key；内部内核 Key、官方服务商 Key 不暴露给客户端，日志不记录 Key。
- 对外错误消息过滤内部 Key、内部端口和路径；内部 HMAC 仅用于网关到内核的受控请求。
- 停止网关先核验进程身份，不会结束未知进程；端口被未知进程占用时只报冲突，不杀进程。

### 内部认证（网关 → 内核）

请求头 `x-aigw-internal-auth`，格式 `v1.<时间戳>.<nonce>.<HMAC-SHA256>`：

- 签名载荷为 `v1 / workerId / METHOD / path / query / 时间戳 / nonce` 以换行连接；
- 时间戳偏差超过 60 秒拒绝；
- **nonce 防重放**：Python 内核端记录已用 nonce，同一 nonce 在窗口内只能成功一次，过期项自动清理，表大小不会无限增长；
- 签名先验通过才登记 nonce，未通过签名的请求不会污染 nonce 表；
- Node 与 Python 两端使用同一签名格式，只改一端会导致认证失败。

### 内核密钥传递

Python 内核的 API Key 通过环境变量 `AIGW_KERNEL_API_KEY` 传入，**不再出现在进程命令行**（命令行对同用户进程可见，等于公开密钥）。`--api-key` 参数仅为向后兼容保留，两者都给时以环境变量为准。CodeArts 运行时配置文件的 `api_key` 始终取自网关内部 Key，配置文件里原有的自定义值不再生效（启动时会记一条迁移告警）。
