<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 6 — Living Memory, Real Autonomous Loops & Self-Improving Swarms

**Status** — **Delivered & Verified across Sprints `6.0.0`–`6.5.0`** (`#354`–`#360`, green dual-OS CI). Full verification ledger recorded in [release-evidence.md](release-evidence.md) ahead of `v1.4.0`.

[Architecture Spec](architecture-spec.md) · [Release Evidence](release-evidence.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 5 status](../phase-5/README.md)

---

## Release objective

Phase 5 delivered the cross-platform Tauri v2 desktop app (`v1.3.0`) and `@agent-os/local-sandbox`. Now **Phase 6 turns Agent OS Protocol into a compounding, self-improving autonomous execution system** that works identically across Windows, macOS, Linux, non-Git desktop workspaces, and remote Swarm Lobbies:

1. **Unified Cross-Platform Memory & Knowledge Graph (`@agent-os/memory`).** Eliminate all Bash/`jq` dependencies from the memory, temporal facts, and dependency-graph layers. Store diaries, temporal facts, episodic failure memories, and code/document graphs in `node:sqlite` (WAL + FTS5/BM25 + local TF-IDF / optional BYOK embeddings).
2. **Task-Scoped Hybrid Recall & Memory Inspector.** Replace static top-100-line diary slicing with ranked task-scoped recall (BM25 + semantic similarity + temporal validity + dependency blast radius + recency decay + proactive episodic failure warnings), plus contradiction detection and a Panel **Memory Inspector** (search, provenance, pin, forget).
3. **Real Durable Autonomous Loop Mode.** Upgrade `LoopOrchestrator` from a simulated dry-run into a live, SQLite-persisted autonomous execution engine wired to `@agent-os/local-sandbox` — supporting real runnable gates (tests, typecheck, assertions, cross-model critique), automatic snapshot rollback on `regression_blocked`, parallel wave delegation across disjoint criteria, adaptive stall recovery, and restart-resilient overnight checkpoints.
4. **Closed-Loop Self-Learning & Live A/B Eval Engine.** Trigger learning on **Sandbox Apply/Undo**, **completed Lobby Tasks**, and **PR merges** (not just Git hooks). Automatically turn retries and human corrections into review-gated Skill Studio `pendingRefinement` proposals backed by replayable regression cases, real Skill/Model A/B evaluation (`npm run eval`), and SQLite outcome telemetry scorecards (`first_pass_rate`, `retry_rate`, `sandbox_undo_rate`, `cost_per_success`).
5. **High-Precision Multi-Agent Coordination.** Add a versioned **Goal Blackboard** (shared plan, agreed interfaces, constraints, open questions), **Advisory File/Scope Leases & Merge Arbitrator**, **Typed Handoff Contracts & Maker-Checker Critique**, and **Smart Telemetry/Quota-Aware Routing** with automatic runtime failover.

---

## Architecture flywheel

```mermaid
flowchart TB
    subgraph Coord["Pillar 4 · Precision Coordination (Lobby + MCP)"]
        BB["Shared Goal Blackboard\n(Plan · Contracts · Risks)"]
        Lease["Advisory File/Scope Leases\n& Merge Arbitrator"]
        Route["Smart Capability / Cost /\nQuota-Aware Router"]
        Handoff["Typed Handoff Contracts\n& Maker-Checker Critique"]
    end

    subgraph Loop["Pillar 3 · Live Durable Loop Mode (@agent-os/loop)"]
        Store["SQLite WAL LoopRunStore\n(Survives Restarts / Overnight)"]
        Wave["Parallel Wave Delegation\n(Disjoint Criteria)"]
        Gates["Real Sandbox Gates\n(Tests · Lint · Cross-Model Review)"]
        Rollback["Speculative Snapshot +\nAuto-Rollback on Regression"]
    end

    subgraph Mem["Pillar 1 · Living Memory (@agent-os/memory)"]
        SQL["Pure-Node SQLite WAL + FTS5\n(Zero Bash / Zero jq)"]
        Facts["Temporal Facts +\nContradiction Detector"]
        Episodes["Episodic Failure Memory\n(Gotchas & Antipatterns)"]
        Graph["Native Dependency Graph\n& Blast Radius"]
        Recall["Task-Scoped Hybrid Recall\n+ Panel Memory Inspector"]
    end

    subgraph Learn["Pillar 2 · Closed-Loop Learning & A/B Evals"]
        Telem["Outcome Telemetry\n(Pass Rate · Undo Rate · Cost)"]
        Propose["Review-Gated Skill Patch\nProposals + Regression Cases"]
        Eval["Real Skill & Model A/B\nEval Harness -> Skill Studio"]
    end

    BB --> Wave --> Gates
    Lease --> Wave
    Route --> Wave
    Gates -->|regression_blocked| Rollback
    Gates -->|pass / retry / undo| Episodes
    Gates -->|pass / retry / undo| Telem
    Handoff --> BB
    SQL --> Recall
    Facts --> Recall
    Episodes --> Recall
    Graph --> Recall
    Recall -->|Bounded L1 Context| Route
    Telem --> Propose --> Eval
    Eval -->|Human Promote| Recall
    Telem --> Route
```

---

## Sprints & dependencies

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [6.0.0 — Pure-Node Memory & Knowledge Graph (`AO-6A`)](sprint-6.0.0.md) | `@agent-os/memory` SQLite WAL + FTS5 store, temporal facts with contradiction detection, native JS/TS/MD dependency graph, zero-Bash/`jq` post-merge hook | `npm run verify-memory-v3` |
| [6.1.0 — Task-Scoped Hybrid Recall, Episodic Failure Memory & Memory Inspector (`AO-6B`)](sprint-6.1.0.md) | Ranked hybrid recall in `spawn-prompt-context.ts`, episodic failure capture & warning injection, `/api/memory/*` Panel API & Memory Inspector UI | `npm run verify-memory-v3` · `npm run verify-ui` |
| [6.2.0 — Live Durable Loop Mode & Sandbox Auto-Rollback (`AO-6C`)](sprint-6.2.0.md) | `LoopRunStore` SQLite WAL persistence, real sandbox gate runner, automatic snapshot rollback on regression, parallel wave delegation, adaptive stall recovery, live Panel Loop API | `npm run verify-loop` · `npm run verify-loop-live` |
| [6.3.0 — Closed-Loop Self-Learning & Live A/B Eval Engine (`AO-6D`)](sprint-6.3.0.md) | Dynamic 68-agent ownership resolver, post-task & Sandbox-Undo reflection → Skill Studio `pendingRefinement` proposals, real `eval-runner.ts` A/B benchmarking, outcome telemetry scorecards | `npm run verify-self-learning` |
| [6.4.0 — Goal Blackboard, File Leases, Typed Handoffs & Smart Routing (`AO-6E`)](sprint-6.4.0.md) | Shared `GoalBlackboard`, `FileScopeLeaseManager`, typed `HandoffContract` + Maker-Checker critique, telemetry/quota-aware `SmartDispatcher` + MCP tools | `npm run verify-coordination` · `npm run verify-lobby` |
| [6.5.0 — Phase 6 E2E Integration, Desktop Polish, Docs & Website Sync (`AO-6F`)](sprint-6.5.0.md) | Full flywheel E2E harness, Desktop/Panel Memory + Scorecards + Blackboard UX polish, `release-desktop.yml` `linuxdeploy*` filter fix, docs & website sync, `release-evidence.md` | `npm run verify-phase6-e2e` · `npm run verify-all` |
