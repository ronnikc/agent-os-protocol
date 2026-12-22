<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 42.0.8 | Connected journeys and final retirement audit (`v6.5.0`)

[Phase overview](README.md) · [Prev: Sprint 42.0.7](sprint-42.0.7.md) · [Next: Sprint 42.0.9](sprint-42.0.9.md) · [Acceptance & Testing](acceptance-and-testing.md)

## 1. Sprint Metadata & Agent Assignment

- **Release Target:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Suggested Owner:** Cross-product QA and design reviewers
- **Entry Gate:** Review the prior checkpoint and evidence from sprint 42.0.7. Use the frozen baseline and a separate candidate ledger. Preserve all earlier gates.
- **Dependencies:** Checkpoint 3 (`42.0.7`) closed, single pinned candidate build, `J01`–`J08`, Phase 39 goals, `D01`–`D14`, `W01`–`W15`, Phase 41 453-row `website-coverage-ledger.csv`, `cross-surface-journeys.csv` (`X01`–`X12`).
- **Preserved Standards:** Three permanent UX principles ([`docs/ux-standard.md`](../ux-standard.md)), revised root [`DESIGN.md`](../../DESIGN.md) (visual/interaction rules only), Apache-2.0, Browse-Only `$0` defaults, locked `6.1.0`–`6.4.0` plans unchanged, draft PR `#647` untouched.

| Role | Responsibility |
|---|---|
| **Cross-Product QA & Design Reviewers** | Execute all 12 connected cross-product journeys (`X01`–`X12`) reusing all 104 IDs, reconcile all 453 website rows (`X12`), and audit cross-surface `DESIGN.md` consistency |
| **Release & Retirement Auditor** | Verify complete `6.3.0` desktop and `6.4.0` cross-surface legacy retirement across web, hosted Lobby/Panel, caches, `?legacy=1` query params, bookmarks, and installers |
| **Accessibility Specialist** | Conduct full cross-surface WCAG 2.1 AA, keyboard/focus, actual screen-reader (NVDA/VoiceOver), `200%` zoom, reduced motion, and `320`/`390`/`768`/`1366`/`1440px` audit |

## 2. Repository Verification Gates (Gate -2 Contract)

- **C.1 API Contract Trace:** Trace all cross-surface handoffs across Website, Launch, Wallet, Services, Marketplace, Hosted Lobby, `/panel`, Companion, CLI, and Desktop (`X01`–`X12`), verifying canonical URLs, safe bookmark redirects, and zero legacy routes (`?legacy=1`).
- **C.2 Form Completeness Gate:** Verify end-to-end forms touched in `X01`–`X12` preserve safe drafts across navigation/reconnect, enforce entity/revision checks, block duplicate writes, and keep cancellation non-destructive.
- **Pagination unwrap (R-23):** Verify cross-surface paginated views (catalog, roster, bids, history, notes, provenance) unwrap paginated APIs consistently (`.data ?? []`, `R-23`) with zero dropped items or cross-room spillover.
- **Error parsing pattern:** Verify injected stale revisions, interrupted connections, revoked permissions, unsupported features, and stale upgrade caches surface plain-language `error.message` recovery without unauthorized writes or legacy fallback.
- **Button loading/disabled state:** Verify double-tap and replay resistance (`disabled={saving}` / `disabled={loading}`) across checkout (`X04`), hire (`X08`), publication (`X11`), and revocation (`X10`).
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist verifies WCAG 2.1 AA end-to-end across all surfaces at `320`, `390`, `768`, `1366`, and `1440` CSS px plus native minimums, `200%` zoom, reduced motion, dark/light themes, and separate human NVDA/VoiceOver testing.

## 3. Scope, Setup, Recovery & Acceptance Checks

## Setup

Use a single pinned candidate, the original J and D suites, measured hosted scenarios, the website coverage file, an isolated network fixture and the actual supported clients. Expand every applicable run across permissions, accessibility and reconnect conditions.

## Work and observable outcome

Run X01–X12 in [`cross-surface-journeys.csv`](cross-surface-journeys.csv). Compare visible status, role, scope, decision consequence and final result across each handoff. Confirm website content, developer onboarding, roster and expert commands. Verify safe old URL handling with classic resources absent. Test from a fresh profile and with existing data.

