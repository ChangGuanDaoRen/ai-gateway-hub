# 上游源码记录

本目录下的四个上游项目均为本地隔离副本，用于 Gateway 集成开发；原 `C:\tools\relay-hub\` 与 `C:\tools\workbuddy-hub\` 未被修改。
复制时排除了账号、Token、用量、日志、缓存、本地配置与编译产物；这些数据放在本项目 `data/`（已被 `.gitignore` 忽略）。

| 目录 | 上游 | 版本 / commit | 许可证 | 复制来源 |
|---|---|---|---|---|
| `upstream/workbuddy-hub/` | https://github.com/niyouqianma/workbuddy2api-hub | release `v2.7.8`（2026-12-17T06:46:19Z；Python 经典内核 v2.7.8） | MIT（`wb-proxy/LICENSE`） | `C:\tools\relay-hub\workbuddy-hub\internal\wb-proxy`（源码；不含 bundled python/bin） |
| `upstream/qoder2api-hub/` | https://github.com/shuishuipingan/qoder2api-hub | `v1.10.8` commit `56a0104798f23c22f39ed4e5b3b47fd6161de6a1` | MIT（`LICENSE`） | `C:\tools\relay-hub\qoder2api-hub` |
| `upstream/trae2api-hub/` | https://github.com/shuishuipingan/trae2api-hub | `v1.11.0` commit `c53f13c273d3aa703963db1cb9bcad02f4d2154f` | MIT（`LICENSE`） | `C:\tools\relay-hub\trae2api-hub` |
| `upstream/codearts2api/` | https://github.com/HITZY2002/codearts2api | commit `4047d1ff7eaf7f6850b06c6e581fe367b7687a89`（无 release） | MIT（`LICENSE`） | `C:\tools\relay-hub\codearts2api`（源码，不含 bin/auths/data/config.json） |

## 本地修改（Patch）

见 `patches/README.md`、`patches/*.patch` 与 `docs/INTEGRATION_AUDIT.md`。当前 patch：CodeArts `--stdio-worker` + `internal/server/stdio.go`；Trae OAuth 显式 Gateway 回调。WorkBuddy/Qoder 上游源码未修改（Worker 运行时适配）。

## 数据目录

- `data/workbuddy/`：WorkBuddy 账号、usage、catalog、pricing（部署时从 relay-hub 快照复制；Git 忽略）
- `data/qoder/`：Qoder accounts、usage、logs
- `data/trae/`：Trae accounts、usage
- `data/codearts/`：CodeArts config.json、auths、data、bin
- `data/secrets.json`：Gateway/Worker 本机密钥（Git 忽略，不写入示例配置）
