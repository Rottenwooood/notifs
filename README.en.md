<div align="center">

# notifs

[简体中文](README.md) · English

**A composable local pub-sub bus for humans, scripts, and AI agents — wire any collaboration topology with subscriptions.**

OpenCode `2.x` · Codex App Server · MCP

![CI](https://img.shields.io/github/actions/workflow/status/Rottenwooood/notifs/ci.yml?branch=main&label=CI) ![License](https://img.shields.io/badge/license-MIT-blue) ![npm version](https://img.shields.io/npm/v/notifs) ![npm downloads](https://img.shields.io/npm/dw/notifs) ![Version](https://img.shields.io/github/v/tag/Rottenwooood/notifs?label=version) ![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)

---
</div>

**Stop writing one-off glue code between your scripts, AI agents, and chat apps.**

`notifs` deliberately omits hardcoded team roles, workflow graphs, and session locks. Instead, it treats **humans (Feishu / WeCom / mobile push)**, **scripts & services**, and **AI agents (OpenCode / Codex)** as equal peer nodes. Any identity holding a token publishes `{ type, content }` fire-and-forget; the SQLite WAL hub persists messages, routes them by subscription predicates, batches and rate-limits per target, and pushes to outbound adapters.

Every collaboration pattern is freely assembled from three primitives — **Identity + Endpoint + Subscription** — and manager agents can even mutate the live topology at runtime via MCP.

<p align="center">
  <img src="docs/assets/architecture.en.svg" alt="notifs architecture overview" width="100%" />
</p>

## What `notifs` is NOT (Why `notifs`?)

Despite the name, push notifications are only one outbound adapter:

* **Not just a push relay (e.g. ntfy / Apprise)**: Push tools only fan out one-way alerts to humans. `notifs` handles **two-way, multi-hop, predicate-routed messaging and session continuity** across humans, scripts, and agents.
* **Not a heavy agent orchestration framework (e.g. LangGraph / CrewAI)**: Zero lock-in to a language, model, or runtime loop. Anything that speaks HTTP, Unix IPC, or MCP plugs right in.
* **Not a distributed broker cluster (e.g. Kafka / NATS)**: Single-node Node.js + SQLite WAL with zero external infrastructure — built-in **Feishu long-connection inbound, reverse WebSocket NAT bridging, token-saving batching, and untrusted agent injection boundaries**.

## Endless Topologies from One Primitive Set

Combining peer node types (Human / Script / Agent), JSON content predicates (`all[]`), temporal controls (`max_wait_ms`, `min_interval_ms`, `paused`), session routing (`fixed` / `thread` / `chat` / `batch` / `key`), and MCP topology tools unlocks a wide spectrum of practical and unconventional graphs:

<p align="center">
  <img src="docs/assets/topologies.en.svg" alt="notifs composable topologies" width="100%" />
</p>

Ready-to-apply blueprints for all six patterns live in [`examples/topologies/`](examples/topologies/README.md):

| Recipe | How it works | Blueprint |
| --- | --- | --- |
| **Chat with Local Agent via Feishu** | Feishu long-connection inbound + reverse WebSocket NAT bridge; resumes OpenCode/Codex by reply tree | [`01-feishu-coding-agent.json`](examples/topologies/01-feishu-coding-agent.json) |
| **Zero-Code Review Loop** | `approved=false` routes back to Coder; `approved=true` breaks the cycle and notifies humans | [`02-red-blue-review-loop.json`](examples/topologies/02-red-blue-review-loop.json) |
| **Time-Folded & Nightly Batching** | Fold burst alerts with `max_wait_ms` to save tokens, or keep endpoints `paused: true` by day and `resume` at night | [`03-time-folded-night-batch.json`](examples/topologies/03-time-folded-night-batch.json) |
| **Silent Audit & Memory Tap** | Mirror live human-agent traffic to a silent observer agent for async memory extraction or compliance checks | [`04-shadow-memory-tap.json`](examples/topologies/04-shadow-memory-tap.json) |
| **Multi-Agent Race & Judge** | Fan out one `rfc.ask` to both OpenCode and Codex; collect proposals into a keyed judge agent, then notify mobile | [`05-multi-agent-race.json`](examples/topologies/05-multi-agent-race.json) |
| **NAT Bridge + Dynamic MCP Mesh** | Pair a hub `stream` endpoint with `notifs bridge` behind NAT, plus a `--manager` coordinator for runtime wiring | [`06-nat-bridge-and-mcp-manager.json`](examples/topologies/06-nat-bridge-and-mcp-manager.json) |

## Quick start

### Install and run

```sh
npm install -g notifs
notifs init
notifs start
```

Or build from source:

```sh
pnpm install && pnpm build
node dist/cli.mjs init
node dist/cli.mjs start
```

Install as a systemd user service:

```sh
notifs service install
systemctl --user daemon-reload
systemctl --user enable --now notifs
```

### Wire an "Alert → Agent Triage → Human Notice" loop in 30 seconds

`notifs init` creates the root controller identity (`owner`). Wire a predicate-filtered loop in four commands:

```sh
# 1. Create identities (plus a --manager identity for dynamic MCP orchestration)
notifs identity add monitor
notifs identity add ops-agent
notifs identity add coordinator --manager

# 2. Bind endpoints (batch agent input for 5s to avoid noisy wakeups)
notifs endpoint put --config '{
  "name": "agent/ops",
  "owner": "ops-agent",
  "max_wait_ms": 5000,
  "delivery": {
    "kind": "opencode",
    "config": { "url": "http://127.0.0.1:4096", "session_mode": "batch" }
  }
}'
notifs endpoint put --config '{
  "name": "human/desktop",
  "owner": "owner",
  "delivery": { "kind": "local", "config": {} }
}'

# 3. Connect nodes with subscription rules & JSON content predicates
notifs subscription put --config '{
  "name": "wake-ops-on-failure",
  "endpoint": "agent/ops",
  "source": "owner",
  "type": "metrics.*",
  "all": [{ "field": "stats.failed", "op": "gt", "value": 0 }]
}'
notifs subscription put --config '{
  "name": "ops-report-to-human",
  "endpoint": "human/desktop",
  "source": "ops-agent",
  "type": "report.*"
}'

# 4. Publish fire-and-forget: wakes ops-agent only when stats.failed > 0
notifs message send --type metrics.build --content '{"repo":"notifs","stats":{"failed":2}}'
```

Or dry-run and apply an entire topology blueprint in one command:

```sh
notifs topology apply examples/topologies/02-red-blue-review-loop.json --vars-file vars.yaml --dry-run
notifs topology apply examples/topologies/02-red-blue-review-loop.json --vars-file vars.yaml --tokens-file tokens.json
```

## Core design

* **Fire-and-forget messaging**: publishing ends the sender's turn immediately with zero synchronous blocking, fully decoupling producers and consumers.
* **AI-native security boundary**:
  * **Hub → agent**: defaults to host non-user channels with `<agent-messages>` untrusted data framing; enable `user_prompt: true` only for explicitly trusted sources.
  * **Agent → hub**: agents publish explicitly via MCP `send` or HTTP/IPC; the hub never scrapes model output or reasoning traces.
* **Faithful core, edge rendering**: preserves raw JSON end to end with per-target batching (`max_wait_ms`, `max_messages`, `max_bytes`) and pacing (`min_interval_ms`). Programs get structured batches, agents get one merged context injection, and human channels render cards or text at the edge.
* **Live topology & blueprints**: `--manager` identities can create identities, bind endpoints, and rewire subscriptions via CLI, HTTP, or MCP, or export/dry-run/apply transactional YAML/JSON blueprints.
* **Single-node durability**: atomic SQLite WAL persistence with lease renewal, exponential backoff retries, held/resume states, online hot backups, and automatic retention pruning.

## Integration matrix

### Inbound (publish & manage)

All inbound transports share one identity model, `Idempotency-Key` deduplication, and subscription router. Optional `to` narrows matched targets without bypassing subscriptions.

* **HTTP API**: `POST /api/messages` with `Authorization: Bearer <token>`.
* **Unix socket IPC**: low-latency local channel (`notifs.sock`); supported by CLI and MCP via `--socket`.
* **MCP server**: run `notifs mcp`. Every identity gets `send` and `inspect`; `--manager` identities unlock `create_identity`, `set_endpoint`, `set_subscription`, `export_topology`, and `apply_topology`.
* **Platform bridge**: standalone `notifs-feishu-inbound` supports Feishu long connections (no public IP needed) and HTTP callbacks, filtering group noise and signing reply handles.

### Outbound (delivery adapters)

One identity can own multiple endpoints with independent batching, pacing, and pause controls:

* **AI agent hosts**: `opencode` and `codex` with `fixed`, `thread`, `chat`, `batch`, and `key` session modes.
* **Programs & NAT traversal**: `webhook` (HTTP POST full batches) and `stream` (reverse WebSocket paired with `notifs bridge` behind NAT).
* **Chat & push channels**: `feishu` (custom bot), `feishu-app` (app bot with DMs, groups, rich text, 2.0 cards, dynamic replies), `wecom` (WeCom bot), `bark` (iOS push), `ntfy` (self-hosted/hosted push), and `local` (Linux `notify-send` with log fallback).

## Documentation

* [Topology Recipes Cookbook (6 ready-to-apply blueprints)](examples/topologies/README.md)
* [Configuration and adapter parameters](docs/configuration.md)
* [MCP integration and orchestration](docs/mcp.md)
* [Agent integration contract](integrations/agent/README.md)
* [Architecture](docs/design/notifs.md) · [Boundaries](docs/boundaries.md) · [Deployment](deploy/README.md)

## License

[MIT](LICENSE)
