<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.4.0 — Hybrid Frontier+Local "Agent Feast" Lobbies, Agentic Watercooler, Defensive Red/Blue Swarms & Formal Rewards (`v5.4.0` / `AO-37D`)

**Status:** Planning Draft (awaiting Phase 37 approval)
**Target Release:** `v5.4.0`
**Catalog Milestone:** `139 × 139 × 30` → `141 × 141 × 31`

## Goal
Enable coordinated multi-machine, multi-model **"Agent Feast" lobbies** where frontier cloud agents (Claude, Codex, Gemini, Antigravity, Astra, Fable, etc.) collaborate seamlessly with local laptop/workstation execution agents — automatically distilling frontier reviews and rescues into local LLM training pairs — while adding an ambient **Agentic Watercooler** insight bus, scheduled **Defensive Red/Blue Swarms**, and **Formal/Property-Based Invariant Verifiers** emitting GRPO rewards.

## Dependencies
- Sprints `37.2.0` (`@agent-os/forge`), `37.3.0` (`CredentialIsolatingProxy`).
- `packages/lobby-server/`, `packages/loop/`, `packages/pq-crypto/src/cbom-scanner.ts`, `packages/protocol-core/src/soc-triage-and-dac.ts`.
- No changes to draft `PR #647` (`258fd99`) or `x402#4774`.

## Affected Modules
- `packages/lobby-server/src/hybrid-feast-router.ts` *(Frontier-Teacher + Local-Student tier routing, cross-machine capability matching, automatic stall escalation)*
- `packages/forge/src/teacher-student-distiller.ts` *(captures frontier review/rescue diffs against local attempts as redacted DPO/SFT pairs)*
- `packages/lobby-server/src/watercooler-bus.ts` & `packages/memory/src/hybrid-recall.ts` *(ambient signed `InsightBeacon` events + budget-capped fuzzy pickup across threads/rooms)*
- `packages/loop/src/defensive-red-blue-preset.ts` *(scheduled autonomous Red/Blue swarm combining `agent-os cbom`, `agent-os soc`, attack catalogue, and fuzzing)*
- `packages/loop/src/formal-invariant-verifier.ts` *(property-based testing + optional Lean 4 / Z3 runner hooks emitting deterministic `0.0–1.0` GRPO rewards)*
- `apps/workbench-ui/src/views/SwarmFeast.tsx` *(multi-machine topology, Watercooler feed, Red/Blue security posture)*
- `agent-os/sub-agents/` *(2 new specialist agents + 2 new bundled skills + `frontier-local-agent-feast-squad` preset → `141 × 141 × 31`)*
- `agent-os/scripts/verify-phase37-feast-and-swarms.ts` *(wired into `npm run verify-all`)*

## Acceptance Criteria
1. **Multi-Machine Hybrid Frontier + Local "Agent Feast" Lobby:** One Lobby seamlessly coordinates remote/cloud frontier agents alongside local laptop/workstation agents (via the Workstation Bridge with zero-secret isolation). Boss/Task DAG routes architecture, security review, and planning to frontier teachers while dispatching high-volume edits/tests to local AMD/NVIDIA/Apple agents; after `N` local stalls, tasks escalate cleanly to a frontier teacher.
2. **Automatic Teacher-Student Distillation into Local Forge:** When opt-in Forge capture is enabled and a frontier agent reviews, corrects, or rescues a local agent's patch (and tests pass), `teacher-student-distiller.ts` writes a redacted DPO `(local_failed_attempt, frontier_verified_fix)` pair and SFT example into the workspace's local Dataset Vault.
3. **The "Agentic Watercooler" (Ambient Insight Bus):** Parallel agents across worktrees and Lobby rooms emit compact, signed `InsightBeacon` events (`max 280 chars`, tagged by module/symbol/domain). Sibling agents receive only top-K relevant beacons via hybrid semantic recall within a strict `<= 400 tokens/turn` budget, honoring room ACLs (`WATERCOOLER_ACL_ISOLATED`).
4. **Continuous Defensive Red/Blue Swarms:** Scheduled Loop Mode preset (`continuous-red-blue-defense`) executes `agent-os cbom`, `agent-os soc` rule checks, attack-catalogue probes, and targeted fuzzing; opens human-gated fix PRs and feeds verified security remediations into the Forge dataset.
5. **Formal & Property-Based Invariant Verifiers (GRPO Rewards):** `formal-invariant-verifier.ts` executes deterministic property-based test suites (plus optional user-installed Lean 4 / Z3 proof checks) for policy, spend-control, and protocol modules, returning a structured `0.0–1.0` reward signal consumable directly by `@agent-os/forge` GRPO jobs.
6. **Symmetrical Roster Expansion (`141 × 141 × 31`):** Adds `multi-model-lobby-distillation-coordinator` + `hybrid-frontier-local-feast-and-teacher-student-distillation`, `formal-verification-and-invariant-engineer` + `property-testing-formal-proofs-and-grpo-rewards`, and preset `frontier-local-agent-feast-squad` with `0` drift and `0` dangling/orphan skills.
7. **Pagination, Error Parsing & Loading States:** Watercooler feed, connected machines/agents, and Red/Blue findings endpoints return paginated `{ data, total, page, page_size }` unwrapped via `(res as any).data ?? []` per **R-23**; errors parse `err?.response?.data?.error ?? error.message` via `toast.error`; Save Routing Policy, Trigger Red/Blue Sweep, Escalate Task, and Pin Beacon buttons enforce `disabled={saving || loading}`.

