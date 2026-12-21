<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Accessibility and UX Control Inventory (v6.0.0)

**Sprint:** 37.8.2 / AO-37H  
**Standard:** WCAG 2.1 AA  
**Important Scope Notice:** This inventory and its automated suites verify semantic markup, keyboard handlers, ARIA associations, focus traps, live-region announcements, and single-effect submit guards. **They do not replace human assistive-technology testing** (screen readers, 200% zoom, high-contrast themes) on installed release builds.

## 1. Evidence Separation

| Layer | Status | Scope |
| --- | --- | --- |
| Automated markup, keyboard, ARIA & focus-trap checks | `ci_verified` | Runs in `verify-phase37-workbench`, `verify-phase37-controller-capabilities`, and `verify-phase37-panel-csp-xss` on Ubuntu & Windows |
| UI interaction benchmark (500-message synthetic thread, p95 `< 50 ms`) | `local_verified` | `npm run benchmark-workbench-ui` (zero PII / message content) |
| Human assistive-technology sign-off (NVDA/VoiceOver/Narrator, 200% zoom, light/dark high-contrast) | `deferred_owner_post_v6` | Required on installed packages before declaring full human AT conformance |

## 2. Role-by-Role Control Inventory

| Screen / Surface | Role | Key Controls | Permissions | Focus & Keyboard Behavior | Failure / Recovery State |
| --- | --- | --- | --- | --- | --- |
| **Desktop / Panel Shell** (`App.tsx`, `CommandPalette.tsx`) | Owner / Operator | Navigation tabs, theme toggle, Command Palette (`Cmd/Ctrl+K`), `?legacy=1` fallback link | Local loopback | Focus trapped in palette dialog; `ArrowUp`/`ArrowDown`/`Enter`/`Escape`; focus restored to opener on close | Banner error with retry; `?legacy=1` always accessible |
| **Emergency Control Bar** (`IsolationControl.tsx`) | Owner / Operator | Take Over All (`Ctrl/Cmd+Shift+T` / `Y`), Kill All | Always available independently of modal/saving state | Capture-phase global keyboard shortcut; error rendered in `role="alert"` | Displays typed refusal/error; keeps shell inert until operator resolves |
| **Operator Pairing** (`OperatorPairing.tsx`) | Owner | Pairing code input, Pair / Unpair button | Local loopback only | Submit disabled while saving; `role="alert"` danger/warn notices | Invalid/expired code leaves input editable with clear message |
| **Worktree Review & Publish** (`WorktreeReviewPane.tsx`) | Owner / Reviewer | Hunk toggles, Stage Plan, Preview Terms, Receipt JSON dialog, Publish / Resume / Abandon / Acknowledge manual PR | Trusted signer Ed25519 receipt required for publish | `role="dialog"` with `Escape` close; `selectionLockedBy(recovery)` prevents conflicting edits; `role="alert"` inline errors | Missing worktree (`409 WORKBENCH_WORKTREE_MISSING`) offers Recreate or Convert to Shared; manual PR remains dismissable |
| **Forge Studio** (`ForgeStudio.tsx`) | Owner / ML Engineer | Dataset capture toggles, grant approvals, training controls, promotion/rollback dialogs, tuning inputs | Model- & recipe-bound grants + trusted promotion key | Focus-trapped dialogs (`Escape` dismiss); `aria-live="polite"` badges & tables; `aria-describedby` validation hints | Malformed inputs return safe 400 error; baseline model retained on failed qualification |
| **Job Trials & Services** (`JobTrials.tsx`, `JobServiceConsole.tsx`, `JobDefinitionEditor.tsx`) | Creator / Operator | Job definition editor, Run Trial, Share as a Service, Promote/Rollback revision, Pause/Revoke | Local owner writes; private caller access controls | `aria-live="polite"` status updates; `role="alert"` editor errors; submit disabled while saving | Interrupted dispatch returns `409 RECONCILIATION_REQUIRED` with 0 duplicate calls |
| **Labor Market & Provenance** (`LaborMarket.tsx`) | Buyer / Seller / Arbitrator / Reviewer | Specialist/contract paginated lists, Propose/Approve/Fund/Verify/Dispute/Resolve/Recovery forms, Model Provenance lifecycle, local Journey Evidence Timeline | Browse-Only `$0` default; paired operator + signed receipt for mutations | Server-backed pagination (`total` & `page_size`); `role="status"` `aria-live="polite"` + `role="alert"` `aria-live="assertive"`; `disabled={saving}` prevents double activation | Simulation clearly labeled (`Simulation mode · Live payments disabled`); non-placeholder 64-hex SHA-256 enforced; errors keep selection intact |
| **Live Viewport** (`LiveViewport.tsx`, `ControllerActionControls.tsx`) | Operator | Controller/action dropdowns, per-action inputs, Dispatch, Take Over | Paired operator + explicit capabilities | Disabled controls explain why via `title` + `aria-describedby`; errors announced via `Toast` `role="alert"` | Unconfigured backends report honest `501` / `unavailable` without falling back to host |
| **Companion & MCP Gateway** (`McpGatewayPane.tsx`, `PtyAndCompanionPane.tsx`) | Owner / External Tool | Target config preview/apply/restore by backup ID, companion grant controls | Backup IDs stored outside repo; symlink refusal | Clear preview before apply; status feedback | Parse errors / symlinks refused without overwriting target config |
| **Website Marketplace / Seller / Services** (`apps/website/*`) | Public Visitor / Caller | Browse, download links, checksums, release notices | Read-only public surface (hosted mutations return `403`) | Standard semantic headings, landmark nav, visible focus outlines | Clear error states without exposing private local traces |

## 3. Irreversible Action Safeguards

- **Publish PR:** Canonical terms preview + pinned trusted Ed25519 receipt required before pushing/opening PR.
- **Model Promotion / Provenance Publication / Withdrawal:** Separate preview digest and separate signed `DecisionReceipt` per action.
- **Spend Control & Hiring:** Hard caps enforced fail-closed; Browse-Only `$0` default; double-click prevented via `disabled={saving}`.
- **Emergency Take Over & Kill:** Always reachable via global shortcut and persistent bar even while other dialogs or requests are active.
