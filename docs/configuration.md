# 配置：身份、接收目标、订阅

## 管理与发送

`notifs init` 创建 `owner`；人的 CLI 默认使用配置目录的 `controller-token`。`identity add <name>` 创建普通身份，加 `--manager` 允许管理身份、目标与订阅。每个身份只用一个 token；无独立发送权限规则，也无内置团队角色。

发送进程配置 `NOTIFS_BASE_URL` 和 `NOTIFS_TOKEN`；同一台机器上也可以只配置 token 并走 Unix socket：CLI 加 `--socket <路径>`，MCP 用 `notifs mcp --socket <路径>`。socket 默认在数据目录的 `notifs.sock`，权限 600；IPC 和 HTTP 共用身份、订阅、队列、幂等和投递语义。程序或入站 adapter 使用自己的身份向 `/api/messages` 或 IPC 发布 `{type,content}`，agent 可经 MCP `send`。身份轮换用 `identity rotate`，停用用 `identity disable`。聊天平台入站当前由独立的飞书 bridge 发布 `human.message`；Discord 等尚未实现。人也可以经 CLI、HTTP 或使用方自己的入站桥接发布。

可选 `Idempotency-Key` 用于同一次发送的安全重试，CLI 对应 `--id`。客户端自动重试复用同一标识；相同标识不同内容返回 409。无匹配订阅返回 `422 unrouted`。

## 接收目标：明确配置主动交付

管理者通过 CLI `endpoint put --config '<json>'` 或 MCP `set_endpoint` 设置：

```json
{"name":"build-service","owner":"worker","delivery":{"kind":"webhook","config":{"url":"http://host/messages"}}}
```

`name` 标识目标，`owner` 指定身份，`delivery` 必填；没有默认领取模式。同一个身份可拥有多个目标。通知渠道、程序回调和 agent 会话都只是不同的适配器配置。

订阅 `all` 里的 `field` 从消息的 `content` 按点路径读取。`prefix` 和 `contains` 分别匹配字符串前缀和子串，配置值需要非空字符串，匹配区分大小写。`has` 匹配数组成员，支持 JSON 值和结构相等。例如 `{"field":"text","op":"prefix","value":"/code "}` 或 `{"field":"labels","op":"has","value":"bug"}`。

| kind | config | 中心执行 |
| --- | --- | --- |
| webhook | `{"url":"http://host/messages","headers":{}}` | POST 完整批次；2xx 接管 |
| stream | `{}` | 在接收端主动建立的 WebSocket 上推批次并等回执 |
| opencode | `{"url":"http://127.0.0.1:4096","session":"ses_...","headers_env":"OPENCODE_HEADERS","delivery":"steer","user_prompt":true}` | 调用 OpenCode 2.x；`user_prompt` 为 true 时走 `/prompt` 写成用户提示词，否则走 `/synthetic` 写成不可信数据块 |
| local | `{}` 或 `{"logOnly":true}` | Linux notify-send 或日志 |
| codex | `{"thread":"<Codex thread ID>"}` | 调用本机 Codex App Server，默认以工具输出交付 |
| feishu | `{"webhook":"https://open.feishu.cn/open-apis/bot/v2/hook/..."}` | 飞书群机器人 |
| feishu-app | `{"receiveId":"oc_...","receiveIdType":"chat_id","msgType":"card"}` | 飞书应用；`text`/`post`/`card` 三种形态，服务环境提供 FEISHU_APP_ID / FEISHU_APP_SECRET |
| ntfy | `{"topic":"topic","server":"https://ntfy.sh"}` | ntfy |
| bark | `{"key":"..."}` | Bark |
| wecom | `{"webhookKey":"..."}` | 企业微信机器人 |

`feishu-app` 的 `msgType` 取 `text`、`post`、`card`。`post` 和 2.0 卡片保留每条消息的分节、`markdown` 和链接。卡片的 `severity` 决定标题栏颜色；没有显式 `title` 的普通消息可省略标题栏。长正文按行边界分片，单片还受飞书请求体限制。消息内可用 `"feishu":{"mentions":["ou_…"],"images":["img_…"],"files":["file_…"]}`。图片和文件使用同一应用已上传取得的 key；富文本内嵌图片，其他形态的图片和所有文件各发独立消息。已完成的分片进度保存在 SQLite 中，整批确认时原子清理。重试复用飞书请求的 `uuid`；飞书的服务端去重窗口为一小时。

