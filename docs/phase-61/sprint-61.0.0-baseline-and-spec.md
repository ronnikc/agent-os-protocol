<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 61.0.0 — Baseline Lock, Normative Delivery Record `v1.1` Spec & Evidence Registers

**Branch:** `sprint/61.0.0-baseline-and-spec` (branched off `main` @ `8e0a3bf8`)  
**Target Release:** `v8.6.0` (root `package.json` remains frozen at **`8.5.0`**)

## Scope
- Compare released tag `v8.5.0` (`e18bbf80`, `Release 53173673963` 13/13) with base `main` (`8e0a3bf8`: PR `#949` Agent OS Wallet `0.9.1` + PR `#950` published `v8.5.0` download manifest & `SHA256SUMS.txt` sync).
- Publish normative [`spec/v1.1/delivery-record-v1.1.md`](../../spec/v1.1/delivery-record-v1.1.md) specifying exact `1.1` dispatch, canonical serialization, domain separation, duplicate-key rejection, closed-object rules, numeric/size bounds, signing coverage incl. omissions, non-fallback rule (never retry failed `v1.1` as `v1.0`), and distinct-signed-votes requirement before `61.0.1` emits any `v1.1` records.
- Author Phase 61 operator setup, sprint plans (`61.0.0`–`61.0.4`), traceability matrix, and 6-class evidence register preserving locked Phase 38–42 docs and Draft PRs `#647`/`#781`.
