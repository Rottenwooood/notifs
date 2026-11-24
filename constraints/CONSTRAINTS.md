# 约束清单

项目：notifs 飞书出站卡片与全文投递

阶段：S12

## 约束

| 编号 | 约束 |
|---|---|
| C1 | 范围是 feishu-app 出站的卡片渲染、按消息分节、超长分片，以及本机 notify-reply 插件取消 240 字摘要改为发送完整 markdown。不改入站、不改 opencode 适配器、不改 feishu 自定义机器人（webhook）路径的截断。 |
| C2 | 产物为 packages/adapters/src/feishu-app.ts、index.ts、tests 的新增用例、docs/configuration.md，以及 ~/.config/opencode/plugins/notify-reply.js 的修改。 |
| C3 | 验收标准是 pnpm typecheck/test/build 通过；对运行中的本机 notifs 发送一条 1200 字以上带 markdown 的消息，飞书返回 msg_type=interactive，回读卡片正文长度不小于原文，且 modal 无 240 字截断。 |
| C4 | 允许 pnpm、node、curl、git 本地提交、systemctl --user、timeout，以及对本机 notifs 与飞书开放平台的只读回读。 |
| C5 | 不 push、不 reset --hard、不改写历史、不回显凭据、不改 VPS、不改入站配置、不使用 pkill -f 或 killall。 |
| C6 | 预算 90 分钟，无模型调用。 |

## 范围

做：
- feishu-app 增加 card 类型与分片发送
- 批次按消息分节，保留 markdown 与 url
- notify-reply 插件发送完整正文与 markdown
- feishu-human 端点 max_wait_ms 归零

不做：
- 入站 open_id 白名单与 user_prompt 选项
- VPS 上的 opencode 安装
- webhook 型飞书机器人的截断

## 产物

| 编号 | 路径 | 形态 |
|---|---|---|
| A1 | packages/adapters/src/feishu-app.ts | 卡片与分片实现 |
| A2 | tests/feishu-app.test.ts | 卡片、分节、分片用例 |
| A3 | /home/c6h4o2/.config/opencode/plugins/notify-reply.js | 取消摘要截断并带 markdown |

## 验收

入口：node 经本机 notifs API 发送 1200 字 markdown，回读飞书消息

| 检查项 | 来源 | 判定 |
|---|---|---|
| K1 | C1 | 只改出站与插件 |
| K2 | C2 | 文件与文档就位 |
| K3 | C3 | interactive 且正文长度不缩水 |
| K4 | C4 | 命令清单一致 |
| K5 | C5 | 工作区无凭据，VPS 未动 |
| K6 | C6 | 记录耗时 |

## 命令

允许：
- pnpm install / typecheck / test / build
- node
- curl
- systemctl --user
- git status / diff / add / commit
- timeout

禁止：
- git push、reset --hard、改写历史
- 回显凭据
- pkill -f、killall
- 修改 VPS

## 预算

- 时间：90 分钟
- 成本：无模型调用
