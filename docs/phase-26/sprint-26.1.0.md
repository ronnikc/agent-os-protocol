<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 26.1.0 — Real NIST FIPS-204/205 Signing, Key Pinning & Extended Artifact Co-Signing (`AO-26B`)

[Phase 26 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Upgrade Agent OS Protocol's TypeScript stack from test-only PQ stubs to **real audited NIST FIPS-204 (`ML-DSA-65`) and FIPS-205 (`SLH-DSA-SHA2-128s`) cryptography**, enforce fail-closed PQ signer pinning & downgrade resistance, and extend hybrid PQ co-signing across every governance artifact.

## Deliverables

1. **Optional `@agent-os-protocol/pq-crypto` Package (`packages/pq-crypto/`):**
   - Real `createMlDsa65Provider()` (auto-selects native Node 24+ OpenSSL 3.5+ when available, falls back cleanly to audited pure-JS `@noble/post-quantum` FIPS-204 on Node 22/browsers/edge).
   - Real `createSlhDsaSha2_128sProvider()` (NIST FIPS-205 stateless hash-based signatures for archival audit bundles).
   - Key generation (`generateMlDsa65KeyPair`, `generateSlhDsaKeyPair`) and deterministic `computePqPublicKeySha256()` fingerprint helper.
2. **Hardened `packages/protocol-core/src/pq-receipts.ts`:**
   - Forward `trustedPublicKeys` and `requireTrustedSigner` inside `verifyHybridDecisionReceipt()`.
   - Add `trustedPqPublicKeys` / `trustedPqKeyHashes` pinning (`UNTRUSTED_PQ_SIGNER`) and `PQ_DOWNGRADE_REJECTED` when `requirePq: true`.
   - Deprecate `createDeterministicReferencePqProvider()` (`@deprecated`, rejected in production enforcement paths).
3. **Extended Hybrid PQ Co-Signing Across Governance Artifacts:**
   - `DelegationChain` root/hop grants (`agent-os-pq-delegation-v1:`).
   - Signed Marketplace Packs (`agent-os-pq-pack-v1:`).
   - Offline Governance Audit Bundle & Compliance Evidence Pack root seals (`agent-os-pq-audit-v1:` — supporting `SLH-DSA-SHA2-128s` for multi-decade audit longevity).
4. **Governance Bridge & Policy Simulator Enforcement:**
   - Add `requirePostQuantum?: boolean`, `trustedPqPublicKeys?: readonly string[]`, and `pqProvider?: PqSignatureProvider` to `AgentOsGovernanceBridge`.
   - Add `POLICY_CANNOT_DOWNGRADE_PQ` fail-closed regression guard to `simulatePolicyImpact()` (`packages/protocol-core/src/policy-simulator.ts`).
5. **Verification Gate (`agent-os/scripts/verify-pq-receipts.ts`, `npm run verify-pq-receipts`):**
   - Proves real FIPS-204 `ML-DSA-65` and FIPS-205 `SLH-DSA-SHA2-128s` signing + verification, fail-closed `UNTRUSTED_PQ_SIGNER`, `PQ_DOWNGRADE_REJECTED`, `PQ_DIGEST_BINDING_MISMATCH`, and `POLICY_CANNOT_DOWNGRADE_PQ`.

## Exit Criteria

- `npm run build-sdk`, `npm run verify-pq-receipts`, `npm run verify-policy-simulator`, and `npm audit --omit=dev` (0 vulnerabilities) pass on Ubuntu and Windows CI.