飞书出站使用同一签发密钥，优先读取 `NOTIFS_REPLY_SECRET`，缺省时读取 `FEISHU_REPLY_SECRET`。可用配置 `replySecretEnv` 指定变量名。`replyPolicy` 默认 `thread_only`，只接受与目标 `receiveId` 会话一致的有效句柄。`dynamic` 允许在同一应用内按已签名的实际会话回复，可省略固定 `receiveId`。`disabled` 始终按固定配置投递。同批回复按原消息分组。异常句柄单独保留为 held，同批合法消息与后续消息继续交付。服务缺失凭据或所需签名密钥时整批保留。普通单聊和群使用 reply 接口的默认回复语义，仅入站确认的话题聊天启用 `reply_in_thread`。

OpenCode 的 `session_mode` 默认 `fixed`，使用配置中的 `session`。`thread` 让同一飞书回复树共用会话，同一聊天内另一条顶层消息创建独立会话。`chat` 让同一飞书应用下的同一聊天共用会话。`batch` 每批创建会话，重试时沿用。按树或聊天分流需要签名句柄；验证从服务环境读取 `NOTIFS_REPLY_SECRET`，也可用 `reply_secret_env` 指定变量名；已有部署沿用 `FEISHU_REPLY_SECRET`。缺少根字段时，按本批或历史记录中已识别的父消息确定归属，找不到父消息时单独隔离该消息。

`headers_env` 指向服务环境中的 headers JSON，也支持私有配置 `headers`。模型、权限及工作目录取宿主配置。`delivery` 取 `steer` 或 `queue`，默认 `steer`；`resume:false` 只存入宿主输入队列。`user_prompt: true` 仅用于可信入口，例如经飞书入站 open_id 白名单校验的用户。默认使用含来源及回复句柄的不可信数据块。会话映射与消息共同保存在 SQLite 中，在线备份会同时保存。定期清理会移除超过保留期限未访问的会话与父消息映射；未接管批次的进度持续保留。升级时自动将原 `adapter-state/` 导入数据库，原目录改名为迁移归档。

webhook 格式为 `{id,endpoint,messages:[{id,source,type,content,received_at}]}`，Idempotency-Key 为批次 ID；接收程序持久保存、去重后返回 2xx。云端中心必须能访问回调地址。位于 NAT 后的接收程序可以改用 `stream` 目标。

### 反向出站流

接收端用 `wss://<中心>/api/streams?endpoint=<目标名>` 主动连接，生产入口需转发 WebSocket Upgrade。目标所属身份或管理身份可用 `Authorization: Bearer …` 验证；浏览器在连接后五秒内发第一个文本帧 `{"type":"auth","token":"…"}`。服务成功后发 `{"type":"ready","endpoint":"…"}`。一个目标只保留一条连接，新连接会替换旧连接。状态中的 `connected` 表示目标已挂载连接。

中心送出 `{"type":"batch","id":"…","endpoint":"…","dispatchId":"…","attempt":1,"messages":[…]}`。接收程序按批次 `id` 去重，可靠接管后回复 `{"ack":"<id>","dispatchId":"<当次 dispatchId>","ok":true}`。拒绝时发 `ok:false`，可用 `retryable:false` 把批次保留为 held。超时或断连后重投保留同一批次 ID，并使用新的 `dispatchId`。离线期间继续接收发布并积攒，连接建立后恢复推送；空闲连接通过 WebSocket ping/pong 保活。凭据轮换或身份停用会断开该身份的连接。

长任务每 10 秒发送 `{"type":"keepalive","ack":"<id>","dispatchId":"…"}`，续期当前 30 秒回执窗口。接收端可发送 `{"type":"isolate","reqId":"…","ack":"<id>","dispatchId":"…","messages":["<消息 ID>"],"reason":"…"}`，等待同一 `reqId` 的 `isolated` 成功回复后继续。暂停或回执超时时，中心发 `cancel` 帧，带当次 `ack`、`dispatchId`。中心提交成功回执后发 `{"type":"received","ack":"<id>"}`，接收端可据此清理批次进度。

### 远端适配器桥接

中心将目标配置为 `stream`。在 Codex、OpenCode 或其他适配器实际运行的设备上设置该目标所属身份的 `NOTIFS_TOKEN`，例如：

