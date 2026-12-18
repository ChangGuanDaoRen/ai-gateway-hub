# Qoder2API-Hub — 本机部署 v1.10.8

- **来源**：<https://github.com/shuishuipingan/qoder2api-hub>
- **版本**：`v1.10.8`（release tag `v1.10.8`，commit `56a0104798f23c22f39ed4e5b3b47fd6161de6a1`，2026-12-14）
- **许可证**：MIT（`LICENSE`）
- **运行时**：Python 3.9+ 标准库，零第三方依赖；本机用 Scoop Python 3.13.17
- **端口**：`127.0.0.1:8803`（原默认 8790 被 my-agent 占用，部署时改到 8803）
- **上游完整文档**：`README.upstream.md`、`docs/`

## 启动 / 停止

- 启动：双击 `start.cmd`（转发到上游 `start-qoder-proxy.bat 8803`；后台分离运行，日志 `logs\gateway.log`、`logs\gateway.err.log`，PID 文件 `qoder-proxy.pid`）。
- 停止：双击 `stop.cmd`（转发到上游 `stop-qoder-proxy.bat`，只停本目录 `qoder_proxy.py`）。
- 手动前台：`python -X utf8 -u qoder_proxy.py --port 8803`。

## 面板与账号

- 看板：`http://127.0.0.1:8803/`
- 面板密码：已生成并保存在本机部署的凭据存储中（不在此文件写明文）。
- 账号池当前为空：打开看板 →「账号」→「+ 添加账号 (OAuth)」，在浏览器完成 Qoder 国内版/国际版授权。API 本机无 Key 时可留空；要对外或分客户端使用请在面板生成 API Key。
- 免费层：Qoder CN（原通义灵码）永久免费社区版，认证用户每月 100 Credits（详见调研记录；以 Qoder 官方为准）。

## 数据位置

- 账号与会话设置：`accounts/`（含 `settings.json` 面板密码哈希/设备身份）
- 用量：`usage/`
- 日志：`logs/`
- 启动 PID：`qoder-proxy.pid`
- 以上都是本机数据，不提交 Git、不要上传/外传。

## 验证（2026-12-17）

- `/ping` → 200 `pong`
- `/health` → 200，`ok:true, service:qoder-proxy, version:1.10.8, accounts:0, api_key_required:false`
- `/v1/models` → 200（21,565 B）
- `/` → 200（590,294 B）
- 测试后已停止；当前 8803 无监听。

## 更新

1. 停 8803，备份 `accounts/`、`usage/`、`logs/`。
2. 检查上游 release / commit（当前锁定 `56a0104`）；下载新版源码/发布包，替换代码文件，保留账号、用量、日志与本地参数（端口改为 8803）。
3. 启动后核对 `/health` 的 version、面板可登录、账号仍可用。
4. 不要直接覆盖 `accounts/`；如要升级 data schema 先留备份。

## 卸载

停服务后删除本目录 `C:\tools\relay-hub\qoder2api-hub`；如需保留历史可先备份 `accounts/`、`usage/`。
