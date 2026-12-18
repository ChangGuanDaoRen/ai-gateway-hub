# Trae2API-Hub — 本机部署 v1.11.0

- **来源**：<https://github.com/shuishuipingan/trae2api-hub>
- **版本**：`v1.11.0`（release tag `v1.11.0`，commit `c53f13c273d3aa703963db1cb9bcad02f4d2154f`，2026-12-14）
- **许可证**：MIT（`LICENSE`）
- **运行时**：Python 3.11+ 标准库，零第三方依赖；本机用 Scoop Python 3.13.17
- **端口**：`127.0.0.1:8804`（原默认 8791 被 my-workshop 占用，部署时改到 8804）
- **上游完整文档**：`README.upstream.md`、`docs/OAUTH.md` 等

> 选型说明：Trae2API-Hub（124★，v1.11.0，2026-12-14）与 `autumnsentiment/Trae2api-cn`（133★）同属最新活跃反代；Hub 版零依赖、自带 Windows 启动脚本、支持 CN/INTL 双区与 OAuth，部署复杂度更低，因此本轮部署 Hub 版。

## 启动

双击 `start.cmd`（转发到上游 `start-trae2api-hub.bat 8804`；前台运行，关窗即停）。手动前台：

```bat
python -X utf8 -u trae_proxy.py --port 8804
```

## 面板与账号

- 看板：`http://127.0.0.1:8804/`
- 默认面板密码：`admin`（登录后请改；本机仅回环访问）。
- 账号池当前为空：打开看板 →「添加账号」→ 选择国内版/国际版 →「浏览器 OAuth 登录」；本机回调自动监听 `127.0.0.1` 随机端口，按页面提示完成授权。
- 本机无 API Key 时 `/v1/*` 不强制 Key；要分客户端/更安全可在面板生成 API Key。
- 免费层：Trae 官方 Free $0（Auto mode、额度有限）；用国内版账号即可，无需 Trae 桌面客户端。

## 数据位置

- 账号/设置：`accounts/`
- 用量：`usage/`
- 日志：看板/启动输出（如后续设置 usage 文件在 `usage/`）
- 以上都不提交 Git、不要外传。

## 验证（2026-12-17）

- `/health` → 200，`ok:true, service:trae2api-hub, version:1.11.0, accounts:0, api_key_required:false`
- `/v1/models` → 200（空账号池，models 为空）
- `/` → 200（605,142 B）
- 测试后已停止；当前 8804 无监听。

## 更新

1. 停止 8804，备份 `accounts/`、`usage/`。
2. 关注上游 releases / commits（当前锁定 `c53f13c` / v1.11.0）；替换代码时保留 `accounts/`、`usage/` 与本地端口启动脚本（8804）。
3. 启动后核对 `/health` 版本、面板可登录、OAuth 账号可用。

## 卸载

停服务后删除本目录 `C:\tools\relay-hub\trae2api-hub`；如需保留历史先备份 `accounts/`、`usage/`。
