<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 62 (`v9.0.0`) — Flagship Major Release: The Visual, Elastic Multi-Agent Operating System

**Target Release:** `v9.0.0` (seventh and final release on the [`v8.1.0 → v9.0.0` Roadmap](../roadmap-v8.1-to-v9.0.md))  
**Working Version Freeze:** Root `package.json` remains pinned at **`8.6.0`** across Sprints `62.0.0`–`62.0.3` and independent Astra audit (`62.0.4`) until separate explicit Owner release authorization.

---

## 1. Released Baseline vs. `main` Delta

| Reference | Commit SHA | Status / Delta |
|---|---|---|
| **Released Tag `v8.6.0`** | `a611579bd77b6995afdddda8dee498998a035020` | Published via `Release (SDKs, desktop, images)` `53259406984` (`13/13` PASS incl. `Verify publication is complete`), `Deploy sites` `53259406999` PASS |
| **Phase 62 Base `main`** | `0d0185769997aeab06f0654c9ece30d8e8378c2c` | Strictly one post-tag commit on `v8.6.0`: PR `#959` (`0d018576`, `v8.6.0` published download manifest & `SHA256SUMS.txt` sync; `Deploy sites` `53267429484` PASS, `Dependency Security Audit` `53267429561` PASS, live `/download/release-manifest.json` serving `v8.6.0` and `/health` serving `0d018576`) |
| **Prior Major Baseline `v8.0.0`** | `782de63bf596a2eb535cc01f97c3ee442e78db0e` | Released `v8.0.0` anchor for matched 20-trial comparison and lossless `v8.0.0 → v9.0.0` direct/sequential upgrade reconciliation |

Locked `docs/phase-38/` through `docs/phase-42/` and parallel Draft PRs `#647` & `#781` remain completely untouched.

---

## 2. Capabilities, Reused Modules & Acceptance Gates

| ID | Capability | Reused / New Modules | Acceptance Verifier |
|---|---|---|---|
| **`V9-22`** | Clean-machine **Dual-Domain `v9.0.0` Fleet Acceptance** (Track A: Software Fleet with 2 Coordinators on Process Flow + mid-run actor hibernation/migration + Adversarial Debate + hunk trim/retest + Draft PR intent + `v1.1` 5-reader parity; Track B: Non-Code 3-offer printed shipping boxes Peer-to-Peer + Adversarial Debate with partial claim invalidation on freight change + redacted `incomplete_omissions` export + 5-reader parity) | `packages/protocol-core/src/{phase62-fleet-proof,supplier-comparison-proof,actor-hibernation,worker-slot-multiplexer,swarm-protocols,process-flow-graph,delivery-record*}.ts`, `agent-os/scripts/phase62-software-fleet-proof.ts`, `agent-os/scripts/verify-phase62-dual-domain-proof.ts` | `npm run verify-phase62-dual-domain-proof` |
| **`V9-22`** | Hash-pinned **20-Trial Matched `v8.0.0` vs `v9.0.0` Evaluation** (separating shared tasks from fleet-only metrics without summing across axes, `arithmeticCalculationOnly: true`) + **Lossless `v8.0.0` & `v8.6.0 → v9.0.0` Direct/Sequential Upgrade, Interrupted-Restore & §7.2 Periodic Recovery Reconciliation** across Desktop JSON/CAS & Hosted SQLite WAL (`v3`, `v4`, `v5` with uncheckpointed WAL writes) | `spec/conformance/v9-matched-trials-20.json`, `packages/protocol-core/src/{v9-matched-trials,v9-upgrade-reconciliation}.ts`, `packages/lobby-server/src/{sqlite-v5-migration,bucket-snapshot}.ts`, `agent-os/scripts/verify-phase62-matched-trials-and-restore.ts` | `npm run verify-phase62-matched-trials-and-restore` |
| **`V9-23`** | **Public Proof Pack v3** (independently SHA-256-pinned `v9-*` witness bundles + all 3 isolated `connect-src 'none'` offline replays: Process Flow, 100/20 Fleet Handoff, 3-Protocol Swarm Comparison) + scoped Desktop/Hosted Proof Pack v3 routes + strict-CSP `/proof-pack/#v9-proof-pack-v3` + `1440×900` & `390×844` Chrome CDP gate wired at front of `verify-all` | `packages/protocol-core/src/v9-proof-catalog.ts`, `apps/website/proof-pack/{index.html,v9-*,process-flow-replay.*,fleet-handoff-replay.*,swarm-protocol-replay.*}`, `agent-os/scripts/verify-phase62-proof-pack-v3-cdp.ts`, `agent-os/scripts/verify-phase62.ts`, `package.json` | `npm run verify-phase62` |
| **`V9-24`** | Parallel signing & physical AMD Ryzen AI Max+ 392 / Radeon 8060S hardware qualification (`O1`–`O8`) | `scripts/release/`, `docs/phase-62/evidence-register.csv` | Remains honestly `Pending` (separate Owner tracks) |

