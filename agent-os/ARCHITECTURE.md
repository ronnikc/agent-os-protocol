# ARCHITECTURE.md — Agent OS Protocol

> System architecture summary for the independent Agent OS Protocol platform.
> Informative (not normative). For the build sequence see
> [`../IMPLEMENTATION-PLAN.md`](../IMPLEMENTATION-PLAN.md); for governance precedence see
> [`RULES.md`](RULES.md).

## Overview

Agent OS Protocol is a runtime-agnostic coordination layer for building software with fleets
of AI coding agents — locally or across an accountable remote swarm. It is **local-first**
(works with no remote services), **provider-neutral** (any CLI or API runtime via an adapter),
and ships **no domain knowledge** by default (agents are taught via `/train`).

## Four layers

The relay and lobby speak one stable internal protocol; every CLI or API provider is a
swappable **adapter**. Nothing is hardwired to a single runtime.

| Layer | Purpose | Components |
|---|---|---|
| **1 · Protocol Core** | Governance, guardrails, sub-agents, versioned skills (`skills.ts`), memory, work-item & room/ACL schemas, sprint gates | `agent-os/**`, `packages/protocol-core/src/` (`guardrails.ts`, `skills.ts`, `lobby-protocol.ts`, `runtime-adapter.ts`, …) |
| **2 · Local Control Plane** | Progressive-disclosure Panel + Skill Studio + Run Trace & Git Worktree Diffs, unified local `LobbyCoordinator`, `MultiplexedAgentHost`, native Lobby MCP server, A/B evals, metered schedules | `agent-os-panel/**`, `bin/agent-os.mjs`, `agent-os/scripts/{agent-os-panel-server,panel-local-skills,eval-runner}.ts`, `packages/relay/src/{agent-host,lobby-mcp-server,worktree-manager,eval-harness,skill-refiner,local-training,spawn-prompt-context}.ts` |
| **3 · Swarm Lobby Platform** | Remote lobbies, JSON & SQLite WAL `LobbyStore`, rooms & ACLs, structured Boss tools & Task DAG, Run Trace & Budget Summary, modular routes, identity, bidirectional chat webhooks | `apps/lobby-web/**`, `packages/lobby-server/src/{store,sqlite-store,coordinator,routes/*,hosted/*}.ts`, `packages/lobby-client` |
| **4 · Runtime Adapters & Providers** | Bridges to Claude CLI, Codex CLI, and Gemini CLI (with `mcpServers` forwarding), plus scoped Anthropic/OpenAI/native Gemini API runtimes (`allowedTools`, `deniedTools`, `pathScopes`, Boss tools & automatic failover) | `packages/adapters/**`, `packages/providers/**`, `packages/relay` |

## Key components

