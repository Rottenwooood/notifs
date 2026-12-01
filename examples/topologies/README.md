# notifs 拓扑配方库（Topology Recipes）

这组蓝图（`version: 1`）展示了如何只用 **身份（Identity）+ 目标（Endpoint）+ 订阅（Subscription）** 三种原语，零编排代码拼装出常见及反直觉的人机与多 Agent 协作拓扑。

所有配方均可直接通过 `notifs topology apply` 预演（`--dry-run`）并原子应用。

## 配方一览

| 蓝图文件 | 拓扑模式 | 核心机制 |
| --- | --- | --- |
| [`01-feishu-coding-agent.json`](01-feishu-coding-agent.json) | **飞书双向对话本地 Agent** | `session_mode: "thread"` 回复树分流 + `feishu-app` 动态签名回复 |
| [`02-red-blue-review-loop.json`](02-red-blue-review-loop.json) | **红蓝对抗自动审查环** | 订阅 `all` 谓词实现 `approved=false` 回流、`approved=true` 自动熔断通知人 |
| [`03-time-folded-night-batch.json`](03-time-folded-night-batch.json) | **时间折叠 & 夜间批处理** | `max_wait_ms` + `min_interval_ms` 攒批省 Token；`paused: true` 白天积压、夜间 `endpoint resume` 批量处理 |
| [`04-shadow-memory-tap.json`](04-shadow-memory-tap.json) | **影子旁路审计 / 记忆提炼** | 将主链路的人机消息静默抄送给独立旁路 Agent，低频攒批沉淀记忆或告警 |
| [`05-multi-agent-race.json`](05-multi-agent-race.json) | **多 Agent 赛马 & 裁判汇流** | 一条 `rfc.ask` 同时扇出给 OpenCode 与 Codex，汇总至按 `race_id` 分流的裁判 Agent 后推送 Bark |
| [`06-nat-bridge-and-mcp-manager.json`](06-nat-bridge-and-mcp-manager.json) | **NAT 穿透 + MCP 动态编排** | 中心配置 `stream` 反向 WebSocket 目标配合内网 `notifs bridge`，并赋予 `coordinator` 管理权限按需动态改图 |

## 快速使用方法

1. 准备变量文件（如 `vars.yaml`，填入蓝图 `vars` 中声明的地址或密钥）：

```yaml
CODER_OPENCODE_URL: http://127.0.0.1:4096
REVIEWER_OPENCODE_URL: http://127.0.0.1:4097
FEISHU_WEBHOOK_URL: https://open.feishu.cn/open-apis/bot/v2/hook/your-hook
```

2. 先预演检查变更，再原子应用并导出新身份凭据（`0600` 权限）：

```sh
notifs topology apply examples/topologies/02-red-blue-review-loop.json \
  --vars-file vars.yaml --dry-run

notifs topology apply examples/topologies/02-red-blue-review-loop.json \
  --vars-file vars.yaml --tokens-file tokens.json
```

3. 配合 `06-nat-bridge-and-mcp-manager.json` 在 NAT 后的本地机器启动桥接：

```sh
NOTIFS_TOKEN="<home-lab-node 的 token>" \
notifs bridge \
  --server wss://your-hub.example/api/streams \
  --endpoint nat/home-lab-stream \
  --delivery '{"kind":"opencode","config":{"url":"http://127.0.0.1:4096","session_mode":"batch"}}'
```
