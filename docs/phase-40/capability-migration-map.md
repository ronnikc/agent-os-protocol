<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Capability Migration Map (`v6.3.0`)

[Phase overview](README.md) · [Architecture](architecture.md) · [Legacy Deletion Register](legacy-deletion-register.md)

Every legacy `agent-os-panel/` tab, `apps/workbench-ui/` section, shortcut, setting, and storage schema has an explicit destination, migration strategy, verification requirement, and deletion owner. **Zero orphaned capabilities are permitted.**

## 1. Existing `apps/workbench-ui/` Sections → Unified `6.3.0` Workspaces

| Current Section (`App.tsx`) | Current Role | `6.3.0` Destination | Migration Strategy | Verification | Owner |
|---|---|---|---|---|---|
| `threads` (`WorktreeReviewPane`) | Git worktree threads & PR review | `Advanced → Worktree review` + resumable thread link on `Home`/`Work` | Port component directly into unified shell; preserve expert starting-page preference | `D04`, `D14`, expert parity suite | Desktop Frontend Lead |
| `trials` (`JobTrials`) | Revision-bound service trials | `My Services → Trials` | Bind trials to exact service + agent revision; auto-invalidate on edit | `D07`, `W13` | Services & Forge Lead |
| `services` (`JobServiceConsole`) | Local/private service management | `My Services` | Add blank custom draft alongside examples; private-by-default & revocation controls | `D07`, `D08`, `W13`–`W14` | Services & Forge Lead |
| `labor` (`LaborMarket`) | Service/bounty discovery | `Marketplace` | Align with Phase 38 `/marketplace/` vocabulary; keep private services unlisted by default | `D07`, `D08` | Services & Forge Lead |
| `forge` (`ForgeStudio`) | Local training, dataset, A/B/C/D evals | `Learning Studio` | Learning off by default; separate memory vs weights vs activation; blind repeat & rollback | `D05`, `D06`, `W04`–`W12` | Forge & Eval Lead |
| `isolation` (`IsolationControl`, `LiveViewport`, `OperatorPairing`) | Takeover, kill switch, live viewport, pairing | Persistent global `EmergencyControlBar` + `Advanced → Terminal & isolation` | Keep `Ctrl/Cmd+Shift+T` & `Y` global shortcuts and `OperatorPairing` factor intact | `D04`, `D14` | Desktop Runtime Lead |
| `feast` (`SwarmFeast`) | Model routing / Frontier+Local Feast | `Settings → Device & models` + `Advanced → Model provenance` | Separate hardware detection from verified capability; zero silent cloud fallback | `D03`, `W02` | Local AI Lead |
| `gateway` (`McpGatewayPane`) | Local MCP gateway & client bridge | `Advanced → MCP gateway` | Preserve authenticated MCP client config, revocation, and audit trace | `D08`, `D14`, `W14` | Interop Lead |
| `pty` (`PtyAndCompanionPane`) | Local terminal & mobile companion | `Advanced → Terminal & isolation` + `Settings → Connected devices` | Preserve PTY streaming & companion pairing without legacy Panel links | `D14` | Desktop Runtime Lead |
| `roster` | 142-agent specialist roster | `My Agents` + `Teams` | Plain-language agent creation & specialist picker backed by 142-agent catalog | `D04`, `W03` | Agent Runtime Lead |
| `tasks` | Task board & history | `Work` | Reuse `6.2.0` readable task timeline, canonical statuses, and restart reopen | `D04`, `D14` | Desktop Frontend Lead |
| `LEGACY_SHORTCUTS` (6 links) | Jump links to classic Panel tabs | **Removed** (all 6 destinations live natively in unified shell) | Ported into `My Agents`, `Teams`, `Work`, `Approvals`, `Learning Studio`, `Wallet` | Negative test (`D14`) | Desktop Frontend Lead |

## 2. Classic `agent-os-panel/tabs/` → Unified `6.3.0` Destinations (Zero Orphan Guarantee)

