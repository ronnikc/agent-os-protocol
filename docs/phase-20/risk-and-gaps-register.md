<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 20 Risk & Gaps Register (`v3.0.0`)

| ID | Risk / Gap | Severity | Mitigation in Phase 20 |
| :--- | :--- | :---: | :--- |
| **R20-01** | **Sub-agent privilege escalation via recursive delegation chains** | Critical | `delegation-chains.ts` enforces mathematical subset attenuation on every field (`allowedTools`, `allowedOrigins`, `maxSpendAtomic`, `expiresAt`), hard-caps `maxDelegationDepth`, and checks cascading revocation on every `ExecutionGovernancePipeline` preflight. |
| **R20-02** | **Cross-language canonical JSON / UTF-8 digest drift across TS, Python, Go, and Rust** | High | Pin normative RFC 8259 sorted-key test vectors (`spec/v1/vectors/conformance-vectors-v1.json` incl. Unicode, nested arrays, numbers, booleans) and verify byte-identical SHA-256 digests in `verify-polyglot-conformance`. |
| **R20-03** | **Browser Auditor Portal leaking sensitive audit bundles over the network** | High | Ship `apps/auditor-portal/` with strict CSP (`connect-src 'none'; default-src 'self'`), zero external CDN scripts/fonts, and 100% local `crypto.subtle` verification so files never leave the auditor's browser. |
| **R20-04** | **Air-Gap bundle accidentally capturing developer `.env` files or wallet vaults** | Critical | `agent-os airgap bundle` reuses our fail-closed secret & sensitive-path scanner (`SECRET_MATERIAL_FORBIDDEN`) and only accepts explicitly allowlisted artifacts (models config, signed packs, schemas, SBOM). |
| **R20-05** | **Org Fleet Policy Distributor abused to forge employee approvals** | High | Signed `OrgFleetPolicyEnvelope` can only tighten constraints or trigger `FLEET_EMERGENCY_HALT`; `DecisionReceipt` verification still requires individual human cryptographic keys. |
| **R20-06** | **Go/Rust toolchains slowing down or breaking Node-only local `verify-all` runs** | Medium | Run Rust conformance in `verify-desktop-rust.yml` (where Cargo is already installed), run Go conformance conditionally when `go` is installed + in a lightweight CI check, while always running TS + Python + static schema checks in `verify-all`. |
| **R20-07** | **Parked external dependencies (Concordium PLL & Concordium Website ID)** | Low (Parked) | Zero custom smart contracts written (stays PLL-ready via `PllEscrowTransport`); Website ID remains parked until Concordium publishes its official spec. |
