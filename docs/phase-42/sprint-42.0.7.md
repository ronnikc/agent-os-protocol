<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 42.0.7 | Native actions, advanced tools and old shortcuts (`v6.5.0`)

[Phase overview](README.md) · [Prev: Sprint 42.0.6](sprint-42.0.6.md) · [Next: Sprint 42.0.8](sprint-42.0.8.md) · [Checkpoint 3](execution.md#checkpoint-3)

## 1. Sprint Metadata & Agent Assignment

- **Release Target:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Suggested Owner:** Desktop shell, wallet and operator tooling maintainers
- **Entry Gate:** Review the prior checkpoint and evidence from sprint 42.0.6. Use the frozen baseline and a separate candidate ledger. Preserve all earlier gates.
- **Dependencies:** Sprint `42.0.6` evidence, Windows/macOS/Linux packages, disposable Git worktree & remote, isolated MCP client, simulated controller, second device fixture (`apps/desktop/`, `apps/workbench-ui/`).
- **Preserved Standards:** Three permanent UX principles ([`docs/ux-standard.md`](../ux-standard.md)), revised root [`DESIGN.md`](../../DESIGN.md) (visual/interaction rules only), Apache-2.0, Browse-Only `$0` defaults, locked `6.1.0`–`6.4.0` plans unchanged, draft PR `#647` untouched.

| Role | Responsibility |
|---|---|
| **Desktop Shell, Wallet & Operator Tooling Maintainers** | Verify all 17 checks (`A32`–`A33`, `C28`–`C42`), including real working controls for the 5 lab explanatory views (`C32`–`C34`, `C38` + `C26`) and all 6 native shortcut replacements (`C40`) |
| **Independent Reviewer (Checkpoint 3)** | Independently verify cross-OS tray/keychain/wallet-only mode, post-relaunch revocation persistence (`C31`, `C34`–`C36`), Presenter privacy (`C39`), and zero classic UI assets in installers (`C40`, `C41`) |
| **Accessibility Specialist** | Verify keyboard alternatives for voice & UI Assist (`C37`, `C42`), global pause/emergency-stop reachability in short windows (`C31`), screen-reader support, and OS scaling |

## 2. Repository Verification Gates (Gate -2 Contract)

- **C.1 API Contract Trace:** Trace wallet-only desktop mode (`A32`), device approvals (`A33`), identity wallet (`C28`), native tray/menu (`C29`), OS keychain error handling (`C30`), human control (`C31`), Worktree review (`C32`), MCP gateway (`C33`), Terminal & companion (`C34`–`C35`), Live Viewport controller (`C36`), voice/UI Assist (`C37`, `C42`), diagnostics export (`C38`), Presenter (`C39`), and 6 shortcuts + retired examples (`C40`–`C41`).
- **C.2 Form Completeness Gate:** Verify Worktree staging/publish, MCP gateway preview/apply, terminal/companion pairing, controller action, voice draft, and diagnostic export forms enforce exact revision/entity checks, required fields, explicit confirmation, and safe cancel.
- **Pagination unwrap (R-23):** Verify paginated device approval queues (`A33`), Worktree diffs, controller audit pages (`C36`), and operational alert feeds (`C38`) unwrap paginated payloads cleanly (`.data ?? []`, `R-23`).
- **Error parsing pattern:** Verify unavailable OS secure storage (never plaintext fallback), declined/expired device requests, changed Git revisions, lost publication replies, cancelled gateway updates, and denied microphone access return plain-language `error.message` recovery paths.
- **Button loading/disabled state:** Verify publish, gateway apply/rollback, pause/take-over/emergency-stop, terminal stop, companion revoke, and quit/relaunch controls enforce `disabled={loading}` / `disabled={saving}` and block duplicate pushes or actions.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist verifies WCAG 2.1 AA across native menus, approval windows, Worktree/MCP/Terminal/Controller panes, keyboard alternatives to voice (`C37`), `Escape` exit in Presenter (`C39`), `960×640` minimum window, and NVDA/VoiceOver clarity.

## 3. Scope, Setup, Recovery & Acceptance Checks

## Setup

Use all supported platform packages, a disposable local worktree, isolated test client, disabled live connections, simulated controller and a second device fixture. Exercise J08 and applicable D cases.

## Work and observable outcome

Resolve former shortcuts to the new interface. Use Worktree review, MCP gateway, Terminal and isolation, Model provenance and Diagnostics to complete real test actions. Check start at login, background work, pending approvals, device decline, lock, menu state, reconnect, Quit and relaunch. Verify wallet-only mode separately.

## Failure and recovery

Change the staged revision, lose a publication reply, cancel a client update, stop a terminal, revoke companion scope and interrupt attended control. Inspect the result after restart. No second push, duplicate request, unsanctioned operation or private content in shared diagnostics.

## Completion evidence

Supply one evidence set per OS, native command and event results, rollback behavior, shortcut mapping and a package manifest free of classic UI dependencies. Close checkpoint three after independent recovery review on the required platforms.

## Individual acceptance checks

### A32 · Wallet-only desktop mode

- **Destination**  Desktop / Wallet menu
- **Review priority**  Standard
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [apps/desktop/src-tauri/src/tray.rs at line 139](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/desktop/src-tauri/src/tray.rs#L139) · [Sprint 38.0.8](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.8.md)

Check locked startup, pending requests, pause, resume, optional login, window close and quit on each OS. Verify that background state and approval availability agree.

### A33 · Device approval lifecycle

- **Destination**  Wallet / Requests
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/website/launch/app.js at line 4001](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/app.js#L4001) · [Sprint 38.0.9](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.9.md)

Simulate device unavailable, declined, expired and revoked requests. Keep the original order visible. A device approval covers only the displayed action.

### C28 · Identity wallet and Agent ID

- **Destination**  Wallet / Identity
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/identity-wallet.js at line 89](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/identity-wallet.js#L89) · [Sprint 40.0.7](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.7.md)

Identify the owner, separate payer, agent identity and selected network. Confirm backup and lock behavior. A wallet-only unlock cannot grant authority to all agents.

### C29 · Native tray and menu actions

- **Destination**  System menu / Agent OS
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/desktop/src-tauri/src/tray.rs at line 144](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/desktop/src-tauri/src/tray.rs#L144) · [Sprint 40.0.7](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.7.md)

Test Open, pending approvals, background work, start at login, system browser and Quit on Windows, macOS and Linux. A menu change must survive restart with the intended consent.

### C30 · Unavailable operating system store

- **Destination**  Wallet / Device protection
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [apps/desktop/src-tauri/src/keychain.rs at line 4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/desktop/src-tauri/src/keychain.rs#L4) · [Sprint 40.0.7](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.7.md)

Simulate locked or unavailable native secure storage. Offer a safe retry. Never fall back to plaintext. Verify a cancelled operation does not create a second wallet.

### C31 · Pause, take over and emergency stop

- **Destination**  Global controls / Human control
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/workbench-ui/src/isolation/IsolationControl.tsx at line 5](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/isolation/IsolationControl.tsx#L5) · [Sprint 40.0.7](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.7.md)

During a running simulation, compare pause, take over and stop. Confirm actual controller state before showing success. A stopped action cannot reappear after restart.

### C32 · Worktree review and interrupted publishing

- **Destination**  Advanced / Worktree review
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/components/WorktreeReviewPane.tsx at line 395](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/components/WorktreeReviewPane.tsx#L395) · [Sprint 40.0.8](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.8.md)

Stage an exact selection, inspect current terms and change the underlying revision. Reject stale approval. Resume a prior publication without a second push or pull request.

### C33 · MCP gateway changes and rollback

- **Destination**  Advanced / MCP gateway
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/components/McpGatewayPane.tsx at line 204](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/components/McpGatewayPane.tsx#L204) · [Sprint 40.0.8](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.8.md)

Preview a client configuration, approve a limited permission, apply once, revoke and restore the prior configuration. Declining the preview leaves the client unchanged.

### C34 · Terminal and isolation

- **Destination**  Advanced / Terminal
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/components/PtyAndCompanionPane.tsx at line 135](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/components/PtyAndCompanionPane.tsx#L135) · [Sprint 40.0.8](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.8.md)

Start a disposable local session with a scoped workspace. Confirm send, cancellation and stop. Reopen without retaining terminal contents in public history.

### C35 · Companion thread permission

- **Destination**  Settings / Connected devices
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/components/PtyAndCompanionPane.tsx at line 190](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/components/PtyAndCompanionPane.tsx#L190) · [Sprint 40.0.8](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.8.md)

Pair a device, allow viewing one thread, refuse steering without permission and revoke access. Stop the stream immediately and recheck after reconnecting.

### C36 · Live viewport and controller actions

- **Destination**  Advanced / Controller
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/views/LiveViewport.tsx at line 387](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/LiveViewport.tsx#L387) · [Sprint 40.0.8](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.8.md)

Inspect a scoped session, exercise cancellation and denied actions, view audit pages and release control. Confirm a disconnected controller cannot keep acting.

### C37 · Voice and UI Assist

- **Destination**  Settings / Accessibility
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/voice-bar.js at line 59](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/voice-bar.js#L59) · [Sprint 40.0.8](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.8.md)

Request microphone access only on demand. Test denial, a draft, readback and keyboard alternatives. Voice cannot sign, approve or replace the final human action.

### C38 · Operations and diagnostic export

- **Destination**  Settings / Diagnostics
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/ops-cockpit.js at line 41](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/ops-cockpit.js#L41) · [Sprint 40.0.8](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.8.md)

Review resource usage and operational alerts. Disconnect the stream, refresh and export redacted evidence. Backups and approvals need separate scoped actions.

### C39 · Presentation and privacy

- **Destination**  Home / Present
- **Review priority**  Critical
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [docs/phase-40/sprint-40.0.8.md at line 10](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.8.md#L10) · [Sprint 40.0.8](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.8.md)

Compare a local demonstration with the public room. Test hide, exit and monitor changes. Public frames must contain no active private draft, wallet address or terminal history.

### C40 · Six historical shortcuts

- **Destination**  Upgrade / Destinations
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/workbench-ui/src/App.tsx at line 70](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/App.tsx#L70) · [Sprint 40.0.9](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.9.md)

Resolve agents, Lobby, tasks, requests, memory and identity into native replacements. Reopen old bookmarks with legacy resources absent. Never introduce a second renderer.

### C41 · Developer examples and old bookmarks

- **Destination**  Resources / Examples
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Explicit
- **Reference**  [docs/phase-40/legacy-deletion-register.md at line 25](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/legacy-deletion-register.md#L25) · [Sprint 40.0.9](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.9.md)

Move or retire standalone test helpers outside the consumer desktop. Identify their supported replacement or a clear retirement notice. Never revive an obsolete paid action.

### C42 · UI Assist and attended work

- **Destination**  Advanced / UI Assist
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/assist.js at line 148](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/assist.js#L148) · [Sprint 40.0.8](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.8.md)

Open a scoped on-screen prompt, verify its target and cancel. Reopen task or session context after disconnect. Require review before an attended operation can resume.

## Integration retests

See X03, X06, X10, X11, X12 in [`cross-surface-journeys.csv`](cross-surface-journeys.csv). Repeat the applicable parts after fixing a failure.

## If a check fails

Mark the exact ID and build as failed or blocked. Preserve safe state, isolate the affected operation, keep the original records and use the last supported recovery path. Fix the smallest confirmed loss, rerun the affected test and connected journeys, and attach independent results. Keep prior plans unchanged. No live action or release approval is granted by this draft.

## 4. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Shipping classic `agent-os-panel/` assets or a legacy renderer in desktop installers | Scope boundary | Already retired in `6.3.0` (`DEL-01`–`DEL-06`); must remain absent |
| Allowing voice or UI Assist to sign, approve, or bypass human confirmation (`C37`, `C42`) | Scope boundary | Permanently forbidden |
| Falling back to plaintext storage when OS keychain is locked or unavailable (`C30`) | Scope boundary | Permanently forbidden |
