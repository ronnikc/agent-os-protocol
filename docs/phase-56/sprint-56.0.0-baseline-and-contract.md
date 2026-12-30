<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `56.0.0` — Phase 56 Baseline Verification, `process-flow/v1` Contract & Operator Setup

**Phase:** 56 (`v8.1.0`)  
**Branch:** `sprint/56.0.0-baseline-docs`  
**Type:** Baseline Verification & Contract Lock (No product code edits in this sprint if opened standalone; already established by the Phase 56 planning PR once reviewed by Astra)

---

## 1. Purpose

Anchor Phase 56 cleanly on released **`v8.0.0`** (`d7d71ce4`), finalize any revisions from Astra's planning review, and lock the canonical `agent-os/process-flow/v1` JSON schema before writing projection or UI code.

---

## 2. Canonical `agent-os/process-flow/v1` Read-Model Contract

Every Process Flow API response (Desktop `/api/workbench/process-flow`, Hosted `/api/v1/agent-lobby/lobbies/:lobbyId/process-flow`, and offline replay fixtures) must emit one deterministic schema:

- **`schemaVersion`:** `'agent-os/process-flow/v1'`
- **`generatedAt` / `observedAt`:** Exact ISO-8601 timestamps; `streamFreshness: 'live' | 'stale' | 'offline' | 'replay'`
- **`summary`:** `{ waitingForYou: number; toReview: number; working: number; idle: number; fencedOrStale: number }` — MUST equal the exact count of visible authorized nodes in each state (and MUST match `decision-summary.ts` pending-decision counts with `0` discrepancy).
- **`coordinators[]`:** Root Project Boss / Coordinator nodes (`id`, `projectId`, `label`, `agentId`, `modelLabel`, `effortLabel`, `state`, `elapsedMs`, `workspaceTag`, `privateScope: boolean`).
- **`nodes[]`:** Child work units and nested sub-tasks (`id`, `parentId`, `coordinatorId`, `projectId`, `operationId`, `threadId`, `title`, `agentId`, `modelLabel`, `effortLabel`, `workspaceTag`, `state: 'working' | 'waiting_for_user' | 'done_to_review' | 'fenced_or_stale' | 'idle'`, `elapsedMs`, `completedAt`, `blockerKind: 'permission' | 'answer' | 'review' | 'reconciliation' | null`, `blockerLabel`, `seenByOperator: boolean`, `quickActions[]`, `childCluster?: { count: number; nodeIds: string[] }`, `provenance: 'live_observed' | 'replay_fixture'`).
- **`edges[]`:** Directed links (`id`, `fromId`, `toId`, `state`, `semanticKind: 'delegation' | 'fan_out' | 'review_gate'`).
- **`quotaBar[]`:** Multi-window provider quota & spend items projected straight from `decision-summary.ts` (`providerId`, `label`, `observedAt`, `ageMs`, `freshness: 'reported' | 'estimated' | 'stale' | 'unavailable'`, `windows: Array<{ windowLabel: string; usedPct: number | null; resetsAt: string | null; freshness: ValueFreshness }>`).

### Security & Truthfulness Rules Locked in `56.0.0`
1. **Zero Secret Leakage:** Payloads MUST NEVER contain `leaseToken`, raw credentials, private file contents, or unauthorized private-thread titles/IDs.
2. **Distinguish `Mark seen` from `Approve`:** `seenByOperator` is strictly a personal read/triage marker; it never satisfies a `DecisionReceipt`, review gate, or verifier requirement.
3. **Reduced-Motion & Accessibility Parity:** Respect `prefers-reduced-motion: reduce` on all working-edge pulse cues; never rely on color alone (pair color with iconography, line dash patterns, and explicit text labels).

---

## 3. Exit Criteria

- Astra's review of `docs/roadmap-v8.1-to-v9.0.md` and `docs/phase-56/` incorporated and merged on green CI.
- `docs/phase-56/operator-setup.md`, `traceability-matrix.csv`, and `evidence-register.csv` validated clean with zero modifications to locked `docs/phase-38/`..`docs/phase-42/` or Draft PRs `#647`/`#781`.
