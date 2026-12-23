<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Independent Review & Fix Sprint Handover (`v6.3.0` Pre-Release)

- **Prepared for:** Astra / Codex Independent Review & Final Fix Sprint
- **Repository Version:** `6.2.0` (**FROZEN** — no `v6.3.0` version bump, git tag, npm/PyPI/crates publish, release cut, or public announcement created)
- **Implementation Baseline:** `v6.2.0` (`63cb010d`)
- **Related Documents:** [Phase 40 README](README.md) · [Baseline Report](baseline-report.md) · [Architecture](architecture.md) · [Capability Migration Map](capability-migration-map.md) · [Legacy Deletion Register](legacy-deletion-register.md) · [Rollback Plan](rollback-plan.md) · [Installed Acceptance Matrix](installed-acceptance-matrix.md) · [Release Evidence Ledger](release-evidence-ledger.md)

---

## 1. Hard Pre-Release Stop Confirmation

- Root `package.json`, standalone SDKs, Rust crates, Python SDK, and Desktop `tauri.conf.json` remain strictly at **`6.2.0`**.
- **No** `v6.3.0` version bump, git tag, registry publication, or public announcement has been executed.
- **Draft PR `#647`** remains frozen and untouched (`isDraft: true`, `state: OPEN`).
- Hosted `/panel/?legacy=1` remains functional for the scheduled Phase 41 (`v6.4.0`, Sprint `41.0.8`) cross-surface final retirement gate (`DEL-07`/`DEL-08`).
- Desktop bundle retirement (`DEL-01`–`DEL-06`, `DEL-09`) is delivered via **separate Cutover PR A (`#774`) and Desktop Legacy Deletion PR B (`#775`)**.
- Apache-2.0 SPDX headers and Browse-Only `$0` defaults are preserved across all modified and added files.

---

## 2. Phase 40 Delivery Inventory (`40.0.0` – `40.0.9`)

| Sprints | PR / Merge SHA | Key Deliverables | Verification Suites |
|---|---|---|---|
| `40.0.0`–`40.0.2` (Checkpoint A) | PR `#771` (`94102eb8`) | Measured baseline ([baseline-report.md](baseline-report.md)), isolated pure-data copy-before-mutate migration engine (`packages/relay/src/migration-reader.ts` covering disposable `5.6.0`/`6.0.0`/`6.2.x` profiles, interrupted recovery, SHA-256 restore, downgrade refusal), Rust single-instance `retry_sidecar_once` + `DESK-03` IPCs (`sidecar.rs`, `lib.rs` with 4 Rust unit tests), strict-CSP `<=10s` `DESK-03` boot/repair UI (`apps/desktop/src/{index.html,bootstrap.css,bootstrap.js}`), unified 4-group 11-workspace desktop shell (`App.tsx`, `HomeView.tsx`, `FirstLaunchWizard.tsx`, `SettingsView.tsx`), zero `LEGACY_SHORTCUTS` (`DEL-03`), `GET/PUT /api/workbench/preferences` | `verify-phase40-startup-recovery` (5/5), `verify-phase37-workbench-recovery` (18/18), `rust-check` (Ubuntu + Windows) — 9/9 CI green |
| `40.0.3`–`40.0.5` (Checkpoint B) | PR `#772` (`9f0f6bf8`) | Separated hardware detection vs verified runtime capability with unified/shared memory counted once and zero silent cloud fallback (`DeviceAndModelView.tsx`, `/api/models/*`); minimal-permission scoped named agents (`Local · agent-XX` vs Verified Agent ID, zero cross-agent authority bleed) and restart-durable custom jobs (`MyAgentsView.tsx`, `WorkView.tsx`); native **Teams & Lobbies** (`TeamsLobbyView.tsx`, runtime `POST /api/lobby/connect`, `POST /api/lobby/disconnect`, `POST /api/lobby/create`, rooms, invites, messages & Watercooler); promoted **Worktree Threads** in `Work & Threads`; Learning Studio strictly OFF by default, memory-vs-weights SHA-256 isolation, 5 blocked exclusions, A/B/C/D blind-repeat gates, rollback (`LearningStudioView.tsx`, `ForgeStudio` tab); canonical Agent OS Protocol hexagonal prism SVG brand mark (`AgentOsBrandMark.tsx`, `favicon.svg`, boot screen); atomic Light-theme `.wb-btn` styling | `verify-phase40-device-models` (3/3), `verify-phase40-agents-work` (4/4), `verify-phase40-learning-consent` (3/3), `verify-phase37-e2e` — 9/9 CI green |
| `40.0.6`–`40.0.8` (Checkpoint C + Zero-Orphan Parity) | PR `#773` (`5c908441`) | Blank-draft private-by-default (`$0`, unlisted) custom services, revision-bound trials, automatic stale-trial invalidation on edit, Buyer Preview modal, separate second-device share & instant `403` revocation (`MyServicesView.tsx`, `JobServiceConsole`, `JobTrials`); single-authority `WalletView`/`ApprovalsView` strictly reusing Phase 38 wallet-only vault & Keychain, review-only `agent-os://` deep links, expiry/drift `409` guards & 0-duplicate order reconciliation (`desktop-services-wallet-routes.ts`); chrome-free 5-chapter desktop `PresenterOverlay.tsx` (`0/7` private canary leaks, `0:00 / 0:45`, Space/Arrow/Escape, reduced motion, mandatory Safe Exit screen) & safe old-bookmark resolver; T3-style 2-pane **Thread List + Thread Detail Workspace** (`ThreadWorkspaceView.tsx`, persisted `GET/POST /api/workbench/threads/:id/turns`, embedded PTY & Diff/Review); full **35/35 zero-orphan native parity** (`Sprint & Gantt`, `Scheduled & Loop`, `Workspace Files`, `Living Memory v3 & Knowledge Base`, `Skills Studio`, `Agent Runtime`, `Local Apps Hub`, `Agent Identity & DIDs`, `Live Requests & Receipts`, `UI Assist`, `Ops Cockpit`, `Setup Blueprints & Opt-In Voice`, plain-language Watercooler explanation, and left-aligned `.wb-nav-item` sidebar rail) | `verify-phase40-services` (2/2), `verify-phase40-wallet-bridge` (2/2), `verify-phase40-presenter-privacy` (4/4 incl. 35/35 zero-orphan guard) — 7/7 CI green |
| `40.0.9` PR A (Cutover) | PR `#774` (`7a97a6f4`) | Switches default local desktop `/` entry to unified 11-workspace shell (`runtime-paths.ts`, `agent-os-panel-server.ts`, `bootstrap.js`), wires `#operatorPair` desktop fragment pairing directly into the unified shell (`api.ts`, `main.tsx`), and retains rollback verification prior to deletion (`DEL-01`) | `verify-phase37-operator-auth` (16/16), `verify-phase37-workbench-packaging` (7/7), `verify-panel-live` (18/18), `verify-phase37-panel-csp-xss` (7/7) — 9/9 CI green |
| `40.0.9` PR B (Deletion) | PR `#775` (`feat/phase-40-desktop-legacy-deletion`) | Removes `"../../../agent-os-panel/"` resource bundling from `apps/desktop/src-tauri/tauri.conf.json` (`DEL-02`, `DEL-05`), retires local desktop `/?legacy=1` classic HTML serving (`DEL-04`), updates packaging/CSP suites to positive unified-shell + negative zero-legacy-shipped proofs (`DEL-06`), preserves hosted `/panel/?legacy=1` for Phase 41 (`6.4.0`), and records final handover evidence (`D14`) | `verify-phase40-packaging-and-deletion` (4/4), `verify-phase40` (all 8 suites), real Chromium checks (`1280×900`, `1366×768`, `960×640`, Dark + Light WCAG AA, `0` console errors, `0` failed requests, `0 px` overflow) |

