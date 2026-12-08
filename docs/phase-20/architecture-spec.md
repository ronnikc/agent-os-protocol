<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 20 Architecture Specification (`v3.0.0`)

## 1. Open Protocol v1.0 Specification & Independent Conformance Suite (`AO-20A`)

- **Normative Protocol Specifications (`spec/v1/`):**
  - `spec/v1/canonical-json-and-digests.md` — RFC 8259 sorted-key canonical JSON and SHA-256 domain-prefix digest rules.
  - `spec/v1/decision-receipt-v1.md` & `spec/v1/schemas/decision-receipt-v1.schema.json` (JSON Schema Draft 2020-12).
  - `spec/v1/audit-and-compliance-v1.md` & `spec/v1/schemas/{governance-audit-bundle-v1,compliance-evidence-pack-v1}.schema.json`.
  - `spec/v1/verifier-and-marketplace-v1.md` & `spec/v1/schemas/{task-verifier-contract-v1,agent-os-package-v1,federated-agent-card-v1}.schema.json`.
  - `spec/v1/vectors/conformance-vectors-v1.json` — deterministic positive & negative cryptographic test vectors (Ed25519, ES256, tamper cases, refusal codes, x402 HTTP-200 `errorReason` cases).
- **Standalone Conformance Runner (`packages/conformance/`, `@agent-os-protocol/conformance`):**
  - CLI (`npx @agent-os-protocol/conformance`) + programmatic API validating any local/remote implementation or exported artifact against `spec/v1/schemas/*` and `conformance-vectors-v1.json`, emitting a signed JSON Conformance Report.

## 2. Hierarchical Sub-Agent Delegation Chains & Least-Privilege Attenuation (`AO-20B`)

- **Delegation Chain Engine (`packages/protocol-core/src/delegation-chains.ts`):**
  - `DelegationChainLink`: `{ grantId, parentGrantId, depth, issuerId, delegateAgentId, allowedTools, allowedOrigins, maxSpendAtomic, expiresAt, rootHumanDid, signature }`.
  - **Strict Attenuation Invariants (fail-closed `DELEGATION_ATTENUATION_VIOLATION`):**
    - `child.allowedTools ⊆ parent.allowedTools`
    - `child.allowedOrigins ⊆ parent.allowedOrigins`
    - `child.maxSpendAtomic <= remainingParentSpendAtomic`
    - `child.expiresAt <= parent.expiresAt`
    - `child.depth === parent.depth + 1 <= rootPolicy.maxDelegationDepth` (default `2`, hard-capped at `5`).
  - **Cascading Revocation (`DELEGATION_CHAIN_REVOKED`):**
    - Revoking the root human mandate or any intermediate `grantId` invalidates every descendant in O(depth) on every `ExecutionGovernancePipeline` preflight check, and every child `DecisionReceipt` / audit bundle record includes the full `delegationChainDigest` + `rootHumanDid`.

## 3. Enterprise Fleet Control Plane & Self-Hosted Docker / Helm Kit (`AO-20C`)

- **Hardened Self-Hosted Enterprise Kit (`deploy/enterprise/`, `deploy/helm/agent-os-lobby/`):**
  - Multi-stage, rootless (`USER 10001`), read-only-rootfs Dockerfiles for `lobby-server` and `website`, plus `docker-compose.enterprise.yml` (Lobby + PostgreSQL + Redis + OTel Collector).
  - Production Helm Chart (`Chart.yaml`, `values.yaml`, `templates/{deployment,service,ingress,hpa,networkpolicy,pdb}.yaml`) enforcing Kubernetes `restricted` PodSecurity, zero-secret ConfigMaps, `/health` liveness/readiness probes, and `/metrics` scraping annotations.
- **Signed Org Policy Distributor (`packages/lobby-server/src/org-policy-distributor.ts`):**
  - Org security owners publish Ed25519/ES256-signed `OrgFleetPolicyEnvelope` baselines (mandatory `PolicyRuleSet`, allowed model providers, minimum OS/Browser sandbox tiers, max delegation depth, and `FLEET_EMERGENCY_HALT` kill-switch).
  - Developer workstations verify the org owner signature offline before applying policy constraints — **non-custodial invariant preserved:** org admins can tighten policies or halt fleets, never forge employee `DecisionReceipt`s.

## 4. Zero-Install Browser Auditor Portal & Air-Gapped Enterprise Bundle (`AO-20D`)

- **Client-Side Browser Auditor Portal (`apps/auditor-portal/`):**
  - Self-contained static HTML/CSS/ES-module bundle with strict CSP (`connect-src 'none'; object-src 'none'`) working over `file://` or HTTPS with **zero network calls and zero server uploads**.
  - Uses browser-native **WebCrypto (`crypto.subtle`)** to verify Ed25519 / ES256 signatures and SHA-256 hash chains on dropped `.agent-os-audit.json`, EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs, `DecisionReceipt`s, and CycloneDX 1.5 SBOMs, generating a printable HTML/PDF Executive Audit Report.
- **Air-Gapped Enterprise Mirror (`agent-os/scripts/airgap-cli.ts`, `agent-os airgap bundle|verify`):**
  - Bundles local model configs (Ollama/Unsloth/LM Studio), signed Marketplace packs, `spec/v1` JSON Schemas, and `agent-os-sbom.cdx.json` into a single SHA-256 manifest-verified archive for zero-egress environments (fail-closed if any secret or `.env` file is detected).

## 5. Cross-Language Governance Bridges (Go + Rust) & Polyglot Conformance (`AO-20E`)

- **Zero-Dependency Go Bridge (`sdks/go/agentosbridge/`):**
  - Pure Go 1.22+ stdlib (`crypto/ed25519`, `crypto/sha256`, `encoding/json`, `net/http`) implementing canonical JSON, `ComputeTermsDigest`, `VerifyDecisionReceipt`, `LocalGovernanceBridge` (zero-server), and Lobby/Panel HTTP client.
- **Minimal Rust Bridge (`sdks/rust/agent-os-bridge/`):**
  - Clean Cargo crate implementing canonical JSON, `compute_terms_digest`, `LocalGovernanceBridge`, refusal ledger, and offline audit bundle hashing, wired into `.github/workflows/verify-desktop-rust.yml`.
- **Polyglot Conformance Gate (`agent-os/scripts/verify-polyglot-conformance.ts`):**
  - Runs the exact `spec/v1/vectors/conformance-vectors-v1.json` suite across TypeScript, Python, and (when present / in dedicated CI jobs) Rust & Go to guarantee byte-identical canonical JSON and SHA-256 digest parity across all 4 languages.

## 6. Phase 20 E2E Gate, 94th Skill & `v3.0.0` Release (`AO-20F`)

- **`verify-phase20-e2e.ts`:** Offline E2E gate proving Open Protocol v1.0 Conformance Suite pass → 3-level `DelegationChain` attenuation + cascading revocation → signed Org Fleet policy baseline + `FLEET_EMERGENCY_HALT` → Browser Auditor Portal WebCrypto logic verification → Air-Gap bundle verification.
- **94th Bundled Skill & `v3.0.0` Milestone:** Adds `open-protocol-conformance-delegation-chains-and-enterprise-fleet` (v1.1.0), upgrades 7 specialist agents, publishes `docs/open-protocol-and-enterprise-fleet.md` & `docs/phase-20/release-evidence.md`, and ships **`v3.0.0`** across GitHub Releases, npmjs (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).
