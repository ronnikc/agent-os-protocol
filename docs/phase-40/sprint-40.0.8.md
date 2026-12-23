<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 40.0.8 | Presentation and Advanced Workflows — Checkpoint C (`v6.3.0`)

[Phase overview](README.md) · [Prev: Sprint 40.0.7](sprint-40.0.7.md) · [Next: Sprint 40.0.9](sprint-40.0.9.md)

## 1. Goal & User Story

Deliver a privacy-safe desktop **Presenter Mode** (curated public replay or separately selected, approved live result with screen-sharing-safe exit confirmation) and verify complete expert workflow parity under **Advanced** (`Worktree review`, `MCP gateway`, `Terminal & isolation`, `Model provenance`, `Diagnostics`) plus safe equivalent destinations for old bookmarks.

**User Story:** As a desktop owner presenting my agent's work in a meeting, I want a 60-second presentation mode that hides all private filenames, balances, alerts, and operator tools — and as an experienced developer, I want zero regression in Worktree review, MCP gateway, terminal, isolation takeover, and diagnostics.

## 2. Owner, Dependencies & Agent Assignment

- **Responsible Owner:** Desktop UX & Workbench Lead
- **Dependencies:** Sprints `40.0.4`–`40.0.7`, `6.2.0` Presenter Mode conventions, [Capability Migration Map](capability-migration-map.md).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Desktop UX & Presenter Lead** | 5-chapter desktop Presenter Mode, allowlist projection, screen-sharing-safe exit confirmation dialog |
| **Workbench Expert Workflows Lead** | `Advanced` parity (`WorktreeReviewPane`, `McpGatewayPane`, `PtyAndCompanionPane`, `ModelProvenance`, `Diagnostics`) + old bookmark redirects |
| **Accessibility Specialist** | Presenter keyboard (`Space`, arrows, `Escape`), reduced motion, screen-reader announcements, `960×640`–`1920×1080` + `200%` zoom (`D11`, `D12`) |

## 3. Affected Paths, States & Technical Requirements

- **Affected paths:** `apps/workbench-ui/src/views/{PresenterOverlay.tsx,AdvancedView.tsx}`, `apps/workbench-ui/src/components/{WorktreeReviewPane.tsx,McpGatewayPane.tsx,PtyAndCompanionPane.tsx}`, `agent-os/scripts/agent-os-panel-server.ts`, `agent-os/scripts/verify-phase40-presenter-privacy.ts`.
- **States & copy:** `Sample replay` vs separately selected `Approved live result`; Safe Exit confirmation dialog (*"Finished presenting? Stop sharing your screen before returning to the private workspace."* — `Return to workspace` / `Stay here`); old bookmarks route safely to equivalent modern destinations without forwarding sensitive URL params or replaying writes.
- **C.1 API Contract Trace:** Presenter reads strictly allowlisted public/approved result payload (never querying private drafts, wallet balances, local paths, or alerts); every `Advanced` tool verifies against its real backend endpoint (`/api/workbench/threads`, `/api/mcp-gateway`, `/api/isolation/*`, `/api/diagnostics`).
- **C.2 Form Completeness Gate:** Approved-live-result selector in Presenter setup requires explicit user selection of a single result, displays redaction summary before entering Presenter Mode, and disables buttons during transition (`disabled={loading}`).
- **Pagination unwrap (R-23):** Unwrap worktree commits, MCP tool logs, and diagnostic entries defensively (`res?.items ?? res?.data ?? []`).
- **Error parsing pattern:** Parse backend/PTY/MCP/worktree errors (`err?.response?.data?.error || error.message`) into actionable inline diagnostics without leaking secrets.
- **Button loading state pattern:** `Present`, `Return to workspace`, `Export diagnostics`, `Take over`, and `Emergency stop` enforce `disabled={loading}` while transitioning.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** `Space`, `ArrowLeft`/`ArrowRight`, `Escape`, full screen, `prefers-reduced-motion`, tab order, and screen-reader announcements verified; `D12` layout audit across `960×640`, `1366×768`, `1920×1080`, `125/150/200%` scaling, Light & Dark.

## 4. Tests, Evidence & Rollback

- **Tests & Evidence:** `verify-phase40-presenter-privacy` seeds private canaries in filenames, alerts, and drafts and asserts `0` occurrences across all Presenter frames, overlays, and exit screen (`D11`); expert workflow parity suite verifies every mapped action on its real backend (`D14`).
- **Rollback:** Presenter Mode is an isolated read-only overlay; exiting never mutates workspace state.

## 5. Exclusions (Out of Scope)

| Item | Classification | Action |
|---|---|---|
| Automatic transition from Presenter back to private workspace | Scope boundary | Explicitly forbidden (safe exit confirmation required) |
| Default cutover & legacy code deletion | Scope boundary | Executed in Sprint `40.0.9` after Checkpoint C & independent review |
| Public website Presenter/What-if experience | Scope boundary | Owned by Phase 41 (`v6.4.0`, Sprint `41.0.4`) |

## 6. Exit Criteria (Checkpoint C Gate)

1. `< 60s` presentation completes with `0` private canary leaks across all frames, overlays, and safe-exit dialog (`D11`).
2. Every expert workflow (`Worktree review`, `MCP gateway`, `Controller permissions/takeover`, `Terminal`, `Model provenance`, `Isolation`, `Diagnostics`, `Settings`) passes parity on real backends.
3. Old bookmarks resolve safely to modern destinations with zero forwarded secrets or replayed writes.
4. **Checkpoint C** signed off before advancing to `40.0.9`.
