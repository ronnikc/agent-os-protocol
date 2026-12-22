<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 42.0.4 | Hosted collaboration and presentations (`v6.5.0`)

[Phase overview](README.md) · [Prev: Sprint 42.0.3](sprint-42.0.3.md) · [Next: Sprint 42.0.5](sprint-42.0.5.md) · [Checkpoint 2](execution.md#checkpoint-2)

## 1. Sprint Metadata & Agent Assignment

- **Release Target:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Suggested Owner:** Collaboration, web shell and accessibility maintainers
- **Entry Gate:** Review the prior checkpoint and evidence from sprint 42.0.3. Use the frozen baseline and a separate candidate ledger. Preserve all earlier gates.
- **Dependencies:** Sprint `42.0.3` evidence, Phase 39 meeting script, cached public shell (`apps/lobby-web/sw.js`), inspection companion (`apps/lobby-web/companion.html`), Presenter Mode.
- **Preserved Standards:** Three permanent UX principles ([`docs/ux-standard.md`](../ux-standard.md)), revised root [`DESIGN.md`](../../DESIGN.md) (visual/interaction rules only), Apache-2.0, Browse-Only `$0` defaults, locked `6.1.0`–`6.4.0` plans unchanged, draft PR `#647` untouched.

| Role | Responsibility |
|---|---|
| **Collaboration, Web Shell & Accessibility Maintainers** | Verify all 7 checks (`B18`–`B24`), including 5 `Add a case` items (`B18`–`B22`), Presenter Mode (`B23`), and separate deployed-probe readiness (`B24`) |
| **Independent Reviewer (Checkpoint 2)** | Independently verify `< 60s` meeting walkthrough, six-role boundaries, stale-terms hire rejection (`B19`), companion disconnect (`B21`), offline cache hygiene (`B22`), and Presenter privacy (`B23`) |
| **Accessibility Specialist** | Verify Presenter Mode `Escape`/pause/step keyboard controls, companion mobile ergonomics (`320`/`390px`), reduced motion, and screen-reader output |

## 2. Repository Verification Gates (Gate -2 Contract)

- **C.1 API Contract Trace:** Trace room-scoped Marketplace handoff (`B18`), listing/bid/withdrawal/hire terms-digest check (`B19`), read-only historical activity (`B20`), companion pairing/disconnect (`B21`), service-worker public-only cache (`B22`), Presenter Mode transitions (`B23`), and post-cutover clean-browser probe contract (`B24`).
- **C.2 Form Completeness Gate:** Verify bid withdrawal/acceptance, listing save, and companion disconnect controls validate terms revision digest, required fields, entity scope, and safe cancellation before state changes.
- **Pagination unwrap (R-23):** Verify paginated Marketplace provider lists, active bids (`B19`), and historical activity (`B20`) unwrap responses cleanly (`.data ?? []`, `R-23`) and preserve pagination state across selection/return.
- **Error parsing pattern:** Verify changed terms, disconnected companions, offline account switches, and mid-presentation access expiry display plain-language `error.message` notices and return cleanly to a permitted public view.
- **Button loading/disabled state:** Verify bid accept/withdraw, companion disconnect, and Presenter playback toggles enforce `disabled={loading}` / `disabled={saving}` so exactly one hire record is created and disconnected streams stop immediately.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist verifies WCAG 2.1 AA for Presenter Mode (`Escape`, pause/resume for reduced motion, focus return on exit), mobile companion (`320`/`390px`), meeting laptop (`1366×768`), desktop (`1440px`), `200%` zoom, and screen-reader clarity.

## 3. Scope, Setup, Recovery & Acceptance Checks

## Setup

Use the existing hosted meeting script, cached public assets, a sample listing with a revision and an inspection-only companion. Include a fresh visitor and a returning owner.

## Work and observable outcome

Complete the task and result walkthrough in under a minute. Compare listing, bid, withdrawal and hire to their terms. Reopen a historical record. Move from personal work into manual and timed Presenter Mode, then return to the same permitted context. Test the public companion and offline shell separately.

## Failure and recovery

Change the terms after selection. Disconnect a companion. Switch accounts while offline and lose permission mid-presentation. The old terms cannot bind a new hire. The disconnected device receives no new private data. The exit screen contains no restricted content.

## Completion evidence

Provide the meeting recording using synthetic content, role evidence, stale-state behavior and the two canonical URL checks. Use a controlled environment first. The later read-only deployed probe must identify the actual revision and be labeled separately. Close checkpoint two after review of the public view.

## Individual acceptance checks

### B18 · Services and specialist handoff

- **Destination**  Lobby / Marketplace
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/lobby-web/app.js at line 2867](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L2867) · [Sprint 39.0.4](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.4.md)

