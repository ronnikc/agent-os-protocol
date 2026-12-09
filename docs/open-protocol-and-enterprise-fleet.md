<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Open Protocol v1.0, Hierarchical Delegation Chains & Enterprise Fleet Guide

Agent OS Protocol `v3.0.0` (Phase 20) establishes an open, independently verifiable governance standard alongside turnkey enterprise fleet operations, zero-install browser auditing, air-gapped bundling, and four-language governance bridges (TypeScript, Python, Go, and Rust).

---

## 1. Open Protocol v1.0 Specification & Independent Conformance Suite

All normative wire specifications and Draft 2020-12 JSON Schemas live under [`spec/v1/`](../spec/v1/):

- [`canonical-json-and-digests.md`](../spec/v1/canonical-json-and-digests.md) — recursive sorted-key JSON serialization (`SetEscapeHTML(false)`), `agent-os-decision-terms-v1:`, `agent-os-decision-receipt-v1:`, and `agent-os-compliance-pack-v1:`.
- [`decision-receipt-v1.md`](../spec/v1/decision-receipt-v1.md) — non-custodial Ed25519 / ES256 / Concordium-account `DecisionReceipt` v1 wire contract and refusal reason codes.
- [`audit-and-compliance-v1.md`](../spec/v1/audit-and-compliance-v1.md) — SHA-256 hash-chained `.agent-os-audit.json` bundles and EU AI Act / ISO 27001 / SOC 2 technical compliance evidence packs.
- [`verifier-and-marketplace-v1.md`](../spec/v1/verifier-and-marketplace-v1.md) — `TaskVerifierContract` v1, signed `agent-os-package/v1`, and `FederatedAgentCard` v1.
- 6 Draft 2020-12 JSON Schemas under `spec/v1/schemas/*.schema.json` + 18 golden positive/negative test vectors under `spec/v1/vectors/conformance-vectors-v1.json`.

Run the standalone conformance suite against any implementation:

```bash
npm run verify-protocol-conformance
# or directly via compiled CLI:
node packages/conformance/dist/cli.js --spec-dir spec/v1 --json
```

---

## 2. Hierarchical Sub-Agent Delegation Chains & Least-Privilege Attenuation

Implemented in `packages/protocol-core/src/delegation-chains.ts` and wired into Stage 1 of `ExecutionGovernancePipeline`:

- **Root Human Delegation (`issueRootHumanDelegation`):** A human operator mints a signed root delegation naming `rootHumanDid`, `delegateDid`, `maxDelegationDepth` (default `2`), allowed actions, allowed origins, `maxSpendUsd`, and `expiresAt`.
- **Strict Subset Attenuation (`issueChildDelegation`):** Parent agents can delegate strictly narrower subsets to sub-agents (`childActions ⊆ parentActions`, `childOrigins ⊆ parentOrigins`, `childCap <= remainingParentCap`, `childExpiry <= parentExpiry`). Any attempt to widen privileges fails closed with `DELEGATION_ATTENUATION_VIOLATION`; exceeding `maxDelegationDepth` fails closed with `DELEGATION_DEPTH_EXCEEDED`.
- **Instant Cascading Revocation (`revokeDelegationNode`):** Revoking either the root human DID or any intermediate link in `DelegationRevocationRegistry` immediately invalidates every descendant agent (`DELEGATION_CHAIN_REVOKED`). Every trace, refusal, and exported `.agent-os-audit.json` entry stamps `rootHumanDid` and `delegationChainDigest`.

Verify offline: `npm run verify-delegation-chains`.

---

## 3. Enterprise Fleet Control Plane & Hardened Self-Hosted Docker / Helm Kit