```sh
notifs bridge \
  --server wss://hub.example/api/streams \
  --endpoint lab/agent \
  --delivery '{"kind":"opencode","config":{"url":"http://127.0.0.1:4096","session_mode":"key","session_key":"content.task_id"}}' \
  --state-db ~/.local/share/notifs-bridge/state.db
```

宿主地址、凭据和 Codex 可执行文件都由桥接设备提供。`--server` 支持反代前缀，例如 `/notifs/api/streams`，由反代将请求转到中心的 `/api/streams`。桥接凭据使用 `NOTIFS_TOKEN` 环境变量。

同一运行目录内，相同中心地址和目标只允许一个桥接进程启动。普通断线自动重连，收到连接接管关闭码 `4000` 时记录原因并退出。桥接按中心地址、目标和适配器保存本地状态。确认帧丢失时，相同批次重投会复用接管结果。中心推送后继批次时，桥接会清理上一批已完成的记录。状态读取会更新最后访问时间。桥接在启动和运行期间每天清理超过 `NOTIFS_RETENTION_DAYS` 的旧会话和父消息映射，默认 30 天，设为 `0` 停用。命名空间、未完成批次进度和等待确认的记录继续保留。默认数据库位于 `$XDG_DATA_HOME/notifs-bridge/state.db`，未设置时使用 `~/.local/share/notifs-bridge/state.db`。

浏览器面板跨域访问时，在中心设置逗号分隔的 `NOTIFS_CORS_ORIGINS`，例如 `http://localhost:5173,https://panel.example`。默认关闭 CORS。启用时 HTTP 只对允许的 Origin 开放跨域，带 Origin 的 WebSocket 握手也按同一名单校验。HTTP 和 WebSocket 仍各自验证身份凭据。

## agent 宿主的两个边界

Codex 与 OpenCode 共用 `fixed`、`thread`、`chat`、`batch`、`key` 五种 `session_mode`。`key` 需要 `session_key`，例如 `content.task.id`、`source` 或 `type`。键接受非空字符串、有限数字或布尔值，转为字符串后最多 256 个 UTF-8 字节。缺失或无效键的消息单独隔离。默认 `session_key_scope: "per_source"`，相同业务键在不同发送身份下使用独立会话。设为 `"shared"` 后，同一目标内的各来源可以凭相同键续接同一会话，仅在订阅限定了参与者时使用。

Codex 固定模式使用 `thread`，动态模式可用 `cwd` 指定宿主绝对工作目录。服务环境设置 `NOTIFS_CODEX_BIN` 为 Codex 可执行文件的绝对路径，可用 `CODEX_HOME` 指定宿主配置和线程数据目录。服务启动独立 App Server，以本机 stdio JSON-RPC 连接。宿主进程继承基本环境及 OpenAI 凭据；自定义宿主所需环境变量可由服务管理员用 `NOTIFS_CODEX_FORWARD_ENV` 指定名称。

Codex 默认经 `turn/start.toolOutput` 投递不可信数据。只有可信入口才可启用 `user_prompt:true`。此时默认等待当前轮结束，配置 `delivery:"steer"` 会在轮 ID 匹配时追加到当前轮。App Server 返回接管后中心确认批次；Agent 如需回发，仍显式调用 notifs。该连接没有交互审批界面；任务所需权限由 Codex 宿主配置。

agent 接入分两个方向，不能用解析模型最终文本代替协议：

- **中心 → agent**：普通消息通过宿主的 synthetic 或工具输出接口交付；明确配置的可信入口可用用户提示词。
- **agent → 中心**：agent 必须用 notifs 身份调用 MCP `send`，或直接 `POST /api/messages`，正文是 `{type,content}`。中心不读取、不解析模型的最终文本；没有文本回复桥。

MCP 配置示例（agent 身份）：

```json
{
  "mcp": {
    "notifs": {
      "type": "local",
      "command": ["notifs", "mcp"],
      "environment": {
        "NOTIFS_BASE_URL": "http://127.0.0.1:7710",
        "NOTIFS_TOKEN": "{file:/path/to/agent-token}"
      }
    }
  }
}
```

agent 发回时使用 `type=reply` 或 `type=question`，再由订阅路由到人类目标。宿主要求 agent 在需要人回答时发送 `question` 并结束本轮，不要停在本地表单或等待状态。

