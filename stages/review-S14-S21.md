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

## C 异常输入隔离与通用回复路由

混批中的异常消息单独保留为 held，inspect 给出隔离原因；同批其余消息和后续消息继续交付。管理员 resume 可重新投入隔离消息。原有渠道故障导致的整批 held 行为保留。SQLite schema 升至 4，增加隔离批次标记。

公共契约改为渠道无关 ReplyHandle，路由只读取 channel、chat_key、message_key、thread_key 和 parent_key。飞书坐标解析与旧签名验证留在飞书适配器。旧队列句柄、会话及父消息映射经验证后继续读取。新签名覆盖所有通用键和渠道坐标。

飞书普通单聊、群回复使用 reply 接口默认语义，仅签发为话题聊天时启用 reply_in_thread。分片测量完整双层 JSON 编码请求的 UTF-8 字节数，超限继续拆分；post 页码与卡片一致。

```text
apps/server/src/adapters.ts
docs/configuration.md
packages/
  adapters/package.json
  adapters/src/{agent-routing,batch-state,delivery,feishu-app,feishu-inbound-server,feishu-inbound,feishu-reply,index,reply,state-migration}.ts
  contracts/src/index.ts
  core/src/kernel.ts
  store/src/{index,schema}.ts
pnpm-lock.yaml
tests/{agent-routing,feishu-app,messaging}.test.ts
stages/review-S14-S21.md
```

85 项测试、类型检查和构建通过。外部 CLI/IPC 输入有效与伪造回复，构建后的服务向隔离飞书 HTTP 服务交付，确认伪造输入 held 后有效消息继续接管。真实独立 OpenCode 2.x 再次验证回复树分流。新增测试涵盖另一种渠道、签名键、旧映射读取与中文/Emoji/转义字符/长链接的 30KB 分片。

指定模型会话 ses_dd87d48d4ffehp5ZuZH1ZPfo1Q 返回 provider.no-route。真实飞书单聊、群测试已获用户授权，并在下述 D 阶段完成。


## D 拓扑边界、迁移及真实飞书复验

拓扑导出保留身份 enabled，应用时设置新身份和显式启停变更；旧蓝图省略该字段时保留已有状态。vars 校验声明、引用和实际赋值，订阅 all.value 保留业务字面量。空 YAML 变量文件按空对象处理。身份变更在事务提交后通知连接与投递循环。

补充验证 App Server stderr 脱敏、start 响应/完成通知的两种时序和用户命令前缀。RPC 错误返回脱敏原因。旧状态文件中可识别的未接管批次进度导入时直接关联批次，保留期限不会误删 held 批次的进度。无法分片的单条固定元数据也独立隔离。

```text
apps/
  cli/src/topology.ts
  server/src/kernel-worker.ts
docs/configuration.md
packages/
  adapters/src/{codex-client,codex,feishu-app}.ts
  contracts/src/index.ts
  core/src/topology.ts
  store/src/index.ts
tests/{adapter-state,codex-client,codex,feishu-app,messaging,opencode}.test.ts
stages/review-S14-S21.md
```

类型检查、91 项测试及构建通过。构建后的 CLI/HTTP/IPC 在两个隔离中心间验证了停用身份迁移、空 YAML、幂等及原子回滚。旧 schema 2 升级为 4，原身份、目标、待投递消息均保留；原散列状态文件已导入且原目录归档。MCP 的权限工具及 dry-run 复验通过。

用户提供并授权两个真实飞书会话。通过飞书 API 在各会话创建一条带独立验收标识的原消息，再经构建后的 notifs 服务及 CLI 发送签名富文本回复。服务使用隔离数据库、身份与端口，应用凭据只在进程私有环境中读取。两次均省略 reply_in_thread，使用 reply API 的默认语义。飞书回读验证如下。

| 场景 | 飞书模式 | 原消息 | 回复消息 | 结果 |
| --- | --- | --- | --- | --- |
| 普通群 | group / chat | om_x100b7ff6fdd688b4cd19c3e5e804017 | om_x100b7ff6fde47ca4ce3feeb33cc365a | post，received；parent_id 和 root_id 均指向原消息 |
| 单聊 | p2p | om_x100b7ff6fd50eca4cf394f55153d2d4 | om_x100b7ff6fd6348a0b3aadb7c93cbd98 | post，received；parent_id 和 root_id 均指向原消息 |

验收标识分别为 notifs-review-caa62adbfe、notifs-review-7670d16a16。已验证 API 接管、消息类型及父子关系，客户端视觉呈现未作自动化验证。

指定 Go 模型复验会话 ses_dd87ab033ffetj54B51J17i6nE 仍返回 provider.no-route。以上外部脚本结果与指定模型驱动的验收分别记录；指定模型验收未完成。
