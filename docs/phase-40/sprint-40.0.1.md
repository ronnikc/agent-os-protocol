<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 40.0.1 | Startup, Migration and Rollback (`v6.3.0`)

[Phase overview](README.md) · [Prev: Sprint 40.0.0](sprint-40.0.0.md) · [Next: Sprint 40.0.2](sprint-40.0.2.md)

## 1. Goal & User Story

Separate first-install, upgrade, returning, offline, delayed, failed, and repair boot paths in the desktop shell, guarantee actionable help within 10 seconds of stalled startup (`DESK-03`), prevent duplicate runtimes or silent background restarts on retry, and prove copy-before-mutate migration and interrupted-upgrade recovery on disposable profiles.

**User Story:** As a desktop owner launching or upgrading Agent OS Protocol, I want a reliable boot screen that explains stalls within 10 seconds, keeps my original profile untouched if an upgrade is interrupted, and lets me repair or restore safely without losing drafts.

## 2. Owner, Dependencies & Agent Assignment

- **Responsible Owner:** Desktop Runtime / Rust Lead
- **Dependencies:** Sprint `40.0.0`, [Rollback Plan](rollback-plan.md), [Legacy Deletion Register](legacy-deletion-register.md).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Desktop Runtime / Rust Lead** | Tauri sidecar single-instance guard, `bootstrap.js` 10s watchdog, `DESK-03` self-contained repair UI |
| **Migration Engineer** | Copy-before-mutate upgrade engine, isolated read-only upgrade reader, disposable snapshot tests |
| **Accessibility Specialist** | `role="status"` / `role="alert"` boot announcements, keyboard-only repair & restore dialogs |

## 3. Affected Paths, States & Technical Requirements

- **Affected paths:** `apps/desktop/src/{index.html,bootstrap.js,bootstrap.css}`, `apps/desktop/src-tauri/src/{lib.rs,main.rs}`, `agent-os/scripts/agent-os-panel-server.ts`, `packages/relay/src/migration-reader.ts` (isolated data-only reader), `agent-os/scripts/verify-phase40-startup-recovery.ts`.
- **States & copy:** `First install`, `Upgrade preview` (`Original: Preserved`, `Work admission: Closed`, `New grants: None`), `Migration interrupted` (`Original profile retained`, `Recheck copy`, `Restore snapshot`), `Returning`, `Offline`, `Delayed (>10s)`, and `DESK-03 Startup failure` (`New work: Blocked`, `Profile: Untouched`, `Wallet: Locked in repair mode`). Display last safe state only if verified available; never show `0` for unknown.
- **C.1 API Contract Trace:** Tauri IPC `get_sidecar_info`, `retry_sidecar_once`, `get_migration_status`, `restore_profile_snapshot`, `export_sanitized_diagnostics`; local health probe `GET http://127.0.0.1:<port>/api/health` with single-instance sidecar lock.
- **C.2 Form Completeness Gate:** Snapshot restore and diagnostics export dialogs require explicit confirmation of snapshot version, keep work admission closed until verified, and disable actions while running (`disabled={loading}`).
- **Pagination unwrap (R-23):** N/A — boot and migration endpoints return single structured status/snapshot descriptors (no paginated lists).
- **Error parsing pattern:** Parse Tauri IPC and sidecar stderr failures (`err?.response?.data?.error || error.message || 'Operation failed'`) into plain-English guidance + `DESK-03` reference with strict secret redaction.
- **Button loading state pattern:** `Retry startup`, `Recheck copy`, `Restore snapshot`, and `Export sanitized diagnostics` enforce `disabled={loading}` and prevent duplicate sidecar spawns.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Boot/repair views enforce strict `script-src 'self'`, `>= 44×44px` controls, visible `3px solid #83d4ff` focus rings, `aria-live="polite"` progress, `role="alert"` failure banners, and full keyboard operation at `960×640`.

## 4. Tests, Evidence & Rollback

- **Tests & Evidence:** `verify-phase40-startup-recovery` + Rust `cargo test` covering missing/slow/crashed helper, double-click retry (0 duplicate runtimes), interrupted migration on `6.2.x` / `6.0.0` / `5.6.0` disposable profiles, and downgrade-refusal check (`D02`, `D13`, `W01`, `W15`).
- **Rollback:** Original profile snapshot stays untouched on disk; `Restore snapshot` restores prior state with work admission closed.

## 5. Exclusions (Out of Scope)

| Item | Classification | Action |
|---|---|---|
| Switching default landing surface away from transition state | Scope boundary | Executed in Sprint `40.0.9` Cutover PR after independent review |
| Deleting `agent-os-panel/` bundle | Scope boundary | Executed in Sprint `40.0.9` Deletion PR |
| Full 11-workspace sidebar navigation | Scope boundary | Implemented in Sprint `40.0.2` |

## 6. Exit Criteria

1. Stalled or crashed local runtime surfaces actionable `DESK-03` repair screen within `<= 10s` without depending on classic UI.
2. Repeated retries never spawn duplicate runtimes or auto-restart background work.
3. Interrupted upgrade on disposable `6.2.x`, `6.0.0`, and `5.6.0` profiles preserves original profile intact and passes `Restore snapshot` (`D02`, `D13`).
4. Incompatible newer profiles cannot be opened silently by a downgraded binary.