---

## 3. Recommended Focus Areas for Astra / Codex Independent Review

1. **Unified 11-Workspace Desktop UX & 35-View Zero-Orphan Parity vs. `Agent_OS_6.3.0_Desktop_Experience_Lab.html`:** Verify clean-browser desktop flows across `1440×900`, `1366×768`, and `960×640` plus `125/150/200%` scaling, Light/Dark/High-Contrast/Large-Type/Reduced-Motion, `Ctrl/Cmd+K`, left-aligned sidebar rail, canonical brand mark, and zero horizontal overflow or collapsed emergency controls (`D01`, `D12`).
2. **Real Interactive End-to-End Flows:** Exercise the 6-step First Launch Wizard, offline `Try sample`, Device & Model egress gate, Scoped Agent zero-bleed permission check, **Teams & Lobbies** (Local Lobby, Connect Remote Lobby, Create Lobby & Invite Link, Rooms & Messages, Watercooler), **Work & Threads** (2-pane Thread List + Thread Detail Conversation/PTY/Diff, custom jobs, Sprint/Gantt, Scheduled/Loop, Files), Learning Studio (Memory/KB, Skills, Forge, memory-vs-weights isolation + rollback), Blank Service edit -> stale-trial block -> re-trial -> private activation -> revoke, and Presenter Mode `Escape` Safe Exit dialog (`D03`–`D11`).
3. **Desktop Cutover, Legacy Deletion & Repair Boundaries (`D02`, `D13`, `D14`):** Audit `tauri.conf.json` (zero `agent-os-panel/` bundled), `runtime-paths.ts` (`/?legacy=1` resolves to unified shell with zero classic HTML while hosted `/panel/?legacy=1` stays intact for Phase 41), `DESK-03` repair screen (`apps/desktop/src/`), and `migration-reader.ts` copy-before-mutate snapshots.
4. **Honest Owner / Physical / Signing Gates Kept Separate:**
   - Physical AMD Ryzen AI Max+ / Radeon 8060S / 64 GB Windows laptop run (`W01`–`W13`), two-device run (`W14`), upgrade rehearsal (`W15`), Apple Silicon + Intel macOS and Linux `AppImage`/`.deb` packaged installer checks remain separate owner hardware runs.
   - Moderated human `D01` comprehension pilot (`>= 9/10` unassisted) and human assistive-technology sign-off remain separate human checks.
   - Windows Authenticode, Apple Developer ID + notarization, and Ed25519 Tauri updater keys remain `pending_owner`.
