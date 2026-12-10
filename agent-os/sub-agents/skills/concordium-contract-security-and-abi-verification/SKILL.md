Title: Concordium Smart Contract Security & ABI Verification
Keywords: concordium-contract-audit, ccd-sc-001, reentrancy-invoke-contract, ctx-sender-vs-invoker, nrg-dos, cis-0-supports, serial-abi-vectors, wasm-contract-security
Agents: concordium-contract-auditor, concordium-smart-contract-engineer, security, code-review
When to use: Performing security reviews of Rust `concordium-std` WASM smart contracts, detecting reentrancy/auth/overflow/NRG-DoS flaws (`CCD-SC-001`..`CCD-SC-008`), validating TypeScript-to-Rust `Serial` binary ABI parity, or gating contract deployments before Testnet/Mainnet release.
Version: 1.1.0
Last updated: 2026-12-10

# Concordium Smart Contract Security & ABI Verification

## Overview

Provides deterministic 8-rule static security auditing (`auditConcordiumContractSource`) and byte-exact `Serial` binary ABI golden-vector verification (`verifyConcordiumSerialAbi`) for Concordium Rust/WASM smart contracts, emitting canonical SHA-256 audit reports (`agent-os-concordium-contract-audit/v1`) verifiable offline and inside the Agent OS Panel.

## Workflow

1. **Run Automated 8-Class Concordium Static Audit:**
   - Execute `npx agent-os concordium contract audit <path> --json` (or `POST /api/ops/concordium-contract/audit`).
   - Verify all 8 Concordium-specific rules:
     - `CCD-SC-001` (Critical): Reentrancy / `host.state_mut()` mutated after `invoke_contract*` or `invoke_transfer`.
     - `CCD-SC-002` (High): `ctx.invoker()` used in authorization instead of `ctx.sender()`.
     - `CCD-SC-003` (High): Missing sender authorization guard on privileged mutating `#[receive(..., mutable)]`.
     - `CCD-SC-004` (High): Unchecked arithmetic (`+`/`-`/`*`) or lossy narrowing casts (`as u8|u16|u32`) on amounts/balances.
     - `CCD-SC-005` (Medium): Unbounded `StateMap`/collection `.iter()` risking Concordium NRG exhaustion DoS.
     - `CCD-SC-006` (Medium): `.unwrap()`, `.expect()`, or `panic!()` inside contract entrypoints instead of typed `Reject` errors.
     - `CCD-SC-007` (Medium): CIS-2/CIS-4 contract missing CIS-0 `supports()` entrypoint.
     - `CCD-SC-008` (Critical): Hardcoded private key or custodial secret material (`CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS`).
2. **Verify Line-Backed Citations & Cross-Entrypoint Invariants:**
   - Confirm every finding cites an exact line number and real code snippet from disk (never report unverified/hallucinated lines).
   - Inspect state transitions across multi-entrypoint call graphs (init -> transfer -> hook -> upgrade/revoke).
3. **Validate TypeScript ↔ Rust `Serial` Binary ABI Vectors:**
   - Run `npx agent-os concordium contract verify-abi --json` and verify custom contract parameter encoders against expected Rust `concordium-std::Serial` hex byte sequences (`CONCORDIUM_ABI_VECTOR_MISMATCH`).
4. **Emit Verifiable Audit Evidence:**
   - Record `auditSha256`, `vectorsSha256`, finding counts by severity, and remediation patches requiring failing-first regression tests.

## Input Schema

```yaml
targetPath: string
abiVectors: list<object>
requireZeroCritical: boolean
```

## Output Schema

```yaml
schemaVersion: agent-os-concordium-contract-audit/v1
passed: boolean
critical: integer
high: integer
medium: integer
low: integer
findings: list<object>
auditSha256: string
vectorsSha256: string
```

## Quality Gate

- All 8 planted Concordium vulnerability fixtures trigger `CCD-SC-001..008` (100% recall)
- Clean generated templates pass with `0` false positives
- All golden `Serial` ABI vectors match byte-for-byte (`CONCORDIUM_ABI_VECTOR_MISMATCH` on 1-byte tamper)
- `npm run verify-concordium-contract-toolkit` passes (4/4)

## Chain Metadata

```yaml
slug: concordium-contract-security-and-abi-verification
stage: S3
suggested_next:
  - concordium-smart-contract-development
  - security-and-hardening
  - workload-authz-grant-and-deterministic-security-audit
```

## Error Handling

- Any `CCD-SC-001` (reentrancy) or `CCD-SC-008` (custodial secret) finding blocks deployment fail-closed.
- Any 1-byte `Serial` ABI divergence fails closed with `CONCORDIUM_ABI_VECTOR_MISMATCH` before wallet signing or relay submission.
