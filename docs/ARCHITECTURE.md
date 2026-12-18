# 架构（AI Gateway Hub）

更新时间：2026-12-18（第三轮：统一控制面、独立生命周期、独立详情页、Runtime 可选进程托管、默认端口 18787）

## 1. 总体结构

```text
浏览器 / Agent 客户端
        │
        │ Gateway 唯一对外 TCP HTTP 入口：http://127.0.0.1:18787（默认，可配置 loopback 端口）
        ▼
Node.js 26 Gateway（server.mjs / src/server/*）
  ├── /                              统一首页（原生 HTML/CSS/JS）
  ├── /login                         统一登录页（支持 returnTo；唯一管理员登录入口）
  ├── /api/gateway/session|login     公共会话 / 登录接口
  ├── /api/gateway/*                 管理 API（Session + CSRF）
  │     ├── /workers...              内核 Worker 启停/重启/日志/autoStart/单实例刷新/详情
  │     ├── /providers...            官方 API 实例 CRUD/test/start/stop/enable/disable/autoStart/刷新/日志
  │     ├── /runtimes...             本地 Runtime connect/disconnect/test/刷新/托管进程 host-start/host-stop/日志/模型管理
  │     ├── /models...               统一模型目录/筛选/刷新/启停/别名
  │     └── /shutdown                优雅停止
  ├── /admin/{id}/*                  四个原管理面板（Gateway SSO + 内部 HMAC 认证）
  ├── /kernels/{id}/                 内核详情页（同一 Session）
  ├── /providers/{instance-id}/      官方 API 实例详情页（同一 Session）
  ├── /runtimes/{id}/                本地 Runtime 详情页（同一 Session）
  ├── /providers/{preset}            兼容旧入口：打开对应预设新增编辑器（不冒充实例详情）
  ├── /oauth/*                       OAuth 回调（state 校验 + 原 Handler）
  └── /v1/*                          统一推理 API（Gateway API Key）
        │
        ├── stdio 二进制帧 IPC（无 TCP Listener）
        │     ├── WorkBuddy Worker（Python 3.13，原 wb_proxy.Handler）
        │     ├── Qoder Worker（Python 3.13，原 qoder_proxy.Handler）
        │     ├── Trae Worker（Python 3.13，原 trae_proxy.Handler）
        │     └── CodeArts Worker（Go 1.27，--stdio-worker）
        │
        ├── 官方云厂商 API（Node 主进程直接 HTTPS；无额外 OS 进程）
        │     ├── OpenAICompatibleProvider（OpenAI/DeepSeek/DashScope/Zhipu/Moonshot/MiniMax/Gemini/Custom）
        │     ├── AnthropicProvider（原生 messages + chat.completions 转换）
        │     └── AzureOpenAIProvider（endpoint/deployment/api-version/api-key）
        │
        └── 本地 Runtime（loopback HTTP；外部进程或 Gateway 自有托管进程）
              ├── Ollama（默认 127.0.0.1:11434）
              ├── LM Studio（默认 127.0.0.1:1234）
              ├── vLLM（默认 127.0.0.1:8000）
              └── llama.cpp（默认 127.0.0.1:8080）
```

三类模型来源都作为**独立管理单元**由 Gateway 统一管理；统一的是管理抽象，不是强制所有来源成为独立 OS 进程。Kernel Worker 继续 stdio IPC；官方 API 是 Node 主进程内逻辑生命周期；Local Runtime 默认连接已有 loopback 服务，可选由 Gateway 托管进程。

## 2. 启动与按需生命周期

- 默认：`gateway.autoStartWorkers=false`；每个 Worker 配置 `autoStart`（缺省 fallback 到 `gateway.autoStartWorkers`，兼容旧配置），每个 Provider/Runtime 配置 `autoStart`（默认 false）。
- Gateway 启动顺序：
  1. 校验配置与 loopback host，预检查目标端口可用（占用时明确 `PORT_IN_USE` 失败，不换端口、不杀占用进程）。
  2. 创建唯一 `http.Server` 并监听配置地址。
  3. `workers.startAuto()` 仅启动 `enabled && autoStart` 的 Worker；仅对已运行 Worker 刷新模型。
  4. `providers.startAuto()` 仅对 `enabled && autoStart` 的 Cloud Provider 执行逻辑启动、仅对 `enabled && autoStart` 的 Local Runtime 自动连接；单个失败由 `Promise.allSettled` 隔离，不影响其他来源。
  5. `markInactiveSourcesUnavailable()` 将未启动/未连接来源的缓存模型标 stale/不可用。
