# 集成状态

更新时间：2026-12-18（第二轮改造后）

口径严格区分：未开始 → 已审计 → 已实现 → 自动化/Mock 测试通过 → 真实环境验证 → 完整验收通过。未实测项保持未完成。

## 1. 第二轮交付状态

| 模块 | 实现 | 自动化测试 | 真实环境验证 |
|---|---|---|---|
| 全局管理员 SSO（单一登录入口 / 全局 Cookie / CSRF / Origin / returnTo） | ✅ | ✅ `sso.test.mjs`、`gateway.test.mjs`、`real-workers.test.mjs` | ✅ 本机真实四 Worker 面板 SSO（隔离空账号数据） |
| 四个原面板免二次登录（WorkBuddy/Qoder/Trae/CodeArts） | ✅ | ✅ 真实 Worker 集成测试 | ⚠️ 页面/SSO/状态/健康/overview/models/OAuth start+cancel 已验证；账号业务操作未逐项实测 |
| Worker gateway-managed 内部 HMAC 认证 | ✅ | ✅ Python fixture managed/native + 真实四 Worker + CodeArts 真实 Worker | ✅ 真实四 Worker（空数据） |
| Worker 原生独立模式认证保留 | ✅ | ✅ `sso.test.mjs`（fixture native） | ⚠️ 未启动真实上游原生 HTTP 端口（保持无 TCP Listener 设计） |
| 统一 Provider 抽象（Kernel / Cloud / Local） | ✅ | ✅ 路由/Provider/Runtime 测试 | — |
| 官方云厂商 Provider（10 个预设 + 自定义） | ✅ | ✅ Mock HTTP Server（OpenAI-compatible/Anthropic/Azure/Gemini/DeepSeek/DashScope/自定义 Header/错误/超时） | ❌ 未用真实官方 Key 验证 |
| 本地 Runtime（Ollama / LM Studio / vLLM / llama.cpp） | ✅ | ✅ Mock Runtime（连接/发现/推理/SSE/取消/离线恢复/模型管理） | ❌ 未安装/未真实连接 |
| 统一模型目录（三类来源 / 筛选 / 启停 / stale） | ✅ | ✅ Gateway + Provider + Runtime 测试 | ✅ 真实内核模型聚合（空账号数据） |
| 统一 `/v1` 路由（models/chat/responses/messages） | ✅ | ✅ 真实内核 + Provider/Runtime Mock 测试 | ⚠️ 真实内核推理/SSE 未测；真实云/Runtime 未测 |
| 密钥安全（DPAPI/AES-GCM / 只存引用 / 不回显 / 迁移工具） | ✅ | ✅ `providers.test.mjs` + 本机 DPAPI 实测 | ✅ Windows DPAPI 当前用户实测加密/解密（临时目录） |
| 中文 README / 架构 / SSO 验收 / 支持矩阵 / 未完成清单 | ✅ | — | — |

## 2. 四个内核状态（真实 Worker，隔离数据）

| 项目 | 启动/IPC | 原面板 SSO | 管理操作 | 真实账号推理/SSE |
|---|---|---|---|---|
| WorkBuddy v2.7.8（Python 经典内核） | ✅ stdio，无 TCP Listener | ✅ 一个 Gateway Cookie 进入 `/admin/workbuddy/`；`panel/status.authenticated=true`；无需面板密码 | ⚠️ 健康/状态已验证；账号增删/签到/设置保存未实测 | ❌ 未用真实账号验证 |
| Qoder v1.10.8 | ✅ stdio，无 TCP Listener | ✅ `/admin/qoder/`；`panel/status.authenticated=true`；ping/面板流取消 | ⚠️ 状态/ping 已验证；OAuth/账号管理未实测 | ❌ 未用真实账号验证 |
| Trae v1.11.0 | ✅ stdio，无 TCP Listener | ✅ `/admin/trae/`；`panel/status.authenticated=true`；`dashboard-v3.css/js`；`qoder_count=0` | ✅ OAuth start/cancel（Gateway 回调、无临时 listener、state 校验）；账号管理未实测 | ❌ 未用真实账号验证 |
| CodeArts2API `4047d1f` | ✅ `--stdio-worker`，无 TCP Listener | ✅ `/admin/codearts/`；overview/models 无 Authorization 头 200；无 Key 泄露；隐藏登录/退出 UI | ⚠️ overview/models/启停重启已验证；OAuth 完整回调/账号管理未实测 | ❌ 未用真实账号验证 |

## 3. 本轮验证读数（2026-12-18）

- `npm test`：**58 tests / 58 pass / 0 fail / 0 skipped**（串行测试；最近实测约 46 秒，DPAPI 加密调用耗时随机器负载变化）。
  - IPC 23；Gateway 9；Security 4；SSO 3；Providers 6；Runtimes 5；真实 Worker 集成 8。
- 真实四 Worker 集成：Gateway 进程树 `Get-NetTCPConnection -State Listen` 只有 Gateway 自己 1 个临时测试端口；四个 Worker PID 无任何 LISTEN。
- SSO：未登录导航 302 `/login?returnTo=...`；AJAX/API 401 JSON；一次登录 Cookie 访问四面板全部 200；注销后四面板导航 302、管理 API 401。
- 伪造内部头：无 Cookie 请求 401；managed fixture 对伪造/跨路径签名/客户端 `X-AIGW-Trusted-Admin`/`X-Panel-Token` 返回 401；合法 HMAC 返回 200；native fixture 保留原密码登录。
- Provider Mock：Bearer / x-api-key / api-key / 自定义 Header；模型发现；含 `/` 原始模型 ID 路由；SSE 增量/顺序/`[DONE]`；取消传播；超时 504；401/429/500/400 错误分类；Key 轮换；删除清理。
- Runtime Mock：四 Runtime 连接/发现/推理；LM Studio 详情/加载/卸载；vLLM 可选 Bearer + Responses；llama.cpp Responses/Messages + SSE 取消；离线/失败/恢复。
- 密钥：DPAPI 加密/解密实测（临时目录）；配置/响应/日志不出现明文 Key；迁移 dry-run/apply/备份测试通过。
- 本机 8788 当前仍被旧 WorkBuddy 占用（开发测试用临时端口）；8802–8805、11434、1234、8000、8080 空闲（启动前请复核）。

## 4. 未完成/已知限制

详见 [INCOMPLETE.md](INCOMPLETE.md)。摘要：

1. 真实账号内核推理/SSE/取消、真实账号面板业务操作未验证。
2. 官方云厂商全部仅 Mock 测试，未用真实 Key 验证；Gemini 仅 OpenAI-compatible，未实现原生 generateContent；Anthropic 转换不支持图片/responses。
3. 本地 Runtime 全部仅 Mock 测试，本机未安装；LM Studio `/api/v0` 管理端点未在真实版本验证；`/v1/embeddings` 未实现；启用 Runtime 时外部进程自身有 loopback 监听（不宣称全系统单监听）。
4. 根 `/oauth/callback` 冲突仍在；WorkBuddy Go 原生内核未接入。
5. 已提交并推送 GitHub，未创建 Release；旧 8788 进程未停止；真实 `data/secrets.json` 未迁移（仅提供工具与测试）。
