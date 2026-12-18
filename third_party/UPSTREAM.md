# 上游源码记录

本目录下的四个上游项目均为本项目内置的隔离源码副本，用于 Gateway 集成开发；运行时不依赖外部反代部署目录。
复制时排除了账号、Token、用量、日志、缓存、本地配置与编译产物；这些数据放在本项目 `data/`（已被 `.gitignore` 忽略）。

| 目录 | 上游 | 版本 / commit | 许可证 | 内置来源 |
|---|---|---|---|---|
| `upstream/workbuddy-hub/` | https://github.com/niyouqianma/workbuddy2api-hub | release `v2.7.8`（2026-12-17T06:46:19Z；Python 经典内核 v2.7.8） | MIT（`wb-proxy/LICENSE`） | 项目内自包含副本 `third_party/upstream/workbuddy-hub/wb-proxy`（源码；不含 bundled python/bin） |
| `upstream/qoder2api-hub/` | https://github.com/shuishuipingan/qoder2api-hub | `v1.10.8` commit `56a0104798f23c22f39ed4e5b3b47fd6161de6a1` | MIT（`LICENSE`） | 项目内自包含副本 `third_party/upstream/qoder2api-hub` |
| `upstream/trae2api-hub/` | https://github.com/shuishuipingan/trae2api-hub | `v1.11.0` commit `c53f13c273d3aa703963db1cb9bcad02f4d2154f` | MIT（`LICENSE`） | 项目内自包含副本 `third_party/upstream/trae2api-hub` |
| `upstream/codearts2api/` | https://github.com/HITZY2002/codearts2api | commit `4047d1ff7eaf7f6850b06c6e581fe367b7687a89`（无 release） | MIT（`LICENSE`） | 项目内自包含副本 `third_party/upstream/codearts2api`（源码，不含 bin/auths/data/config.json） |

## 本地修改（Patch）

见 `patches/README.md`、`patches/*.patch` 与 `docs/INTEGRATION_AUDIT.md`。当前 patch：CodeArts `--stdio-worker` + `internal/server/stdio.go`；Trae OAuth 显式 Gateway 回调。WorkBuddy/Qoder 上游源码未修改（Worker 运行时适配）。

## 数据目录

- `data/workbuddy/`：WorkBuddy 账号、usage、catalog、pricing（本地隔离副本；Git 忽略）
- `data/qoder/`：Qoder accounts、usage、logs
- `data/trae/`：Trae accounts、usage
- `data/codearts/`：CodeArts config.json、auths、data、bin
- `data/secrets.json`：Gateway/Worker 本机密钥（Git 忽略，不写入示例配置）


## 第二轮补充（2026-12-18）

- CodeArts2API 增加 Gateway-managed 内部 HMAC 认证 patch：`patches/codearts2api-sso.patch`（`internal/server/handler.go`），原 API Key 认证保留给 native/推理路径。
- WorkBuddy / Qoder / Trae 的托管模式认证通过 `workers/*/worker.py` 运行时 monkeypatch，不修改上游 Python 源码；Trae 仍保留既有 OAuth 回调 patch。