- 管理员可独立启动/停止/重启任一实例；停止一个实例不影响其他实例。
- 状态分离：
  - Worker：`enabled`、`autoStart`、`desiredState`（running/stopped）、`runtimeState`（disabled/stopped/starting/running/degraded/stopping/failed）、`healthy`、`modelsAvailable`，保留 `process`/`ipc`/`api` 兼容字段。
  - Cloud Provider：`enabled`（权限/目录路由开关）、`autoStart`、`desiredState`（running/stopped）、`runtimeState`（disabled/stopped/starting/running/failed）、`healthy`、`modelsAvailable`；`start`/`stop` 是逻辑生命周期，不创建 OS 进程。
  - Local Runtime：`enabled`、`autoStart`、`desiredState`（connected/disconnected）、`runtimeState`（disabled/disconnected/connecting/connected/stopping/failed）、`runtimeConnected`、`healthy`、`modelsAvailable`。
- `autoStart` 持久化：Worker 存 `data/worker-state.json`（原子写）；Provider/Runtime 存 `data/providers.json`（原子写）。刷新浏览器/重新登录不丢；Gateway 重启按持久化策略恢复。

## 3. 生命周期实现

### Kernel Worker（`src/workers/base-worker.mjs`、`worker-manager.mjs`）
- 保留 stdio 二进制帧 IPC、原 Handler、自签内部 HMAC 认证。
- `start()` 防重复启动（running/starting 直接返回）；`stop()` 校验 PID + 可执行路径 + 创建时间；`restart()` 只重启该 Worker；`stop` 不影响其他 Worker。
- 可选 `restartPolicy`：`enabled` 默认 false，`maxRestarts` 默认 3、`delayMs` 默认 500ms；仅对非预期退出且 `desiredState=running` 尝试有限次退避重启，显式停止不重启；达到上限记录日志并停在 failed。
- `stop` 后 Gateway 标记其模型 unavailable/stale；restart 后重新同步模型。

### Cloud Provider（`src/providers/provider-manager.mjs`）
- 配置创建时启用实例视为逻辑 running（管理员显式创建），Gateway 重启时仅 `autoStart=true` 恢复 running，其余为 stopped。
- `start`：enabled 检查 → `starting` → 刷新模型（非计费发现接口）→ 成功 running；失败 failed 并写诊断，不自动发起推理。
- `stop`：`runtimeState=stopped`，标记模型 unavailable/stale，路由返回 `provider_stopped`。
- `enable/disable`：`enabled` 写配置；disable 时 runtimeState=disabled、模型不可用，路由返回 `provider_disabled`；同一厂商多个实例完全独立。
- 创建/更新/删除配置均为原子写；删除清理模型与对应加密密钥引用。

### Local Runtime（`src/providers/local/runtime-process.mjs` + ProviderManager）
- 默认连接已有服务：`connect` 设置 `connecting` → 健康检查/测试 → `connected` → 刷新模型；失败 `failed` 且 `runtimeConnected=false`，返回明确错误码。
- `disconnect` 设置 `disconnected`、模型 unavailable/stale；不杀死外部 Runtime 进程。
- 进程托管（`hosting`）：只允许 `local-runtime` + loopback；启动前检查端口（`RUNTIME_PORT_IN_USE`）；`spawn` 无 shell，参数数组，环境白名单 + 非敏感 `env` + 密钥引用 `envRefs`；记录 PID/身份（可执行路径+创建时间）/日志/退出码/退出原因；`host/stop` 只在 `owned && identity` 校验通过后发送 SIGTERM（必要时再次校验后 SIGKILL）；外部进程或身份不符拒绝结束并返回 `RUNTIME_PROCESS_NOT_OWNED`/identity mismatch；Gateway shutdown 只清理自己拥有的托管进程。

## 4. 模型目录与路由