| Legacy Panel Tab / File | Capability | `6.3.0` Destination / Decision | Migration Strategy & Owner |
|---|---|---|---|
| `agents.js`, `roster-drafts.js` | Agent config, roster, drafts | `My Agents` | Preserve local agent profiles & drafts; migrate profile JSON non-destructively (Agent Runtime Lead) |
| `skills.js` | Skill Studio & `/train` authoring | `Learning Studio → Memory & skills` + `My Agents → Skills` | Separate skill/memory approval from weight training (Forge Lead) |
| `lobby.js`, `hosted-controls.js` | Swarm Lobby connect & remote controls | `Teams` (remote lobby connection) + hosted `lobby.agent-os-protocol.com` | Keep hosted Lobby/Panel distinct from local desktop routes (Lobby Lead) |
| `messages.js`, `WatercoolerPanel.tsx` | Team notes & Watercooler recall | `Teams → Messages` + `Work` context | Preserve read/write team coordination & recall provenance (Agent Runtime Lead) |
| `tasks.js`, `sprint.js`, `gantt.js` | Task DAG, sprint view, schedule timeline | `Work` (board/timeline views) + `Advanced → Sprint & DAG` | Preserve `tasks.jsonl` & SQLite WAL task storage; readable default view (Desktop Frontend Lead) |
| `requests.js` | Approvals inbox & `DecisionReceipt` review | `Approvals` (unified with `6.1.0` approval lifecycle) | Single approval queue; zero duplicate authority paths (Wallet & Security Lead) |
| `identity.js`, `identity-wallet.js` | Agent ID, Concordium wallet, backup/lock | `Wallet` (reusing `6.1.0` wallet-only mode & isolated signer) | Preserve local vault references, locked-by-default, zero second vault (Wallet Lead) |
| `memory.js`, `memory-inspector.js`, `kb.js` | Living memory, graph, local RAG KB | `Learning Studio → Memory & knowledge` | Preserve SQLite/graph stores; explicit consent & exclusion controls (Forge Lead) |
| `loop.js`, `scheduled.js` | Loop Mode & scheduled recurring jobs | `Work → Automations & loops` + `Advanced → Loop controls` | Preserve budget caps, kill switches, and UTC schedules (Runtime Lead) |
| `files.js` | Workspace file browser | `Work → Deliverables & files` + `Advanced → Worktree review` | Scoped workspace file inspection with path safety (Desktop Frontend Lead) |
| `apps.js`, `marketplace-browser.js` | Local apps & signed marketplace packs | `Marketplace` + `My Services` | Preserve offline signature verification & private defaults (Services Lead) |
| `ops-cockpit.js`, `control-plane-live.js`, `desktop-ux.js` | Live telemetry, SSE stream, diagnostics | `Settings → Device activity` + `Advanced → Diagnostics` | Secret-free diagnostics, unified memory reporting (Desktop Runtime Lead) |
| `assist.js`, `uiassist.js`, `ui-assist-widget.js` | UI Assist overlay controls | `Advanced → UI Assist` | Preserve permission gate & neutral transport seam (Interop Lead) |
| `voice-bar.js` | Local voice control (`VOICE_CANNOT_SIGN`) | `Settings → Accessibility & voice` (opt-in) | Preserve `403 VOICE_CANNOT_SIGN` invariant (Desktop Runtime Lead) |
| `welcome-blueprints.js` | First-run welcome & Setup Blueprints | `Home` First Launch Wizard + `Settings → Import Blueprint` | Replace legacy welcome modal with 6-step wizard; preserve secret-free Blueprint import (UX Lead) |
| `x401-test.html`, `x402-merchant.html` | Legacy developer test harness pages | **Retire from desktop bundle** (moved to `examples/` / automated verify fixtures) | Explicit retirement decision required at `40.0.0`; zero user workflow lost (Commerce Lead) |

## 3. Settings, Storage Schemas & Profile Migration

| Artifact / Storage | Preserved Data | Upgrade Strategy (`D13` / `W15`) |
|---|---|---|
| `USER_DATA_DIR/workbench/workbench.json` | Threads, publication checkpoints, MCP state | Copy-before-mutate snapshot; read-only upgrade reader isolated from UI; idempotent re-run |
| Local SQLite WAL lobby / `tasks.jsonl` | Tasks, receipts, agent configs, schedules | Preserve exact records; close work admission during migration; verify counts before switching |
| Local wallet vault & OS Keychain refs | Encrypted vault & key references | **Never decrypt or re-key during UI migration.** Reference preserved locked (`Browse only · $0`). |
| Learning / Forge consent & adapters | Memory/skill approvals, candidate checkpoints | Default `learning: off` for fresh profiles; preserve exact existing consent scope with zero silent expansion |
| `localStorage` theme & layout prefs | `agent-os-theme` / `agent-os-workbench-theme` | Map cleanly to unified `System`/`Light`/`Dark` preference; preserve expert starting page |