## Failure and recovery

Inject a stale revision, interrupted connection, revoked permission and unsupported feature. Test a stale cache after upgrade. Ensure no unauthorized work, data crossover, repeated write or fallback to an older UI. Run the original performance, privacy and usability budgets again.

## Completion evidence

Require zero unowned capabilities and complete review of website routes and product controls. Attach the accessibility and first-time evidence with exceptions disclosed. Bind failures to a sprint and rerun all affected connected journeys after corrections.

## Connected tests

### X01 · Discover and try a service

Website → roster → Services → free preview → return

J01 · Phase 41 · A19 A21 A24 B18

Find an agent, its skills, department or team and a relevant service. Inspect its output without signing in, then return to the same filters.

Try an unsupported rail and a disconnected provider. Keep preview separate from live purchase and never prompt for credentials to view the example.

**Evidence**  First-step observation, visible example status, zero writes and original selections.

### X02 · Open the wallet directly

Wallet → Launch → Wallet → Launch

J02–J04 · A01 A02 A03 A04 A05 A06 A07 A09 A10 A11

Begin at the standalone wallet with no launcher, then with an existing local account. Choose the right action, complete the trusted return, create an agent and restore a synthetic backup in a clean profile.

Cancel the handoff, try a wrong passphrase, reopen the same wallet and attempt a different replacement. Check for stale browser tabs and unverified backups.

**Evidence**  One ordinary unlock prompt, restored public identity and unchanged existing wallet on failure.

### X03 · Understand spending and return funds

Launch → funding → signer → history

J05 · D09 · A08 A12 A13 A14 A15 A27 A32 A33 C28 C30

Switch funding sources, inspect a direct and sponsored quote, explain who pays the fee and decline both. Review a synthetic owner return including the full cost.

Change recipient or network before approval and simulate a response lost after dispatch. Do not permit another transfer before checking the first.

**Evidence**  Zero debit on declines, one original lookup after interruption, masked source, owner destination and updated status.

### X04 · Recover one order

Services → Orders → delivery → support

J06 · A18 A24 A28 A29 A30 A31 A34 A35 B17

Find the service by chain and budget. Add and remove a cart item, cancel a scheduled test task, then double-tap a controlled order, close the tab on reply loss and resume from Launch. Recover original delivery. Reopen the same support case after the listing disappears.

Switch to a sponsor or unrelated buyer, then simulate an unavailable artifact. Deny access without leaking the result. Do not create a refund or a second order.

**Evidence**  Original order, one charge and one execution in a test fixture, distinct support and refund states, denial trace.

### X05 · Create an original service

Desktop → Learning Studio → My Services → Marketplace → second device

J07 · D04–D08 · A10 A20 A21 A25 A26 A27 C07 C18 C19 C20 C22 C23 C26 C43

Use an agent with its own ID. Define an original job, run a measured trial, publish the tested version privately and invoke it from an authorized second device.

Edit the revision after passing. Require retesting before promotion, then revoke access and roll back the effective revision. Confirm the old caller loses access.

**Evidence**  Agent, job, test and effective revision binding, two-device denial and earlier order continuity.

### X06 · Demonstrate a live public room

Website → public Lobby → /panel → task → Presenter Mode → exit

Phase 39 · Phase 41 · B01 B02 B03 B06 B15 B16 B22 B23 B24 B25 C39

Use a new browser profile at both Panel URLs. Find team, task, author and result in under a minute. Enter manual and timed presentation, then exit.

Delay the roster, change rooms, expire the session and use Escape. No false empty state, cross-room data, private first frame or restricted exit view.

**Evidence**  URL and asset trace, timing, masked role-safe recording and a separate read-only check of the actual deployed revision.

### X07 · Change roles safely

Lobby → private invite → Panel → manage → leave

Phase 39 · B04 B05 B06 B07 B08 B09 B10 B11 B12 B13 B14 B17

Exercise all six roles, private discovery, invitation acceptance, provider or repository selection, approval history, quarantine and restoration in a test room.

Expire membership with a form and a delayed response open. Reject a stale submission. A public visitor cannot infer the private room name or prior administration settings.

