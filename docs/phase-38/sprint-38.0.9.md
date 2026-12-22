<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.9 | Device Authentication, Secure Local Signing & Approval Lifecycle

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Complete the native Desktop Agent Wallet security lifecycle: OS device authentication enrollment (Windows Hello / Touch ID / OS Keychain), secure local signing keeping keys strictly out of agents and webviews, a dedicated **private approval window** triggered in review-only mode by `agent-os://` deep links, strict single-operation unlock + automatic re-lock hooks, and tested web ↔ desktop vault migration using disposable copies.

## Dependencies

- [Sprint 38.0.8](sprint-38.0.8.md) Tauri lightweight wallet mode and tray integration.
- [Sprint 38.0.2](sprint-38.0.2.md) backup verification and `__authenticatedMeta` invariants.

## Existing Implementation Assessment

- `apps/desktop/src-tauri/src/keychain.rs` currently provides `seal_wallet_unlock_key`, `unseal_wallet_unlock_key`, and `clear_wallet_unlock_key` via `keyring` (`apple-native`, `windows-native`, `sync-secret-service`).
- `apps/desktop/src-tauri/src/lib.rs` emits `open-approvals-modal` directly on the main window when receiving `agent-os://open-approval?request_id=<id>`.
- Gap: no dedicated private approval window, no explicit single-operation unlock + immediate re-lock, no device-lock/sleep/idle re-lock state machine, no explicit deep-link validation of origin/agent/recipient/amount/network/limits/expiry, and no verified web↔desktop vault migration test harness.

## Affected Components

- `apps/desktop/src-tauri/src/device_auth.rs` (new device auth enrollment & re-lock state machine)
- `apps/desktop/src-tauri/src/approval_window.rs` (new private single-operation approval controller)
- `apps/desktop/src-tauri/src/keychain.rs` (add enrollment metadata & fail-closed checks; never return raw keys over IPC)
- `apps/desktop/src-tauri/src/lib.rs`
- `apps/desktop/src/approval.html`, `apps/desktop/src/approval.js` (matches Experience Lab `deskReview`)
- `agent-os/scripts/verify-phase38-desktop-migration.ts` (disposable-copy web↔desktop migration tests)

## Technical Requirements

1. **Device authentication boundary:** Enroll optional OS device auth (Windows Hello / Touch ID / OS Keychain) strictly as a local unlock convenience — **never sufficient alone to approve a transfer**. Fall back cleanly to vault passphrase when unavailable or cancelled.
2. **Never return raw keys to WebView or agents:** Audit and tighten IPC commands so neither AI agent subprocesses nor WebView JavaScript ever receive raw private keys or unsealed seed bytes.
3. **Private approval window (`deskReview`):** Deep links (`agent-os://open-approval?...`) open the private approval window in **review-only mode** — never auto-sign and **never approve from an OS notification**. Validate origin, agent ID, recipient address, payer address, service price, max fee cap, max total, network (mapped via `toSpecCaip2Network()`), Spend Control limits, and expiry.
4. **One approval per operation + automatic re-lock:** Grant signing authority for exactly **one** approved operation ID, then immediately re-lock. Also trigger re-lock on: OS device lock, system sleep/resume, configurable idle timeout, window close/pause-all, and app restart.
5. **Web ↔ Desktop vault migration:** Test importing/exporting `.aos-vault.json` between Web Wallet and Desktop Wallet using **disposable copies only**. Explicitly do NOT assume identical internal storage formats; validate full metadata match and ensure **only one signer controls a pending operation**.
6. **UI safety:** Disable Approve/Reject buttons during IPC execution, parse safe `error.message` codes, and keep approval history bounded (`R-23` compatible array + total count).

### C.1 API Contract Trace

- New Tauri IPC commands: `get_device_auth_status`, `request_approval_review`, `submit_single_approval_decision`, `trigger_wallet_relock`, `verify_disposable_vault_import`. All commands reject missing/expired/mismatched `operationId` fail-closed.

## UX Requirements

- Match Experience Lab screen `deskReview` ("Approve this order once?").
- Show origin, agent, recipient, payer, service price, max fee, max total, and expiry clearly before a single explicit **Approve once** or **Decline** button.
- Show calm lock badge immediately after approval completes.

### C.2 Form Completeness Gate

- Verify Approve button stays `disabled` while saving/loading or until all mandatory approval fields pass validation and expiry > now; disables immediately on click to prevent double-approval.

### Accessibility (WCAG 2.1 AA)

- Keyboard focus lands on the safe summary heading (never pre-focused on Approve); `Escape` declines/closes safely without signing; `role="alert"` on expired/mismatched requests; `4.5:1` contrast.

## Security Controls

- OS notifications are informational alerts only (`NOTIFICATION_CANNOT_SIGN`).
- Single-use approval tokens bound to exact `operationId`, recipient, amount, network, and expiry.
- Immediate re-lock after 1 signature plus lock/sleep/idle/restart hooks.
- Fail closed if `wallet_unseal_unlock_key` fails or device auth is unavailable.
- Never allow concurrent web + desktop control of the same pending operation.

## Regression Coverage

- Rust `cargo test`: single-operation unlock consumption, replay rejection, expired/mismatched field rejection, re-lock on lock/sleep/idle/restart/pause, notification-cannot-approve guard, and no-raw-key IPC contract.
- New `verify-phase38-desktop-migration`: disposable-copy web↔desktop `.aos-vault.json` round-trip, tampered metadata rejection, dual-signer pending-op conflict refusal.

## Acceptance Criteria

1. Deep links only ever open review-only approval windows; notifications can never approve transfers.
2. Approving once executes at most one operation and re-locks immediately; lock/sleep/idle/restart all re-lock.
3. Raw signing keys never enter agent environments or WebView state.
4. Disposable-copy web↔desktop migration tests pass with zero destructive changes and single-signer exclusivity.

## Definition of Done

- Apache-2.0 headers preserved, `cargo test` and `verify-phase38-desktop-migration` green, ledger updated (hardware biometric checks explicitly marked `pending_owner` / `physically_tested` honestly), CI green.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Desktop / Security Engineer | `device_auth.rs`, `approval_window.rs`, keychain hardening, re-lock hooks |
| Migration Engineer | Disposable-copy web↔desktop migration test suite |
| Accessibility Specialist | Safe initial focus, `Escape` decline, readable approval breakdown |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Hardware Touch ID / Windows Hello physical sign-off | Owner-dependent | Tracked honestly as `pending_owner` in ledger |
| External Fizzl Pay sponsored adapter | Planned downstream | Deliver in Sprint `38.0.10` |
| Full cross-platform/a11y matrix run | Planned downstream | Deliver in Sprint `38.0.11` |
