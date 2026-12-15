Title: Solana fizzl-limits Policy v1/v2, Merkle Proofs & Squads v4 Audit
Keywords: fizzl-limits-solana, solana-policy-v1-v2, merkle-seller-proof, squads-v4-multisig, programdata-upgrade-authority, spl-token-2022-mint-gate, solana-pda-policy-binding, onchain-spend-ground-truth, payment-path-cbom, token-acl-upgrade-key
Agents: solana-onchain-policy-and-multisig-auditor, concordium-pll-and-x402-engineer, security, commerce-payments
When to use: Read Solana fizzl-limits v1/v2 spending policies on-chain, verify PDA binding, Merkle seller proofs, mint owners, and Squads v4 upgrade posture directly from RPC.
Version: 1.0.0
Last updated: 2026-12-15

# Solana fizzl-limits Policy v1/v2, Merkle Proofs & Squads v4 Audit

## Overview

Treat Solana on-chain state as ground truth for autonomous agent budgets using `packages/concordium-commerce/src/fizzl-limits-solana.ts`. Decode frozen `fizzl-limits` v1 (291-byte) and v2 (198-byte Merkle-root) accounts, bind policies via canonical `["policy", asset]` PDAs, validate SPL Token / Token-2022 mint owners, and audit `ProgramData` + `Squads v4` multisig upgrade posture straight from Solana RPC.

## Workflow

1. **Enforce Fail-Closed Account & Version Checks:** Reject closed/missing accounts, wrong owning program IDs, or unrecognized `(version, byteLength)` pairs (`v1`: version `1`, `291` bytes, 1–4 inline seller ATAs; `v2`: version `2`, `198` bytes, 32-byte `sellers_root` at offset `162` + display `u32 LE` seller count at `194`).
2. **Bind Policy to Agent & Validate Mint:** Derive the canonical `["policy", asset]` PDA and verify both address match and mandatory `agentKey` equality so an agent cannot point at a looser policy. Confirm the mint account is owned by `SPL Token` or `Token-2022` before reading decimals at offset `44`.
3. **Evaluate UTC Daily Caps & v2 Merkle Proofs:** Reset `spent` (`u64 @154`) to `0n` unless UTC `day` (`i64 @146`) equals `floor(unix / 86400)`. For v2 policies, verify `leaf = sha256(0x00 || sellerAta32)` and sorted-pair `node = sha256(0x01 || lower || higher)` for proofs up to `n <= 16` steps (up to 65,536 sellers).
4. **Audit Payment-Path Upgrade Posture Directly from RPC:** Read `BPF Upgradeable Loader` `ProgramData` to resolve the upgrade authority, decode `Squads v4` vault & `Multisig` accounts (discriminator, owners, threshold, time-lock seconds, config authority), and surface `Token-2022` / `Token ACL` upgrade keys as part of the settlement-path CBOM.

## Quality Gate

- `npm run verify-fizzl-limits-solana` passes cleanly
- Locked devnet v1 snapshot (`CZrdQQae...`, 291 bytes, sha256 `c619a0f9209b7ef3d1696cffafc81f8b81b7fdd6297520493c5040aca98b5e5c`) matches byte-for-byte
- v2 Merkle tests verify 200-seller inclusion proof acceptance and stranger / over-limit / missing-proof refusal
- Canonical PDA mismatch and invalid mint-owner accounts fail closed

## Chain Metadata

```yaml
slug: solana-fizzl-limits-merkle-and-squads-v4
stage: S3
suggested_next:
  - cbom-discovery-and-quantum-risk-inventory
  - concordium-pll-escrow-and-fizzl-delivery
```
