<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 48 Governance Invariants Seed Specification (`v1.0`, `P15` & `P16`)

**Sprint:** `48.0.1` (`v7.1.0`)  
**Downstream Consumers:** Phase 50 (`v7.3.0` initial state-machine replay), Phase 53 (`v7.6.0` two-worker PostgreSQL 16+ governance verification & completed mechanized formal models across TS/Go/Rust/Postgres).

---

## 1. Atomic Monetary Spend Ledger (`P15` / `P16` Invariant Set 1)

### States per Reservation Record (`reservation_id`)
- `none` → `reserved` → (`settled` | `released` | `expired` | `reconciliation_required`)

### Normative State Transitions & Fail-Closed Error Codes
1. **Model Pricing Gate (`403 model_unpriced`):**
   - Before reserving funds for any `metered_api` invocation, the ledger MUST resolve an authoritative non-negative price schedule for `(provider, model_id)`. Missing or unpriced models fail closed (`403 model_unpriced`) with zero reservation and zero outbound provider call.
2. **Atomic Budget Reservation (`429 budget_exceeded`):**
   - For a scope budget ceiling `C` (`C >= 0`), let `S` = sum of `settled` amounts, `R` = sum of active `reserved` + `reconciliation_required` amounts, and `q` = requested reservation (`q > 0`).
   - Transition `none -> reserved` succeeds **if and only if** `S + R + q <= C` inside a single serializable/advisory-locked transaction (`BEGIN IMMEDIATE` in SQLite; `pg_advisory_xact_lock` + `FOR UPDATE` in PostgreSQL).
   - Two concurrent workers racing for the remaining balance MUST satisfy `sum(settled) + sum(active_reserved) <= C` at every point in time; the losing worker receives `429 budget_exceeded`.
3. **Single Settlement (`settled_once`):**
   - Transition `reserved -> settled(actual)` requires `0 <= actual <= reserved_amount` (or explicit overage audit entry if provider reported higher final metering) and is **idempotent per `settlement_id`** — never double-deducting on retries.
4. **Unknown Outcome / Interrupted Commit (`reconciliation_required`):**
   - If a process crashes or loses network acknowledgement after dispatching a metered external call or external PR action, the reservation MUST NOT be silently released back to spendable headroom; it transitions to `reconciliation_required` until external state is reconciled.

### Formal Safety Property (Model Target for Phases 50–53)
- `Invariant_NoOverspend`: `∀t. confirmed_spend(t) + reserved_spend(t) <= budget_ceiling`
- `Invariant_NoDoubleSettle`: `∀r. count(settled(r)) <= 1`
- `Invariant_MonotonicTerminal`: once in `{settled, released, expired}`, a reservation never re-enters `reserved`.

---

## 2. Three-Tier Monotonic Policy Intersection (`P16` Invariant Set 2)

### Policy Lattice (`Org ∩ Workspace ∩ Thread`)
For any effective execution policy `P_eff = intersect(P_org, P_workspace, P_thread)`:
1. **`local_only` (logical OR):** `P_eff.local_only = P_org.local_only || P_workspace.local_only || P_thread.local_only`. A narrower tier can tighten `false -> true` and can NEVER relax `true -> false`.
2. **`max_spend_usd` (minimum):** `P_eff.max_spend_usd = min(P_org.max_spend_usd, P_workspace.max_spend_usd, P_thread.max_spend_usd)`.
3. **`allowed_domains` (set intersection):** When multiple tiers declare domain allowlists, `P_eff.allowed_domains = D_org ∩ D_workspace ∩ D_thread`. An empty intersection fails closed (`DOMAIN_HARD_DENIED`).
4. **`allowed_actions` / `allowed_tools` (set intersection):** A child thread, signed operation, or delegated agent grant can only attenuate capabilities (`⊂=`), never widen them.
5. **Voice Immutability (`VOICE_CANNOT_SIGN`):** No policy tier can grant signing or approval authority to a voice trigger (`403 VOICE_CANNOT_SIGN`).

### Formal Safety Property
- `Invariant_MonotonicAttenuation`: `∀ tier ∈ {org, workspace, thread}. allows(P_eff, action) => allows(P_tier, action)`

---

## 3. Single-Use `DecisionReceipt` & Revision-Pinned Authority (`P16` Invariant Set 3)

### Binding Tuple
Every `DecisionReceipt` binds cryptographically (Ed25519 / ES256 against independently pinned trusted signer keys) to:
`(lobby_id, project_id, thread_id, task_id, operation_id, assignment_revision, action, target_digest, expires_at)`

### Normative Replay & Authority Invariants
1. **Single-Use Consumption:** Each `receipt_digest` can be consumed at most once (`consumed_receipt_digests` persisted atomically in the same transaction as the state transition). Re-submitting a consumed receipt fails closed (`409 RECEIPT_REPLAY_REJECTED`).
2. **Exact Revision & Selection Pinning:** If `assignment_revision` advances, `reviewed_selection_digest !== tested_tree_sha256`, or the target base branch drifts, the receipt fails closed (`409 REVISION_MISMATCH` / `409 SELECTION_RETEST_REQUIRED`).
3. **Distinct Reviewer Separation:** For review verdicts, `reviewer_id !== assignee_id` (`403 SELF_REVIEW_FORBIDDEN`).
4. **Readiness ≠ Authority:** Passing CI/AOS verification checks (`aos_verified` / `ci_observed`) NEVER synthesizes a `DecisionReceipt` and NEVER authorizes merge, release, deployment, or fund transfer.
5. **Untrusted Signer Rejection:** A receipt signed by a key not present in the independently configured trusted key set (or present in `revoked_signer_ids`) fails closed (`403 UNTRUSTED_SIGNER`).

### Formal Model Bounds Disclosure Rule
When Phases 50–53 execute mechanized model checks against these invariants, published verification artifacts MUST state exact model bounds (e.g., max workers, max revisions, max budget quanta, model checker version) separately from runtime `[CI-FIXTURE]` and `[NATIVE-CANDIDATE]` checks.
