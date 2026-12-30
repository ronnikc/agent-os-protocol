<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `56.0.0` — Phase 56 Baseline Verification, `process-flow/v1` Contract & Operator Setup

**Phase:** 56 (`v8.1.0`)  
**Delivery** through #897 and its reviewed revision. Close the baseline gate using the [operator checks](operator-setup.md) before writing product code.

---

## 1. Purpose

Anchor Phase 56 cleanly on released **`v8.0.0`** (`782de63bf596a2eb535cc01f97c3ee442e78db0e`), finalize any revisions from Astra's planning review, and lock the canonical `agent-os/process-flow/v1` JSON schema before writing projection or UI code.

---

## 2. Canonical `agent-os/process-flow/v1` Read-Model Contract

Use the [closed JSON Schema](process-flow-v1.schema.json) for the successful Desktop and Hosted GET responses and the replay fixtures. Sprint `56.0.1` must test both serializers against the same contract. Read the following semantic rules alongside the schema.

| Field | Invariant |
|---|---|
| `schemaVersion`, `streamFreshness` | `agent-os/process-flow/v1`. Validate calendar dates at runtime even if the schema checker treats `format` as annotation. Distinguish live, stale, offline and replay. All descendants of a replay are fixtures. Live data cannot contain fixture nodes. |
| `generatedAt`, `observedAt` | Use the injected evaluation clock and latest authorized observation respectively. Use UTC. Unknown observations or durations are null. Rendering, polling, heartbeat and filtering never advance observed progress. |
| `coordinators`, `nodes` | IDs are opaque, stable and unique within the authorized graph. Roots have column 0. Each unit has one visible parent in the same project. Resolve linked records before choosing a canonical parent. A dependency is not a delegation. Use explicit column 2 for nested work, retaining deeper ancestry. Never invent parentage. |
| `edges`, `childCluster` | Both ends must exist. Use the target state. Cluster IDs are the distinct authorized direct children of that parent. Omit clusters smaller than two. A cluster has no separate node or edge. Stable order uses project, ancestry, then ID. Reject cycles, duplicate IDs and unresolved accessible references without disclosing raw records. |
| `summary` | Partition the entire authorized set of roots and units by state, counting each once. The five fields must sum to the graph size. UI filters, collapsed groups and personal seen markers do not change totals. Check the exact [anchor arithmetic](README.md). |
| `requestId`, `revisionDigest`, `quickActions` | Server-derived hints only. Bind the revision to workspace/lobby, project revision, node, assignment, active request/question, current operation and output or review selection. Never include secrets or hidden identifiers in a digest input exposed through this projection. Recompute at mutation time. |
| `quotaBar`, `spend` | Each value carries its own source, observed time, age, expiry and freshness. Separate confirmed and reserved USD. Empty arrays and unavailable values are legitimate. No account-wide metrics for an unauthorized principal. |

### Compatibility with the shipped decision summary

[CanonicalDecisionSummary](../../packages/protocol-core/src/decision-summary.ts) counts **decision items and runs**. A pending approval may have no project, multiple items can concern one operation, and an active coordinator may also have blocked children. Derive both surfaces from the same authorized input. Reconcile IDs, states and totals over matching scopes and units. Keep unrelated decisions reachable in Approvals. Retain every eligible pending item, even for one node with multiple requests. Require an explicit choice in the scoped request list before acting on ambiguous matches. Do not infer authorization from menu visibility.

The v8 quota source exposes tagged `remaining`, `limit_status` and `reset_at`. Extend the provider adapter additively for genuine per-window observations. Preserve legacy clients. Map a single legacy reading to a single labelled window. Use a percentage only when supplied or derivable from a compatible known positive limit and remaining amount for the same window. Keep missing, invalid and unobservable values null and unavailable. A missing reset does not erase a valid remaining balance. A stale reset loses its countdown. Never infer a second window or treat unknown spend as zero.

### Security & Truthfulness Rules Locked in `56.0.0`
1. **Zero Secret Leakage:** Payloads MUST NEVER contain `leaseToken`, raw credentials, private file contents, or unauthorized private-thread titles/IDs.
2. **Distinguish `Mark seen` from `Approve`:** `seenByOperator` is strictly a personal read/triage marker; it never satisfies a `DecisionReceipt`, review gate, or verifier requirement.
3. **Reduced-Motion & Accessibility Parity:** Respect `prefers-reduced-motion: reduce` on all working-edge pulse cues; never rely on color alone (pair color with iconography, line dash patterns, and explicit text labels).

---

## 3. Pre-implementation review

| Agent assignment | Responsibility |
|---|---|
| Neon | Check the release pin, schema and migration assumptions against v8. |
| Accessibility Specialist (lead) | Review status labels and the equivalent keyboard journey for an operator finding a blocked task. |

### C.1 API Contract Trace

Proposed `GET /api/workbench/process-flow` and `GET /api/v1/agent-lobby/lobbies/:lobbyId/process-flow` return one schema object. The [projection sprint](sprint-56.0.1-process-flow-projection-and-acl.md) owns server wiring. No new product route ships in this sprint. Add cross-field checks beyond schema validation for references, observed states, active action eligibility, scope and summary arithmetic.

### C.2 Form Completeness Gate

N/A for the documentation change. Inventory the seen, answer and signed approval inputs before UI work.

### B5/B6/B7 Accessibility and cross-cutting acceptance

- Confirm that Flow and Board can expose the same labels and status text without motion, color or a pointer. Check that every visual exception has an accessible destination.
- Pagination unwrap (R-23), runtime error parsing and button loading states are N/A for documentation. The contract returns one complete snapshot and fails explicitly for an incomplete read.

### Out of Scope

| Item | Classification | Action |
|---|---|---|
| Routes and persistence | Scheduled | `56.0.1` |
| Rendering and execution | Scheduled | `56.0.2` and `56.0.3` |

## 4. Exit Criteria

- Astra's review of `docs/roadmap-v8.1-to-v9.0.md` and `docs/phase-56/` incorporated and merged on green CI.
- `docs/phase-56/operator-setup.md`, `traceability-matrix.csv`, and `evidence-register.csv` validated clean with zero modifications to locked `docs/phase-38/`..`docs/phase-42/` or Draft PRs `#647`/`#781`.
