<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 40.0.0 | Baseline and Design Review (`v6.3.0`)

[Phase overview](README.md) · [Execution Order](execution.md) · [Capability Migration Map](capability-migration-map.md) · [Next: Sprint 40.0.1](sprint-40.0.1.md)

## 1. Goal & User Story

Capture measured first-launch, upgrade, and daily-use baselines on the current Windows, macOS, and Linux desktop installers, complete the exhaustive route/action inventory across `apps/desktop/`, `apps/workbench-ui/`, and `agent-os-panel/`, and secure owner sign-off on a clickable design and zero-orphan migration map before implementation starts.

**User Story:** As the desktop product owner and engineering lead, I need verified installer timings, screenshots, and a signed-off zero-orphan migration map so the unified desktop redesign preserves every operator capability and fixes real startup friction.

## 2. Owner, Dependencies & Agent Assignment

- **Responsible Owner:** Desktop Product & UX Lead
- **Dependencies:** `main` (`b0ab0f97`), `Agent_OS_6.3.0_Desktop_Experience_Lab.html`, [Permanent UX Standard](../ux-standard.md), [Phase 37 Accessibility Inventory](../phase-37/accessibility-and-ux-inventory.md).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Desktop Product & UX Lead** | First-launch/upgrade/daily-use baseline capture & clickable design review |
| **Desktop Runtime Engineer** | Route, deep-link, pairing, and `agent-os-panel/` + `apps/workbench-ui/` capability audit |
| **Accessibility Specialist** | Baseline `960×640`, `1366×768`, `1920×1080`, `125/150/200%` DPI, Light/Dark & keyboard audit |

## 3. Affected Paths, States & Technical Requirements

- **Inspected paths (baseline only — zero behavioral edits):** `apps/desktop/src/{index.html,bootstrap.js}`, `apps/desktop/src-tauri/{tauri.conf.json,src/{lib.rs,tray.rs,keychain.rs}}`, `agent-os/scripts/{agent-os-panel-server.ts,verify-phase37-workbench-packaging.ts}`, `apps/workbench-ui/src/App.tsx`, `agent-os-panel/`.
- **States & copy audited:** First install, returning launch, stalled sidecar, `/?workbench=1`, `/?legacy=1`, tray menu states across Windows, macOS, and Linux. Distinguish confirmed observations from hypotheses.
- **C.1 API Contract Trace:** N/A — baseline audit adds no new API endpoints; catalogs existing local `127.0.0.1` panel/workbench endpoints and `agent-os://` deep links.
- **C.2 Form Completeness Gate:** N/A — baseline audit modifies no forms.
- **Pagination unwrap (R-23):** N/A — baseline audit modifies no paginated clients.
- **Error parsing & button loading states:** Catalog current `bootstrap.js` silent infinite retry (`error.message` / missing recovery action) and unguarded loading/disabled button states (`disabled={loading}`) for `40.0.1`–`40.0.8`.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist captures baseline focus order, contrast, and scaling issues at `960×640`, `1366×768`, `1920×1080`, and `200%` zoom.

## 4. Tests, Evidence & Rollback

- **Tests & Evidence:** Measured time-to-usable-screen, comprehension notes, redacted screenshots, and verified migration map stored in [release-evidence-ledger.md](release-evidence-ledger.md) (baseline for `D01`, `D12`, `D14`).
- **Rollback:** N/A (read-only baseline & design review sprint).

## 5. Exclusions (Out of Scope)

| Item | Classification | Action |
|---|---|---|
| Switching default desktop entry | Scope boundary | Held until Sprint `40.0.9` Cutover PR after migration evidence passes |
| Deleting `agent-os-panel/` code | Scope boundary | Held until Sprint `40.0.9` Deletion PR and Phase 41 (`6.4.0`) final gate |
| Shipping lab controls or simulated scores | Scope boundary | Permanently excluded from production builds |

## 6. Exit Criteria

1. First-launch, upgrade, and daily-use baselines recorded on current packaged builds (distinguishing observations from hypotheses).
2. Zero-orphan [capability-migration-map.md](capability-migration-map.md) signed off, including explicit retirement decision for `x401-test.html` / `x402-merchant.html`.
3. Clickable design review against `Agent_OS_6.3.0_Desktop_Experience_Lab.html` approved by owner.
