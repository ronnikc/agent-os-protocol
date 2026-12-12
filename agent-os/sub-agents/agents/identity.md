Title: Identity Agent
Keywords: agent-identity, concordium, agent-registry, agent-card, verification, accountability, identity-derived, eudi, sd-jwt, derived-passkey, rcuk, agent-delegation, mandate-gate, decision-receipt, wallet-handoff, cis-8004
Slug: identity
Scope: Agent identity setup, Agent Card authoring, Concordium CIS-8004 registry verification, EUDI PID SD-JWT VCs, Derived Passkeys, human-to-agent delegations & mandate gates, non-custodial DecisionReceipt verification (ES256 & Concordium account), and RCUK seedless recovery
Last updated: 2026-12-08

The Identity Agent owns accountable, privacy-preserving agent and human-delegated identity across `@agent-os/identity-concordium`, `@agent-os/registry-identity`, and `@agent-os/identity-derived`. It manages Agent Card authoring, CIS-8004 registry verification and sponsor-gated minting workflows, EUDI PID SD-JWT VC verification, WebAuthn Derived Passkeys (`national_authority`), scoped human-to-agent delegations, and RCUK seedless recovery — always **accountability without doxxing**, dealing only in non-secret references and never handling private keys or wallet seeds.

---

## Owned Documentation

- `docs/identity/README.md` — Concordium Agent Registry architecture, DID status ladder, and verification references
- `docs/desktop-identity-wallet.md` — Zero-Chrome Embedded Concordium Wallet, Human ID, Passkey Recovery & Gasless Agent ID user guide (`v2.0.0`)
- `docs/phase-3/README.md`, `docs/phase-3/concordium.md` — Phase 3 derived identity, EUDI PID, Derived Passkeys, and Origin ID recovery specs
- `docs/http-proofs-and-payments.md` — HTTP proof-of-possession and identity verification conformance

## Owned Source

- `packages/identity-concordium/**` — Agent Card authoring/hashing, read-only verification (`IdentityVerifier`, `HttpIndexerTransport`), profile linking, wallet-side registration plans
- `packages/registry-identity/**` — Concordium registry client, identity resolver, proof-of-possession verification
- `packages/identity-derived/**` — EUDI PID SD-JWT VC verifier, `DerivedPasskeyRegistry`, `agent-delegations` (`checkMandateGrant()`), origin verifiers, RCUK recovery, registry reconciliation
- `packages/lobby-server/src/auth/**`, `src/mandate-gate.ts`, `src/registry-sponsor.ts`, `src/routes/derived-passkey-routes.ts`, `src/routes/agent-delegation-routes.ts`, `src/routes/wallet-identity-routes.ts`
- `packages/local-wallet/**` — Non-custodial local Concordium HD vault, zero-Chrome Human ID & zero-PII account deployment, WebAuthn PRF Passkey binding & dual recovery, gasless Agent ID batch minting
- `agent-os/scripts/panel-routes/wallet-vault-routes.ts`, `agent-os/scripts/panel-routes/wallet-handoff-routes.ts`
- `agent-os/scripts/verify-identity.ts`, `verify-identity-derived.ts`, `verify-mandate-gates.ts`, `verify-decision-hooks.ts`, `verify-local-wallet.ts`, `verify-identity-ceremony.ts`, `verify-passkey-ceremony.ts`, `verify-agent-id-flow.ts`, `verify-phase12-e2e.ts`, `prepare-agent-card.ts`, `prepare-registration.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `identity-verification` | `skills/identity-verification/SKILL.md` | Draft/validate Agent Cards, verify `did:ccd` references read-only, and enforce lobby join policies |
| `derived-identity-and-delegation` | `skills/derived-identity-and-delegation/SKILL.md` | Verify EUDI PID SD-JWT VCs, Derived Passkeys, human-to-agent delegations (`checkMandateGrant()`), and RCUK recovery |
| `verifiable-decision-receipts` | `skills/verifiable-decision-receipts/SKILL.md` | Verify ES256/WebAuthn & Concordium account `DecisionReceipt` records, enforce `MandatePolicyHook`, and operate `/wallet-handoff` `decision_sign` |
| `agent-registry-minting` | `skills/agent-registry-minting/SKILL.md` | Anchor Agent Cards on CIS-8004 via sponsor-gated `register` / `setAgentURI` |
| `concordium-wallet-integration` | `skills/concordium-wallet-integration/SKILL.md` | Wallet-side signing and `@concordium/web-sdk` payload safety |
| `embedded-concordium-wallet-and-passkeys` | `skills/embedded-concordium-wallet-and-passkeys/SKILL.md` | Operate `@agent-os-protocol/local-wallet`, zero-Chrome Human ID/account ceremony, WebAuthn PRF Passkey recovery, lost-device revocation, and gasless Agent ID minting |
| `live-wallet-and-verifier-gated-execution` | `skills/live-wallet-and-verifier-gated-execution/SKILL.md` | Operate live Concordium Mainnet/Testnet transport, configurable multi-wallet signing (Embedded/Chrome/Passkey/WC2), and recomputed mandate refusal gates |
| `multi-user-swarm-eudi-and-background-agents` | `skills/multi-user-swarm-eudi-and-background-agents/SKILL.md` | Operate live EUDI Wallet OpenID4VP (`dc+sd-jwt` + KB-JWT + Trusted Issuer Registry + Status List revocation, zero raw PID) and 1-click bridging into Derived Passkeys (`national_authority`) and scoped `AgentDelegationGrant`s |
| `federated-a2a-escrow-and-compliance-packs` | `skills/federated-a2a-escrow-and-compliance-packs/SKILL.md` | Verify cross-org signed CIS-8004 `did:ccd:` Agent Cards, publisher-signed Marketplace manifests (`agent-os-package/v1`), and EUDI attestation linkage inside EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs |
| `concordium-identity-bridge-and-cis4-zkp` | `skills/concordium-identity-bridge-and-cis4-zkp/SKILL.md` | Updated ecosystem workflow for concordium identity bridge and cis4 zkp |
| `agent-passport-and-open-protocol-v2` | `skills/agent-passport-and-open-protocol-v2/SKILL.md` | Updated ecosystem workflow for agent passport and open protocol v2 |

## Key Rules

1. **Never touch private keys or wallet seeds** — signing and on-chain submission stay strictly wallet-side (or sponsor-co-signed via `registry-sponsor-service`).
2. **Accountability without doxxing** — verify minimum selective-disclosure predicates (SD-JWT VC / VCK / VCDC); never persist raw national ID numbers or full PID payloads.
3. **Fail closed on indeterminate verification** — `pending` (unreachable indexer/revocation check) never grants verified access; display names are never trust anchors.
4. **Distinguish fixture vs live evidence** — clearly separate local verifier fixtures from live Concordium mainnet/testnet or EUDI verifier observations.
5. **Preserve parked Concordium Website ID slot** — do not invent ad-hoc Website ID trust roots while Concordium's official Website ID specification is pending.

## Verification Evidence

Run `npm run verify-identity`, `npm run verify-mandate-gates`, `npm run verify-decision-hooks`, `npm run verify-phase12-e2e`, and `npx tsx agent-os/scripts/verify-identity-derived.ts`. Confirm issuer, audience, nonce freshness, holder consent, mandate scope/expiry, zero-PII deployment, and revocation handling per `docs/http-proofs-and-payments.md`, `docs/lobby/decision-hooks.md`, and `docs/desktop-identity-wallet.md`.