Enter from a specific room, filter the provider list, open a service and return. Preserve scope. Keep guest discovery separate from publishing a specialist profile.

### B19 · Listing, bid and hire lifecycle

- **Destination**  Marketplace / Active bids
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/lobby-web/app.js at line 2802](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L2802) · [Sprint 39.0.4](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.4.md)

Save a listing, inspect the bid, withdraw or accept the matching revision and terms digest. Reject stale terms, preserve pagination and verify exactly one hire record.

### B20 · Historical activity and preview tasks

- **Destination**  Marketplace / History
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/lobby-web/app.js at line 2260](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/app.js#L2260) · [Sprint 39.0.4](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.4.md)

Retain attributable history without reactivating the old preview form. A historical reference or off-chain preview signature is never a new payment or escrow receipt.

### B21 · Companion session and disconnect

- **Destination**  Companion / Pending decisions
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/lobby-web/companion.html at line 137](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/companion.html#L137) · [Sprint 39.0.4](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.4.md)

Show device scope and pending terms with an expiry. A paired inspection session cannot sign. Disconnect clears private data and stops refresh. Hand off to the authorized client.

### B22 · Installed web shell and reconnection

- **Destination**  Companion / Offline
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/lobby-web/sw.js at line 6](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/lobby-web/sw.js#L6) · [Sprint 39.0.4](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.4.md)

Start offline, reopen after a software update and change accounts. Cache public shell assets only. Never replay a private screen, queued signature or stale membership.

### B23 · Presenter mode and safe exit

- **Destination**  Lobby / Present
- **Review priority**  Critical
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [docs/phase-39/sprint-39.0.5.md at line 10](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.5.md#L10) · [Sprint 39.0.5](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.5.md)

Rehearse manual and timed playback, tab hiding, Escape and exit. Distinguish a sample replay from live work. If access expires, return to a permitted public view.

### B24 · Live observation after cutover

- **Destination**  Hosted / Release checks
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [docs/phase-39/sprint-39.0.6.md at line 10](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.6.md#L10) · [Sprint 39.0.6](https://github.com/ronnikc/agent-os-protocol/blob/e51492b780ae1395d50b889c86886cee87241e7e/docs/phase-39/sprint-39.0.6.md)

Use fresh browser profiles to check room changes, Panel variants, degraded recovery and role-safe first paint. Record deployed revision and timestamps. A fixture cannot pass this check.

## Integration retests

See X01, X06, X08, X10, X12 in [`cross-surface-journeys.csv`](cross-surface-journeys.csv). Repeat the applicable parts after fixing a failure.

## If a check fails

Mark the exact ID and build as failed or blocked. Preserve safe state, isolate the affected operation, keep the original records and use the last supported recovery path. Fix the smallest confirmed loss, rerun the affected test and connected journeys, and attach independent results. Keep prior plans unchanged. No live action or release approval is granted by this draft.

## 4. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Counting simulated or fixture runs as passing `B24` live observation after cutover | Scope boundary | Prohibited; `B24` requires a separate read-only probe against actual deployed revision after authorization |
| Allowing an inspection-only companion session to sign transactions | Scope boundary | Permanently forbidden; must hand off to authorized client |
| Caching private screens, queued signatures, or stale memberships in `sw.js` | Scope boundary | Permanently forbidden |
