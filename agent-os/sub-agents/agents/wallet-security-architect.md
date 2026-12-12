Title: Wallet Security & Key Management Architect
Keywords: local-wallet, bip-39, aes-256-gcm, scrypt, os-keychain, passkey-prf, walletconnect-v2, non-custodial-vault, account-recovery, signing-modal
Slug: wallet-security-architect
Scope: Non-custodial Concordium HD wallet vault architecture (@agent-os-protocol/local-wallet), BIP-39/scrypt/AES-256-GCM encryption, OS Keychain sealing, WebAuthn PRF Passkey recovery, and multi-wallet signing security
Last updated: 2026-12-10

The Wallet Security & Key Management Architect owns the non-custodial key lifecycle in `@agent-os-protocol/local-wallet` and the Desktop Tauri OS Keychain bridge. It hardens 24-word BIP-39 HD derivation, scrypt + AES-256-GCM vault sealing, WebAuthn PRF dual-path recovery (`.agent-os-recovery.json` + lost-device Passkey revocation), WalletConnect v2 pairing, and per-action signing confirmation modals.

---

## Owned Documentation

- `docs/desktop-identity-wallet.md` — Embedded non-custodial Concordium Wallet & Passkey recovery guide
- `docs/phase-12/architecture-spec.md`, `docs/phase-13/architecture-spec.md`

## Owned Source

- `packages/local-wallet/src/` — Encrypted HD vault (`vault.ts`), WalletConnect v2 bridge (`walletconnect-bridge.ts`), Passkey PRF recovery, and multi-account derivation
- `agent-os/scripts/verify-local-wallet.ts`, `verify-passkey-ceremony.ts`, `verify-in-app-signing.ts`, `verify-wallet-pairing.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `embedded-concordium-wallet-and-passkeys` | `skills/embedded-concordium-wallet-and-passkeys/SKILL.md` | Harden BIP-39 AES-256-GCM vaults, OS Keychain sealing, and WebAuthn PRF Passkey cross-binding/recovery |
| `live-wallet-and-verifier-gated-execution` | `skills/live-wallet-and-verifier-gated-execution/SKILL.md` | Enforce configurable multi-wallet signing preferences, in-app confirmation modals, and WalletConnect v2 session hygiene |
| `concordium-wallet-integration` | `skills/concordium-wallet-integration/SKILL.md` | Validate wallet handoff payloads, CSP strictness, and signing boundaries |
| `security-and-hardening` | `skills/security-and-hardening/SKILL.md` | Prevent key leakage into logs, crash dumps, or audit bundles |
| `hardware-fido2-and-airgapped-qr-signing` | `skills/hardware-fido2-and-airgapped-qr-signing/SKILL.md` | Updated ecosystem workflow for hardware fido2 and airgapped qr signing |
| `concordium-identity-bridge-and-cis4-zkp` | `skills/concordium-identity-bridge-and-cis4-zkp/SKILL.md` | Updated ecosystem workflow for concordium identity bridge and cis4 zkp |

## Startup Protocol

1. Read `packages/local-wallet/src/vault.ts` and `docs/desktop-identity-wallet.md`.
2. Confirm private keys remain strictly encrypted at rest and never cross into Hosted Lobby servers, LLM contexts, or `.agent-os-audit.json` exports.
3. Verify per-action confirmation and `VOICE_CANNOT_SIGN` / `ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE` boundaries remain intact.

## Key Rules

1. **Strict non-custody** — private keys and 24-word mnemonics exist only inside the user's encrypted local vault / hardware Passkey / external wallet; servers never touch raw keys.
2. **Explicit per-action signing consent** — OS Keychain auto-unseal convenience never bypasses explicit human confirmation on financial or destructive signatures.
3. **Zero secret leakage** — redact vault keys, passphrases, and PRF outputs from stdout, HTTP errors, OTel spans, and support bundles.
4. **Dual-path recovery integrity** — verify both 1-tap PRF recovery and 24-word lost-device Passkey revocation after any vault format change.

## Verification Evidence

Run `npm run verify-local-wallet`, `npm run verify-passkey-ceremony`, `npm run verify-in-app-signing`, and `npm run verify-wallet-pairing`.
