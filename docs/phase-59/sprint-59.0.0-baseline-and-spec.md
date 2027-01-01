<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 59.0.0 — Baseline Lock, `swarm-protocol/v1` Schema & Evidence Register

**Branch:** `sprint/59.0.0-baseline-and-spec` (off `main` @ `b1353f23`)  
**Target Release:** `v8.4.0` (root `package.json` remains pinned at `8.3.0` during implementation and audit)

## 1. Baseline Reconciliation (`v8.3.0` Tag vs `main`)
- **Released Tag:** `v8.3.0` @ `356ae05605944923f0a19403b00803c37f7c7d08`
  - `Release (SDKs, desktop, images)`: Run `53083417868` — `13/13` PASS (`Verify publication is complete`).
  - `Deploy sites` (tag): Run `53083417772` — PASS.
- **Intended `main` Base:** `b1353f2344de9c37946c26eda051e8e4d1548de9`
  - Exact delta from `v8.3.0` tag: PR `#926` (`chore(release): sync v8.3.0 published download manifest and SHA256SUMS`, `13/13` CI PASS).
- **Preserved Boundaries:** `docs/phase-38/`–`docs/phase-42/` unmodified; Draft PRs `#647` & `#781` untouched; `V9-24` signing and `O1`–`O8` hardware tracks explicitly `Pending`.

## 2. Deliverables
- [`README.md`](README.md) — Phase 59 contract, invariants, and R-35 sprint map.
- [`operator-setup.md`](operator-setup.md) — Out-of-checkout private bus persistence, budget caps, YAML safety, and interrupted call reconciliation.
- [`swarm-protocol-v1.schema.json`](swarm-protocol-v1.schema.json) — Strict closed JSON Schema (`additionalProperties: false`) for `swarm-protocol/v1`.
- [`traceability-matrix.csv`](traceability-matrix.csv) & [`evidence-register.csv`](evidence-register.csv) — Capability mapping (`V9-16`, `V9-17`, `V9-24`) and honest 6-class evidence tracking (`E59-01` Verified; `E59-02`–`E59-06` & `V9-24` Pending).
