# Open Protocol v1.2 — Cryptographic `ExecutionAttestation` (SLSA-Style Agent Provenance)

## Overview

`ExecutionAttestation` (`agent-os-execution-attestation/v1.2`) closes the accountability chain between **human approval** (`DecisionReceipt`) and **independent deliverable checks** (`VerificationVerdict`) by cryptographically binding **what the agent actually executed**—without leaking raw prompts, secrets, or PII.

## Domain Separation

- **Classical signing input:** `utf8("agent-os-execution-attestation-v1:" || canonical_json(payload))`
- **Payload digest:** `hex(sha256(utf8("agent-os-execution-attestation-v1:" || canonical_json(payload))))`
- **Hybrid PQ co-signature signing input:** `utf8("agent-os-pq-attestation-v1:" || payload_digest)` (`ML-DSA-65` FIPS-204 or `SLH-DSA-SHA2-128s` FIPS-205)

## Zero-Secret & Merkle Privacy Invariant

An `ExecutionAttestation` **MUST NOT** contain raw prompts, tool arguments, API keys, private keys, or raw file contents (`ATTESTATION_SECRET_LEAK_REJECTED`). Tool calls and file diffs are committed exclusively via deterministic binary SHA-256 Merkle roots (`0x00` leaf prefix, `0x01` internal node prefix).
