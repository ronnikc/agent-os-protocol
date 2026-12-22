<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 42 | Rollback Strategy (`v6.5.0`)

[Phase overview](README.md) · [Execution Order](execution.md) · [Permissions & Recovery](permissions-and-recovery.md) · [Release Evidence Ledger](release-evidence-ledger.md)

## 1. Core Rollback Invariants

If a release candidate or post-cutover check reveals a regression in functional parity, money handling, permissions, privacy, data integrity, or recovery, roll back strictly according to these five rules:

1. **Pause affected work and close admission:** Immediately halt new mutating work, scheduled delegations, background runs, or deployment traffic for the affected surface before changing builds or data.
2. **Restore a verified compatible snapshot or prior supported modern build:** Roll back to the last known-good, checksum-verified modern build (`v6.4.x` web/hosted/desktop release or verified pre-migration profile snapshot). Never roll back to an unverified build or incompatible schema.
3. **Reconcile pending actions before resuming:** Before allowing new writes, check every in-flight order, transfer, approval request, publication, and scheduled run against authoritative state so zero operations execute twice or silently disappear.
4. **Preserve receipts, approval histories, and revocations:** Rollback must **never** delete or truncate payment/decision receipts, audit histories, support cases, publisher suspensions, or access revocations. A revoked companion, private service caller, or delegation must remain revoked after rollback and relaunch.
5. **Stop if restoration cannot be proven:** If snapshot integrity, pending-action reconciliation, or revocation persistence cannot be verified, keep admission closed and escalate to the owner rather than resuming blindly.

---

## 2. Hard Prohibition: Zero Legacy Interface Reintroduction

- Desktop legacy retirement belongs to `6.3.0` (Phase 40) and final cross-surface retirement belongs to `6.4.0` (Phase 41).
- **Never reintroduce the classic Panel UI, a second renderer, `/?legacy=1`, or a compatibility switch as a rollback or hotfix in `6.5.0`.**
- Any confirmed gap discovered during `6.5.0` verification is fixed directly in the supported modern interface (`42.0.9`) or rolled back to the prior verified modern `v6.4.x` build.

---

## 3. Per-Surface Rollback Procedures

| Surface | Trigger Examples | Immediate Action | Verification Before Re-Opening |
|---|---|---|---|
| **Wallet & Commerce Web (`apps/wallet-signer/`, `apps/website/{launch,services,marketplace}/`)** | Duplicate order risk, broken backup verify, wrong payee/sponsor isolation, broken recovery lookup | Hold candidate static bundle; revert to prior verified `v6.4.x` bundle digest; purge CDN edge caches; keep order-status lookup endpoint online | Re-run synthetic `A04`, `A05`, `A08`, `A29`, `A30` checks; confirm existing orders and receipts remain readable; verify zero legacy assets served |
| **Hosted Lobby & Panel (`apps/lobby-web/`, `packages/lobby-server/`)** | Role escalation, private leak in public/Presenter view, `/panel` asset failure, broken revocation | Roll back container image to pinned prior `v6.4.x` digest; purge edge/service-worker cache; force session capability revalidation | Run read-only clean-browser probe on `/`, `/panel`, `/panel/`, and all 6 role states (`B01`, `B02`, `B06`, `B22`, `B23`, `B24`); confirm revoked memberships stay denied |
| **Installed Desktop (`apps/desktop/`, `apps/workbench-ui/`)** | Migration failure, broken keychain handling, lost revocation after restart, broken native shortcuts | Halt release channel promotion; keep admission closed on affected profile; restore pre-upgrade verified profile snapshot (`C01`); direct users to verified `v6.4.x` installer | Verify tasks, orders, files, settings, consent history, receipts, and revocations (`C01`, `C21`, `C22`, `C30`, `C35`) match pre-upgrade snapshot; confirm zero classic UI bundles |
| **Public Website & Release Channels (`apps/website/`, `sitemap.xml`, `llms.txt`, `rss.xml`)** | Broken download metadata, stale release claims, broken canonical routes, regression vs 453-row ledger | Revert static deploy to prior verified `v6.4.x` commit; purge CDN caches; hold external announcements | Verify `X12` route/metadata/link checks and clean-browser load across `320`/`390`/`1366`/`1440px` |

---

## 4. Rehearsal Requirement (`Sprint 42.0.9`)

Before `42.0.9` can recommend a candidate for owner release authorization, rollback must be rehearsed on synthetic fixtures proving:
- Admission stays closed during restoration,
- Pending orders/publications reconcile without duplication,
- Receipts, approvals, and revocations survive rollback and restart intact, and
- Zero legacy UI routes or assets become reachable.
