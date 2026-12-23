<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Release handoffs for the 6.5.0 review

[Phase overview](README.md) · [Execution order](execution.md) · [Acceptance](acceptance-and-testing.md) · [Evidence](release-evidence-ledger.md)

Use this checklist to reconcile releases. The original phase plans, order and approval boundaries stay in effect. The team shipping each release owns its defects. Keep a redacted record of each handoff in the relevant PR or release evidence. Phase 42 reconciles those records once 6.4.0 has shipped and been verified.

## What each release passes forward

| Release | Evidence to collect before moving on | Recheck in 6.5.0 |
| --- | --- | --- |
| [6.1.0](../phase-38/acceptance-and-testing.md) | J01–J08, wallet selection through upgrade and relaunch, exact backup recovery, browse-only defaults, creator and buyer results, interrupted order, desktop wallet approval and quit. | X01–X05, X10. Recheck access after changing accounts, losing a reply and revoking the second device. |
| [6.2.0](../phase-39/acceptance-and-testing.md) | Both Panel URLs and the Lobby in a fresh profile, six server-authorized states, room changes, degraded startup, timed meeting, safe exit and post-deployment results. | X06–X08. Recheck every role when the website or hosted shell changes. |
| [6.3.0](../phase-40/installed-acceptance-matrix.md) | Installed D01–D14 evidence and separate W01–W15 records. Preserve consent, receipts, revocation, service revisions, learning choices and recovery. Record desktop cutover and removal as separate decisions. | X03, X05 and X08–X12. Test the real compact wallet as well as the full workspace on each supported OS. |
| [6.4.0](../phase-41/user-journeys.md) | W64-01 through W64-20, refreshed website ledger, catalog sources after relocation, verified developer setup, hosted continuity, removal checks and a tested rollback target. | X01–X06 and X09–X12. Require a result for every W64 entry and every carried-forward website row. |
| [6.5.0](execution.md) | Reconcile all changes since the baseline, then review the exact candidate independently. Fix losses in the supported UI. Record final head, merged tree, package digests and later deployed revisions separately. | The 104 capabilities and 12 connected journeys are the starting set. Append newly discovered actions and preserve earlier IDs. |

## Keep decisions in the correct order

1. **Before merge.** Check what a merge will deploy. The [deployment workflow](../../.github/workflows/deploy.yml) includes path-filtered pushes on main and version tags. A wallet or shared package change can reach users on merge. Confirm authorization for the actual deployment impact, record the affected services and test rollback. If a change must stay off production, stage it behind the project's deployment controls before merging.
2. **Candidate.** Run controlled tests on the exact build. Exercise the read-only probe against the candidate environment. Record any observation of an older production build as baseline only. Split B24, X06 and X12 into candidate and deployed records. A passing staging result leaves production verification pending. Carry the same distinction into the Phase 39 meeting checkpoint.
3. **After authorized deployment.** Match each client to the deployed build and its server. Recheck Lobby, both Panel URLs, task navigation, order lookup, current wallet UI and website entry paths that changed. Record timestamp, revision, relevant deployment job and observed outcome per surface. A skipped wallet deployment, old cached client or healthy API alone cannot close a UI check. Resolve a failed deployment before advancing. Record release, deployment and announcement decisions separately.
4. **Evidence reuse.** Keep canonical IDs. Add rows per artifact, role, device and stage. Attach the exact SHA, artifact digest where applicable, environment, observed outcome, reversal or recovery, effect count, evidence reference and reviewer. Recheck the exact release artifact if versioning, packaging or deployment changes what was tested. Retain the prior record.

## Checks that cross release boundaries

### Wallet, Orders and creator