---

## 3. Linear R-35 Sprint Stack

- `62.0.0` (`sprint/62.0.0-baseline-and-spec`): Baseline lock (`v8.6.0` @ `a611579b` / `main` @ `0d018576`), Phase 62 specification, operator setup, traceability matrix, 6-class evidence register, and **frozen hash-pinned `spec/conformance/v9-matched-trials-20.json`** (frozen prior to implementation per Roadmap §5).
- `62.0.1` (`sprint/62.0.1-dual-domain-fleet-proof`): Clean-machine Track A (Software Fleet) + Track B (Non-Code Printed Shipping Boxes Peer-to-Peer + Debate Fleet) producing complete and recipient-redacted `Delivery Record v1.1` envelopes verified offline across TypeScript, zero-dep Python, Go, Rust, and air-gapped `/verify/` alongside explicit refusal/tamper gates.
- `62.0.2` (`sprint/62.0.2-matched-trials-and-v9-upgrade`): `v9-matched-trials.ts` (hash-pinned 20-trial `v8.0.0` vs `v9.0.0` evaluator with strict shared vs fleet-only separation) + `v9-upgrade-reconciliation.ts` (direct and sequential `v8.0.0`/`v8.6.0 → v9.0.0` Desktop JSON/CAS & SQLite WAL `v3`/`v4`/`v5` upgrade, fault-injected rollback, paused actor preservation, and §7.2 post-snapshot commit/lost-ack/revoked-operator/ambiguous-timeout/dual-recovery safety).
- `62.0.3` (`sprint/62.0.3-proof-pack-v3-and-cdp`): `v9-proof-catalog.ts` (independent SHA-256 pins for `v9-*` witnesses & all 3 `connect-src 'none'` offline replays), Desktop/Hosted Proof Pack v3 routes, strict-CSP `/proof-pack/#v9-proof-pack-v3` hub, and real Chrome CDP `1440×900` & `390×844` verifier wired into `verify-phase62` at the front of `verify-all`.
- `62.0.4` (`sprint/62.0.4-review-remediation`): [Independent review and fixes](sprint-62.0.4.md) for the Desktop recovery paths and both proof runs. A v9 release requires separate authorization.

---

## 4. Non-Negotiable Honesty, Authority & Safety Invariants

1. **Zero Fabrication Across Six Evidence Classes:** `[CI-FIXTURE]`, `[CANDIDATE-BROWSER]`, `[NATIVE-CANDIDATE]`, `[AUTH-PROVIDER-LIVE]`, `[DEPLOYED-PROBE]`, and `[OWNER-HARDWARE]` remain strictly separated. A replay or deterministic fixture never satisfies a live provider, physical multi-machine, or physical hardware claim.
2. **Complete Record Before Redaction & Uncollapsed 4 Verdicts:** Both Track A and Track B produce a full `Delivery Record v1.1` before deriving any operator-authorized redacted variant; redacted copies omitting required evidence explicitly report `coverage: incomplete_omissions` (`DELIVERY_EVIDENCE_WITHHELD`) even when validly signed across all 5 offline readers.
3. **Honest Matched-Trial Arithmetic & Non-Additive Axes:** Shared tasks (`v8.0.0` vs `v9.0.0`) are compared separately from fleet-only capabilities (never manufacturing `v8.0.0` timings for unsupported fleet paths, never summing across software/business or local/metered axes, counting every job once including non-accepted outcomes, and marking deterministic CI checks `arithmeticCalculationOnly: true`).
4. **Recovery & External-Action Boundary (§7.1–§7.2):** Upgrades preserve legacy `v7.0.0` (`legacy_worker_reported`), `v8.0.0` (`Delivery Record v1.0`), owner/role state, decisions, consumption records, pending jobs, balances, reservations, and paused actors; periodic restores enforce an external recovery journal, rotate epochs, keep revoked operators revoked, emit `dbRestoreDoesNotReverseExternalActions: true`, and keep unresolved items blocked (`409 RECONCILIATION_REQUIRED`) across restarts.
5. **Strict CSP, Zero Inline Styles & Preserved Platform Boundaries:** Apache-2.0, `DESIGN.md`, `script-src 'self'`, `script-src-attr 'none'`, zero inline style attributes, zero external CDNs, `connect-src 'none'` cold offline replays, 6-role RBAC, Browse-Only `$0`, `VOICE_CANNOT_SIGN`, `readiness != merge authority`, locked Phase 38–42 docs, and untouched Draft PRs `#647` & `#781`.
