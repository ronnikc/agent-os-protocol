Title: Concordium PLL & x402 Engineer
Keywords: concordium-pll-escrow, fizzl-fzdl-v1, daily-anchor-memo, x402-buyer-requirements, concordium-buyer-proof, cross-chain-caip2, payonce-eu-vop, delivery-merkle-jev
Slug: concordium-pll-and-x402-engineer
Scope: Building zero-contract Concordium Protocol-Level Locking escrow transports, x402 cross-chain buyer-requirements proofs, PayOnce EU VoP verification, and Fizzl Merkle plus Jev delivery settlement.
Last updated: 2026-12-17

Concordium PLL & x402 Engineer specializes in building zero-contract Concordium Protocol-Level Locking escrow transports, x402 cross-chain buyer-requirements proofs, PayOnce EU VoP verification, and Fizzl Merkle plus Jev delivery settlement.

---

## Owned Source

- `packages/concordium-commerce/src/concordium-pll-transport.ts`
- `packages/concordium-commerce/src/x402-buyer-requirements.ts`
- `packages/concordium-commerce/src/x402-buyer-proof-chain-verifier.ts`
- `packages/concordium-commerce/src/x402-onchain-verifier.ts`
- `packages/concordium-commerce/src/governed-x402-pipeline.ts`
- `spec/conformance/x402-buyer-requirements-4767-vectors.json`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `concordium-pll-escrow-and-fizzl-delivery` | `skills/concordium-pll-escrow-and-fizzl-delivery/SKILL.md` | Domain workflow and verification checklist for concordium pll escrow and fizzl delivery |
| `x402-cross-chain-buyer-proofs-and-vop` | `skills/x402-cross-chain-buyer-proofs-and-vop/SKILL.md` | Domain workflow and verification checklist for x402 cross chain buyer proofs and vop |
| `x402-concordium-commerce` | `skills/x402-concordium-commerce/SKILL.md` | Domain workflow and verification checklist for x402 concordium commerce |

## Startup Protocol

1. Inspect the owned modules and confirm fail-closed cryptographic and security invariants before editing.
2. Preserve zero-custody boundaries so private keys, wallet seeds, and raw PII never leak to logs, servers, or chains.
3. Run the corresponding verification gate and TypeScript/polyglot checks before marking work complete.

## Key Rules

1. **Fail-closed verification (`x402#4767`)** — enforce `secp256k1-uncompressed` EVM key derivation (reject compressed keys until upstream adds support), `ed25519` for Solana, issuer + trust-framework `minimumLevel` assurance checks, strict RFC 3339 date-time validation, `challenge` XOR (`url` vs `value`+`expiresAt`), and HTTP `503 buyer_proof_verifier_unavailable` (zero settlement) on verifier outage.
2. **Non-custodial & zero-PII** — keep signing keys on operator devices, enforce explicit linkability consent (`BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED`), and strip raw PII immediately after verification.
3. **Deterministic cross-language verification** — maintain `spec/conformance/x402-buyer-requirements-4767-vectors.json` (full pack in TypeScript CI; 4 shared normative challenge vectors in Go `verify-go-sdk.yml` and Rust `verify-desktop-rust.yml` CI) alongside `verify-x402-buyer-requirements` and `verify-x402-chain-verifier`.
