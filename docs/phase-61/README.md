<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 61 (`v8.6.0`) — Full-Stack Convergence, Fleet Operations & Delivery Record v1.1

**Target Release:** `v8.6.0` (sixth of seven releases on the [`v8.1.0 → v9.0.0` Roadmap](../roadmap-v8.1-to-v9.0.md))  
**Working Version Freeze:** Root `package.json` remains pinned at **`8.5.0`** across Sprints `61.0.0`–`61.0.3` and Astra audit (`61.0.4`) until separate Owner release authorization.

---

## 1. Released Baseline vs. `main` Delta

| Reference | Commit SHA | Status / Delta |
|---|---|---|
| **Released Tag `v8.5.0`** | `e18bbf80ab8d3f8822bc3f42912d2aca7b9429c8` | Published via `Release (SDKs, desktop, images)` `53173673963` (`13/13` PASS incl. `Verify publication is complete`) |
| **Phase 61 Base `main`** | `8e0a3bf86cee31b7c409493bf6b7a4f822fe4c66` | Strictly two post-tag commits on `v8.5.0`: PR `#949` (`24944104`, Agent OS Wallet `0.9.1` website update) and PR `#950` (`8e0a3bf8`, `v8.5.0` published download manifest & `SHA256SUMS.txt` sync, `14/14` CI PASS) |

Locked `docs/phase-38/` through `docs/phase-42/` and parallel Draft PRs `#647` & `#781` remain completely untouched.

---

## 2. Capabilities, Reused Modules & Acceptance Gates

| ID | Capability | Reused / New Modules | Acceptance Verifier |
|---|---|---|---|
| **`V9-20`** | Backward-compatible **Delivery Record `v1.1`** across TS, zero-dep Python, Go, Rust & air-gapped `/verify/` (optional `actor_migrations[]`, `swarm_protocol_consensus`, `local_compositor_provenance`; all 18 `v1.0` vectors preserved untouched; never retry failed `v1.1` as `v1.0`) | `spec/v1.1/delivery-record-v1.1.md`, `spec/conformance/delivery-record-v1.1.json`, `packages/protocol-core/src/{delivery-record,delivery-record-verifier}.ts`, `sdks/python/agent_os_bridge/agent_os_bridge/delivery_record.py`, `sdks/go/agentosbridge/sdk_v2.go`, `sdks/rust/agent-os-bridge/src/sdk_v2.rs`, `apps/website/verify/verifier.js` | `agent-os/scripts/verify-phase61-delivery-v1-1.ts` |
| **`V9-21`** | Live convergence in Process Flow Canvas + multi-tenant worker-slot fairness & atomic `SQLite WAL v3/v4 → v5` / live **PostgreSQL 16** migration with rollback and `409 RECONCILIATION_REQUIRED` | `packages/lobby-server/src/{fleet-fairness-plane,postgres-governance-plane,sqlite-store}.ts`, `packages/protocol-core/src/v8-upgrade-reconciliation.ts`, `apps/workbench-ui/src/views/ProcessFlowCanvas.tsx`, `apps/lobby-web/panel/hosted-process-flow.js`, `.github/workflows/verify.yml` (`postgres-governance`) | `agent-os/scripts/verify-phase61-fairness-and-migration.ts` (+ live PG16 CI job) |
| **`V9-20`; `V9-21`** | Integrated Cross-Project Fleet Suite (concurrent Software Debate + Non-Code Peer-to-Peer + hibernating cross-node actor migration with node-local `serve-local` receiving 0 migration creds + mid-flight policy change isolation + `0`-leak recycled-slot canary + 4-language + `/verify/` `v1.1` + real Chrome CDP at `1440×900` & `390×844`) | `agent-os/scripts/verify-phase61-fleet-and-cdp.ts`, `agent-os/scripts/verify-phase61.ts`, root `package.json` (`verify-all`) | `agent-os/scripts/verify-phase61.ts` |
| **`V9-24`** | Parallel signing & physical AMD Ryzen AI Max+ 392 / Radeon 8060S hardware qualification (`O1`–`O8`) | `scripts/release/`, `docs/phase-61/evidence-register.csv` | Remains honestly `Pending` (separate Owner tracks) |

---

## 3. Linear R-35 Sprint Stack

- `61.0.0` (`sprint/61.0.0-baseline-and-spec`): Baseline lock, normative `spec/v1.1/delivery-record-v1.1.md`, operator setup, traceability matrix, and 6-class evidence register.
- `61.0.1` (`sprint/61.0.1-delivery-record-v1-1-polyglot`): Pinned `v1.1` conformance corpus + version dispatch + 5-reader offline parity (TS, Python, Go, Rust, air-gapped `/verify/`).
- `61.0.2` (`sprint/61.0.2-fleet-convergence-and-fairness`): Converged Process Flow Canvas indicators + multi-tenant worker-slot fairness across native SQLite WAL (`v3 → v4 → v5`, `v4 → v5`, fresh `v5`) and live PostgreSQL 16 wired into CI `postgres-governance` with `AGENT_OS_REQUIRE_LIVE_POSTGRES=1` + fault-injected atomic rollback.
- `61.0.3` (`sprint/61.0.3-integrated-fleet-and-cdp`): Integrated Cross-Project Fleet Suite + real Chrome CDP (`1440×900` & `390×844`, `0px` overflow, `0` CSP/inline-style errors) + unified `verify-phase61` prepended to `verify-all`.
- `61.0.4` (`sprint/61.0.4-review-remediation`): Independent Astra audit, consolidated remediation PR, and separately authorized `release/v8.6.0`.

---

## 4. Permanent Safety & Astra Hardening Guardrails Applied Proactively

1. **Zero silent fallback:** Never retry a failed `v1.1` verification as `v1.0`; reject duplicate keys, unknown fields, mixed schemas, and vote-summary-only proofs fail-closed across all 5 readers.
2. **Credential & surface isolation:** Authenticated paired-node transport handles actor migration; node-local `agent-os serve-local` serves inference on its own node and receives zero migration credentials.
3. **Recheck live eligibility after async boundaries:** Slot allocation, revocation, policy epoch changes, and migrations recheck live tenant/project authorization atomically before committing.
4. **Honest migration & restore boundaries:** Pre-migration SHA-256 backups live outside checkouts (refusing symlinks/hardlinks), fault injection rolls back atomically, and restored snapshots enforce `409 RECONCILIATION_REQUIRED` with `dbRestoreDoesNotReverseExternalActions: true`.
5. **Strict CSP & zero inline styles:** All Desktop, Hosted, and `/verify/` updates preserve `script-src 'self'`, `script-src-attr 'none'`, zero inline `style=` attributes, zero external CDNs, and `0px` overflow at `1440×900` and `390×844`.
