<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 25 Release Evidence (`v3.5.0` Readiness)

[Phase 25 README](README.md) · [Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md)

---

## Sprint Delivery & Verification Matrix

| Sprint | Deliverable | Primary Gate | Result |
| :--- | :--- | :--- | :--- |
| **25.0.0 (`AO-25A`)** | Policy-as-Code Impact Simulator (`simulatePolicyImpact`, `routeApprovalPolicy`), CLI `agent-os policy simulate\|route`, Panel `/api/ops/policy/simulate` & Control Plane card | `npm run verify-policy-simulator` | **5/5 PASS** (dual-OS CI green, PR #529) |
| **25.1.0 (`AO-25B`)** | Dynamic Team Composer (`composeTeamPlan`, `validateComposedTeamPlan`), CLI `agent-os compose`, Panel `POST /api/ops/team/compose` & Compose Team modal | `npm run verify-team-composer` | **3/3 PASS** (`15` multi-domain goals, `p95 = 3.000 ms < 10 ms`, dual-OS CI green, PR #530) |
| **25.2.0 (`AO-25C`)** | OASIS SARIF 2.1.0 & JUnit XML across 4 audit CLIs, composite GitHub Action `actions/agent-os-gate/`, dry-run-first `agent-os connect` (5 targets) | `npm run verify-sarif-and-connect` | **4/4 PASS** (dual-OS CI green, PR #531) |
| **25.3.0 (`AO-25D`)** | Full 4-language Open Protocol `v1.1` + `DelegationChain` parity (TS, Python, Go, Rust), `publish-rust` (`crates.io`) job in `publish-sdk.yml`, Go vet + `cargo package` CI | `npm run verify-polyglot-conformance` · `go-test` · `rust-check` | **4/4 PASS + 6/6 dual-OS CI jobs green** (PR #532) |
| **25.4.0 (`AO-25E`)** | Safe dry-run-first `agent-os doctor --fix` (`DOCTOR_FIX_FORBIDDEN_TARGET`), digest-preserving `agent-os memory compact` (`COMPACT_CHAIN_BREAK_PREVENTED`), Panel `GET /api/ops/system-health` Strip | `npm run verify-self-healing-ops` | **5/5 PASS** (dual-OS CI green, PR #533) |
| **25.5.0 (`AO-25F`)** | Interactive zero-wallet `/try/` Playground v2 (3 tabs + compact 20.5 KB 100-agent index), `verify-phase25-e2e` wired into `verify-all`, docs & Chromium visual QA | `npm run verify-phase25-e2e` · `npm run verify-all` · `npm run verify-ui` | **5/5 PASS + Chromium 1440×900 & 390×844 QA** |

## 4-Language Open Protocol Conformance Matrix

| Language / SDK | Canonical JSON & `v1.0` (18 vectors) | Ed25519 Offline Verify | Open Protocol `v1.1` (6 vectors: VoP, WAG, PQ) | `DelegationChain` Attenuation & Revocation | Registry / Packaging |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **TypeScript** (`@agent-os-protocol/protocol-core`) | PASS | PASS | PASS | PASS | npm (`@agent-os-protocol/*`) |
| **Python** (`sdks/python/agent_os_bridge`) | PASS | PASS (pure stdlib) | PASS | PASS | PyPI (`agent-os-bridge`) |
| **Go** (`sdks/go/agentosbridge`) | PASS | PASS (zero-dep stdlib) | PASS | PASS | Go sub-module (`go vet` + `go test` dual-OS CI) |
| **Rust** (`agent-os-protocol-bridge` in `sdks/rust/agent-os-bridge`) | PASS | PASS (`ed25519-dalek`) | PASS | PASS | `crates.io` (`publish-rust` job + `cargo package` dual-OS CI) |

## Explicitly Parked (Unchanged Boundaries)
- **Fizzl Live `/delivery/:tx` & Concordium Daily Mainnet Anchor:** Parked for a post-Saturday phase once Fizzl publishes live mainnet/testnet delivery transactions.
- **Agent OS Core Escrow:** Remains strictly zero-contract (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`).
