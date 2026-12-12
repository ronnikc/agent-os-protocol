<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 29.1.0 (`AO-29B`) — Cryptographic `AgentPassport` (`agent-os-passport/v2`) & Visual Passport Card

## Objective
Ship a portable, cryptographically verifiable **`AgentPassport` (`agent-os-passport/v2`)** combining agent identity, human accountability, Hybrid Post-Quantum keys, delegation ceilings, and Merkle-verified execution track records into one universal credential.

## Deliverables
- Normative spec (`spec/v2/agent-passport.md`) & Draft 2020-12 JSON Schema (`spec/v2/schemas/agent-passport.schema.json`).
- Core TypeScript implementation in `@agent-os-protocol/protocol-core` (`packages/protocol-core/src/agent-passport.ts`):
  - `issueAgentPassport(...)` binding `agentDid` (`did:ccd:`), `rootHumanAnchor` (Concordium account or CIS-4 ZKP commitment), classical Ed25519 + NIST FIPS-204 `ML-DSA-65` public keys, `delegationCeiling`, `trackRecord` (Merkle root of verified `ExecutionAttestation`s + Fizzl/Jev delivery score), and `revocationPointer` under domain prefix `agent-os-passport-v2:`.
  - Fail-closed `verifyAgentPassport(...)` enforcing `PASSPORT_EXPIRED`, `PASSPORT_REVOKED`, `PASSPORT_UNTRUSTED_ISSUER`, `PASSPORT_SIGNATURE_INVALID`, `PQ_DOWNGRADE_REJECTED`, and `ONCHAIN_PII_REJECTED`.
- CLI commands: `agent-os passport issue|verify|inspect` (`bin/agent-os.mjs`).
- Interactive **Visual Passport Card** with QR export and live zero-CDN browser FIPS-204 verification in `/try/#passport` and `apps/auditor-portal/verifier.mjs`.
- Verification gate: `agent-os/scripts/verify-agent-passport.ts` (`npm run verify-agent-passport`).
