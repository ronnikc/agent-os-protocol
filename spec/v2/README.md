<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Open Protocol `v2.0` Specification

`Open Protocol v2.0` unifies `v1.0` (`DecisionReceipt`, `DelegationChain`, `AuditBundle`), `v1.1` (WAG & Code Audits), `v1.2` (Hybrid NIST FIPS-203/204/205 PQC & `ExecutionAttestation`), `AgentPassport` v2, Hardware WebAuthn/FIDO2 receipts (`webauthn-fido2-es256`), and `GovernanceResilienceCertificate` v2 under one normative standard.

## Backward Compatibility
- All `v2.0` verifiers retain **100% backward-compatible verification** for archived `v1.0`, `v1.1`, and `v1.2` artifacts.
- Unpinned Ed25519 verification helpers are removed in `v4.0.0` SDKs; verifiers must pin trusted signer keys or anchor against on-chain Concordium accounts.

## Schemas
- [agent-passport.schema.json](schemas/agent-passport.schema.json) (`agent-os-passport/v2`)
- [resilience-certificate.schema.json](schemas/resilience-certificate.schema.json) (`agent-os-resilience-cert/v2`)
