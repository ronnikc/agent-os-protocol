<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Policy Kernel — Initial Mechanized Formal Verification Specification (`v1.0.0`, Phase 50 `P16`)

**Status:** Initial Bounded Formal Models + Live-Store Trace Replay (`v7.3.0`, Phase 50 Sprint `50.0.3`)  
**Full Multi-Language & PostgreSQL Expansion Target:** Phase 53 (`v7.6.0`)  
**Model Checker Implementation:** [`packages/protocol-core/src/formal-policy-checker.ts`](../../packages/protocol-core/src/formal-policy-checker.ts)

> **Honesty Disclosure:** Bounded state-space model checking proves invariants **strictly within the published bounds and assumptions below**. Model proofs **never substitute for runtime checks, cryptographic verification, or multi-worker database transaction tests** (`modelProofDoesNotReplaceRuntimeChecks: true`).

---

## 1. Verified Policy-Kernel State Machines

| Model File | Model Version | Checked Invariants | Exact Bounds | Runtime Replay Target |
|---|---|---|---|---|
| [`single-use-receipt-model.json`](single-use-receipt-model.json) | `1.0.0` | `INV-RECEIPT-SINGLE-USE`, `INV-EXPIRED-OR-REVOKED-NEVER-ACCEPTED` | Depth `<= 6`, 1 canonical receipt digest across `{issued, consumed, expired, revoked}` | `signDecisionReceipt` / `verifyDecisionReceipt` + single-use digest registry |
| [`authority-intersection-model.json`](authority-intersection-model.json) | `1.0.0` | `INV-MONOTONIC-CAP`, `INV-MONOTONIC-SPEND`, `INV-STICKY-LOCAL-ONLY` | Exhaustive product of 3 tiers × 4 capability ranks × 3 spend tiers × 2 local-only flags (`13,824` states) | `resolveMonotonicPolicyHierarchy()` (`policy-hierarchy.ts`) |
| [`budget-reservation-model.json`](budget-reservation-model.json) | `1.0.0` | `INV-NO-OVER-RESERVATION`, `INV-MUTUAL-EXCLUSION-LAST-DOLLAR`, `INV-NO-DOUBLE-SETTLE`, `INV-UNKNOWN-OUTCOME-BLOCKS-RETRY` | 2 concurrent workers (`w1`, `w2`), `capUnits = 4`, `unitReservation = 3`, depth `<= 8` | `UnifiedFinOpsCostLedger` + atomic reservation/settlement guard |

## 2. Explicit Assumptions

1. **Cryptographic Primitives:** Ed25519 signature unforgeability and SHA-256 collision resistance are assumed at the model layer and tested separately in cryptographic conformance suites.
2. **Atomic Reservation Serialization:** Model 3 assumes the underlying store serializes concurrent reservation transitions atomically (SQLite `BEGIN IMMEDIATE` on single host; PostgreSQL `SELECT ... FOR UPDATE` / advisory lock verified in Phase 53 `v7.6.0`).
3. **Bounded State Space:** Exhaustive BFS guarantees zero counterexamples within the stated depth/parameter bounds; unbounded clock skew, hardware faults, and network partitions remain governed by runtime fail-closed guards.
