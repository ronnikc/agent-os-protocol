<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.2 | Passphrase, Backup, Verification & Recovery Redesign

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Eliminate unnecessary passphrase repetition and confusing backup verification flows. Deliver single-purpose unlock/restore prompts, one-file `.aos-vault.json` verification without forced re-downloads or destructive replacement, safe local verification of legacy `backupVerified: false` backups, and clear recovery paths by wallet type (24-word generated vs imported raw key).

## Dependencies

- [Sprint 38.0.1](sprint-38.0.1.md) standalone wallet entry and Launch integration.

## Existing Implementation Assessment

- `apps/wallet-signer/public/index.html` places a single `Confirm Passphrase` field beside `Vault Unlock Passphrase` even for unlocking or restoring an existing vault.
- `apps/wallet-signer/public/app.js` previously exported `.aos-vault.json` before flipping `backupVerified: true`, causing legitimate backups (verified during live `#647` Mainnet QA) to carry `backupVerified: false`.
- `apps/wallet-signer/public/wallet-core.js` correctly implements AES-256-GCM + PBKDF2 (600,000 iterations) and `__authenticatedMeta` tamper detection; those cryptographic invariants must be preserved intact.

## Affected Components

- `apps/wallet-signer/public/index.html`
- `apps/wallet-signer/public/app.js`
- `apps/wallet-signer/public/wallet-core.js`
- `agent-os/scripts/verify-phase38-backup-recovery.ts`

## Technical Requirements

1. **Single-purpose passphrase prompts:** Unlock and restore display account label, masked address, and network first, then **one** passphrase input (`autocomplete="current-password"`, paste enabled, show/hide toggle, password manager compatible, **no confirm field**). Creation uses `autocomplete="new-password"` with confirmation only when creating a new vault.
2. **One-file backup verification:** Verify an encrypted `.aos-vault.json` file against exact content SHA-256 digest without requiring a second download or overwriting the file.
3. **Legacy `backupVerified: false` handling:** Never mutate the flag inside the exported file. Store a local verification record keyed by exact file SHA-256 hash once full match passes (network via `toSpecCaip2Network()`, owner account, dedicated account, public key, recovery mode, and current on-chain key authority).
4. **Recovery by type:** Clearly separate the 3 restore choices (`Encrypted backup file`, `24 recovery words` — generated accounts only, `Another Concordium account` — raw key import). Never silently derive keys from an unrelated mnemonic when `recoveryMode === 'encrypted_backup_only'`.
5. **Non-destructive error handling:** Wrong passphrase or tampered metadata parses safe `error.message` codes (`VAULT_UNLOCK_FAILED`, `VAULT_METADATA_TAMPERED`), displays an inline error without clearing the selected file, and re-enables the disabled submit button cleanly.

### C.1 API Contract Trace

- Reads on-chain account info via configured Concordium `wallet-proxy` endpoint (checking `credentialPublicKeys.threshold` correctly, not `contents.threshold`).
- No new backend route; local IndexedDB stores `backup_verifications` keyed by SHA-256 digest. N/A — no paginated endpoint (`R-23`).

## UX Requirements

- Match Experience Lab screens `firstPayer`, `firstCheck`, `newVault`, `unlock`, `wrong`, `restore`, `file`, `checkfile`, `same`, and `backup`.
- Inline wrong-passphrase error keeps the user on the same screen with the exact file/account context visible and focus returned to the passphrase input.
- Clear backup badge: `Verified locally (exact file)` vs `Backup check needed` — never misleadingly green before verification.

### C.2 Form Completeness Gate

- Verify unlock form has **1** password field (no confirm input) and uses an explicit button loading/disabled state (`disabled` + `Unlocking…`) during PBKDF2 derivation.
- Verify file verification form preserves selected file on wrong passphrase and validates schema, network, and key correspondence before reporting success.

### Accessibility (WCAG 2.1 AA)

- Accessible Authentication compliance: paste allowed, password managers supported (`current-password`), labeled show/hide toggle (`aria-pressed`), inline errors linked via `aria-describedby` + `role="alert"`.

## Security Controls

- Preserve PBKDF2-SHA256 (600,000 iterations), AES-256-GCM, and `__authenticatedMeta` tamper rejection.
- Never weaken or auto-bypass `backupVerified` without full content-hash and authority match.
- Zero plaintext key logging; clear passphrase inputs on lock/session expiry.
- Map `ccd:mainnet` / `ccd:testnet` through `toSpecCaip2Network()` for all authority checks.

## Regression Coverage

- New `verify-phase38-backup-recovery` suite tests: single-field unlock DOM contract, wrong passphrase non-destructive error, tampered `publicMetadata` rejection, legacy `backupVerified: false` exact-SHA-256 local verification without file mutation, raw-key recovery mode warning, and `credentialPublicKeys.threshold` parsing.

## Acceptance Criteria

1. Returning users unlock in **1** passphrase prompt with paste/reveal/password-manager support and zero confirmation field.
2. Existing `v6.0.0` `.aos-vault.json` files (including `backupVerified: false`) verify cleanly without altering file bytes or weakening checks.
3. Failed unlock or mismatched backup never destroys or replaces the saved vault.
4. `verify-phase38-backup-recovery` passes in CI with screenshots archived at desktop & mobile.

## Definition of Done

- Apache-2.0 headers preserved, `verify-phase38-backup-recovery` wired into `npm run verify-all`, ledger updated, CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Wallet & Crypto Engineer | Single-purpose unlock, SHA-256 backup verification, recovery-mode guards |
| Security Engineer | `__authenticatedMeta` and legacy-migration tamper tests |
| Accessibility Specialist | Accessible Authentication (WCAG 3.3.8), inline alerts, password toggle audit |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Multiple named wallets and account switching | Planned downstream | Deliver in Sprint `38.0.3` |
| Native OS biometric / device auth | Planned downstream | Deliver in Sprint `38.0.9` |
| Modifying Draft PR `#647` vault tooling | Frozen | Preserve `#647` untouched |