- **Rootless Containers & Compose (`deploy/enterprise/`):** Multi-stage rootless (`USER 10001:10001`, `HEALTHCHECK`, zero embedded secrets) `Dockerfile.lobby` and `Dockerfile.website`, plus `docker-compose.enterprise.yml` (`read_only: true`, `cap_drop: ALL`, `no-new-privileges:true`) pairing Lobby + PostgreSQL 16 + Redis 7 + OpenTelemetry Collector (`otel-collector-config.yaml`).
- **Production Kubernetes Helm Chart (`deploy/helm/agent-os-lobby/`):** Enforces `pod-security.kubernetes.io/enforce: restricted`, `runAsNonRoot: true`, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`, HorizontalPodAutoscaler, PodDisruptionBudget, NetworkPolicy, `/health`, and `/metrics`.
- **Signed Org Fleet Policies & Emergency Halt (`packages/lobby-server/src/org-policy-distributor.ts`):** Mounted at `PUT/GET /api/v1/fleet/policy`, distributing Ed25519-signed `OrgFleetPolicyEnvelope` baselines (allowed providers, minimum sandbox tier, `maxDelegationDepth`, and `FLEET_EMERGENCY_HALT`). Workstations reject untrusted issuers (`403 UNTRUSTED_POLICY_ISSUER`) and version downgrades (`409 POLICY_ROLLBACK_REJECTED`), while preserving the non-custodial signing invariant (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`).

Verify offline: `npm run verify-enterprise-fleet`.

---

## 4. Zero-Install Browser Auditor Portal & Air-Gapped Enterprise Bundle

- **Browser Auditor Portal (`apps/auditor-portal/`):** Pure static HTML/CSS/ESM (`connect-src 'none'` CSP, zero external CDNs, zero `node:*` imports) using W3C WebCrypto (`crypto.subtle`) to verify Ed25519/ES256 `DecisionReceipt`s, SHA-256 hash-chained `.agent-os-audit.json` bundles, EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs, and CycloneDX 1.5 SBOMs completely offline — with a printable Executive Audit Report (`window.print()`). Open `apps/auditor-portal/index.html` directly via `file://` or host statically.
- **Air-Gapped Bundle CLI (`agent-os/scripts/airgap-cli.ts`):**

```bash
node bin/agent-os.mjs airgap bundle --out ./offline-bundle
node bin/agent-os.mjs airgap verify ./offline-bundle
```

Bundles local-LLM presets, all 6 Open Protocol v1.0 schemas, optional signed packs/SBOMs, and a SHA-256 integrity manifest while hard-blocking `.env`, vaults, private keys, and inline tokens (`SECRET_MATERIAL_FORBIDDEN`).

Verify offline: `npm run verify-auditor-portal-airgap`.

---

## 5. Polyglot Governance Bridges (TypeScript, Python, Go, Rust)

All four SDKs produce byte-identical Open Protocol v1.0 canonical JSON and SHA-256 digests verified against `spec/v1/vectors/conformance-vectors-v1.json`:

| Language | Location / Package | Runtime Dependencies | CI Verification |
| :--- | :--- | :--- | :--- |
| **TypeScript / JS** | `@agent-os-protocol/governance-bridge` (npm) | Node.js 20+ stdlib + `@agent-os-protocol/protocol-core` | `verify-governance-bridge` |
| **Python 3.10+** | `agent-os-bridge` (PyPI, `sdks/python/agent_os_bridge/`) | Zero third-party deps (Python stdlib) | `verify-polyglot-conformance` |
| **Go 1.22+** | `sdks/go/agentosbridge` | Zero third-party deps (Go stdlib) | `.github/workflows/verify-go-sdk.yml` (Ubuntu + Windows) |
| **Rust 2021** | `sdks/rust/agent-os-bridge` | `serde`, `serde_json`, `sha2`, `hex` | `.github/workflows/verify-desktop-rust.yml` (Ubuntu + Windows) |

---

## Strategic Boundaries Preserved
- **Zero custom Rust/WASM smart contracts:** Concordium escrow remains **PLL-ready** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'` + `PllEscrowTransport`) waiting for Concordium's native Protocol-Level Locking upgrade.
- **Concordium Website ID:** Remains cleanly parked awaiting Concordium's official specification.