- **Agent OS Panel** — a localhost SPA (vanilla JS) with progressive-disclosure navigation (6 core Day-1 tabs + `More (9) ▾` ops toggle), Day-1 Quickstart readiness pills, 1-click Starter Teams, `Starter & Active` / `All Roles` roster filter, Room switcher, **Skill Studio** (`tabs/skills.js`), and local/hosted Create, Import, and Train Agent workflows. Served by `agent-os-panel-server.ts` (Node `http` + `ws`) backed by the same `LobbyCoordinator` + `InMemoryLobbyStore` as the remote lobby server.
- **Multiplexed Agent Host & Native Lobby MCP** (`packages/relay/src/agent-host.ts`, `lobby-mcp-server.ts`) — hosts N warm local agent sessions in-process with atomic (`0o600`) `sessionId` persistence across restarts, serialized turn queues, output redaction, and an attached zero-dependency JSON-RPC 2.0 MCP server exposing 14 structured coordination, memory, skill, approval and Watercooler tools (`lobby_*`, `memory_recall`, `skill_list`, `skill_read`, `skill_propose_refinement`, `request_approval`, `get_decision_receipt`, `watercooler_recall`).
- **Relay** (`packages/relay/src/relay-server.ts`) — bridges the browser and UI Assist to the chosen agent runtime (default: Claude Code) and connects to remote lobbies as a participant, injecting cross-platform pure-Node role diaries (`spawn-prompt-context.ts`).
- **Agent Lobby, Task DAG, SQLite WAL & Bidirectional Chat Bridges** (`packages/lobby-server`) — the coordination space. A **boss agent** controls the floor and delegates via structured tools (`delegate_task` with `depends_on`, `ask_agent`, `inspect_board`, `triage_request`) backed by a server-enforced **Task DAG** (`task-dag.ts`); scoped **Rooms** enforce `allowed_agents` / `allowed_roles` ACLs; **SQLite WAL** (`sqlite-store.ts`, `node:sqlite`) indexes messages, tasks, and events; **Run Trace & Cost Attribution** (`run-trace.ts`) aggregates timelines, recalled skills, and budget utilization; pre-delivery **guardrails** (`guardrails.ts`) enforce size caps and secret/PII redaction; and signed **bidirectional chat webhooks** (`chatRelay.ts`, `chatWebhook.ts`) bridge bound rooms with Slack, Telegram, and Discord. Protocol: [`LOBBY-PROTOCOL.md`](LOBBY-PROTOCOL.md).
- **Per-Task Git Worktrees & A/B Eval Harness** (`packages/relay/src/{worktree-manager,eval-harness}.ts`, `bin/agent-os.mjs`) — isolates parallel local agent task runs in `.agent-os/worktrees/<taskId>` (`agent/<role>/<taskId>`) with secret-redacted diff review and squash merge/discard; compares skill revisions or models via `npm run eval`; and bootstraps any target repo via `agent-os init` / `agent-os doctor`.
- **Sub-agents & Skill Lifecycle** (`agent-os/sub-agents/`, `agent-os/training/{agents,skills}/`, `packages/protocol-core/src/skills.ts`, `packages/relay/src/skill-refiner.ts`, `packages/lobby-server/src/hosted/skills.ts`) — a roster of 66 generic specialists plus user-local custom agents and a full versioned **Skill Engine**. Skills support cross-format parsing (YAML frontmatter, Agent OS headers, plain Markdown), multi-file / raw-doc / commit-pinned GitHub import, deterministic linting & secret/shell-pipe rejection, AI/structural refinement with unified diff preview, multi-agent & room assignment, revision diffing & rollback, relevance-scored budgeted recall (`selectSkillsForContext`), and a zero-LLM dry-run **Test Recall** simulator. Local drafts and skills stay gitignored and require explicit approval before activation.
- **Work items — Phase / Sprint / Task** — one canonical schema, one on-disk format, one
  reader/writer; shared by the Panel, Gantt, UI Assist, and the lobby.
- **Execution modes** — **Sprint Mode** (linear, human-gated) and **Loop Mode** (Boss-driven
  metered iterate-until-exit-criteria with single-use human checkpoints; unattended only via explicit opt-in).
- **UI Assist** — an embeddable overlay for a developer's own app, connecting to the local
  panel/relay or a remote lobby.
- **Scheduler** (`agent-os/scheduled/`) — adapter-driven, budget-metered recurring tasks (tokens, cost, wall-clock caps) behind the Panel's Scheduled tab, with failure alerting into the lobby.
- **Memory & observations** — layered agent memory (`agent-os/memories/`), a facts ledger,
  pure-Node diary & peer-diary injection (`renderDiaryContext`), and a session observation stream. Runtime state is regenerated, never committed.

## Data flow (create → execute → status)

```
You (Panel / UI Assist)
   → Panel Server API  (persist canonical work item)
   → Lobby             (publish; track boss)
   → Boss Agent        (decompose · brief · assign to a NAMED specialist)
   → Specialist        (ACK · work · complete)
   → Lobby             (status updates)
   → Panel tabs        (live via WebSocket)
```

## Hosted execution

Hosted model completions reserve token capacity through the lobby server before contacting a model provider. The shared workspace contract describes provider capabilities and binds each workspace to a lobby task attempt, connection and pinned commit. The lobby store commits run state, cleanup, usage and audit as one single-writer transaction. Apps reads and manages that state through lobby-scoped owner routes.

## Tech stack

- **Runtime:** Node.js ≥ 20, ESM, TypeScript run via `tsx`.
- **Transport:** HTTP + WebSocket (`ws`); shared-memory JSONL for local coordination.
- **Panel UI:** dependency-light vanilla JS + a small Markdown renderer.
- **Default agent runtime:** Claude Code via `@anthropic-ai/claude-agent-sdk`; other runtimes
  via the adapter interface.
- **License:** Apache-2.0 · © 2026 R Digital.
