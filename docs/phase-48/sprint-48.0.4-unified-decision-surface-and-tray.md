<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `48.0.4` — Unified Decision Surface (Home, Project, Tray, CLI) & Upgrade/Restore Rehearsal

**Phase:** 48 (`v7.1.0`)  
**Proposals Covered:** `P01` (Tray cockpit with source/age), `P04` (verified platform install/upgrade continuity)  
**Primary Modules:** `packages/protocol-core/src/decision-summary.ts` (new), `packages/protocol-core/src/{approvals-inbox,cost-ledger}.ts`, `apps/workbench-ui/src/views/HomeView.tsx`, `apps/workbench-ui/src/views/ProjectsWorkspaceView.tsx`, `apps/desktop/src-tauri/src/tray.rs`, `apps/lobby-web/panel/hosted-projects-view.js`, `bin/agent-os.mjs`

---

## 1. Purpose

Eliminate fragmented status across surfaces by producing **one canonical decision answer** consumed identically by Desktop Home, Project View, Tauri System Tray, Hosted Panel, and CLI (`agent-os status`), paired with truthful source-and-age quota/spend reporting, keyboard/narrow-width polish, and an end-to-end `v7.0.0 → v7.1.0` upgrade and interrupted-migration restore rehearsal.

---

## 2. Functional Requirements

### 2.1 Canonical Decision Summary Contract (`decision-summary.ts`)
- Single read model answering four operator questions consistently across Desktop, Hosted, Tray, and CLI:
  1. **Needs a decision now:** Pending human approvals (scope, review, draft PR, spend) with direct 1-click jump to the exact action—never burying decisions behind extra top-level workspaces.
  2. **Still moving:** Active worktree/draft runs with last confirmed event, check-in timestamp, and stalled-worker warning when quiet past threshold (heartbeats prove connectivity only; only observed events advance displayed progress).
  3. **Spend & quota snapshot:** Confirmed spend, active reservations, and provider quota/reset windows—every single value explicitly tagged with `freshness`: `'reported' | 'estimated' | 'stale' | 'unavailable'` plus `source` and `observed_at` timestamp (never inventing reset countdowns when a provider does not expose one).
  4. **Safety controls always reachable:** Emergency Pause and existing isolated Wallet (`Browse only · $0`) controls stay one click away in Home and Tray.

### 2.2 Tauri System Tray & CLI Parity
- Extend `apps/desktop/src-tauri/src/tray.rs` to surface decision count, stalled-work exception alerts, confirmed spend + active reservations, provider limit status (with age/unknown disclosure), and Emergency Pause / Resume.
- Report GPU thermals only where supported OS sensors respond cleanly; otherwise omit/label `unavailable` (per the Phase 48 Scope Rule, optional hardware sensor telemetry never delays `48.0.2`/`48.0.3`).
- Add `agent-os status [--json]` in `bin/agent-os.mjs` rendering the exact same canonical decision summary and observation timestamps.

### 2.3 First-Minute Walkthrough & Accessibility
- Polish first-launch Home entry (`See an example` offline `#827` replay · `Check a PR` · `Start a job`) so provider setup appears only when a user chooses an action requiring a model.
- Verify full keyboard navigation (`Tab`, `Shift+Tab`, `Escape`, focus traps), zero horizontal overflow at `320px`, `390px`, `960px`, and `1440px`, strict CSP (`0` console/CSP errors), and no added top-level workspace tab.

### 2.4 Honest `v7.0.0 → v7.1.0` Upgrade & Interrupted-Migration Restore
- Rehearse upgrading a seeded `v7.0.0` Desktop + Hosted profile (including active projects, legacy `verified_tests_passed` records, receipts, and an in-flight publish intent) to `v7.1.0`.
- Rehearse an **interrupted migration** (simulated crash mid-write): verify automatic atomic restore from pre-migration backup, preservation of profiles/decisions/unfinished work, `reconciliation_required` flagging for any in-flight external action since backup, and zero implication that DB rollback reverses a payment or public GitHub PR.

---

## 3. Acceptance & Regression Tests (`verify-phase48-decision-surface.ts`)

| Case | Verification Requirement | Evidence Class |
|---|---|---|
| **Cross-Surface Consistency** | Same seeded state produces identical decision counts, stalled warnings, and `observed_at` timestamps across Desktop API, Hosted API, Tray payload, and `agent-os status --json`. | `[CI-FIXTURE]` |
| **Stale / Unknown Quota Honesty** | Missing provider reset header renders `unavailable` (never a fabricated countdown); expired cached limit renders `stale` with exact `observed_at` age. | `[CI-FIXTURE]` |
| **First-Minute Keyboard & Responsive UX** | Real Chromium across `320px`, `390px`, `960px`, `1440px` verifies returning-user primary action, offline `#827` replay, zero overflow, strict CSP, and keyboard navigation. | `[CANDIDATE-BROWSER]` |
| **Upgrade & Interrupted-Migration Restore** | Synthetic `v7.0.0 → v7.1.0` upgrade + mid-migration crash restore preserves legacy records (`legacy_worker_reported`), decisions, and unfinished work with reconciliation flag set. | `[CI-FIXTURE]` |
| **Installed Tray & Profile Continuity** | Native candidate / owner verification on Windows (and macOS when available) confirming real tray render and existing profile continuity. | `[NATIVE-CANDIDATE]` / `[OWNER-HARDWARE]` |
