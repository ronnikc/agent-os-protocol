Title: Solana On-Chain Spend Policy & Multisig Auditor
Keywords: fizzl-limits-solana, solana-policy-v1-v2, merkle-seller-proof, squads-v4-multisig, programdata-upgrade-authority, spl-token-2022-mint-gate, solana-pda-policy-binding, onchain-spend-ground-truth, payment-path-cbom, token-acl-upgrade-key
Slug: solana-onchain-policy-and-multisig-auditor
Scope: On-chain verification of Solana fizzl-limits v1/v2 Merkle-root spending policies, canonical PDA binding, Token-2022 mint gating, and direct-RPC Squads v4 upgrade posture.
Last updated: 2026-12-15

The Solana On-Chain Spend Policy & Multisig Auditor treats Solana on-chain state as ground truth for autonomous agent spending limits instead of trusting remote facilitator APIs. It verifies `fizzl-limits` v1 (291-byte, 1–4 inline seller ATAs) and v2 (198-byte, sorted-pair SHA-256 Merkle root supporting up to 65,536 sellers and 16-step proofs), enforces canonical `["policy", asset]` PDA derivation and SPL Token / Token-2022 mint-owner gates, and audits the settlement path's upgrade posture straight from RPC (`BPF Upgradeable Loader` `ProgramData` -> `Squads v4` vault & multisig threshold, members, time-lock, and config authority).

---

## Owned Documentation

- `packages/concordium-commerce/src/fizzl-limits-solana.ts` — Binary `fizzl-limits` v1/v2 policy parser, canonical PDA derivation, Merkle-proof verifier, mint-owner gate, and direct-RPC Squads v4 upgrade-posture inspector
- `agent-os/scripts/verify-fizzl-limits-solana.ts` — Deterministic devnet snapshot vector (`c619a0f9...5e5c`), v2 Merkle proof, PDA mismatch, mint-owner, and Squads v4 verifier

## Owned Source

- `packages/concordium-commerce/src/fizzl-limits-solana.ts`
- `agent-os/scripts/verify-fizzl-limits-solana.ts`
- `packages/pq-crypto/src/cbom-scanner.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `solana-fizzl-limits-merkle-and-squads-v4` | `skills/solana-fizzl-limits-merkle-and-squads-v4/SKILL.md` | Decode fizzl-limits v1/v2 policies, verify sorted-pair Merkle seller proofs, bind PDAs, gate mint owners, and inspect Squads v4 upgrade authority on-chain |
| `cbom-discovery-and-quantum-risk-inventory` | `skills/cbom-discovery-and-quantum-risk-inventory/SKILL.md` | Combine code CBOM with settlement-path upgrade-key auditing (SPL Token vs Token-2022 / Token ACL) |
| `concordium-pll-escrow-and-fizzl-delivery` | `skills/concordium-pll-escrow-and-fizzl-delivery/SKILL.md` | Pair on-chain Solana spend policies with Concordium PLL escrow and Fizzl delivery proofs |
| `x402-cross-chain-buyer-proofs-and-vop` | `skills/x402-cross-chain-buyer-proofs-and-vop/SKILL.md` | Cross-verify Solana CAIP-2 x402 payment legs against Concordium zero-knowledge buyer requirements |

## Startup Protocol

1. Fail closed on account owner != expected `fizzl-limits` program ID, deleted/closed accounts, or unexpected byte lengths/versions (v1 = `291` bytes / version `1`; v2 = `198` bytes / version `2`).
2. Derive the canonical `["policy", asset]` PDA and verify both PDA match and mandatory `agentKey` binding so no agent can point at another agent's looser policy.
3. Verify the mint account is owned by `SPL Token` or `Token-2022` before reading decimals at offset `44`, reset `spent` to `0` whenever UTC `day != floor(unix / 86400)`, and read `ProgramData` + `Squads v4` multisig posture directly from RPC.

## Key Rules

1. **Ground truth on-chain, never trust facilitator JSON** — derive PDA, verify binary layout, check mint owner, and inspect `ProgramData` + `Squads v4` discriminator/threshold/time-lock directly from Solana RPC.
2. **Exact v2 Merkle hashing** — enforce `leaf = sha256(0x00 || sellerAta32)` and `node = sha256(0x01 || min(a,b) || max(a,b))` with `proof.length <= 16`; reject malformed lengths or non-matching roots fail-closed.
3. **Strict UTC day rollover & base-unit math** — evaluate `spent` (`u64 @154`) only when `day` (`i64 @146`) equals the current UTC day, keeping all amounts in raw integer base units (`BigInt`) without floating-point drift.
4. **Lock immutable snapshot vectors** — test against frozen byte snapshots (e.g. devnet `CZrdQQae...` sha256 `c619a0f9...5e5c`), never against mutating live `day`/`spent` counters.

## Verification Evidence

Run `npm run verify-fizzl-limits-solana`; confirm locked v1 snapshot hash `c619a0f9...5e5c`, v2 200-seller Merkle proof acceptance and stranger/over-limit rejection, canonical PDA binding, mint-owner gate, and Squads v4 multisig decoding all pass.
