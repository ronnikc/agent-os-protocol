<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 42.0.3 | Hosted entry, role changes and room controls (`v6.5.0`)

[Phase overview](README.md) · [Prev: Sprint 42.0.2](sprint-42.0.2.md) · [Next: Sprint 42.0.4](sprint-42.0.4.md) · [Permissions & Recovery](permissions-and-recovery.md)

## 1. Sprint Metadata & Agent Assignment

- **Release Target:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Suggested Owner:** Lobby, hosted Panel and server maintainers
- **Entry Gate:** Review the prior checkpoint and evidence from sprint 42.0.2. Use the frozen baseline and a separate candidate ledger. Preserve all earlier gates.
- **Dependencies:** Checkpoint 1 (`42.0.2`) closed, Phase 39 startup & six-role fixtures (`apps/lobby-web/`, `packages/lobby-server/`, hosted Panel).
- **Preserved Standards:** Three permanent UX principles ([`docs/ux-standard.md`](../ux-standard.md)), revised root [`DESIGN.md`](../../DESIGN.md) (visual/interaction rules only), Apache-2.0, Browse-Only `$0` defaults, locked `6.1.0`–`6.4.0` plans unchanged, draft PR `#647` untouched.

| Role | Responsibility |
|---|---|
| **Lobby, Hosted Panel & Server Maintainers** | Verify all 18 checks (`B01`–`B17`, `B25`), including 7 `Add a case` items (`B04`, `B05`, `B08`, `B10`, `B12`, `B13`, `B14`) and `#754` `/panel` entry |
| **Security & RBAC Verifier** | Verify all six server-enforced access states (`signed-out`, `guest`, `invited`, `member`, `owner`, `admin`), live revocation (`B05`), and zero private leaks |
| **Accessibility Specialist** | Verify Lobby and Panel keyboard navigation, room-switch live announcements, modal focus traps, `320`–`1440px` layouts, and `200%` zoom |

## 2. Repository Verification Gates (Gate -2 Contract)

- **C.1 API Contract Trace:** Trace canonical `/panel` -> `/panel/` entry (`B02`), delayed roster & room switching (`B01`), private room creation/discovery (`B04`), management sign-in & live revocation (`B05`), six-role capability matrix (`B06`), invites/M-of-N (`B07`), provider/GitHub/workspace limits (`B08`–`B11`), quarantine/delete (`B12`), wallet links/cards (`B13`–`B14`), messages/tasks/approvals (`B15`–`B17`), and SSE/event reconnect (`B25`).
- **C.2 Form Completeness Gate:** Verify room creation, invite, provider/GitHub binding, spend-limit, quarantine/delete, message attachment, task, and approval forms enforce server entity checks, required fields, oversize-attachment rejection, safe cancellation, and stale-write rejection.
- **Pagination unwrap (R-23):** Verify paginated room rosters, task lists, approval queues, activity feeds, and audit logs unwrap paginated responses cleanly (`.data ?? []`, `R-23`) and preserve active filters across refresh.
- **Error parsing pattern:** Verify delayed responses, stream gaps, revoked sessions, missing adapters, and rejected saves present plain-language `error.message` states, never fabricate `0` or empty rosters, and preserve prior limits on failure.
- **Button loading/disabled state:** Verify room management, stop-one/stop-all, invitation accept, quarantine/delete, message send, and approval decisions enforce `disabled={saving}` / `disabled={loading}` and prevent duplicate approvals or double sends.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist verifies WCAG 2.1 AA across Lobby and Panel (keyboard-only, focus restoration after dialogs/room switch, screen-reader status announcements, `200%` zoom, reduced motion, `320`–`1440px`), preserving Phase 39 p75 `<= 2.5s` first content and `< 10s` stall recovery.

## 3. Scope, Setup, Recovery & Acceptance Checks

## Setup

Use the Phase 39 startup tests and six role fixtures. Prepare two public rooms, one private room, a revoked invitation and a simulated delayed roster.

## Work and observable outcome

Load /panel and /panel/ from a clean profile. Verify the canonical redirect, URL context and asset loading. Open team, task, owner and result. Reconnect while switching rooms. Exercise management actions with scoped test identities. Confirm the effective state against the server.

## Failure and recovery

Test an older response arriving last, a stream gap, subscription revocation and membership loss during editing. Check both the visible interface and permitted API responses in the controlled test environment. Ensure a visitor sees neither restricted details nor a misleading empty roster.

## Completion evidence

Supply timing traces, role by action matrix, masked event evidence and access-change results. Retain the Phase 39 cold first meaningful content target of at most 2.5 seconds at p75 on the specified laptop and recovery controls within 10 seconds of a stall.

## Individual acceptance checks

### B01 · Startup and room switching

- **Destination**  Lobby / Connection
- **Review priority**  Standard
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [apps/lobby-web/app.js at line 537](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L537) · [Sprint 39.0.1](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.1.md)

Delay the first response, change rooms twice and release the oldest response last. Distinguish loading, confirmed empty, offline, stale and expired. A prior room never replaces the active one.

### B02 · Panel entry and links

