<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.3 | Multiple Named Wallets, Account Switching & Wallet Management

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Upgrade browser wallet storage to support multiple named wallets side-by-side in IndexedDB without destructive replacement. Implement non-destructive full-match checks on restore, staged account switching showing both current and incoming accounts, and cross-tab grant revocation only after a confirmed switch commits.

## Dependencies

- [Sprint 38.0.2](sprint-38.0.2.md) passphrase, backup verification, and recovery redesign.

## Existing Implementation Assessment

- `apps/wallet-signer/public/app.js` stores a single vault under `VAULT_KEY = 'primary_v1'` in `agent_os_isolated_wallet_db` (IndexedDB version 1). Restoring or importing a different wallet requires replacing that single slot.
- Cross-tab sync broadcasts `PRIMARY_VAULT_UPDATED` via `BroadcastChannel('agent-os-wallet-vault-v1')`, but lacks named wallet identity, staged switch comparison UI, and selective grant revocation tied to the switched wallet ID.

## Affected Components

- `apps/wallet-signer/public/app.js`
- `apps/wallet-signer/public/index.html`
- `apps/wallet-signer/public/wallet-core.js`
- `agent-os/scripts/verify-phase38-multi-wallet.ts`

## Technical Requirements

1. **IndexedDB v1 → v2 migration:** Add `wallets` store (keyed by opaque `walletId`, storing `label`, `createdAt`, `updatedAt`, `lastVerifiedAt`, and encrypted envelope) plus `meta` store (`activeWalletId`). Automatically migrate an existing `primary_v1` record cleanly without deleting it until `tx.oncomplete` succeeds.
2. **Wallet management UI:** Support naming/renaming wallets, switching active wallet, exporting a backup for a specific wallet, locking, and archiving/removing a wallet only with explicit confirmation and backup warning.
3. **Full-match duplicate detection:** Matching account address alone is insufficient — verify network, owner address, dedicated address, public key, recovery mode, and current on-chain authority before classifying a file as the "same wallet".
4. **Staged account switching:** Show side-by-side summary of current active wallet vs incoming wallet (label, masked address, network, balance/backup status). Cancelling or failing leaves active wallet and session grants completely untouched.
5. **Cross-tab grant clearing:** On confirmed switch commit (`tx.oncomplete`), broadcast `{ type: 'ACTIVE_WALLET_SWITCHED', walletId, tabId, revisionKey }` so sibling tabs clear affected session grants and lock stale signing state immediately.
6. **Paginated/bounded list safety:** Wallet list displays server/store total count cleanly (no silent truncation; `R-23` compatible array unwrap pattern if backed by store cursor/array) and disables switch/delete buttons while a write transaction is in flight. Safe `error.message` codes surface on conflict/abort.

### C.1 API Contract Trace

- Local IndexedDB schema v2 (`agent_os_isolated_wallet_db`): stores `vault` (legacy read-only fallback), `wallets`, `backup_verifications`, `meta`.
- BroadcastChannel protocol: `agent-os-wallet-vault-v1` messages scoped by `walletId` and `revisionKey`. No paginated HTTP endpoint (`R-23`: local store list returns full bounded array + explicit count).

## UX Requirements

- Match Experience Lab screens `local`, `paired`, `same`, and `restore`.
- Plain-English labels ("QA Buyer", "Daily Agent", etc.) paired with masked address and network chip.
- Clear visual distinction between "Add as separate wallet" (non-destructive default) and "Switch active wallet".

### C.2 Form Completeness Gate

- Rename, switch, and remove dialogs require explicit confirmation only for destructive actions; confirm button uses a `disabled` while saving/loading state while IndexedDB transaction commits and shows safe `error.message` on `tx.onabort`.

### Accessibility (WCAG 2.1 AA)

- Keyboard-navigable wallet selector list, `role="radiogroup"` or accessible listbox semantics, clear `aria-current="true"` on active wallet, focus management inside switch confirmation dialog (`Escape` cancels safely).

## Security Controls

- Atomic single-transaction compare-and-swap on switch/migration (`tx.oncomplete` only).
- Zero grant carryover across different wallets.
- Failed restore or aborted transaction leaves active wallet, passphrase state, and grants untouched.
- Never allow deleting the last remaining wallet without explicit unverified-data warning.

## Regression Coverage

- New `verify-phase38-multi-wallet` suite tests: v1→v2 non-destructive migration, adding 3 named wallets, address-only collision rejected (full-match enforced), staged switch cancel leaves grants intact, confirmed switch clears grants across simulated sibling tabs, and transaction abort rollback.

## Acceptance Criteria

1. Existing `primary_v1` IndexedDB vaults migrate automatically without data loss.
2. Users can hold, label, and switch between multiple wallets without overwriting any vault.
3. Failed restores never modify the active wallet or clear valid grants.
4. Sibling tabs revoke stale grants immediately on confirmed switch.

## Definition of Done

- Apache-2.0 headers preserved, `verify-phase38-multi-wallet` wired into `npm run verify-all`, screenshots captured at desktop & mobile, ledger updated, CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Wallet Storage Engineer | IndexedDB v2 migration, atomic CAS transactions, BroadcastChannel sync |
| Security Engineer | Full-match validation, cross-tab grant clearing, rollback safety |
| Accessibility Specialist | Wallet switcher keyboard/ARIA semantics, confirmation dialog focus trap |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Native desktop multi-wallet sync | Planned downstream | Deliver in Sprint `38.0.9` |
| Shared Orders view inside Wallet | Planned downstream | Deliver in Sprint `38.0.7` |
| Storefront `/launch/` redesign | Planned downstream | Deliver in Sprint `38.0.4` |
