<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 27.3.0 (`AO-27D`) — Cryptographic `ExecutionAttestation` (Open Protocol v1.2)

## Objective
Add SLSA-style verifiable execution provenance for AI agents binding human intent, runtime/model configuration, Merkle-committed tool calls & file diffs, and independent verifier verdicts under Hybrid `Ed25519 + ML-DSA-65` / `SLH-DSA-SHA2-128s`.

## Deliverables
- `spec/v1.2/execution-attestation.md` + `spec/v1.2/schemas/execution-attestation.schema.json` (Draft 2020-12).
- `packages/protocol-core/src/execution-attestation.ts`:
  - `PQ_ATTESTATION_DOMAIN_PREFIX = 'agent-os-pq-attestation-v1:'`
  - `buildExecutionAttestationPayload`, `signExecutionAttestationEd25519`, `attachPqCosignatureToAttestation`, `verifyExecutionAttestation`, `computeExecutionMerkleRoot`
  - Zero-secret / zero-PII enforcement (`ATTESTATION_SECRET_LEAK_REJECTED`).
- Verification gate: `agent-os/scripts/verify-execution-attestation.ts` (`npm run verify-execution-attestation`).
