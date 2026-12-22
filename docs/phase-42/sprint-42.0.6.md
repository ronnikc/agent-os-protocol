<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 42.0.6 | User-created services, delegation and contracts (`v6.5.0`)

[Phase overview](README.md) · [Prev: Sprint 42.0.5](sprint-42.0.5.md) · [Next: Sprint 42.0.7](sprint-42.0.7.md) · [Permissions & Recovery](permissions-and-recovery.md)

## 1. Sprint Metadata & Agent Assignment

- **Release Target:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Suggested Owner:** Service lifecycle and contract maintainers
- **Entry Gate:** Review the prior checkpoint and evidence from sprint 42.0.5. Use the frozen baseline and a separate candidate ledger. Preserve all earlier gates.
- **Dependencies:** Sprint `42.0.5` evidence, blank custom job + agent with identity, two independent test devices (`apps/workbench-ui/src/views/{JobDefinitionEditor,JobTrials,JobServiceConsole,LaborMarket}.tsx`).
- **Preserved Standards:** Three permanent UX principles ([`docs/ux-standard.md`](../ux-standard.md)), revised root [`DESIGN.md`](../../DESIGN.md) (visual/interaction rules only), Apache-2.0, Browse-Only `$0` defaults, locked `6.1.0`–`6.4.0` plans unchanged, draft PR `#647` untouched.

| Role | Responsibility |
|---|---|
| **Service Lifecycle & Contract Maintainers** | Verify all 9 checks (`C19`–`C27`), including 3 `Add a case` items (`C21` delegation/exceptions, `C24` contracts/hiring, `C25` disputes/recovery) |
| **Security & Provenance Verifier** | Verify two-device private access rotation & revocation surviving restart (`C22`), revision invalidation after edit (`C20`), and closed unavailable settlement paths (`C24`, `C25`) |
| **Accessibility Specialist** | Verify blank job editor, trials, version promotion/rollback, access console, and Labor Market contract/case/evidence tables for keyboard & WCAG 2.1 AA parity |

## 2. Repository Verification Gates (Gate -2 Contract)

- **C.1 API Contract Trace:** Trace blank custom job authoring (`C19`), measured trials & regression saving (`C20`), paused delegation & exception routing (`C21`), two-device private access/invite expiry/rotation/revocation (`C22`), service version promotion/pause/rollback (`C23`), contract commitments & disputes (`C24`–`C25`), model provenance (`C26`), and local app hub (`C27`).
- **C.2 Form Completeness Gate:** Verify custom job schema, trial runner, delegation limits, private invite/origin scope, version promotion, contract commitment, and dispute forms enforce entity references, required fields, real evidence references, and safe cancellation.
- **Pagination unwrap (R-23):** Verify paginated trial histories, version lists, contract/dispute cases, model provenance evidence (`C26`), and local apps (`C27`) unwrap paginated responses cleanly (`.data ?? []`, `R-23`).
- **Error parsing pattern:** Verify post-trial edits invalidating publication, expired invitations, duplicate scheduled runs, missing dispute evidence, and failed package changes display secret-free `error.message` notices and keep unavailable settlement paths closed.
- **Button loading/disabled state:** Verify trial run/cancel, delegation activate/revoke, token rotate/revoke, version promote/rollback, and dispute submission enforce `disabled={saving}` / `disabled={loading}` without duplicate occurrences.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist verifies WCAG 2.1 AA across Job Editor, Trials, Service Console, and Labor Market (keyboard-only creation/review, visible focus, `200%` zoom, tabular numeric alignment, and screen-reader labels).

## 3. Scope, Setup, Recovery & Acceptance Checks

## Setup

Use a blank job, an agent with identity, disposable workspaces, two independent test devices and sample artifacts. The examples do not restrict what users can create.

## Work and observable outcome

Define a new job type, input and output rules, measurable acceptance, permitted actions, pricing and scope. Run a trial and save a regression. Share a tested version, revise it, approve the new version and roll back. Revoke access. Follow terms, evidence and dispute status across the owner and client.

## Failure and recovery

Change the definition after a passing trial. Try an expired invitation, duplicate scheduled occurrence, missing evidence and a disabled settlement option. Keep existing orders bound to their original terms. Leave unsupported activity read-only. A user may inspect a contract without gaining authority to settle it.

## Completion evidence