- `src/routing/model-registry.mjs`：显式映射 `providerId + rawModelId -> publicModelId`；原始 ID 可含 `/`；保存 `alias`、协议、能力、`metadataSource`、`enabled`、`available`、`stale`、`lastSeen`；刷新使用下一份完整 Map 原子替换后原子写缓存；失败保留缓存但标 stale/available=false。
- `/v1/models`：仅返回 `enabled && available && !stale` 且来源实际运行/连接的模型；不泄露密钥或内部配置。
- `/v1/*` 路由门控：模型存在 → 未禁用 → 协议支持 → 来源 enabled/运行/连接 → 模型未 stale；错误码明确：`model_not_found`、`model_disabled`、`protocol_not_supported`、`worker_unavailable`、`provider_stopped`、`provider_disabled`、`runtime_disconnected`、`model_stale` 等。
- 刷新：单 Worker/Provider/Runtime 接口、手动全部（仅活动来源）、活动来源惰性 TTL 刷新；同实例重复刷新共用 Promise；无后台高频轮询；一个来源失败不阻塞/不影响其他来源；SSE 响应头发出后不盲目切换 Provider 重试。

## 5. 安全与监听边界

- Gateway 只绑定 loopback（`127.0.0.1`/`::1`/`localhost`），Host 头校验；单 `http.Server`。
- 管理面受统一 SSO Session + Origin + CSRF 中间件保护；`/admin/*`、`/kernels/*`、`/providers/*`、`/runtimes/*` 与所有 `/api/gateway/*`（除 login/session）同源；写操作必须 `X-AIGW-CSRF`。
- 四个 Worker 无 TCP Listener；内部 HMAC 由 Gateway 剥离客户端头后重新签名。
- Local Runtime 自身 loopback HTTP Listener 是外部依赖或 Gateway 托管进程；Agent 只访问 Gateway `/v1`，不直连 Runtime/Provider/Worker。
- 密钥只用引用；Provider 密钥加密库；日志脱敏；Provider URL 校验与重定向阻断；Runtime 推理请求不能动态指定上游地址。
- 端口冲突：Gateway 启动前预检查并在 listen 错误转换明确 `PORT_IN_USE` 诊断（含 host:port），不自动换端口、不结束占用进程；`--port 0` 自动化测试保留。

## 5.1 启动脚本与窗口生命周期

- `start.cmd` 在前台启动 `node server.mjs`，保留命令行窗口；不派生后台服务进程。
- `server.mjs` 注册 `SIGINT`、`SIGTERM`、`SIGHUP`、`SIGBREAK`：关闭控制台窗口/Ctrl+C/Ctrl+Break 时调用 `gateway.stop()` 安全停止 Worker、自有托管 Runtime 进程与 HTTP Server；`process.on('exit')` 再做一次仅限自有直接子进程的同步兜底清理（`forceStopSync`，不触碰他人进程）。
- `stop.cmd` 作为可选方式通过管理员登录 + CSRF 调用 `/api/gateway/shutdown`；窗口正常退出码为 0，启动失败窗口会暂停以便读取错误。
- Windows 快捷方式可指向 `start.cmd`；快捷方式在仓库外创建，不包含任何账号数据或密钥。

## 6. 配置与持久化

- `config/gateway.example.json`：默认 `port=18787`、`autoStartWorkers=false`、Worker `autoStart=false`、storage 含 `workerStateFile`。
- `config/gateway.json`（Git 忽略）：本机端口迁至 18787、`autoStartWorkers=false`，密钥引用不变。
- `data/providers.json`：版本 1，仅配置与 secret 引用（含 `enabled`、`autoStart`、`hosting`），无明文 Key；原子写 tmp+rename。
- `data/provider-secrets.json`：DPAPI/AES-GCM 加密库。
- `data/models.json`：模型缓存（version 2）。
- `data/worker-state.json`：Worker autoStart 策略覆盖（version 1）。

## 7. 日志与诊断

- ProviderManager 生命周期日志格式：时间戳 + `[cloud-api|local-runtime]` + `id=...` + `action=...` + `status=...` + `code=` + `ms=`。
- API 日志：时间戳 + `[api]` + `action=` + path + `provider=` + `type=` + `model=` + `status=` + `ms=`。
- Worker 日志/状态事件带时间戳与 workerId；所有日志经 `redactString` 脱敏（API Key、Token、Cookie、Authorization、OAuth 凭据、内部 HMAC）。
- `/api/gateway/status` 返回 `recentErrors`、`recentEvents`、三类管理单元状态、`providerSummary` 与模型汇总；Provider/Runtime 详情页有独立日志/错误显示。
