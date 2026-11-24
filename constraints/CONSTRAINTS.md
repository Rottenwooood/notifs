# 约束清单

项目：notifs 入站白名单与 opencode 用户提示词

阶段：S13

## 约束

| 编号 | 约束 |
|---|---|
| C1 | 范围是 feishu-inbound 的 open_id 白名单与 FEISHU_ONLY_RELEVANT 开关，以及 opencode 适配器的 user_prompt 选项。不改卡片渲染，不改投递内核。 |
| C2 | 产物为 packages/adapters/src/{feishu-inbound,feishu-inbound-server,opencode}.ts、apps/feishu-inbound/src/main.ts、tests、docs/configuration.md。 |
| C3 | 验收是 typecheck/test/build 通过；VPS 上发布一条 human.message 后，opencode 会话产生回答并经 MCP 发回 feishu-human，delivery 进入 received。 |
| C4 | 允许 pnpm、node、curl、scp、ssh、systemctl、notifs CLI、git 本地提交、timeout。 |
| C5 | 不 push、不 reset --hard、不回显凭据、不输出白名单明文、不使用 pkill -f 或 killall。 |
| C6 | 预算 60 分钟，验收会调用一次模型。 |

## 范围

做：
- 入站 open_id 白名单
- opencode user_prompt 走 /prompt

不做：
- 卡片样式调整
- 多用户隔离

## 产物

| 编号 | 路径 | 形态 |
|---|---|---|
| A1 | packages/adapters/src/opencode.ts | user_prompt 分支 |
| A2 | packages/adapters/src/feishu-inbound.ts | 白名单过滤 |

## 验收

入口：bash /tmp/opencode/s13-accept.sh

| 检查项 | 来源 | 判定 |
|---|---|---|
| K1 | C1 | 只改入站与 opencode 适配器 |
| K2 | C2 | 源文件、测试与文档就位 |
| K3 | C3 | 回答经 MCP 发回且 delivery received |
| K4 | C4 | 命令清单一致 |
| K5 | C5 | 无凭据或白名单明文输出 |
| K6 | C6 | 记录耗时 |

## 命令

允许：
- pnpm install / typecheck / test / build
- node / curl / scp / ssh
- systemctl / journalctl
- notifs CLI
- git status / diff / add / commit
- timeout

禁止：
- git push、reset --hard、改写历史
- 回显凭据与 open_id 明文
- pkill -f、killall

## 预算

- 时间：60 分钟
- 成本：一次模型调用
