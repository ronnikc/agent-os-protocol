<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 24.0.0 — Concordium Smart Contract Toolkit, Static Security Auditor & Cohort A (`AO-24A`)

[Phase 24 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Ship a real, zero-dependency **Concordium Smart Contract Developer Toolkit** (`init`, 8-rule static security `audit`, and byte-exact `Serial` ABI `verify-abi`) inside `@agent-os-protocol/concordium-commerce` and the `agent-os` CLI, paired with **Skills #98 & #99** and **Cohort A (+6 Concordium/Web3/Crypto specialist agents → 75 agents total)** — while keeping Agent OS Protocol's own core escrow strictly zero-contract (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`).

## Deliverables

1. **Concordium Smart Contract Toolkit (`packages/concordium-commerce/src/concordium-contract-toolkit.ts` + `index.ts` exports):**
   - `scaffoldConcordiumContract({ template, crateName, author })`: emits complete, zero-placeholder `concordium-std = "10"` project files (`Cargo.toml`, `src/lib.rs`, `abi-encoders.ts`, `README.md`) for `cis2-token`, `cis4-credential`, and `guarded-registry`.
   - `auditConcordiumContractSource(files)`: strips comments/non-secret literals and evaluates all 8 deterministic rules (`CCD-SC-001` reentrancy/state-after-`invoke_contract`, `CCD-SC-002` `ctx.invoker()` vs `ctx.sender()`, `CCD-SC-003` missing owner/admin guard on mutating `#[receive]`, `CCD-SC-004` unchecked arithmetic/lossy casts, `CCD-SC-005` unbounded `StateMap`/`Vec` NRG DoS, `CCD-SC-006` `.unwrap()`/`panic!`, `CCD-SC-007` missing CIS-0 `supports`, `CCD-SC-008` hardcoded private key `CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS`), returning canonical `auditSha256`.
   - Reusable little-endian `Serial` binary encoders + `verifyConcordiumSerialAbi(vectors)` (`CONCORDIUM_ABI_VECTOR_MISMATCH`).
2. **CLI Entrypoint (`agent-os/scripts/concordium-contract-cli.ts`, wired in `bin/agent-os.mjs`):**
   - `agent-os concordium contract init <cis2-token|cis4-credential|guarded-registry> --name <crate> [--out <dir>]`
   - `agent-os concordium contract audit <file-or-dir> [--json]`
   - `agent-os concordium contract verify-abi [--json]`
3. **2 New Concordium Smart Contract Bundled Skills (`v1.1.0`, Skills #98 & #99):**
   - `agent-os/sub-agents/skills/concordium-smart-contract-development/SKILL.md` (`domain`)
   - `agent-os/sub-agents/skills/concordium-contract-security-and-abi-verification/SKILL.md` (`quality`)
4. **Cohort A — 6 Concordium, Web3 & Cryptography Specialist Agents (`69 → 75`):**
   - `concordium-smart-contract-engineer.md` (`cms`)
   - `concordium-contract-auditor.md` (`auditing`)
   - `post-quantum-cryptography-engineer.md` (`cms`)
   - `zero-knowledge-proof-engineer.md` (`cms`)
   - `wallet-security-architect.md` (`cms`)
   - `payment-compliance-vop-specialist.md` (`cms`)
5. **Verification Gate (`agent-os/scripts/verify-concordium-contract-toolkit.ts`, `npm run verify-concordium-contract-toolkit`):**
   - Proves offline: (1) all 3 templates scaffold cleanly and pass `auditConcordiumContractSource` with `0` findings; (2) 8 planted vulnerable Rust fixtures trigger all 8 rules `CCD-SC-001..008` with 100% recall & exact line citations; (3) `verifyConcordiumSerialAbi` passes golden Rust `concordium-std::Serial` vectors and fails closed (`CONCORDIUM_ABI_VECTOR_MISMATCH`) on 1-byte tamper; (4) CLI `audit --json` emits deterministic `auditSha256`.

## Exit Criteria

- `npx tsc -b`, `npm run typecheck-scripts`, `npm run build-sdk`, `npm run verify-sdk-packages`, and `npm run verify-concordium-contract-toolkit` pass on Ubuntu and Windows CI.
- Existing `npm run verify-payee-vop-and-delivery` and `npm run verify-launch` remain green (temporary catalog sync updated for Cohort A + Skills #98–99 or synchronized cleanly).
