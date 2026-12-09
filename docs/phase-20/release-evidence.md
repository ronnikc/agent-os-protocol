<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 20 Release Evidence (`v3.0.0`)

## Delivered Sprints & Dual-OS CI Merges

| Sprint | Scope | Merged PR | Verification Gate |
| :--- | :--- | :--- | :--- |
| `20.0.0` (`AO-20A`) | Four normative Open Protocol v1.0 RFC specs (`spec/v1/*.md`), six Draft 2020-12 JSON Schemas (`spec/v1/schemas/*.schema.json`), 18 positive/negative golden vectors (`spec/v1/vectors/conformance-vectors-v1.json`), standalone `@agent-os-protocol/conformance` package & CLI (`packages/conformance/`) | PR #473 (`b149734`) | `verify-protocol-conformance` (3/3), `verify-sdk-packages` (3/3) |
| `20.1.0` (`AO-20B`) | Hierarchical Sub-Agent Delegation Chains (`packages/protocol-core/src/delegation-chains.ts`: `issueRootHumanDelegation`, `issueChildDelegation`, `verifyDelegationChain`, `DelegationRevocationRegistry`, `revokeDelegationNode`), strict subset attenuation (`DELEGATION_ATTENUATION_VIOLATION`), `maxDelegationDepth` cap (`DELEGATION_DEPTH_EXCEEDED`), instant cascading revocation (`DELEGATION_CHAIN_REVOKED`), wired into `ExecutionGovernancePipeline` Stage 1 with `rootHumanDid` + `delegationChainDigest` audit attribution | PR #474 (`bc9348a`) | `verify-delegation-chains` (4/4), `verify-mandate-gates`, `verify-execution-spine` |
| `20.2.0` (`AO-20C`) | Hardened rootless multi-stage Enterprise Dockerfiles & Compose (`deploy/enterprise/`: `USER 10001:10001`, `read_only: true`, Postgres 16 + Redis 7 + OTel Collector), production Kubernetes Helm Chart (`deploy/helm/agent-os-lobby/`: `restricted` PodSecurity, HPA, PDB, NetworkPolicy, `/health`, `/metrics`), signed `OrgPolicyDistributor` + `WorkstationFleetPolicyEnforcer` + `FLEET_EMERGENCY_HALT` + non-custodial check (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`) mounted at `/api/v1/fleet/policy` | PR #475 (`ab431ed`) | `verify-enterprise-fleet` (4/4), `verify-ha-lobby-sso` |
| `20.3.0` (`AO-20D`) | Zero-install Browser Auditor Portal (`apps/auditor-portal/`: strict `connect-src 'none'` CSP, zero external CDNs, pure W3C WebCrypto `crypto.subtle` verification of Ed25519/ES256 receipts, `.agent-os-audit.json`, Compliance Packs & CycloneDX 1.5 SBOM + printable Executive Report) and Air-Gapped Enterprise Bundle CLI (`agent-os airgap bundle\|verify`, fail-closed `SECRET_MATERIAL_FORBIDDEN`) | PR #476 (`41d65e3`) | `verify-auditor-portal-airgap` (3/3), `verify-compliance-packs` |
| `20.4.0` (`AO-20E`) | Python SDK Open Protocol v1.0 canonical digest parity (`compute_protocol_terms_digest`, `compute_receipt_payload_digest`), zero-dependency Go 1.22+ Governance Bridge (`sdks/go/agentosbridge/`), minimal Rust 2021 Governance Bridge (`sdks/rust/agent-os-bridge/`), dual-OS Go (`verify-go-sdk.yml`) & Rust (`verify-desktop-rust.yml`) CI | PR #477 (`d9d6e3a`) | `verify-polyglot-conformance` (3/3), `go-test` (Ubuntu + Windows PASS), `rust-check` (Ubuntu + Windows PASS) |
| `20.5.0` (`AO-20F`) | Integrated Phase 20 E2E Gate (`verify-phase20-e2e` 5/5 in `verify-all`), 94th bundled v1.1.0 skill (`open-protocol-conformance-delegation-chains-and-enterprise-fleet`), 7 specialist agent upgrades (`api`, `backend`, `infrastructure`, `security`, `frontend`, `test`, `boss-agent`), `docs/open-protocol-and-enterprise-fleet.md`, and 94-skill catalog + website sync | This PR | `verify-phase20-e2e` (5/5), `verify-launch` (58/58), `verify-ui` (24/24), full dual-OS `verify-all` |

## Polyglot Conformance Matrix (Open Protocol v1.0)

| Runtime / Language | Vector Suite | Ubuntu CI | Windows CI |
| :--- | :--- | :--- | :--- |
| TypeScript (`@agent-os-protocol/conformance`) | 18/18 positive & negative vectors | PASS (`verify`) | PASS (`verify`) |
| Python 3.10+ (`agent-os-bridge`) | Live byte-identical digest parity | PASS (`verify`) | PASS (`verify`) |
| Go 1.22+ (`sdks/go/agentosbridge`) | `go test -v ./...` against `conformance-vectors-v1.json` | PASS (`go-test`, 23s) | PASS (`go-test`, 33s) |
| Rust 2021 (`sdks/rust/agent-os-bridge`) | `cargo test --verbose` against `conformance-vectors-v1.json` | PASS (`rust-check`) | PASS (`rust-check`) |

## Strategic Boundaries Preserved
- **Zero custom Rust/WASM smart contracts:** Concordium escrow remains **PLL-ready** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'` + `PllEscrowTransport`) waiting for Concordium's native Protocol-Level Locking upgrade.
- **Non-Custodial Fleet Boundary:** Enterprise administrators can distribute signed `OrgFleetPolicyEnvelope` baselines and trigger `FLEET_EMERGENCY_HALT`, but cannot forge an employee's cryptographic `DecisionReceipt` (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`).
- **Zero-Upload Auditing & Air-Gap Boundary:** `apps/auditor-portal/` enforces `connect-src 'none'` with zero server uploads, and `agent-os airgap bundle` blocks `.env`, vaults, private keys, and inline secrets fail-closed (`SECRET_MATERIAL_FORBIDDEN`).
- **Concordium Website ID:** Remains parked awaiting Concordium's official specification.