为飞书入站进程配置 `FEISHU_REPLY_ENDPOINT`（返回目标名）、`FEISHU_APP_ID` 和至少 32 字节的私有 `NOTIFS_REPLY_SECRET`（缺省时读取 `FEISHU_REPLY_SECRET`）。入站验证通过后会在每条消息的 `content.reply` 附上带签名的回复句柄，签名绑定渠道、返回目标、通用聊天键和消息键，以及渠道自己的目标坐标。飞书提供的根消息和父消息分别映射为 thread_key 与 parent_key。未配置签发时，入站发布普通消息。Agent 回复时原样复制句柄到新消息的 `content.reply`，并将 `to` 设为 `[reply.endpoint]`。还需要由管理者配置相应回复订阅；没有匹配仍返回 `unrouted`。

adapter 决定最终表现：程序保留 JSON，agent 转为宿主输入，通知渠道生成文本/卡片。核心不规定通知标题或 agent 会话字段。Discord、Windows 桌面暂未实现。

## 订阅与交付

```json
{"name":"failures","source":"test-runner","type":"test.failed","endpoint":"build-service"}
```

管理者用 CLI `subscription put --config '<json>'` 或 MCP `set_subscription` 编辑。source/type 支持 `*`，省略匹配全部；`all` 可筛 content，如 `[{"field":"result.failed","op":"gt","value":0}]`。匹配后由中心主动交付，接收方无需领取。

`to` 只缩小匹配范围：MCP 用 `to` 参数，CLI 用 `--to a,b`，HTTP 用 `X-Notifs-To: a,b` 请求头，不能放进消息正文。同目标多条规则命中只投一份。订阅变更影响未来消息，已接受消息保留原目标。目标可设置 `max_wait_ms`、`min_interval_ms`、`max_messages`、`max_bytes`；`paused:true` 保留排队项并暂停交付。适配器返回不可重试错误（配置错、凭据被拒、4xx）时批次立即 held，不再消耗重试次数；可重试错误按指数退避重试（1 秒起、上限 60 秒），默认最多 20 次后 held。CLI `endpoint resume` 或 MCP `resume_endpoint` 恢复。确认仅表示适配器/宿主接管，不表示任务完成。

## 状态与目标移除

`message status`、`endpoint list` 和 `subscription list` 支持普通身份。普通身份只看到自身目标及对应队列，投递配置隐藏；订阅列表还显示明确指定该身份为来源的规则，隐藏其他目标的内容条件。管理身份可看全局状态。配置变更会唤醒对应目标的投递循环。

管理身份可用 `endpoint rm <name>` 删除已排空的目标。`--force` 同时解除关联订阅；待投递、租用中或 held 的消息仍须先处理。删除后保留历史交付记录，同名目标只能由原所属身份恢复。

## 拓扑蓝图

管理身份可导出、预演和应用同一份 JSON 或 YAML 蓝图。

```sh
notifs topology export --prefix qa/ --format yaml > qa.yaml
notifs topology apply qa.yaml --vars-file qa-vars.yaml --dry-run
notifs topology apply qa.yaml --vars-file qa-vars.yaml --tokens-file qa-tokens.json
```

蓝图 `version: 1`，包含 `identities`、`endpoints`、`subscriptions` 和需要补值的 `vars`。前缀导出包含匹配目标、其订阅、所属和明确指定为来源的身份。导出保留服务环境变量名，内联凭据和需要重新设置的地址等配置用 `${变量名}` 表示。vars 中的名称必须声明且实际被引用，变量文件用同名键赋值，可替换整个配置字段或插入字符串。订阅 all 条件的 value 保留业务字面量，不做变量替换。蓝图不带历史消息、身份凭据或宿主会话映射。

应用在一个事务内校验并写入，重复应用相同内容不会轮换已有凭据。身份的 enabled 状态随蓝图导出，新建时按该值设置；省略 enabled 的旧蓝图保留已有身份状态。新身份的凭据可写入一个新建的 0600 文件；也可事后用 `identity rotate` 获取。需清理时显式加 `--prune-prefix <目标前缀>`，只移除该范围内未列在蓝图的订阅与已排空目标。有目标尚未接管消息时整个变更回滚。HTTP 使用 `POST /api/topology/export` 和 `POST /api/topology/apply`；IPC 和 MCP 共用同一操作。

