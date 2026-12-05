<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 6 — Architecture Specification

## 1. `@agent-os/memory` — Cross-Platform Living Memory Engine

### 1.1 Storage Layout
- Zero external native binaries or shell tools (`bash`, `jq`, `grep` are never required).
- Built on Node 22 built-in `node:sqlite` (`DatabaseSync` with `PRAGMA journal_mode = WAL`) inside `<workspace>/.agent-os/memory.sqlite` (or `USER_DATA_DIR/workspaces/<id>/memory.sqlite` in Desktop mode), keeping `agent-os/facts.jsonl` and `agent-os/sub-agents/*/diary.md` cleanly synchronized as human-readable export/source layers.
- Core tables:
  - `memory_entries` (`id`, `kind`: `diary | fact | episode | note`, `agent_slug`, `scope_path`, `title`, `content`, `confidence`, `pinned`, `forgotten`, `source_ref`, `created_at`, `updated_at`) + FTS5 virtual table `memory_entries_fts` (`title`, `content`, `scope_path`, `agent_slug`).
  - `temporal_facts` (`id`, `subject`, `predicate`, `object`, `valid_from`, `valid_to`, `confidence`, `source_file`, `sprint`, `extracted_at`, `contradicts_id`).
  - `failure_episodes` (`id`, `agent_slug`, `task_id`, `scope_paths_json`, `error_signature`, `root_cause`, `fix_summary`, `outcome`: `resolved | unresolved | human_undo`, `occurrences`, `created_at`, `last_seen_at`).
  - `graph_edges` (`source_file`, `target_file`, `edge_kind`: `import | reference | test_of | owned_by`, `updated_at`).

### 1.2 Native Dependency Graph
- Pure-Node static analyzer scanning `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.rs`, and `.md` relative imports/links.
- Computes 1-hop and 2-hop **blast radius** (`impactedFiles(changedFiles)`) and persists `agent-os/graph.json` + SQLite `graph_edges` in milliseconds on Windows, macOS, and Linux.

### 1.3 Task-Scoped Hybrid Recall
Given `{ agentSlug, taskQuery, touchedFiles, maxChars }`:
1. Retrieve candidate memories via FTS5 BM25 + sparse TF-IDF cosine (or optional BYOK embedding vector when configured).
2. Boost score for:
   - `pinned = 1` (+2.0)
   - Path overlap with `touchedFiles` or 1-hop graph blast radius (+1.5)
   - Matching `agent_slug` or routed peer (+0.8)
   - Temporal recency decay `1 / (1 + ageDays / 30)`
   - Active (non-expired) `temporal_facts` and matching `failure_episodes` (injected in a dedicated `## Warnings from Past Failures` block).
3. Enforce strict `maxChars` budget (default 3,200 chars for L1 spawn prompt) and exclude `forgotten = 1` entries.

### 1.4 Contradiction Detection
- Whenever a new active fact `(subject, predicate, object_new)` is inserted with `valid_to IS NULL`, query existing active facts matching `(subject, predicate)` with `object != object_new`.
- Record `contradicts_id` on the newer fact and surface both in `/api/memory/contradictions` so humans or agents can resolve (invalidate old fact with `valid_to` or mark new fact forgotten).

---

## 2. Closed-Loop Self-Learning & Live A/B Eval Engine

### 2.1 Dynamic Ownership Resolution
- Replace the hardcoded `protoOwners()` map in `process-spawn-requests.mjs` with a dynamic ownership resolver that reads every bundled agent frontmatter/definition plus monorepo workspace packages (`packages/*`, `apps/*`, `agent-os-panel/`), automatically covering all 68 specialists.

### 2.2 Outcome Telemetry (`outcome_telemetry` in SQLite)
- Every completed task, sandbox apply/undo, and loop iteration logs:
  - `agent_slug`, `runtime`, `model`, `skill_refs_json`, `task_id`, `status` (`pass | retry_pass | fail | human_undo`), `retries`, `tokens_used`, `cost_usd`, `duration_ms`, `created_at`.
- Computes rolling scorecards per skill, per agent, and per `(role, runtime, model)` tuple: `first_pass_rate`, `retry_rate`, `sandbox_undo_rate`, `avg_tokens`, `cost_per_success`.

