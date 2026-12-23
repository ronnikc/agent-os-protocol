<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 42.0.1 | Wallet recovery and Launch (`v6.5.0`)

[Phase overview](README.md) · [Prev: Sprint 42.0.0](sprint-42.0.0.md) · [Next: Sprint 42.0.2](sprint-42.0.2.md) · [Capability Register](capability-register.md)

## 1. Sprint Metadata & Agent Assignment

- **Release Target:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Suggested Owner:** Wallet and Launch maintainers
- **Entry Gate:** Review the prior checkpoint and evidence from sprint 42.0.0. Use the frozen baseline and a separate candidate ledger. Preserve all earlier gates.
- **Dependencies:** Sprint `42.0.0` reconciled baseline, `J02`–`J05`, synthetic wallet/passkey/device fixtures, isolated signer origin (`apps/wallet-signer/`), Launch (`apps/website/launch/`).
- **Preserved Standards:** Three permanent UX principles ([`docs/ux-standard.md`](../ux-standard.md)), revised root [`DESIGN.md`](../../DESIGN.md) (visual/interaction rules only), Apache-2.0, Browse-Only `$0` defaults, locked `6.1.0`–`6.4.0` plans unchanged, draft PR `#647` untouched.

| Role | Responsibility |
|---|---|
| **Wallet & Launch Maintainers** | Verify all 19 checks (`A01`–`A18`, `A36`), including 5 `Add a case` checks (`A07`, `A08`, `A12`, `A13`, `A18`), across clean and returning profiles |
| **Security & Signer Reviewer** | Verify signer origin isolation, two-tab stale authority revocation (`A06`), exact downloaded backup restoration (`A04`), and Browse-Only `$0` defaults |
| **Accessibility Specialist** | Verify single passphrase field, keyboard/focus flow, `Escape` cancel, error announcements, and `320`/`390`/`768`/`1366`/`1440px` layouts |

## 2. Repository Verification Gates (Gate -2 Contract)

- **C.1 API Contract Trace:** Trace isolated wallet signer handoff (`wallet-signer` <-> `launch` + `wallet-callback.html`), identity-provider callback (`A07`), owner return transfer (`A08`), multi-network/passkey connections (`A12`), hosted vs dedicated funding (`A13`), and exported runner validation (`A36`).
- **C.2 Form Completeness Gate:** Verify all Wallet and Launch forms (unlock, backup verify, restore review, return funds, agent profile, spend limits, funding source, schedule) enforce entity-reference checks, required fields, inline validation, safe cancel, and `disabled={saving}`.
- **Pagination unwrap (R-23):** Verify paginated wallet profiles, agent lists, funding history, and shopping/task catalogs unwrap paginated responses safely (`.data ?? []`, `R-23`) without dropping items or losing selection.
- **Error parsing pattern:** Verify rejected callbacks, wrong passphrases, locked signers, and lost return-transfer replies display plain-language, secret-free `error.message` recovery steps and reconcile original state before offering any retry.
- **Button loading/disabled state:** Verify unlock, restore, return-funds, freeze, and schedule actions enforce `disabled={loading}` / `disabled={saving}` guards to prevent duplicate dispatches or double submissions.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist verifies WCAG 2.1 AA contrast, visible focus ring (`3px solid #83d4ff`), single passphrase unlock, screen-reader announcements (NVDA/VoiceOver), `200%` zoom, reduced motion, and `320`–`1440px` mobile/desktop layouts.

## 3. Scope, Setup, Recovery & Acceptance Checks

## Setup

Use J02–J05, clean and saved synthetic profiles, multiple accounts, two tabs, device fixtures and mock chain status. Keep first-run spend at zero.

## Work and observable outcome

Start with the isolated wallet alone. Follow the guided return to Launch and back. Confirm network and payer, exercise verify, backup, restore and replacement, and recheck the currently saved account. Switch agent and funding source, then inspect the exported runner with no private material present.

## Failure and recovery

Test a rejected provider callback, a known account reopened as a replacement, a stale tab during verification, a locked signer and a lost return-transfer response. Never change the prior vault, authorize a different recipient, extend an expired limit or replay an uncertain transfer.

## Completion evidence

Capture restoration of the exact file, masked account identifiers, the last known operation outcome and denial counts. Independent QA must be able to reproduce setup without secret values, duplicate downloads or operator coaching.

## Individual acceptance checks

### A01 · Direct wallet entry