## 运行配置

`NOTIFS_DATA_DIR`、`NOTIFS_CONFIG_DIR`、`NOTIFS_DB`、`NOTIFS_HOST`、`NOTIFS_PORT`、`NOTIFS_BASE_URL`、`NOTIFS_SOCKET`、`NOTIFS_LOG_LEVEL`（默认 `info`）。默认 `127.0.0.1:7710`；数据目录 `hub.db` 与 `notifs.sock`。远程服务需配置可达地址，生产公网访问应使用 HTTPS 入口。

`NOTIFS_RETENTION_DAYS` 默认 `30`，只清理已经完全接管且早于期限的消息；待投递、租约中、held 的消息不会被删除。设为 `0` 关闭自动清理。`NOTIFS_CLEANUP_INTERVAL_MS` 默认一小时，最低一分钟。

常驻部署：

```sh
notifs service install          # 写 ~/.config/systemd/user/notifs.service
notifs service install --print  # 只打印 unit
systemctl --user daemon-reload
systemctl --user enable --now notifs
```

`notifs service install` 只写 unit，不自动启用；unit 固定使用当前 Node 和构建后的 `cli.mjs`。服务日志用 `journalctl --user -u notifs -f`。

备份与恢复：

```sh
notifs backup /backup/notifs-$(date +%F).db   # 在线 SQLite 备份，目标不能已存在
systemctl --user stop notifs                  # 恢复前必须停服务
notifs restore /backup/notifs-2026-11-10.db --force
systemctl --user start notifs
```

恢复会覆盖当前数据库并移除对应 `-wal`/`-shm`；旧库不会被自动删除。

旧通知数据库拒绝直接打开，原文件保留；凭据不回退读取旧 token/admin-token。已有 pull 目标需通过管理入口重新配置为明确的适配器，不保留旧领取入口。


## 人类入站：飞书

真实飞书入站使用**长连接**：bridge 用应用凭据主动连接飞书事件通道，不需要公网 IP、域名或本地飞书客户端。飞书应用后台开启事件订阅，订阅 `im.message.receive_v1`，并授予接收消息权限。

```sh
FEISHU_APP_ID=... \
FEISHU_APP_SECRET=... \
NOTIFS_BASE_URL=http://127.0.0.1:7710 \
NOTIFS_TOKEN=<人类身份 token> \
notifs-feishu-inbound
```

- 默认连接飞书；`FEISHU_DOMAIN=lark` 时连接 Lark。
- 收到用户消息后忽略机器人消息，按 `event_id` 幂等，发布 `human.message`。群聊默认只转发“引用了某条消息”或“@ 了机器人”的消息，避免群聊噪音；私聊直接发给机器人，始终转发。设 `FEISHU_ONLY_RELEVANT=false` 接收全部群聊消息。
- 内容包含文本、open_id/user_id、chat_id、message_id；订阅把它路由给 agent 或程序。
- 长连接断线由 SDK 自动重连。
- `FEISHU_ALLOWED_OPEN_IDS` 逗号分隔的 open_id 白名单；非空时只接受这些账号的消息，其余直接丢弃。`FEISHU_ONLY_RELEVANT=false` 时群聊不再要求 @ 或引用。

长连接模式下，同一个飞书应用同时只能有一个客户端收事件；如果旧架构的 `feishu-events` producer 仍在运行，必须先停用它，否则新旧客户端会随机抢事件。bridge 默认在 `${XDG_RUNTIME_DIR:-/tmp}/notifs-feishu-<app-id-hash>.lock` 取得单实例锁；第二个实例会直接失败，不会静默抢事件。可用 `FEISHU_LOCK_FILE` 指定锁路径。

如果飞书只能走 HTTP 事件回调，可以不配 `FEISHU_APP_ID/SECRET`，改配 `FEISHU_VERIFICATION_TOKEN`；bridge 会监听 `FEISHU_INBOUND_PORT`（默认 `7720`）的 `FEISHU_INBOUND_PATH`（默认 `/feishu/events`），由飞书主动 POST。这种方式要求回调地址能被飞书访问，并自行处理网络暴露。

出站的飞书通知仍由 `feishu` 或 `feishu-app` 目标发送，与入站是不同方向。
