# 约束清单

项目：notifs 生产收口：VPS 升级 0.2.1、端口统一、入站迁移

阶段：S11

## 约束

| 编号 | 约束 |
|---|---|
| C1 | 范围是四件事：停用本机 misaka-feishu-inbound；把 VPS 上 notifs 从 0.2.0 升到 0.2.1；把 VPS 端口统一到 7710；在 VPS 部署 feishu-inbound 常驻单元。不做富文本出站、不做 opencode user_prompt 选项、不在 VPS 上安装 opencode、不配置 agent 端点与订阅。 |
| C2 | 产物为 constraints/{constraints.yaml,CONSTRAINTS.md,constraints.html}、stages/S11.md，以及 VPS 上的 /etc/systemd/system/notifs-feishu-inbound.service、/root/.config/notifs-0.2/feishu-inbound.env、/root/.config/notifs-0.2/env 与 init.json 的端口修订。 |
| C3 | 验收标准是 VPS 上 npm ls -g 显示 notifs@0.2.1；不带 --server 的 CLI 能查询身份与端点；feishu-inbound 单元 active 且日志出现 long connection started；从 agent 身份发一条消息后对应 delivery 不再停在 received 且无 fetch failed。 |
| C4 | 允许 ssh 到 59.110.31.166、npm install、systemctl、journalctl、curl、node、sed 改上述四个文件、git status/add/commit、timeout。 |
| C5 | 不 push、不 reset --hard、不改写历史、不回显任何凭据、不删除 hub.db、不改飞书应用后台配置、不在 VPS 安装 opencode、不使用 pkill -f 或 killall、不删除本机 misaka-centre 目录。 |
| C6 | 预算 60 分钟，网络操作单次 timeout 不超过 300 秒；不产生模型调用费用。 |

## 范围

做：
- 停用本机 misaka-feishu-inbound
- VPS notifs 升级到 0.2.1 并备份数据库
- 端口从 7802 统一到 7710（env、init.json 与监听一致）
- VPS 部署 feishu-inbound 长连接单元

不做：
- 富文本出站（卡片）设计实现
- opencode 入站 user_prompt 选项
- opencode 安装、会话创建、agent 端点与订阅

## 产物

| 编号 | 路径 | 形态 |
|---|---|---|
| A1 | /etc/systemd/system/notifs-feishu-inbound.service | 新增 |
| A2 | /root/.config/notifs-0.2/{env,init.json,feishu-inbound.env} | 端口统一与入站环境 |
| A3 | stages/S11.md | 阶段记录 |

## 验收

入口：ssh root@59.110.31.166 'notifs message send ... --type reply' 后检查 delivery 状态

| 检查项 | 来源 | 判定 |
|---|---|---|
| K1 | C1 | 只动四件事，未安装 opencode，未配 agent 端点 |
| K2 | C2 | 三份约束稿与阶段文档存在，VPS 两个单元文件就位 |
| K3 | C3 | 版本、CLI、长连接、投递四类输出齐全 |
| K4 | C4 | 命令清单与实际执行一致 |
| K5 | C5 | 工作区无凭据，hub.db 仍在，历史未改写 |
| K6 | C6 | 记录耗时 |

## 命令

允许：
- ssh root@59.110.31.166
- npm install -g / npm ls -g
- systemctl / journalctl / daemon-reload
- curl / node / sed
- git status / diff / add / commit
- timeout

禁止：
- git push、reset --hard、改写历史
- 回显凭据
- 删除 hub.db 或 user 数据
- pkill -f、killall
- 在 VPS 安装 opencode

## 预算

- 时间：60 分钟
- 成本：无模型调用