### 2.3 Failure → Skill Proposal → Real A/B Eval → Human Promote
- When a failure episode resolves (retry succeeds or human edits/undoes), `SelfLearningEngine` drafts:
  1. A review-gated `pendingRefinement` patch on the relevant skill (via existing `SkillRecord` human-approval rails — **never auto-mutating active skills**).
  2. A deterministic regression `EvalCase` (`prompt`, `expectedSubstrings`, `forbiddenSubstrings`, optional verifier command) stored in `.agent-os/eval-cases/`.
- `runAbEvalSuite` executes both `skill@vN` and `skill@vN+1` (or two runtime/model pairs) against stored regression cases, producing pass-rate, latency, token, and cost deltas inside Skill Studio and CLI (`npm run eval`).

---

## 3. Live Durable Loop Mode (`@agent-os/loop`)

### 3.1 `LoopRunStore` (SQLite WAL Persistence)
- Persists `loop_runs` (`run_id`, `spec_json`, `status`, `iteration`, `no_progress`, `results_json`, `budget_used_json`, `pending_action`, `checkpoint_token`, `snapshot_id`, `updated_at`) and `loop_events`.
- Supports `resume(runId, { approvedAction? })` across process restarts, Desktop App sleep/wake, or async approvals from Panel / Slack / Telegram / Discord.

### 3.2 Real Sandbox Gate Evaluators & Speculative Auto-Rollback
- `createLiveSandboxLoopSeams()` binds `LoopOrchestrator` to `@agent-os/local-sandbox`:
  - Before each iteration, captures a baseline snapshot (`LocalSnapshotSandbox.createSnapshot()`).
  - Evaluates real criteria:
    - `tests` / `assertion`: runs allowlisted command inside `runSandboxedCommand()` (scrubbed env, timeout, redacted stdout).
    - `gate`: runs registered verify script or skill lint gate.
    - `review`: runs cross-model/independent reviewer check (enforcing `reviewer !== author`).
  - If `regression_blocked` fires, automatically calls `rollbackSnapshot()` so broken partial edits never pollute the workspace.

### 3.3 Parallel Wave Delegation & Adaptive Stall Recovery
- Partitions failing criteria with disjoint file/module scopes into parallel `Promise.all` waves (serialized only when scopes overlap via `FileScopeLeaseManager`).
- On `noProgress >= 1`, emits `strategy_adapted` with concrete recovery action: inject top failure episodes + graph impact, switch to fallback/higher-tier model, or dispatch a peer critique pass before exhausting `stallWindow`.

---

## 4. High-Precision Multi-Agent Coordination

### 4.1 Shared Goal Blackboard
- Per-lobby/per-goal structured state (`goal_id`, `revision`, `plan_steps`, `contracts` (API/schema agreements), `constraints`, `open_questions`, `decisions`) stored in `LobbyStore` / SQLite with optimistic concurrency (`expected_revision`) so concurrent agents never overwrite each other silently.
- Exposed over Lobby protocol, REST API, and native `LobbyMcpServer` tools (`blackboard_read`, `blackboard_update`).

### 4.2 Advisory File/Scope Leases & Merge Arbitrator
- Before editing files, agents acquire a TTL-bounded scope lease (`acquireLease(agentId, taskId, globsOrPaths, ttlMs)`).
- Conflicting lease requests return the active holder + conflict paths so the Boss/Loop serializes or partitions work instead of creating merge collisions.
- `arbitrateMerges(patchSets)` inspects changed paths across completed parallel sandboxes and flags clean auto-mergeable patches vs. semantic overlap requiring arbitrator review.

### 4.3 Typed Handoff Contracts & Maker-Checker Flows
- Structured `HandoffContract`: `{ taskId, fromAgent, toAgent, summary, filesChanged, verificationEvidence, assumptions, openRisks, requestedReview }`.
- Coordinator enforces `maker_checker`: tasks marked `requireIndependentReview: true` cannot transition to `completed` until a different agent/model submits an approving review verdict.

### 4.4 Smart Telemetry & Quota-Aware Routing
- `SmartDispatcher.selectAgent(candidates, context)` scores eligible agents by:
  - Role & owned-path match (40%)
  - Historical `first_pass_rate` from `outcome_telemetry` (30%)
  - Current active task load (15%)
  - Cost efficiency & runtime health/quota status (15%) — automatically failing over (e.g., `claude-cli` → `gemini-cli` → `codex-cli` → BYOK API) when a runtime reports rate-limit/quota exhaustion.
