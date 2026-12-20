# AI Gateway Hub — 常驻内核统一网关

单端口统一网关：管理面板与统一 API 共用 `http://127.0.0.1:18787`。所有反代内核随网关常驻启停，使用侧按 `provider`、`model`、`reasoning_effort` 三个字段请求。

```text
Base URL：http://127.0.0.1:18787/v1
API Key ：sk-local（可用 AIGW_API_KEY 临时覆盖）
```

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

`GET /v1/models` 并发读取所有常驻内核与官方服务商的实时模型清单，每个条目包含：

- `id`：模型名
- `provider`：所属提供者 ID
- `reasoning`、`reasoning_efforts`、`reasoning_can_disable`、`context_length` 等公开元数据
- `owned_by`：统一为 `ai-gateway-hub`

同名模型属于不同提供者时分别列出，不跨来源合并；不返回端口、进程、路径或密钥。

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
| 打开管理面板 | 启动后手动访问 <http://127.0.0.1:18787> |

- `start.cmd` 在可见命令行窗口前台运行，不自动打开浏览器；关闭窗口会先停止全部常驻内核。
- 网关已运行时再次启动：核验锁文件和 `/healthz` 后提示已在运行并退出 0，不打开浏览器。
- 命令行参数：`node server.mjs [--config config/gateway.json] [--port 18787] [--lock-file data/gateway/gateway.lock]`。

## 目录结构

```text
server.mjs               网关入口（配置、密钥、常驻内核启动/停止、单实例锁）
start.cmd / stop.cmd     前台启动与停止入口
config/gateway.json      网关与内核配置
src/gateway.mjs          HTTP 入口、管理接口、/admin 门控与 /v1 三字段路由
src/model-catalog.mjs    实时模型聚合与 provider/model/思考强度校验
src/kernel-manager.mjs   常驻内核监督器（并发启停、异常自动重启、模型查询）
src/proxy.mjs            内核面板代理与推理请求转发、错误脱敏
src/official/            官方 API 服务商管理、模型查询与协议转换
public/                  极简管理面板（仅内核卡片与官方服务商配置）
kernels/launch_kernel.py Python 内核启动器
scripts/stop.mjs         身份核验后停止网关
tests/                   Node 内置测试
```

## 安全边界

- 网关只监听回环地址 `127.0.0.1`，拒绝非回环 Host；写操作要求同源与会话 CSRF 校验，登录带失败限流。
- `/v1/*` 只接受网关 API Key；内部内核 Key、官方服务商 Key 不暴露给客户端，日志不记录 Key。
- 对外错误消息过滤内部Key、内部端口和路径；内部 HMAC 仅用于网关到内核的受控请求。
- 停止网关先核验进程身份，不会结束未知进程。
