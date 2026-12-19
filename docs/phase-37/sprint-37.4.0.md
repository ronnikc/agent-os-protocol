<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.4.0 — Hybrid Frontier+Local "Agent Feast" Lobbies, Agentic Watercooler, Defensive Red/Blue Swarms & Formal Rewards (`v5.4.0` / `AO-37D`)

**Status:** Implemented (PRs 1–4; awaiting Ronni's pre-release review before cutting `v5.4.0`)
**Target Release:** `v5.4.0`
**Catalog Milestone:** `139 × 139 × 30` → `141 × 141 × 31` (completed)

## Goal
Enable multi-machine lobbies where frontier and local agents collaborate under the owner's routing policy. Turn eligible reviews into training pairs only with separate permission. Add the Agentic Watercooler, scheduled defensive review and deterministic invariant checks for GRPO.

## Dependencies
- Sprints `37.2.0` (`@agent-os/forge`), `37.3.0` (`CredentialIsolatingProxy`).
- `packages/lobby-server/`, `packages/loop/`, `packages/pq-crypto/src/cbom-scanner.ts`, `packages/protocol-core/src/soc-triage-and-dac.ts`.
- No changes to draft `PR #647` (`258fd99`) or `x402#4774`.

## Affected Modules
- `packages/lobby-server/src/hybrid-feast-router.ts` *(Frontier-Teacher + Local-Student tier routing, cross-machine capability matching, policy-controlled stall escalation)*
- `packages/forge/src/teacher-student-distiller.ts` *(captures authorized frontier review/rescue diffs against local attempts as redacted DPO/SFT pairs)*
- `packages/lobby-server/src/watercooler-bus.ts` & `packages/memory/src/hybrid-recall.ts` *(ambient signed `InsightBeacon` events + budget-capped fuzzy pickup across threads/rooms)*
- `packages/loop/src/defensive-red-blue-preset.ts` *(scheduled inventory, SOC checks and authorized local regression suites)*
- `packages/loop/src/formal-invariant-verifier.ts` *(property-based testing + optional Lean 4 / Z3 runner hooks emitting deterministic `0.0–1.0` GRPO rewards)*
- `apps/workbench-ui/src/views/SwarmFeast.tsx` *(multi-machine topology, Watercooler feed, Red/Blue security posture)*
- `agent-os/sub-agents/` *(2 new specialist agents + 2 new bundled skills + `frontier-local-agent-feast-squad` preset → `141 × 141 × 31`)*
- `agent-os/scripts/verify-phase37-feast-and-swarms.ts` *(wired into `npm run verify-all`)*

## Acceptance Criteria
1. **Multi-Machine Hybrid Frontier + Local "Agent Feast" Lobby:** One Lobby seamlessly coordinates remote/cloud frontier agents alongside local laptop/workstation agents (via the Workstation Bridge with zero-secret isolation). Boss/Task DAG routes architecture, security review, and planning to frontier teachers while dispatching high-volume edits/tests to local AMD/NVIDIA/Apple agents. Check workspace, destination, permitted inputs and remaining cost budget before every frontier request, including automatic escalation after `N` local stalls. Pause or remain local if permission is absent.
2. **Teacher-student distillation.** A verified review may be used operationally. Only write DPO or SFT rows when capture is enabled, the workspace expressly permits training reuse, the provider and model terms permit the intended use, and verified source lineage is available. Recheck on training and export. Unknown or revoked permissions block reuse.
3. **The "Agentic Watercooler" (Ambient Insight Bus):** Parallel agents across worktrees and Lobby rooms emit compact, signed `InsightBeacon` events (`max 280 chars`, tagged by module/symbol/domain). Sibling agents receive only top-K relevant beacons via hybrid semantic recall within a strict `<= 400 tokens/turn` budget, honoring room ACLs (`WATERCOOLER_ACL_ISOLATED`). Check current membership before indexing, retrieval and delivery. Invalidate cached access after revocation. Treat beacons as informational only.
4. **Continuous defensive review.** The `continuous-red-blue-defense` preset runs authorized inventory, SOC policy checks and isolated regression suites. Proposed changes require human review. Apply the same data eligibility rules to any verified example.
5. **Formal & Property-Based Invariant Verifiers (GRPO Rewards):** `formal-invariant-verifier.ts` executes deterministic property-based test suites (plus optional user-installed Lean 4 / Z3 proof checks) for policy, spend-control, and protocol modules, returning a structured `0.0–1.0` reward signal consumable directly by `@agent-os/forge` GRPO jobs. Distinguish passed, failed, skipped, timed out and unknown. A required failure or absent proof blocks acceptance regardless of aggregate reward.
6. **Symmetrical Roster Expansion (`141 × 141 × 31`):** Adds `multi-model-lobby-distillation-coordinator` + `hybrid-frontier-local-feast-and-teacher-student-distillation`, `formal-verification-and-invariant-engineer` + `property-testing-formal-proofs-and-grpo-rewards`, and preset `frontier-local-agent-feast-squad` with `0` drift and `0` dangling/orphan skills.
7. **Pagination, Error Parsing & Loading States:** Watercooler feed, connected machines/agents, and Red/Blue findings endpoints return paginated `{ data, total, page, page_size }` unwrapped via `(res as any).data ?? []` per **R-23**; errors parse `err?.response?.data?.error ?? error.message` via `toast.error`; Save Routing Policy, Trigger Red/Blue Sweep, Escalate Task, and Pin Beacon buttons enforce `disabled={saving || loading}`.

### Release evidence

- Demonstrate local-only work, permitted review without training, permitted training without export and a verified eligible training pair. Confirm zero provider calls on denied escalation and zero ineligible examples in the vault.
- Remove a reviewer during an active session. Check live delivery, search, cached recall and reconnection. Verify that a missing optional solver is reported as skipped and cannot satisfy a required check.

## Reuse Check (R-43)
- **Reusing:** `HybridModelTierRouter` (`packages/providers/src/hybrid-tier-router.ts`), `SwarmSessionRuntime` (`packages/lobby-server`), `HybridRecall` (`packages/memory/src/hybrid-recall.ts`), `cbom-scanner.ts`, `soc-triage-and-dac.ts`, `LoopOrchestrator` (`packages/loop/src/orchestrator.ts`), and `@agent-os/forge` (Sprint `37.2.0`).
- **No match:** `HybridFeastRouter`, `TeacherStudentDistiller`, `WatercoolerBus`, `DefensiveRedBluePreset`, and `FormalInvariantVerifier`.

## C.1 API Contract Trace
- Mount point: `packages/lobby-server/src/server.ts` & `agent-os/scripts/agent-os-panel-server.ts` → `/api/v1/agent-lobby/lobbies/:id/watercooler`, `/api/feast/*`
- Endpoints:
  - `GET /api/v1/agent-lobby/lobbies/:id/watercooler` → `{ data: InsightBeacon[], total, page, page_size }` (R-23 unwrap)
  - `POST /api/v1/agent-lobby/lobbies/:id/watercooler` → required: `roomId`, `summary`, `tags[]`
  - `GET /api/feast/topology` → `{ machines[], frontierAgents[], localAgents[], distillationPairsCaptured }`
  - `POST /api/feast/routing-policy` → required: `localPrimaryRoles[]`, `frontierTeacherRoles[]`, `escalateAfterRetries`, `workspaceId`, `permittedDestinations[]`, `dataPolicyId` and `costPolicyId`. Resolve training and export permissions independently.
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
| `security` | Defensive inventory and SOC review, authorized regression fixtures, cross-machine data handling |
| `frontend` | `SwarmFeast.tsx` multi-machine topology, Watercooler feed, Red/Blue dashboard |
| Accessibility Specialist (Lead) | WCAG 2.1 AA audit, accessible topology table alternative, live-region pause controls |

## Out of Scope
| Item | Classification | Action |
|---|---|---|
| Autonomous cross-org agent sub-hiring, reputation escrow & dispute arbitration | Deferred improvement | Sub-sprint 37.5.0 (`AO-37E`) |
| Building a custom theorem prover from scratch | Scope boundary | Integrates with standard property-test runners and user-installed Lean 4 / Z3 CLIs |
