<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Policy Kernel — Completed Mechanized Formal Verification Specification (`v1.1.0`, Phase 53 `P16`)

**Status:** Completed Bounded Formal Models + Multi-Store / Multi-Language Trace Replay (`v7.6.0`, Phase 53 Sprint `53.0.3`; backward-compatible with `v1.0.0` Phase 50)  
**Model Checker Implementation:** [`packages/protocol-core/src/formal-policy-checker.ts`](../../packages/protocol-core/src/formal-policy-checker.ts)  
**Published Canonical Witness & Adversarial Trace Bundle:** [`spec/formal/policy-kernel-v1.1-traces.json`](policy-kernel-v1.1-traces.json)

> **Honesty Disclosure:** Bounded state-space model checking proves invariants **strictly within the published bounds and assumptions below**. Model proofs **never substitute for runtime checks, cryptographic verification, or multi-worker database transaction tests** (`modelProofDoesNotReplaceRuntimeChecks: true`).

---

## 1. Verified Policy-Kernel State Machines

| Model File | Model Versions | Checked Invariants | Exact Bounds | Multi-Store / Multi-Language Replay Targets |
|---|---|---|---|---|
| [`single-use-receipt-model.json`](single-use-receipt-model.json) | `1.0.0`, `1.1.0` | `INV-RECEIPT-SINGLE-USE`, `INV-EXPIRED-OR-REVOKED-NEVER-ACCEPTED` | Depth `<= 6`, canonical receipt across `{issued, consumed, expired, revoked}` | TypeScript `verifyProjectScopedDecisionReceipt`, SQLite WAL `SqliteGovernancePlane`, PostgreSQL 16+ `PostgresGovernancePlane`, separate SDK receipt tests |
| [`authority-intersection-model.json`](authority-intersection-model.json) | `1.0.0`, `1.1.0` | `INV-MONOTONIC-CAP`, `INV-MONOTONIC-SPEND`, `INV-STICKY-LOCAL-ONLY` | Exhaustive product of 3 tiers × 4 capability ranks × 3 spend tiers × 2 local-only flags (`13,824` states) | TypeScript `resolveMonotonicPolicyHierarchy()` (`policy-hierarchy.ts`) + `policy-kernel-v1.1-traces.json` cross-language authority traces |
| [`budget-reservation-model.json`](budget-reservation-model.json) | `1.0.0`, `1.1.0` | `INV-NO-OVER-RESERVATION`, `INV-MUTUAL-EXCLUSION-LAST-DOLLAR`, `INV-NO-DOUBLE-SETTLE`, `INV-UNKNOWN-OUTCOME-BLOCKS-RETRY` | 2 concurrent workers (`w1`, `w2`), `capUnits = 4`, `unitReservation = 3`, depth `<= 8` | TypeScript `UnifiedFinOpsCostLedger`, SQLite WAL `SqliteGovernancePlane`, live PostgreSQL 16+ `PostgresGovernancePlane` (`pg_advisory_xact_lock` + `FOR UPDATE`), Python/Go/Rust `GovernBudgetLedger` |

The v1.1 descriptors live in [v1.1](v1.1/). The runner loads their declared versions, checks their assumptions against the implemented models and rejects any unsupported bounds or invariants. The original v1.0 descriptors remain available to older runners.

The [trace file](policy-kernel-v1.1-traces.json) drives all three budget scenarios in SQLite, PostgreSQL, Go and Rust, including concurrent workers for BT-01. The Python bridge checks BT-01. The TypeScript policy resolver replays AT-01 through AT-03. SQLite and PostgreSQL enforce the RT-01 consumption race. The SDK ledgers are process-local. Only the database tests exercise transactional persistence.

## 2. Explicit Assumptions

1. **Cryptographic Primitives:** Ed25519 signature unforgeability and SHA-256 collision resistance are assumptions. The cross-language suites test implementation interoperability.
2. **Atomic Reservation Serialization:** Model 3 assumes the underlying store serializes concurrent reservation transitions atomically: SQLite `BEGIN IMMEDIATE` on single-node deployments and PostgreSQL 16+ `pg_advisory_xact_lock` + `SELECT ... FOR UPDATE` verified with live two-worker concurrency tests in `.github/workflows/verify.yml` (`postgres-governance`).
3. **Bounded State Space:** Exhaustive BFS guarantees zero counterexamples within the published depth and parameter bounds; unbounded clock skew, network partitions, and hardware faults remain governed by runtime fail-closed guards.