## Reuse Check (R-43)
- **Reusing:** `HybridModelTierRouter` (`packages/providers/src/hybrid-tier-router.ts`), `SwarmSessionRuntime` (`packages/lobby-server`), `HybridRecall` (`packages/memory/src/hybrid-recall.ts`), `cbom-scanner.ts`, `soc-triage-and-dac.ts`, `LoopOrchestrator` (`packages/loop/src/orchestrator.ts`), and `@agent-os/forge` (Sprint `37.2.0`).
- **No match:** `HybridFeastRouter`, `TeacherStudentDistiller`, `WatercoolerBus`, `DefensiveRedBluePreset`, and `FormalInvariantVerifier`.

## C.1 API Contract Trace
- Mount point: `packages/lobby-server/src/server.ts` & `agent-os/scripts/agent-os-panel-server.ts` → `/api/v1/agent-lobby/lobbies/:id/watercooler`, `/api/feast/*`
- Endpoints:
  - `GET /api/v1/agent-lobby/lobbies/:id/watercooler` → `{ data: InsightBeacon[], total, page, page_size }` (R-23 unwrap)
  - `POST /api/v1/agent-lobby/lobbies/:id/watercooler` → required: `roomId`, `summary`, `tags[]`
  - `GET /api/feast/topology` → `{ machines[], frontierAgents[], localAgents[], distillationPairsCaptured }`
  - `POST /api/feast/routing-policy` → required: `localPrimaryRoles[]`, `frontierTeacherRoles[]`, `escalateAfterRetries`
  - `POST /api/loop/red-blue/start` → required: `workspaceDir`, `targets[]`, `budgetCapUsd`.

## C.2 Form Completeness Gate
- Entity reference check: Frontier Teacher agents, Local Student agents, Room scope, and Red/Blue target suites use `<select>` / multi-select pickers.
- Required field check: Matches backend route validation (`escalateAfterRetries`, `budgetCapUsd`).
- Button state check: Save Routing Policy, Trigger Red/Blue Sweep, Escalate Task, and Pin Beacon buttons enforce `disabled={saving || loading}`.

## B5 Accessibility (MANDATORY)
- Multi-machine topology graph ships with an equivalent keyboard-navigable tabular view; Watercooler live stream uses non-intrusive `aria-live="polite"` with pause-stream control; WCAG 2.1 AA contrast across status badges and severity chips, and focus trap on escalation/sweep confirmation dialogs.

## Agent Assignment
| Role | Responsibility |
|---|---|
| `multi-model-lobby-distillation-coordinator` (Lead) | Hybrid Frontier+Local Feast router, teacher-student distillation policy, multi-machine coordination |
| `lobby-architect` | Watercooler Insight Bus + room ACL isolation, Workstation Bridge integration |
| `formal-verification-and-invariant-engineer` | Property-based & Lean 4 / Z3 invariant verifier + GRPO reward bridge |
| `dataset-curation-and-forge-engineer` | `teacher-student-distiller.ts` frontier-to-local DPO/SFT capture |
| `security` | Red/Blue swarm preset (`cbom` + `soc` + attack catalogue), zero-secret cross-machine audit |
| `frontend` | `SwarmFeast.tsx` multi-machine topology, Watercooler feed, Red/Blue dashboard |
| Accessibility Specialist (Lead) | WCAG 2.1 AA audit, accessible topology table alternative, live-region pause controls |

## Out of Scope
| Item | Classification | Action |
|---|---|---|
| Autonomous cross-org agent sub-hiring, reputation escrow & dispute arbitration | Deferred improvement | Sub-sprint 37.5.0 (`AO-37E`) |
| Building a custom theorem prover from scratch | Scope boundary | Integrates with standard property-test runners and user-installed Lean 4 / Z3 CLIs |