- **Destination**  Wallet / Connect or unlock
- **Review priority**  Standard
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [apps/wallet-signer/public/index.html at line 128](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/wallet-signer/public/index.html#L128) · [Sprint 38.0.1](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.1.md)

Open the signer alone with and without a saved profile. Show the Launch link, local unlock and return path. No infinite handshake or automatic pairing.

### A02 · Owner and payer handoff

- **Destination**  Launch / Connect wallet
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/wallet-signer/public/index.html at line 311](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/wallet-signer/public/index.html#L311) · [Sprint 38.0.1](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.1.md)

Cancel the handoff, reopen from the trusted origin and verify owner, agent, payer and network before proof. A stale tab gets no authority.

### A03 · Passphrase and recovery methods

- **Destination**  Wallet / Recover
- **Review priority**  Critical
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [apps/wallet-signer/public/index.html at line 123](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/wallet-signer/public/index.html#L123) · [Sprint 38.0.2](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.2.md)

Offer one passphrase field on unlock. Separate generated words, imported accounts and encrypted backups. A failed unlock leaves the saved vault unchanged.

### A04 · Verify the file that will be kept

- **Destination**  Wallet / Backup status
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/wallet-signer/public/index.html at line 220](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/wallet-signer/public/index.html#L220) · [Sprint 38.0.2](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.2.md)

Import a fictional account. Reopen the exact downloaded file in a fresh profile and prove recovery. Never require an unexplained second download or trust a flag alone.

### A05 · Same account versus replacement

- **Destination**  Wallet / Restore review
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/wallet-signer/public/index.html at line 178](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/wallet-signer/public/index.html#L178) · [Sprint 38.0.2](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.2.md)

Compare network, owner, payer, public key, recovery method and current chain authority. An identical restore offers verification. A different account needs a separate decision. Cancel and failed import preserve the original.

### A06 · Named wallets and two open tabs

- **Destination**  Wallet / Manage wallets
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/wallet-signer/public/app.js at line 154](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/wallet-signer/public/app.js#L154) · [Sprint 38.0.3](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.3.md)

Rename two profiles. Change the active payer in one tab. After a committed change the other tab loses stale approval authority and must confirm the effective wallet before use.

### A07 · New account through an identity provider

- **Destination**  Wallet / Add account
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/wallet-signer/public/index.html at line 272](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/wallet-signer/public/index.html#L272) · [Sprint 38.0.3](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.3.md)

Keep existing-account import distinct from new-account deployment. Resume after a cancelled provider callback. Pending deployment cannot appear funded or ready.

### A08 · Return unused funds to the owner

- **Destination**  Wallet / Return funds
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/wallet-signer/public/index.html at line 322](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/wallet-signer/public/index.html#L322) · [Sprint 38.0.3](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.3.md)

Show pinned owner, available balance, amount, fee, maximum debit and finality. Cancel safely. If status is uncertain, reconcile the original before offering another attempt.

### A09 · Saved agent profile and reset

- **Destination**  Launch / My agents
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/website/launch/index.html at line 230](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/index.html#L230) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Save a custom name, slug, purpose and avatar. Resume after reload. Reset only the chosen profile after review and keep wallet and order records separate.

### A10 · Agent ID and registry status

- **Destination**  Launch / Identity
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/website/launch/index.html at line 545](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/index.html#L545) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Distinguish a local draft, issued DID, submitted mint and confirmed registration. Copy the right DID and recover a pending lookup without a second mint.

### A11 · Mobile and browser wallet recovery

- **Destination**  Launch / Connection options
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/website/launch/index.html at line 275](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/index.html#L275) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Use the browser, mobile deep link, QR and copy paths. Test blocked popup, cancelled pairing, account change and a supported return from mobile without duplicate requests.

### A12 · Linked accounts and networks

- **Destination**  Launch / Wallet connections
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/website/launch/index.html at line 251](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/index.html#L251) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Test a second EVM account, Base, Solana and a passkey session independently. Show the supported connection and payment options for the selected account only.

### A13 · Hosted balance and dedicated funds

- **Destination**  Launch / Funding source
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/website/launch/index.html at line 652](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/index.html#L652) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Distinguish wallet-held funds from a hosted balance. Rehearse deposit, scan, withdrawal and dedicated funding with fixtures. Check destination and preserve pending records when switching sources.

### A14 · Limits and seller scope

- **Destination**  Launch / Spend Control
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/website/launch/index.html at line 697](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/index.html#L697) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Start at zero. Review per-order, daily, lifetime, order-count and fee caps, expiry, allowed sellers and services. Reject excess and require independent confirmation before widening scope.

### A15 · Device pairing, freeze and approval

- **Destination**  Launch / Devices and approvals
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/website/launch/index.html at line 922](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/index.html#L922) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Review paired devices and a pending out-of-band request. Decline once. Freeze the agent and prove stale approvals cannot restart work. Report incomplete freeze honestly.

### A16 · Model, local runtime and tools

- **Destination**  Launch / Advanced
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [apps/website/launch/index.html at line 818](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/index.html#L818) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Choose a provider, model and effort. Clear a temporary configuration. Check local model failure, search, storefront, browser checkout and governed payment toggles independently.

### A17 · MCP connections and runner export

- **Destination**  Launch / Developer tools
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [apps/website/launch/index.html at line 1102](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/index.html#L1102) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Review the exact connector scope before copying Claude, Codex or ChatGPT setup. Check custom MCP configuration, runner and blueprint exports for private content. Preserve the cap simulator.

### A18 · Live shopping and hosted tasks

- **Destination**  Launch / Run and schedule
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/website/launch/index.html at line 964](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/index.html#L964) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Filter by budget and network. Add and remove a cart item, inspect the service brief, and schedule or cancel a sample task. Never turn a search or timer into authority.

### A36 · Exported runner continuity

- **Destination**  Launch / Developer exports
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [apps/website/launch/runner-template.js at line 20](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/runner-template.js#L20) · [Sprint 38.0.4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.4.md)

Compare the selected agent and exported configuration. Verify safe defaults and an offline validation step. Regenerate for a renamed agent without inheriting the old spending scope.

## Integration retests

See X02, X03, X04, X05, X11, X12 in [`cross-surface-journeys.csv`](cross-surface-journeys.csv). Repeat the applicable parts after fixing a failure.

## If a check fails

Mark the exact ID and build as failed or blocked. Preserve safe state, isolate the affected operation, keep the original records and use the last supported recovery path. Fix the smallest confirmed loss, rerun the affected test and connected journeys, and attach independent results. Keep prior plans unchanged. No live action or release approval is granted by this draft.

## 4. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Live Mainnet transfers, live identity deployments, or real customer wallet backups | Scope boundary | Excluded; synthetic fixtures and mock chain status only |
| Modifying locked Phase 38 specifications or labs | Scope boundary | Preserved unchanged; defects logged for `42.0.9` fix sprint |
| Bypassing Browse-Only `$0` first-run defaults | Scope boundary | Permanently forbidden |