Show trial and effective service revision, consent, caller scope, access denial after rotation and a complete redacted evidence trail. Verify the difference between public discovery and private permission. Keep restricted functions closed unless their own criteria have passed.

## Individual acceptance checks

### C19 · Custom job authoring

- **Destination**  My Services / Job editor
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/workbench-ui/src/views/JobDefinitionEditor.tsx at line 206](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/JobDefinitionEditor.tsx#L206) · [Sprint 40.0.6](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.6.md)

Start blank and define an original input, output and acceptance rule. Save, import and edit the revision. The shipped examples cannot restrict the jobs a creator can define.

### C20 · Measured trials and saved regressions

- **Destination**  My Services / Trials
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/views/JobTrials.tsx at line 223](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/JobTrials.tsx#L223) · [Sprint 40.0.6](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.6.md)

Distinguish a demo from a measured trial. Cancel, save a failed case and rerun it against the relevant revision. Editing the job invalidates earlier publication evidence.

### C21 · Delegation and exceptions

- **Destination**  Approvals / Recurring work
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/workbench-ui/src/views/JobTrials.tsx at line 271](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/JobTrials.tsx#L271) · [Sprint 40.0.6](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.6.md)

Prepare a paused delegation, review limits and activate it deliberately. Route an exception to the inbox. Reject duplicate occurrences and stop future runs after revocation.

### C22 · Private access, rotation and invitations

- **Destination**  My Services / Access
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/views/JobServiceConsole.tsx at line 332](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/JobServiceConsole.tsx#L332) · [Sprint 40.0.6](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.6.md)

Test two separate devices, the allowed origin, invite expiry, rotation and revocation. Confirm the old invitation and caller can no longer invoke the service.

### C23 · Service version lifecycle

- **Destination**  My Services / Versions
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/views/JobServiceConsole.tsx at line 260](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/JobServiceConsole.tsx#L260) · [Sprint 40.0.6](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.6.md)

Stage and compare a tested revision, promote, pause, resume and roll back. A listing must show its effective revision and preserve historical delivery records.

### C24 · Contract commitments and hiring

- **Destination**  Marketplace / Contracts
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/workbench-ui/src/views/LaborMarket.tsx at line 258](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/LaborMarket.tsx#L258) · [Sprint 40.0.6](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.6.md)

Bind a commitment and hire to the correct parties, job and terms. Distinguish draft, approved and supported funding states. Keep unavailable settlement paths closed.

### C25 · Disputes and recovery

- **Destination**  Marketplace / Cases
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/workbench-ui/src/views/LaborMarket.tsx at line 391](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/LaborMarket.tsx#L391) · [Sprint 40.0.6](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.6.md)

Require real evidence references. Preserve case state through dispute, resolution and recovery. An unavailable result stays pending. No fabricated evidence or settlement success.

### C26 · Model provenance and journey evidence

- **Destination**  Marketplace / Evidence
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/views/LaborMarket.tsx at line 209](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/LaborMarket.tsx#L209) · [Sprint 40.0.6](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.6.md)

Page through evidence, distinguish sample and verified records, inspect the linked revision and redact private fields. Show missing or pending entries without inferring success.

### C27 · Local apps and package management

- **Destination**  Marketplace / Installed apps
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/apps.js at line 93](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/apps.js#L93) · [Sprint 40.0.6](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.6.md)

Open the local hub, review installed state, inspect a package source and test a failed change. Preserve any existing installation and show how to resume.

## Integration retests

See X05, X08, X10 in [`cross-surface-journeys.csv`](cross-surface-journeys.csv). Repeat the applicable parts after fixing a failure.

## If a check fails

Mark the exact ID and build as failed or blocked. Preserve safe state, isolate the affected operation, keep the original records and use the last supported recovery path. Fix the smallest confirmed loss, rerun the affected test and connected journeys, and attach independent results. Keep prior plans unchanged. No live action or release approval is granted by this draft.

## 4. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Enabling unverified live escrow or fabricating dispute/settlement evidence (`C24`, `C25`) | Scope boundary | Permanently forbidden; unavailable settlement stays closed/read-only |
| Restricting creators to shipped example job templates (`C19`) | Scope boundary | Permanently forbidden; blank custom job authoring is required |
| Allowing revoked private service callers or delegations to run after restart | Scope boundary | Release blocker; revocation must persist across relaunch |
