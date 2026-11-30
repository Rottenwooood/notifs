# Changelog

## 0.2.2 — 2026-11-30

### Added

- 飞书出站支持富文本、卡片和签名原消息回复。长消息按请求字节数分片，重投时沿用已记录的分片进度。
- 新增 Codex App Server 适配器。Codex 与 OpenCode 可按固定会话、回复树、聊天、批次或业务键分流。
- 新增反向 WebSocket `stream` 目标和 `notifs bridge`，把批次交付到 NAT 后的设备。支持长任务回执续期、重连、本地状态恢复和可选 CORS 来源配置。
- 新增拓扑蓝图导出、应用和预演，目标与队列状态按身份权限可见。订阅新增 `prefix`、`contains` 和 `has` 条件。

### Changed

- 投递循环按事件唤醒。可隔离单条异常消息，让同批合法消息继续投递。
- 中心的适配器状态纳入 SQLite 在线备份。已有 `adapter-state/` 在升级时自动导入，原目录保留为归档。

## 0.2.1 — 2026-11-14

### Changed

- 版本从 `0.2.0` 升到 `0.2.1`。
- 删除零引用导出 `adapterKinds`；飞书两个适配器共用的文本截断收敛到 `render.ts`。

### Fixed

- 投递调度尊重适配器的 `retryable`：不可重试错误立即 held，可重试错误按指数退避重试，不再固定等满 30 秒租约。
- 飞书入站的相关性过滤只作用于群聊，私聊消息不再被默认丢弃。
- CLI 把 `--print`、`--force` 当作无值开关，不再吃掉后面的路径参数。
- 通知类适配器接收停止信号；飞书群机器人文本按 18k 截断；`feishu-app` 的 token 缓存按 domain 隔离并在 token 失效时清理。
- 文档与实现对齐：MCP 配置示例改为 OpenCode 2.x 的扁平 `mcp` 映射并补 token 注入；README 更正保留清理能力；发布路线更新完成状态、生产拓扑与下一步入口。
- `deploy/notifs.service` 标注为 root 模板并指向实际配置目录；部署说明区分用户级与系统级安装。
- 构建提示列出 `kernel-worker` 产物。

## 0.2.0

### Added

- 统一 adapter 批次交付契约；人类渠道在 adapter 边缘渲染。
- 飞书应用长连接入站，支持相关消息过滤和 HTTP 回调回退。
- 飞书 `feishu-app` 出站、OpenCode synthetic 输入。
- agent 接入契约：中心→agent 使用宿主非 user_prompt 输入；agent→中心使用 MCP `send` 或 HTTP POST。
- 消息保留清理、在线备份、systemd 用户服务生成。
- 飞书 bridge 单实例锁。
- 发布路线、agent 接入和阶段验收文档。

### Changed

- 版本从 `0.2.0-alpha.1` 升到 `0.2.0`。
- 删除通过解析模型最终文本发消息的回复桥；agent 必须显式发送。

### Not included

- Discord、Windows 桌面、HA、多节点、Web UI、旧 notifs 历史导入。
