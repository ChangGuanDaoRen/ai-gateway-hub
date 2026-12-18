# 协议文档

正式协议见 `docs/RPC_PROTOCOL.md`；本文件仅保留在 `src/ipc/` 附近的入口说明。

实现文件：
- `frame-codec.mjs`：二进制帧编解码与流式解析
- `rpc-client.mjs`：子进程 stdio 传输、背压写队列、stderr 环形日志、ready 握手
- `request-manager.mjs`：请求多路复用、请求体分块发送、响应有界队列、取消、退出处理
- `worker-session.mjs`：见 `src/workers/base-worker.mjs`（Worker 生命周期 + 健康检查 + 模型列表）
