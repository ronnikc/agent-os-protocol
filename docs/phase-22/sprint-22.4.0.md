<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 22.4.0 — Optional Hybrid Post-Quantum Receipts & Audit Archives (`AO-22E`)

## Goal
Future-proof long-term `DecisionReceipt` and `.agent-os-audit.json` compliance archives with an opt-in, backward-compatible Hybrid Post-Quantum Co-Signature extension (`ML-DSA-65` / `SLH-DSA` alongside Ed25519/ES256) without adding bloat to base installs.

## Deliverables
1. **Hybrid PQ Extension Core (`packages/protocol-core/src/pq-receipts.ts`):**
   - Define `PqCosignatureEnvelope` (`algorithm: 'ML-DSA-65' | 'SLH-DSA-SHA2-128s'`, `nistFips: 'FIPS-204' | 'FIPS-205'`, `domainPrefix: 'agent-os-pq-cosig-v1:'`, `classicalPayloadDigest`, `publicKeyBase64Url`, `signatureBase64Url`), `PqSignatureProvider` interface, `attachPqCosignature()`, and fail-closed `verifyHybridDecisionReceipt()` (`PQ_COSIGNATURE_INVALID`, `PQ_DIGEST_BINDING_MISMATCH`, `PQ_PROVIDER_REQUIRED`).
   - Support native runtime ML-DSA where available plus pluggable external verifiers cleanly.
2. **Open Protocol v1.0 PQ Extension Spec & Capability Pack (`spec/v1/pq-hybrid-extension.md`, `agent-os/scripts/capability-packs-cli.ts`, `apps/auditor-portal/`):**
   - Publish normative hybrid PQ extension spec and add `pq-receipts` as the 6th signed on-demand capability pack (`agent-os install pq-receipts`).
   - Surface Hybrid PQ co-signature status badge and digest-binding verification in `apps/auditor-portal/`.
3. **Verification (`agent-os/scripts/verify-pq-receipts.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves classical-only receipts remain 100% backward compatible, hybrid receipts require BOTH classical + PQ verification, tampered classical or PQ bytes fail closed (`PQ_COSIGNATURE_INVALID` / `PQ_DIGEST_BINDING_MISMATCH`), and `pq-receipts` capability pack installs & verifies cleanly.
