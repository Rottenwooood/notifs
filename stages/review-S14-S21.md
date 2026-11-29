# S14–S21 审阅修复

## A 宿主等待与 HTTP 入口

Codex 排队等待和未知提交确认留在当前租约内，投递循环继续续租；已知宿主 busy 响应在适配器内等待。默认工具输出沿用真实宿主支持的活跃轮次入队协议。turn/start 的响应立即记录活跃轮次，并处理先收到 completed 的时序。用户输入以原正文开头，使用宿主 clientId 查重。App Server 保存最近 8 KiB stderr，在错误中附带脱敏诊断。

OpenCode 无正文 GET 不再主动添加 Content-Type，搜索参数编码。目标移除使用 POST /api/endpoints/remove。确认或保留批次后清空本地 lease。

文件与目录树

```text
apps/server/src/{adapters,http}.ts
packages/
  adapters/src/{codex-client,codex,opencode}.ts
  core/src/client.ts
tests/{codex,messaging-transports}.test.ts
stages/review-S14-S21.md
```

Node 24 下类型检查、79 项测试及构建通过。新增超过 16 分钟仍处于同一次投递的等待测试。构建后 CLI/HTTP/IPC 复验目标移除，真实 Codex App Server 验证重启恢复和活跃轮次追加输入。独立宿主使用隔离的模型 HTTP 服务。

指定模型 opencode-go/deepseek-v4.1-flash 会话 ses_dd884ef77ffeZ3GC3CAjUL0i4X 返回 provider.no-route，指定模型外部验收未完成。

## B 适配器状态统一存储

SQLite schema 升至 3，所有适配器的 KV 操作由内核线程完成。状态写入绑定有效租约，批次确认与进度清理在同一事务中完成。删除目标清理其映射；维护操作按未访问期限清理非批次映射，保留命名空间与未接管批次进度。原散列文件先导入数据库，原目录改名为归档，继续访问时将无法反解名字的旧记录绑定到具体目标和 key。未访问的旧散列记录随保留期限清理。

```text
apps/server/src/{adapter-state,adapters,main}.ts
docs/{boundaries,configuration}.md
packages/
  contracts/src/index.ts
  core/src/kernel.ts
  store/src/{index,schema}.ts
tests/adapter-state.test.ts
stages/review-S14-S21.md
```

类型检查、81 项测试与构建通过。在线备份后重启的真实 Codex 外部复验沿用同一线程和历史上下文。新增测试覆盖数据库备份恢复状态、确认时原子清理、过期映射清理及 held 批次进度保留。

指定模型会话 ses_dd881a126ffeu0S5m6lsycltny 仍返回 provider.no-route。