- **Destination**  Lobby / Open Panel
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [agent-os-panel/index.html at line 353](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/index.html#L353) · [Sprint 39.0.1](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.1.md)

Open /panel, /panel/, a deep link and a bookmark after upgrade. Verify assets and room identity. The replacement may redirect old URLs but must never restart the legacy renderer.

### B03 · Observe a public team

- **Destination**  Lobby / Overview
- **Review priority**  Standard
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [apps/lobby-web/app.js at line 500](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L500) · [Sprint 39.0.2](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.2.md)

Separate global counts from the selected room. Trace one task to its owner and result in under a minute. Suppress private content in counts, errors and links.

### B04 · Room creation and private discovery

- **Destination**  Lobby / My rooms
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Add a case
- **Reference**  [apps/lobby-web/index.html at line 161](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/index.html#L161) · [Sprint 39.0.2](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.2.md)

Create a private test room with an admission rule. Confirm visibility, allowed accounts, private discovery and an expired invite. A public visitor sees no private names.

### B05 · Management sign-in and session change

- **Destination**  Lobby / Sign in
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/lobby-web/app.js at line 744](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L744) · [Sprint 39.0.3](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.3.md)

Use wallet and passkey fixtures. Revoke membership while the management page is open. Clear private data and stop in-flight privileged actions before re-entry.

### B06 · All six access states

- **Destination**  Panel / Access
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [docs/phase-39/security-and-permissions.md at line 14](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/security-and-permissions.md#L14) · [Sprint 39.0.3](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.3.md)

Test signed-out, guest, invited, member, owner and admin. An invitation alone cannot reveal private content. Server capabilities decide each action. A role selector belongs only in the lab.

### B07 · Team invitations and sign-off

- **Destination**  Panel / Team and access
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [apps/lobby-web/app.js at line 3018](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L3018) · [Sprint 39.0.3](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.3.md)

Show invite role, single use, expiry and acceptance. Explain M-of-N progress and pending decisions. No duplicate approval or role escalation after reloading.

### B08 · Provider credentials and scope

- **Destination**  Panel / Connections
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Add a case
- **Reference**  [apps/lobby-web/app.js at line 968](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L968) · [Sprint 39.0.3](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.3.md)

Choose provider and allowed agents, show masked state, revoke and refresh. Hidden administrator fields stay out of visitor, member and presenter responses.

### B09 · Hosted agents and stop controls

- **Destination**  Panel / Hosted runs
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/lobby-web/app.js at line 968](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L968) · [Sprint 39.0.3](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.3.md)

Review launch scope and distinguish stop one from stop all. Cancel once, then verify the actual status after a delayed response. Deny team-wide actions to a member.

### B10 · Repository and branch selection

- **Destination**  Panel / GitHub
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Add a case
- **Reference**  [apps/lobby-web/app.js at line 968](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L968) · [Sprint 39.0.3](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.3.md)

Choose an installation, repository and branch. Reconnect after revocation, discard stale selection and confirm the source revision before launch.

### B11 · Cloud providers and spend limits

- **Destination**  Panel / Workspaces
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/hosted-controls.js at line 15](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/hosted-controls.js#L15) · [Sprint 39.0.3](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.3.md)

Review provider readiness, concurrency, time and cost limits. Handle missing adapters, rejected saves and stale workspace state. Preserve prior limits on failure.

### B12 · Quarantine and deletion

- **Destination**  Lobby / Management
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/lobby-web/app.js at line 906](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L906) · [Sprint 39.0.3](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.3.md)

Compare reversible quarantine with irreversible deletion. Show affected room, authority and consequences. Test dismissal, lack of permission, restoration and independent audit history.

### B13 · Wallet links and agent locks

- **Destination**  Panel / Linked accounts
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/lobby-web/app.js at line 3047](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L3047) · [Sprint 39.0.3](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.3.md)

Identify the scoped agent, chain and active lock. Refresh after account change or expiry. A visible balance or connected account does not authorize a payment.

### B14 · Agent card and registration

- **Destination**  Lobby / Agent details
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Add a case
- **Reference**  [apps/lobby-web/app.js at line 240](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L240) · [Sprint 39.0.4](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.4.md)

Inspect an agent’s card, owner, network and registry status. Keep hosted issuance, pending mint and finalized registration distinct. Hide private identifiers in presentation.

### B15 · Compose messages and attachments

- **Destination**  Panel / Messages
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/index.html at line 234](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/index.html#L234) · [Sprint 39.0.4](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.4.md)

Choose a permitted room and recipient, preview a file and remove it. Reject oversize attachments. Retry after interruption without sending twice or crossing rooms.

### B16 · Task operations and dependencies

- **Destination**  Panel / Work
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/tasks.js at line 141](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/tasks.js#L141) · [Sprint 39.0.4](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.4.md)

Create and assign work, inspect dependency status, filter, reopen and check the deliverable. Block an outdated update and return to the same filter and task.

### B17 · Decision receipts

- **Destination**  Panel / Approvals
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/requests.js at line 54](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/requests.js#L54) · [Sprint 39.0.4](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.4.md)

Open the original terms, review the actor and effect, decline or approve and recover the existing receipt. A changed request needs a fresh review.

### B25 · Resuming activity after disconnect

- **Destination**  Panel / Activity
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/control-plane-live.js at line 49](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/control-plane-live.js#L49) · [Sprint 39.0.4](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.4.md)

Interrupt the event stream, rejoin once and mark any gap. Show whether the snapshot is current. Never duplicate decisions, leak private events or mix rooms.

## Integration retests

See X04, X06, X07, X12 in [`cross-surface-journeys.csv`](cross-surface-journeys.csv). Repeat the applicable parts after fixing a failure.

## If a check fails

Mark the exact ID and build as failed or blocked. Preserve safe state, isolate the affected operation, keep the original records and use the last supported recovery path. Fix the smallest confirmed loss, rerun the affected test and connected journeys, and attach independent results. Keep prior plans unchanged. No live action or release approval is granted by this draft.

## 4. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Shipping a client-side role switcher in production Lobby or Panel | Scope boundary | Strictly lab-only; server capabilities enforce all six roles |
| Reactivating legacy hosted Panel renderer on `/panel` or old bookmarks | Scope boundary | Permanently forbidden (retired in `6.4.0` `DEL-07`) |
| Treating fixture checks as post-deployment live probes | Scope boundary | Post-deployment probe tracked separately in `B24` |
