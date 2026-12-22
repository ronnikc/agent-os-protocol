<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 42.0.5 | Installed workspace and learning (`v6.5.0`)

[Phase overview](README.md) · [Prev: Sprint 42.0.4](sprint-42.0.4.md) · [Next: Sprint 42.0.6](sprint-42.0.6.md) · [Capability Register](capability-register.md)

## 1. Sprint Metadata & Agent Assignment

- **Release Target:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Suggested Owner:** Desktop, model and workspace maintainers
- **Entry Gate:** Review the prior checkpoint and evidence from sprint 42.0.4. Use the frozen baseline and a separate candidate ledger. Preserve all earlier gates.
- **Dependencies:** Checkpoint 2 (`42.0.4`) closed, Phase 40 clean & upgrade desktop profiles, Windows/macOS/Linux builds (`apps/desktop/`, `apps/workbench-ui/`), user-supplied models.
- **Preserved Standards:** Three permanent UX principles ([`docs/ux-standard.md`](../ux-standard.md)), revised root [`DESIGN.md`](../../DESIGN.md) (visual/interaction rules only), Apache-2.0, Browse-Only `$0` defaults, locked `6.1.0`–`6.4.0` plans unchanged, draft PR `#647` untouched.

| Role | Responsibility |
|---|---|
| **Desktop, Model & Workspace Maintainers** | Verify all 19 checks (`C01`–`C18`, `C43`), including `Add a case` `C14` (scoped attachments/messages) and clean/upgraded migration (`C01`) |
| **Physical Hardware & OS QA** | Run measured installed tests across Windows (including owner's Windows Radeon 8060S with 64 GB when scheduled), macOS, and Linux, recording OS, installer digest, and device separately from simulations |
| **Accessibility Specialist** | Verify Command Palette keyboard-only navigation (`C03`), collapsed sidebar, `200%` zoom, Dark/Light/System themes, and minimum native window sizes (`960×640`) |

## 2. Repository Verification Gates (Gate -2 Contract)

- **C.1 API Contract Trace:** Trace startup migration gate (`C01`), sidecar/port diagnostics (`C02`), blueprint import (`C04`), local model & routing escalation (`C05`–`C06`), teams/remote rooms/notes/timeline/files/schedules/loops/messages (`C07`–`C14`), knowledge/memory/skills/model evaluation (`C15`–`C18`), and verified Agent Card publication (`C43`).
- **C.2 Form Completeness Gate:** Verify blueprint import, model selection, team composer, file edit, schedule/loop config, message attachment, memory approval, skill import, and Agent Card forms enforce entity references, required fields, audience preview, stale-file checks, and safe cancel.
- **Pagination unwrap (R-23):** Verify paginated specialist rosters, room notes (`C09`), workspace file searches (`C11`), knowledge citations (`C15`), and memory/skill lists unwrap paginated data safely (`.data ?? []`, `R-23`).
- **Error parsing pattern:** Verify interrupted migrations, stopped sidecars, blocked ports, insufficient disk space, unsupported backends, declined cloud escalation, and failed skill/model evaluations show clear `error.message` recovery guidance while keeping active state intact.
- **Button loading/disabled state:** Verify migration retry, model download/cancel, schedule pause/revoke, loop stop, attachment send, skill restore, model rollback, and Agent Card publish enforce `disabled={saving}` / `disabled={loading}`.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist verifies WCAG 2.1 AA across native desktop views (`C03`), Command Palette keyboard filtering and focus restoration, `960×640` minimum native window, OS display scaling, `200%` zoom, reduced motion, and Dark/Light/System theme contrast.

## 3. Scope, Setup, Recovery & Acceptance Checks

## Setup

Start with disposable clean and supported upgrade profiles from Phase 40. Record OS, installer, model source, storage state and actual device. Keep training and cloud escalation opt-in.

## Work and observable outcome

Run first launch, migration, interrupted startup and recovery. Find a specialist and a saved team, assign work with dependencies, attach evidence, schedule and stop it. Restore a profile. Reopen knowledge and skill revisions. Compare learning with fixed baseline, memory, weights and combined experimental arms. Check public card publication separately.

## Failure and recovery

Interrupt a migration, lose a runtime, deny an attachment or off-device call and change the workspace. Verify no lost data, old audience, cloud fallback, new consent or automatic training. A failed evaluation leaves the active revision untouched. Roll back a disposable profile and compare data and effective grants.

## Completion evidence

Provide clean and upgraded installed evidence, artifact and profile references, measured task results and consent history. Track simulated and physical devices independently. A browser preview never establishes installed behavior or model quality.

## Individual acceptance checks

### C01 · Upgrade, interrupted migration and recovery

- **Destination**  Startup / Recover profile
- **Review priority**  Critical
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [docs/phase-40/sprint-40.0.1.md at line 4](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.1.md#L4) · [Sprint 40.0.1](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.1.md)

Test clean and upgraded copies, interruption, retry and restore. Compare tasks, orders, files, settings and permissions before and after. Keep admission closed until checks finish.

### C02 · Runtime and diagnostic recovery

- **Destination**  Startup / Diagnose
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/desktop/src-tauri/src/sidecar.rs at line 4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/desktop/src-tauri/src/sidecar.rs#L4) · [Sprint 40.0.1](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.1.md)

Simulate a missing or stopped sidecar and a blocked port. Distinguish retry, open diagnostics and offline mode. Never silently start duplicate services or share raw logs.

### C03 · Keyboard navigation and layout

- **Destination**  Home / Command palette
- **Review priority**  Standard
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [apps/workbench-ui/src/components/CommandPalette.tsx at line 117](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/components/CommandPalette.tsx#L117) · [Sprint 40.0.2](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.2.md)

Open by keyboard, filter by action, cancel and restore focus. Verify collapsed navigation, 200% zoom, dark and light modes and native minimum sizes.

### C04 · Welcome and blueprint import

- **Destination**  Settings / Import blueprint
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/welcome-blueprints.js at line 5](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/welcome-blueprints.js#L5) · [Sprint 40.0.2](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.2.md)

Compare fresh start with importing an existing setup. Preview the affected profile, cancel without changes and handle unsupported versions. Reopen onboarding without resetting work.

### C05 · Local model selection and download

- **Destination**  Settings / Device and models
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/workbench-ui/src/views/ForgeStudio.tsx at line 818](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/ForgeStudio.tsx#L818) · [Sprint 40.0.3](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.3.md)

Use a user-supplied model or a supported download. Rehearse cancellation, insufficient space and an unsupported backend. Report model readiness separately from training eligibility.

### C06 · Routing, cloud escalation and capture

- **Destination**  Advanced / Model routing
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/views/SwarmFeast.tsx at line 533](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/SwarmFeast.tsx#L533) · [Sprint 40.0.3](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.3.md)

Start with local routing. Decline cloud escalation and confirm no data left the machine. Inspect capture, distillation and sweep selection separately from inference permission.

### C07 · Specialists, teams and saved drafts

- **Destination**  My Agents / Teams
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [agent-os-panel/index.html at line 173](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/index.html#L173) · [Sprint 40.0.4](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.4.md)

Filter the roster and build a team from a preset or blank. Import, edit and reopen a draft. Preserve model and harness overrides and avoid assigning unintended permissions.

### C08 · Remote rooms and membership

- **Destination**  Teams / Connect Lobby
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/lobby.js at line 117](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/lobby.js#L117) · [Sprint 40.0.4](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.4.md)

Return to the same room, preserve a safe draft, and explicitly detach. Test unavailable origin and expired authorization. Show local and hosted actions separately.

### C09 · Team notes and pinned context

- **Destination**  Teams / Room notes
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [apps/workbench-ui/src/views/WatercoolerPanel.tsx at line 172](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/WatercoolerPanel.tsx#L172) · [Sprint 40.0.4](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.4.md)

Select a room, page through notes, pin a public item and reopen. Change rooms and ensure the prior note cannot appear in the next room.

### C10 · Dependencies, sprint and timeline

- **Destination**  Work / Plan
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/gantt.js at line 152](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/gantt.js#L152) · [Sprint 40.0.4](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.4.md)

Open nested tasks, adjust a permitted dependency, collapse the timeline and return to a sprint. Preserve selection and prevent contradictory schedules.

### C11 · Search and edit files

- **Destination**  Work / Deliverables
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/files.js at line 279](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/files.js#L279) · [Sprint 40.0.4](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.4.md)

Search a workspace, open a result, preview a change and cancel or save. A stale file or read-only workspace must not be silently overwritten.

### C12 · Schedules and automation

- **Destination**  Work / Automations
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/scheduled.js at line 254](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/scheduled.js#L254) · [Sprint 40.0.4](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.4.md)

Edit a recurring prompt, inspect local time and next run, pause, restart and revoke. No delayed action runs twice or outside the approved window.

### C13 · Loop control and checkpoints

- **Destination**  Work / Loops
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/loop.js at line 309](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/loop.js#L309) · [Sprint 40.0.4](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.4.md)

Preview termination criteria, budget and attended checkpoints. Start a fixture, pause at a gate and stop. Do not resume unattended after restart or expiry.

### C14 · Attachments and targeted messages

- **Destination**  Teams / Messages
- **Review priority**  Standard
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [agent-os-panel/tabs/messages.js at line 170](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/messages.js#L170) · [Sprint 40.0.4](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.4.md)

Stage a file, preview its audience, cancel or complete and restore after interruption. Switching organizations cannot carry a staged attachment forward.

### C15 · Knowledge ingestion and citation

- **Destination**  Learning / Knowledge
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/kb.js at line 346](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/kb.js#L346) · [Sprint 40.0.5](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.5.md)

Import a sample file, inspect indexing progress and a citation, remove the source and reopen. No answer may cite the removed file as current evidence.

### C16 · Memory, facts and forgetting

- **Destination**  Learning / Memory
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/memory.js at line 288](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/memory.js#L288) · [Sprint 40.0.5](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.5.md)

Approve one fact, inspect its source, revoke and clear it from retrieval. Distinguish a memory change, a skill change and a weight change.

### C17 · Skill authoring and recall

- **Destination**  Learning / Skills
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/skills.js at line 55](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/skills.js#L55) · [Sprint 40.0.5](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.5.md)

Import a versioned skill, lint, compare, assign to one agent, run a recall check and restore the prior revision. Failed validation cannot change the active skill.

### C18 · Candidate evaluation and rollback

- **Destination**  Learning / Models
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/workbench-ui/src/views/ForgeStudio.tsx at line 1268](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/workbench-ui/src/views/ForgeStudio.tsx#L1268) · [Sprint 40.0.5](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.5.md)

Capture consent, identify the dataset, compare A/B/C/D, repeat with a fresh blind set and block a regression. Preview rollback and verify the last active model after restart.

### C43 · Publish a verified agent card

- **Destination**  My Agents / Identity
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Broader scope
- **Reference**  [agent-os-panel/tabs/identity.js at line 168](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/agent-os-panel/tabs/identity.js#L168) · [Sprint 40.0.4](https://github.com/ronnikc/agent-os-protocol/blob/edeca35c1093b14e9f4d761fe81659c03990f8fd/docs/phase-40/sprint-40.0.4.md)

Validate the public card, review a revision, cancel registration and recheck issuer status. Distinguish a saved draft from a finalized record. Prevent private content from reaching a public card.

## Integration retests

See X05, X09, X11, X12 in [`cross-surface-journeys.csv`](cross-surface-journeys.csv). Repeat the applicable parts after fixing a failure.

## If a check fails

Mark the exact ID and build as failed or blocked. Preserve safe state, isolate the affected operation, keep the original records and use the last supported recovery path. Fix the smallest confirmed loss, rerun the affected test and connected journeys, and attach independent results. Keep prior plans unchanged. No live action or release approval is granted by this draft.

## 4. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Using a browser preview to claim installed desktop behavior or physical model quality | Scope boundary | Prohibited; measured installed evidence required per OS/device |
| Shipping bundled LLM weights or enabling silent training / cloud escalation | Scope boundary | Permanently forbidden; BYO models and opt-in learning only |
| Collapsing owner hardware evidence (`W01`–`W15` / Radeon 8060S) into CI counts | Scope boundary | Tracked separately with exact device and UTC dates |
