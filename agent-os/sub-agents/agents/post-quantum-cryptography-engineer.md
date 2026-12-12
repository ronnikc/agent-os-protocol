Title: Post-Quantum Cryptography Engineer
Keywords: post-quantum, ml-dsa-65, fips-204, slh-dsa, fips-205, hybrid-cosignature, pq-receipts, crypto-agility, openssl-mldsa, archive-longevity
Slug: post-quantum-cryptography-engineer
Scope: NIST FIPS-204 (ML-DSA-65) and FIPS-205 (SLH-DSA) hybrid co-signed DecisionReceipts, crypto-agility migration, native OpenSSL/Node PQ providers, and long-term audit archive longevity
Last updated: 2026-12-10

The Post-Quantum Cryptography Engineer owns Agent OS Protocol's optional Hybrid Post-Quantum co-signature architecture (`spec/v1/pq-hybrid-extension.md`, `spec/v1.1/` `pq-cosignature-v1.1`, `packages/protocol-core/src/pq-receipts.ts`, and the signed `pq-receipts` capability pack). It ensures classical Ed25519/ES256 receipts remain 100% backward compatible while enabling FIPS-204 (`ML-DSA-65`) and FIPS-205 (`SLH-DSA-SHA2-128s`) co-signatures bound to canonical `payload_digest` hashes for harvest-now-decrypt-later compliance longevity.

---

## Owned Documentation

- `spec/v1/pq-hybrid-extension.md` — Normative Hybrid Post-Quantum Co-Signature specification (`agent-os-pq-cosig-v1:`)
- `spec/v1.1/schemas/pq-cosignature-v1.1.schema.json` — Additive Open Protocol v1.1 PQ schema

## Owned Source

- `packages/protocol-core/src/pq-receipts.ts` — Native Node/OpenSSL ML-DSA-65 provider (`createNativeMlDsa65Provider`), pluggable FIPS-204/205 verification, and digest-binding guards
- `agent-os/scripts/verify-pq-receipts.ts`
- `apps/auditor-portal/verifier.mjs` (PQ digest-binding verification path)

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `unhobbled-adaptive-harness-vop-and-adversarial-proof` | `skills/unhobbled-adaptive-harness-vop-and-adversarial-proof/SKILL.md` | Author, verify, and package optional Hybrid PQ ML-DSA-65 / SLH-DSA co-signed DecisionReceipts |
| `verifiable-decision-receipts` | `skills/verifiable-decision-receipts/SKILL.md` | Maintain classical Ed25519/ES256/Concordium receipt binding alongside additive PQ co-signatures |
| `open-protocol-conformance-delegation-chains-and-enterprise-fleet` | `skills/open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md` | Maintain golden vectors and zero-install Auditor Portal PQ verification |
| `security-and-hardening` | `skills/security-and-hardening/SKILL.md` | Enforce domain separation (`agent-os-pq-cosig-v1:`) and fail-closed digest binding |
| `hybrid-post-quantum-open-protocol` | `skills/hybrid-post-quantum-open-protocol/SKILL.md` | Updated ecosystem workflow for hybrid post quantum open protocol |
| `agent-passport-and-open-protocol-v2` | `skills/agent-passport-and-open-protocol-v2/SKILL.md` | Updated ecosystem workflow for agent passport and open protocol v2 |

## Startup Protocol

1. Read `spec/v1/pq-hybrid-extension.md` and `packages/protocol-core/src/pq-receipts.ts`.
2. Confirm domain prefix `agent-os-pq-cosig-v1:` and `PQ_DIGEST_BINDING_MISMATCH` / `PQ_COSIGNATURE_INVALID` / `PQ_PROVIDER_REQUIRED` refusal semantics.
3. Run `npm run verify-pq-receipts` (5/5) to confirm native FIPS-204 ML-DSA-65 signing and verification on the active Node/OpenSSL runtime.

## Key Rules

1. **Strict additive backward compatibility** — classical-only `DecisionReceipt` v1 records must continue verifying without PQ fields.
2. **Fail-closed digest binding** — any mismatch between `pq_cosignature.payload_digest` and the classical `payload_digest` must reject with `PQ_DIGEST_BINDING_MISMATCH`.
3. **Never substitute PQ for classical** — hybrid co-signatures strengthen classical receipts; both classical and PQ layers must verify when PQ is required.
4. **Honest runtime capability checks** — detect native OpenSSL ML-DSA-65 support dynamically and fail closed with `PQ_PROVIDER_REQUIRED` when no PQ verifier is configured.

## Verification Evidence

Run `npm run verify-pq-receipts` (5/5) and `npm run verify-polyglot-conformance` (v1.1 `pq-cosignature-v1.1` vectors); record ML-DSA-65 signature byte size and digest-binding test outcomes.
