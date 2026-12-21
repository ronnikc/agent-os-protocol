<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 37 execution order

**Release order** 5.7.0 → 5.8.0 → 5.9.0 → 6.0.0. Work on one release at a time. Begin each implementation on the published predecessor. Stop before versioning for an independent review. All future items below are requirements awaiting evidence.

[Phase overview](README.md) · [Architecture](architecture-spec.md) · [Windows test protocol](windows-learning-acceptance.md) · [Release procedure](../../RELEASING.md)

## v5.7.0

[Sprint 37.5.0](sprint-37.5.0.md) owns the existing Labor Market coordinator, model provenance, Workbench integration and 142 agents, 142 skills and 31 team presets. The release number changes from the original 6.0.0 target. The sprint ID stays stable. The implementation baseline is [#701](https://github.com/ronnikc/agent-os-protocol/pull/701), [#702](https://github.com/ronnikc/agent-os-protocol/pull/702) and [#703](https://github.com/ronnikc/agent-os-protocol/pull/703). Review fixes [#704](https://github.com/ronnikc/agent-os-protocol/pull/704) and [#705](https://github.com/ronnikc/agent-os-protocol/pull/705) are integrated at [9370fd7](https://github.com/ronnikc/agent-os-protocol/commit/9370fd79f86255b71a17ba901fb82fe2b806741d). Use the latest merged plan commit and inspect any later delta.

| Package | Required before preparing the cut | Hold conditions |
|---|---|---|
| 7A integration | Verify exact measurements, damaged-store preservation, fee and USD accounting, bound evidence, restart, two workers, uncertain dispositions, the Phase 37 gates and catalog on integrated main. | Red or skipped mandatory checks, changed artifact accepted, missing reservation, lost evidence or duplicate effect. |
| 7A release surface | Rehearse with synthetic agreements and no funds. Inspect the actual installed Labor Market controls. Verify browse and accurate state. Every incomplete action must be visibly unavailable or confined to an explicitly labeled simulator. | A working-looking control sends partial hire terms, placeholder dispute evidence or invented model measurements, or presents an unverified rail as enabled. Fix before cutting if exposed. |
| Release PR | Use the [release checklist](../../RELEASING.md). Update versions consistently to 5.7.0, including desktop and packaging, release history, changelog, status, examples, product copy, website and label references from the original 37.5.0 work. Inspect the final diff, support matrix and exact-head checks. | A 6.0.0 launch claim, unsupported compatibility claim, enabled unverified payment path, unrelated scope or unreviewed change. |

### Instructions for the release operator

> Prepare v5.7.0 only. Read Sprint 37.5.0 and the 7A checks above on current main. Check existing PRs, tags and published releases first. Verify the two review fixes and every enabled control. If a release blocker appears, stop the cut and return the exact reproduction and affected build. Otherwise prepare the release PR, verify its exact head and merged tree and follow the approved release procedure. Confirm the published version, asset and registry inventory, deployment, install and rollback evidence. Report the release URL, commit and checks. Stop before v5.8.0.

The earlier planning labels 7B–7H move into 5.8.0 with 8A–8G. The feature work stays in those sprints. Follow the [owner installation schedule](#owner-installation-after-publication) for the installed Windows learning run. Report measured gains only after independent review of the actual results.

## How to execute the next releases

1. Choose the single authorized release below. Each row links to its complete sprint contract. Work top to bottom. Split work into focused PRs as needed and keep changes to shared contracts compatible until their consumers migrate. Never treat an existing green test as proof of a new user journey.
2. Read the linked modules and existing checks. First reproduce the missing behavior on the unchanged base. Add regression coverage and retain the original negative cases. Record observed results against all four numbered criteria for each sprint.
3. Submit the release's implementation for independent review before a version bump. Pause a release if a required engineering observation depends on an unavailable device, consent or deployment. Apply the [W01–W13 deferral](#owner-installation-after-publication) before deciding which observations are due. The reviewer tests the combined tree, fixes confirmed defects on separate branches and follows them through CI and merge.
4. After a release decision, the release operator owns versioning and publication. Verify post-publication results before beginning the next release. Do not roll unresolved requirements into a later version without an explicit scope decision.


## Owner installation after publication

**Owner decision, 21 December 2026.** Defer the entire W01–W13 Windows acceptance run until **after v6.0.0 is published and the public Windows installer is verified**. The owner will run it on the AMD Ryzen AI Max+ laptop with Radeon 8060S and 64 GB RAM. No substitute engineering run of W01–W13 is due before 5.8.0, 5.9.0 or 6.0.0. Keep the owner's laptop clean for the published installer.

| When | Who and where | Required record |
|---|---|---|
| Before 5.8.0 | Engineering and independent reviewer | Implementation, regression checks and remaining sprint evidence, including the separate controller benchmark. Mark the installed W01–W13 observations deferred. |
| Before 5.9.0 | Engineering and an independent caller on separate devices | W14 with a separately prepared private service, commercial checks and recovery. No owner test record is required. |
| Before 6.0.0 | Independent reviewers on clean and upgraded engineering profiles | W15 migration, compatibility, W14 regression and distribution rehearsal. Defer the W01–W13 portion of the repeat until after publication. |
| After verified public 6.0.0 | Owner on the Windows laptop | [Run W01–W13](windows-learning-acceptance.md#owner-check-after-600-publication) in order. Capture outcomes, skipped prerequisites, evidence and follow-up defects against the installed build. |

This timing applies wherever a sprint, dependency or exit checklist calls for the same installed observations, including daily work, real training, blind comparisons, two cycles and the owner's private service. Record each as **Deferred by owner until after 6.0.0 publication**. A deferred observation neither blocks a release nor counts as a pass. Keep the original procedures and thresholds for the later run. Do not claim measured learning gains or support for an untested hardware configuration.

All other requirements retain their scope. Continue the independent review and fix sprint, exact-head CI, security, privacy, permission, spending and rollback checks for each release. Fix known defects before release. Neon owns versioning and publication after separate approval.

## v5.8.0

| Order | Sprint | Scope | Demonstration and timing |
|---|---|---|---|
| 1 | [37.6.0](sprint-37.6.0.md) | Windows installation and local inference (7B) | W01–W03 after 6.0.0 publication |
| 2 | [37.6.1](sprint-37.6.1.md) | From verified work to a private training dataset (7C) | W04–W06 after 6.0.0 publication |
| 3 | [37.6.2](sprint-37.6.2.md) | Runnable trainer packages and paired return (7D) | W07–W09 after 6.0.0 publication |
| 4 | [37.6.3](sprint-37.6.3.md) | Prove model gains and switch a daily agent (7E) | W10–W11 after 6.0.0 publication |
| 5 | [37.6.4](sprint-37.6.4.md) | Opt-in continuous improvement (8A) | W12 after 6.0.0 publication |
| 6 | [37.6.5](sprint-37.6.5.md) | Author jobs and verify unfamiliar inputs (8B+8C) | Custom definitions |
| 7 | [37.6.6](sprint-37.6.6.md) | Measured Job Trials and delegated daily work (8D) | Four job families |
| 8 | [37.6.7](sprint-37.6.7.md) | Private specialist revisions from measured trials (8E) | W13 after 6.0.0 publication |
| 9 | [37.6.8](sprint-37.6.8.md) | Team review, private recall and learning rights (8F) | Team feedback |
| 10 | [37.6.9](sprint-37.6.9.md) | Hardware qualification and independently scored rewards (8G) | Device evidence |
| 11 | [37.6.10](sprint-37.6.10.md) | Workbench publication, gateway and companion (7F) | Desktop recovery |
| 12 | [37.6.11](sprint-37.6.11.md) | Controller reliability and installed release evidence (7G+7H) | Engineering Windows checks |

## v5.9.0

| Order | Sprint | Scope | Required demonstration |
|---|---|---|---|
| 1 | [37.7.0](sprint-37.7.0.md) | Private access from a second machine (9A) | W14 |
| 2 | [37.7.1](sprint-37.7.1.md) | Seller Studio listing from a tested revision (9B) | Independent builder |
| 3 | [37.7.2](sprint-37.7.2.md) | Launch, Agent Wallet and Spend Control parity (9C) | Buyer authority |
| 4 | [37.7.3](sprint-37.7.3.md) | One purchase, one paid service invocation (9D) | PayOnce |
| 5 | [37.7.4](sprint-37.7.4.md) | Sub-hiring and evidence-based disputes (9E) | Workbench actions |
| 6 | [37.7.5](sprint-37.7.5.md) | Settlement, fulfillment and escrow recovery (9F) | Independent finality |
| 7 | [37.7.6](sprint-37.7.6.md) | Model provenance and public trust (9G) | Commerce release gate |

## v6.0.0

| Order | Sprint | Scope | Required demonstration |
|---|---|---|---|
| 1 | [37.8.0](sprint-37.8.0.md) | Clean installation, upgrade and safe recovery (6A) | Upgrade matrix |
| 2 | [37.8.1](sprint-37.8.1.md) | Installed migration and verified delivery (6B) | W15 on engineering profiles |
| 3 | [37.8.2](sprint-37.8.2.md) | Usability, accessibility and performance (6C) | Installed product review |
| 4 | [37.8.3](sprint-37.8.3.md) | Catalog integrity and genuine routing quality (6D) | Held-out benchmark |
| 5 | [37.8.4](sprint-37.8.4.md) | Distribution, migration notes and release rehearsal (6E) | Clean consumers |
| 6 | [37.8.5](sprint-37.8.5.md) | Independent acceptance and release decision (6F) | Final decision |

## Coverage across releases

The table assigns remaining work and regression coverage to the original requirements. Keep every existing acceptance criterion unless this release plan explicitly reallocates its timing. Use the original sprint documents for the detailed cases.

| Source | What must still work | Responsible sprints |
|---|---|---|
| [5.0.0 commerce](../agent-wallets-and-payments-plan.md), [escrow](../escrow-lifecycle.md) and 5.0.1 hardening | Launch, identity, x401, wallet and Spend Control, Marketplace, Seller Studio, moderation, strict JSON, complete 413, PayOnce and recovery | 37.7.1–37.7.6, 37.8.1 |
| [5.1.0](sprint-37.1.0.md) | Offline installed Workbench, precise publishing, companion, gateway, Fizzl fixtures | 37.6.0, 37.6.10, 37.7.6, 37.8.0–37.8.2 |
| [5.2.0](sprint-37.2.0.md) and [agent learning](../self-learning.md) | Repository, corrections, skills, data rights, real trainer packages, live serving, measured quality and reversal | 37.6.0–37.6.4, 37.6.9, 37.7.6 |
| [5.3.0](sprint-37.3.0.md) | NOCA isolation, three controllers, takeover, receipt and handback | 37.6.10–37.6.11, 37.8.2 |
| [5.4.0](sprint-37.4.0.md) | Hybrid routing and reuse, team permissions, room recall, defensive and formal checks | 37.6.8–37.6.9, 37.8.1 |
| [5.5.0](sprint-37.4.5-job-trials.md) | Measured trials, daily delegation, verified outcomes and exceptions | 37.6.4–37.6.7 |
| [5.6.0](sprint-37.4.6-agent-services.md) | Existing two job families and private service lifecycle, extended to new families and a stable second device | 37.6.5–37.6.7, 37.7.0, 37.7.3 |
| [Original 37.5.0 contract](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/docs/phase-37/sprint-37.5.0.md) | Coordinator, reputation, proven acceptance, dispute, real transport, public provenance, catalog, launch and integrated evidence | 37.5.0, 37.7.1–37.7.6, 37.8.0–37.8.5 |

## Review and release gates

**Every implementation PR** must name the sprint, behavior, baseline, touched trust boundaries, state migration, test cases and rollback. Check open work and active runs first. Review the latest head and changed dependencies. Avoid parallel fixes of the same defect. Never modify an implementation branch during independent review. Confirm exact heads again after changes. Merge fixes only after required checks pass and review comments are resolved. Verify resulting tree, base delta, integrated checks and applicable automatic deployment. Inspect skipped steps, mock providers, ignored platforms and advisory exceptions individually.

**Security and privacy** apply to every entry point. Document the principal, object, tenant, workspace, audience, required action and receipt for each read and mutation. Test absent, wrong, stale and revoked authority and cross-workspace access with disposable fixtures. Revalidate on retry, background work and reconnect. Verify no unauthorized read, write, model call, grant or spend. Protect local origins, loopback model connections, isolated keys, bounded input and resource use. Inspect redacted logs, attachments, telemetry and backups. Test partial writes, concurrent workers, lost responses, ledger recovery, rights withdrawal and restore. Block on data leakage, elevated authority, unexplained financial effects, unresolved security findings affecting the release or failed mandatory checks. Preserve Apache-2.0 and review transitive dependencies, model and data rights separately.

**Evidence levels** are offline fixture, loopback with scripted replies, measured local model, installed hardware, independently observed external test and production observation. Keep the actual level per row. Scripted responses can test state transitions. They cannot establish model quality, physical-device performance, independent delivery or chain finality. Separate paid models, real funds, live service publication and release actions require their own authority. Keep draft #647 independent.

### Verification in a clean checkout

Run the sprint's named tests as well as the common commands. Verify the current repository scripts and workflow matrix. Add regression tests to the existing suites or wire new checks into CI and script typechecking. Keep external tests opt-in. Record each unavailable prerequisite.

```bash
npm ci
npx tsc -b
npm run typecheck-scripts
npm run build-workbench-ui
node scripts/sync-roster-catalog.mjs --check
npm run verify-phase37-job-trials-replay
npm run verify-phase37-job-trials-panel
npm run verify-phase37-job-trials-delegation
npm run verify-phase37-job-services-execution
npm run verify-phase37-job-services-sharing
npm run verify-phase37-job-services-lifecycle
npm run verify-phase37-labor-market-core
npm run verify-phase37-labor-market-and-provenance
npm run verify-phase37-e2e
npm run verify-release-workflows
npm run verify-all
```

For Linux training workers also run `npm run test-forge-worker`. Review dependency audits and all applicable platform, package and installer jobs. Use the existing installed [benchmark procedure](../benchmarks.md) and [release evidence guide](../phase-2-release-evidence.md).

## Evidence record

Copy this row for every acceptance criterion in the release review. Keep identifying details, live links to private resources, credentials, prompts, customer data and raw model artifacts out of public reports.

| Sprint and criterion | Owner and reviewer | Base, head, merged tree and build | Environment and evidence level | Expected and observed outcome | Test or redacted evidence | Rollback result | Status and next action |
|---|---|---|---|---|---|---|---|
| 37.x.y-1 | Assigned roles | Exact SHAs and digest | OS, device, model or rail | Include side-effect counts and thresholds | Reproduction and CI job | Last verified state | Pending |

A decision must name one release and exact integrated revision, all material limitations and the person responsible for rollback. Failures stay open until reproduced and retested. A green planning PR validates documentation only. Release preparation, publication and announcement each require their own evidence.