- Verify a disposable 6.0.0 wallet, a new wallet and two named wallets after switching, closing, restarting and restoring the exact file. Test an aborted save across stores and a stale second tab. The selected account, network, displayed identity and actual operation must agree. Restoring data cannot restore revoked authority. Distinguish file readability, exact-file verification and current account authority.
- For J06 and X04, follow the same purchase from Services to Orders in Launch, Marketplace and the isolated wallet, then through the installed client where supported. Use the original operation ID and verify one payment, one provider execution and the original bytes. Check an unavailable artifact, unauthorized access and account changes. Preserve independent payment, delivery and recovery status. Keep wallet secrets and signing authority within the signer.
- For J07 and X05, a free preview is one step. Create a non-template service using a trained agent and its own ID, complete a test-workspace publication, discover it as a different buyer, complete a controlled purchase, inspect the order and earnings, then pause the offer. Test the updated revision independently and deny superseded permissions. Preserve separate two-device evidence for D08 and W14.
- Exercise a stale browser tab, an older installed client, a current server and a service worker update during a pending order or invitation. A supported pair must resume the same action. An incompatible combination must explain the required update and preserve recovery without a second submission.
- Test external adapter fixtures without a live payment. Keep live partner, settlement and escrow evidence separate and conditional. Preserve Browse-Only with $0 spending, user-provided models, opt-in learning and the isolated wallet origin.

### Hosted roles, installed clients and retirement

- Recheck signed-out visitor, guest, unaccepted invite, member, owner and administrator against the service, including access loss during a pending action. Ensure Presenter Mode, shared links, errors, cached pages and exit screens contain only permitted information. Repeat the demonstration in under 60 seconds.
- For [desktop deletion](../phase-40/legacy-deletion-register.md), distinguish D14 rehearsal on disposable candidate packages from final D14 evidence. Before default cutover require migration, recovery, workflow parity and rehearsal evidence. Record owner approval for cutover. Verify the cutover build, then inspect each deletion build and merged package after the separate deletion PR. Only the final desktop artifact can close desktop removal. Track hosted removal separately at 41.0.8.
- At [website retirement](../phase-41/retirement-ledger.md), verify every consumer of the moved roster and preset files, including generated pages, SDK and CLI paths, packaging and hosted routes. Test stale caches, former query switches, both Panel URLs and six desktop bookmarks after classic assets are absent. Keep the isolated data migration reader independent of any renderer.
- Inspect the actual [rollback target](../phase-41/rollout-and-rollback.md) before 6.4.0 retirement. A 6.3.x Lobby build may still serve the classic Panel. Reject any target that can activate the retired renderer, including through an old URL or cached asset. Pre-stage a verified modern-only recovery build with compatible data and APIs. If none qualifies, pause the affected deployment until a safe recovery build passes. Rehearse the same restrictions against the selected 6.4.x target for 6.5.0.
- For installed upgrades, include the immediately preceding shipped release and retain the historical paths specified by D13 and W15. Use disposable copies and preserve the original profile. Test interrupted upgrade, restore, relaunch and refusal of incompatible downgrade. Include a mixed-version second device for private-service access where supported.

## Coverage and release evidence

| Phase 41 IDs | Phase 42 retest | Outcome that must remain observable |
| --- | --- | --- |
| W64-01, W64-15, W64-18, W64-19 | X01, X11, X12 | Comprehension, GitHub access, complete searchable catalog and feature discovery. |
| W64-02 through W64-06 | X06, X07 | Public demonstration, direct guest entry, interruption, presenter privacy and synthetic quote exercise. |
| W64-07 through W64-09 | X02 through X05 | Creator, buyer, account trust and order recovery. |
| W64-10, W64-11, W64-16, W64-17 | X09, X11 | Correct installer, resources, CLI clone, build, first run and local deployment with persistent data. |
| W64-12 through W64-14, W64-20 | X12 and all affected paths | Inclusive layout, measured performance, privacy, legacy removal and complete content reconciliation. |

Report unaided first-step discovery and unaided end-to-end completion separately for each applicable web journey. Preserve the Phase 38 target of at least 9 of 10 for each applicable journey. Report n/N, timing, first wrong turn and assistance, including incomplete samples. Keep human screen-reader, OS and hardware observations separate from CI. Preserve the original W01–W15 assignments and record the actual tester and device, including any explicit deferral. Report signing, notarization and updater readiness independently of checksum verification.

At 42.0.0, pin the inventory scanner revision or checksum, input paths, exclusions, command and baseline. If the external reference bundle is unavailable, reconstruct a reviewed equivalent and reconcile differences before claiming reproducibility. Check all additional roots listed in the [phase overview](README.md), including the server, CLI, callback, auditor portal, app showcase and desktop bootstrap. Discover new roots at the shipped commits. Walk dynamic controls, commands, shortcuts and hidden states. Treat the two 453-row lists as independent inventories. Preserve the original website rows and record additions, replacements and removals explicitly.