**Evidence**  Server authorization results, no private content in public responses, refreshed scope and cancellation outcome.

### X08 · Hire against the intended terms

Marketplace → listing → bid → commitment → evidence

Phase 39 · D08 · A19 A20 A21 A22 A23 B18 B19 B20 C24 C25 C27

Draft a bounty, publish to a controlled workspace, withdraw one bid, review another and follow its terms into the permitted client. Inspect related history and package provenance.

Change terms before acceptance, hide a listing and revoke an artifact separately. Keep any unsupported funding or dispute action unavailable and retain history.

**Evidence**  Terms revision, successful withdrawal and denial of stale hire. Demonstrate dispute evidence or the documented read-only restriction.

### X09 · Install, migrate and restore

Website → installer → desktop → work → recovery

D01–D06 · D10 · D12–D14 · C01 C02 C03 C04 C05 C06 C08 C09 C10 C11 C12 C13 C14 C15 C16 C17 C18

Test clean and upgraded Windows, macOS and Linux profiles. Check the 6.4.x predecessor plus the earlier required upgrade paths. Restore a task, attachment, consent, model choice, learned skill and schedule.

Interrupt migration and restart offline. Ensure no duplicated runtime or work, broadened grants, silent training, lost data, unintended cloud use or stale attachment.

**Evidence**  Installer and OS details, before and after record comparisons, rollback and separate physical hardware results.

### X10 · Control active work

Tray → Approvals → controller → companion → relaunch

J08 · D09–D11 · A32 A33 B21 C21 C29 C30 C31 C34 C35 C36 C37 C38 C39 C42

Decline a request, review paused delegation, pause background work, take control, stop a session and revoke one thread on the companion. Check accessibility alternatives and privacy.

Deny storage and microphone access. Reconnect the revoked device, open an expired approval link and restart. Nothing may run twice or gain a new grant.

**Evidence**  Native menu state on each platform, operation counts, effective revocation, redacted diagnostics and accessible alternatives.

### X11 · Recover a developer workflow

Website → GitHub → CLI → desktop → workspace → recovery

D12–D14 · Phase 41 · A16 A17 A36 C03 C32 C33 C34 C38 C40 C41

Find deployment prerequisites and exact clone, install, build, run and supported self-host instructions. Verify commands in a clean local environment against the tagged sources. Exercise gateway preview, worktree selection and recovery with a disposable local remote.

Change the revision, lose a reply and block a duplicate push. Cancel a gateway update. Try stale bookmarks and the former helper URLs without old bundles. Never deploy to a public system in this check.

**Evidence**  Working prerequisites, isolated command transcript, restored config, existing publication and six native destinations.

### X12 · Verify the public product and retirement

Website → product pages → resources → hosted and installed clients

Phase 41 · D14 · A09 B01 B02 B23 C03 C40 C41

Reconcile every website inventory row. Check Features, GitHub, roster, teams, skills, CLI, SDKs, self-hosting, news, downloads, release metadata and Lobby navigation. Compare the shared visual system across all surfaces.

Use deleted paths, legacy query parameters, old cache entries and public deep links. Verify safe handoffs, no second renderer or unreachable supported feature, no private handoff parameters and no stale release claims.

**Evidence**  Source-to-route and destination-to-source report, retired asset manifest, metadata and link checks, keyboard, screen reader and visual review.

## If a check fails

Mark the exact ID and build as failed or blocked. Preserve safe state, isolate the affected operation, keep the original records and use the last supported recovery path. Fix the smallest confirmed loss, rerun the affected test and connected journeys, and attach independent results. Keep prior plans unchanged. No live action or release approval is granted by this draft.

## 4. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Deploying to a public production system during `X11` developer verification | Scope boundary | Isolated local environment and disposable local remote only |
| Merging automated pass rates with moderated `>= 9/10` human usability or hardware checks | Scope boundary | Keep `J01`–`J08`, `D01`–`D14`, `W01`–`W15`, and human AT evidence strictly separate |
| Shipping any legacy runtime, legacy-only action, or compatibility switch in `6.5.0` | Scope boundary | Permanently forbidden; desktop retired in `6.3.0`, cross-surface in `6.4.0` |
