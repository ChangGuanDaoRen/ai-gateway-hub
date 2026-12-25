# CodeArts2API — 本机部署（HITZY2002/codearts2api）

- **来源**：<https://github.com/HITZY2002/codearts2api>
- **版本**：commit `4047d1ff7eaf7f6850b06c6e581fe367b7687a89`（2026-12-08；仓库无 release，按当时 main 拉取）
- **许可证**：MIT（`LICENSE`）
- **构建**：本机 Go 1.27.4 编译 Windows x64 二进制到 `bin/`：
  - `codearts2api.exe`、`codearts2api-login.exe`、`codearts2api-credit.exe`、`codearts2api-apply.exe`
- **端口**：`127.0.0.1:8805`（`config.json` 的 `listen`；原默认 `:7866`，为避免与将来其他服务冲突改为 8805）
- **上游完整文档**：`README.upstream.md`

## 配置与启动

- `config.json`：由 `config.example.json` 生成本机配置；`api_key` 是部署时随机生成的本地客户端 Key（明文只存在该文件，已被 `.gitignore` 忽略；不要提交/外传；如需查看直接打开该文件）。`auth_dir=./auths`、`state_file=./data/state.json`、`benefit_auto_claim=true`、`credits_auto_claim=true`。
- 启动：双击 `start.cmd`（前台，关窗即停）；手动：`bin\codearts2api.exe -config config.json`。
- 面板：`http://127.0.0.1:8805/`；登录时填 `config.json` 里的 `api_key`（本机 Key，不是华为云密码）。
- 添加账号：面板右上角「OAuth 授权登录」按提示用华为云账号授权；也可以双击 `login.cmd`（等价 `bin\codearts2api-login.exe --auth-dir auths`，支持 `-print-only`）。
- 账号备注：面板账号行的「备注」按钮可编辑，纯展示字段，持久化在 `data/state.json` 的 `note`。
- 免费层：华为云码道 CodeArts 免费开通；新用户 4000 积分、学生认证 4000、每日登录 1000、限时福利模型每日免费 Tokens（具体活动以华为云官方为准；上游默认会自动领取每日签到/福利）。注意免费每日签到活动上游公告截止 2026-12-31。

## 数据位置

- 登录凭证：`auths/codearts-*.json`
- 状态：`data/state.json`
- 本地配置：`config.json`（含本地 API Key，勿外传）
- 以上不提交 Git；`bin/` 也被 `.gitignore` 忽略，升级时重新 `go build` 即可。

## 验证（2026-12-17）

- `/healthz` → 200 `ok`
- `/v1/models`（带 `Authorization: Bearer <config.json api_key>`）→ 200 678 B（无账号时返回内置目录）
- `/` → 200 36,400 B
- 测试后已停止；当前 8805 无监听。

## 更新

1. 停 8805，备份 `auths/`、`data/`、`config.json`。
2. 拉取上游新 commit，检查 `go.mod`/`config.example.json` 变化；用 `go build -buildvcs=false -o bin\... .\cmd\...` 重新编译四个 Windows 二进制（参考 `Makefile` 的 `windows` 目标）。
3. 合并新的配置项到本地 `config.json`（保留自己的 `api_key`、`listen` 和 `auth_dir`/`state_file`）。
4. 启动核对 `/healthz`、面板、账号续期与 `/v1/models`。

## 卸载

停服务后删除本目录即可；如需保留凭证先备份 `auths/` 与 `data/`。
