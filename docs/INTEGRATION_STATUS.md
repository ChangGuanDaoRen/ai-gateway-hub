# 集成状态

状态口径严格区分：未开始 → 已审计 → 已实现 Worker → IPC 基础测试通过 → API 路由通过 → SSE 测试通过 → 管理页面静态资源通过 → 管理页面登录通过 → 管理操作通过 → 完整验收通过。
「Worker 可以启动」不等于「项目已经接入成功」。未实测的项保持未完成。

更新时间：2026-12-18（P3/P4/P5 实施后）

| 项目 | 已审计 | 已实现 Worker | IPC 基础测试 | API 路由 | SSE 测试 | 管理静态资源 | 管理登录 | 管理操作 | 完整验收 |
|---|---|---|---|---|---|---|---|---|---|
| 通用 IPC（Python 测试 Worker） | — | ✅ | ✅ 通过 | — | ✅ 通过 | — | — | — | — |
| 通用 IPC（Go 测试 Worker） | — | ✅ | ✅ 通过 | — | ✅ 通过 | — | — | — | — |
| WorkBuddy v2.7.8（Python 经典内核） | ✅ | ✅ | ✅ 通过（ready/健康/模型/面板） | ✅ `/v1/models` 经 Gateway 通过 | ⚠️ 仅测试 Worker 通过；真实上游未测 | ✅ 原 dashboard 经 `/admin/workbuddy/` 返回并注入 shim | ✅ 登录 `admin`（隔离空数据）+ `panel/status` authenticated | ⚠️ 登录/状态/健康已验证；账号增删/签到/设置保存未实测 | ❌ 真实推理/SSE 未测 |
| Qoder v1.10.8 | ✅ | ✅ | ✅ 通过（ready/健康/模型/面板） | ✅ `/v1/models` 经 Gateway 通过 | ⚠️ 仅测试 Worker 通过；真实上游未测 | ✅ 原 dashboard 经 `/admin/qoder/` 返回并注入 shim | ✅ 测试密码登录 + `panel/status` authenticated | ⚠️ 登录/状态/ping/面板流取消已验证；OAuth/账号管理未实测 | ❌ 真实推理/SSE 未测 |
| Trae v1.11.0 | ✅ | ✅ | ✅ 通过（ready/健康/面板/OAuth） | ✅ `/v1/models` 经 Gateway 通过（空账号池返回 0 模型；`qoder_count=0`） | ⚠️ 仅测试 Worker 通过；真实上游未测 | ✅ 原 dashboard + `dashboard-v3.css/js` 经 `/admin/trae/` 返回 | ✅ 默认 `admin` 登录 + `panel/status` authenticated | ⚠️ 登录/状态/ping/OAuth start+cancel（无本地 listener）已验证；账号 OAuth 完成/管理操作未实测 | ❌ 真实推理/SSE 未测 |
| CodeArts2API `4047d1f` | ✅ | ✅ `--stdio-worker` | ✅ 通过（ready/健康/模型/面板/启停） | ✅ `/v1/models` 经 Gateway 通过；chat 到达 Worker 返回 503（无账号）；`/v1/messages` 返回 400 `protocol_not_supported` | ⚠️ 仅测试 Worker 通过；真实上游未测 | ✅ 原 panel.html 经 `/admin/codearts/` 返回（原生 BASE） | ✅ Bearer 本地 Key 访问 `/admin/api/overview`、`/v1/models` | ⚠️ overview/models/停止启动/重启已验证；OAuth 完整登录/账号管理未实测 | ❌ 真实推理/SSE 未测 |

## 验证读数（2026-12-18）

- `npm test`：**43 tests / 43 pass / 0 fail / 0 skipped**（约 10.6 秒）。
- 真实集成测试：Gateway 进程树 `Get-NetTCPConnection -State Listen` 仅有 Gateway 自己的 1 个临时测试端口；四个 Worker PID 无任何 LISTEN。
- 原面板：WorkBuddy 1.89 MB、Qoder 542 KB、Trae 557 KB、CodeArts 34 KB 均 200；Qoder/Trae/WorkBuddy 登录后 `panel/status.authenticated=true`；CodeArts overview/models 200。
- Trae OAuth start：`redirect_uri=http://127.0.0.1:<port>/oauth/trae/authorize`，无临时 loopback listener；Gateway state→panel token 映射已建立，cancel 成功。
- CodeArts 停止/启动后模型路由恢复，仍只有 Gateway 单监听。
- Qoder 大面板流取消后 `/admin/qoder/ping` 仍 200。

## 未完成/已知限制

1. 真实账号 chat 成功、真实上游 SSE、真实上游取消未实测（账号池为空；WorkBuddy 用空数据目录，未触碰真实账号快照）。
2. WorkBuddy Go 原生内核未作为 Worker 接入（第一版用 Python 经典内核；Go 源码/文档保留）。
3. 根 `/oauth/callback` 同时被 WorkBuddy CodeArts/Raccoon 与独立 CodeArts 需要；默认给 WorkBuddy，独立 CodeArts 用 `/oauth/codearts/callback` 或面板粘贴回调 URL；两者并发 OAuth 需人工区分。
4. 本机 8788 仍被旧 WorkBuddy 占用；最终配置默认 8788，自动化测试用临时端口；未擅自停止旧进程。
5. 管理操作仅覆盖登录/状态/健康/CodeArts overview/models/Trae OAuth start/cancel；账号增删、签到、配置保存等未逐项实测。
6. 未推送 GitHub、未创建远程仓库、未提交 Git（本地开发要求）。
