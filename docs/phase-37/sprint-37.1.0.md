<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.1.0 — Desktop Workbench Renaissance & Feature Maturation (`v5.1.0` / `AO-37A`)

**Status:** Planning Draft (awaiting Phase 37 approval)
**Target Release:** `v5.1.0`
**Catalog Milestone:** `134 × 134 × 28` → `135 × 135 × 28`

## Goal
Replace the legacy 15-tab vanilla HTML/JS panel experience with a compiled, zero-CDN **React 19 + TypeScript + Vite + Tailwind CSS v4 + `xterm.js`** Desktop Workbench (`apps/workbench-ui/`) that visually and ergonomically surpasses T3 Code while surfacing Agent OS Protocol's governance, Agent ID, wallet, and multi-agent advantages seamlessly — and mature all `v4.5–v5.0` desktop workflows.

## Dependencies
- `v5.0.1` baseline (`packages/protocol-core/src/thread-workbench.ts`, `packages/relay/src/worktree-manager.ts`, `apps/desktop/src-tauri/`).
- No changes to draft `PR #647` (`258fd99`) or `x402#4774` delivery-recovery routes.

## Affected Modules
- `apps/workbench-ui/` *(new Vite + React 19 + TypeScript + Tailwind CSS v4 + `xterm.js` SPA compiled to `dist/workbench-ui/`)*
- `apps/desktop/src-tauri/tauri.conf.json` & `apps/desktop/src-tauri/src/` *(strict CSP, refreshed metadata/catalog counts, native window chrome & PTY bridge)*
- `agent-os/scripts/agent-os-panel-server.ts` & `agent-os/scripts/panel-routes/workbench-routes.ts` *(serve compiled `dist/workbench-ui/`, thread/diff/PTY/MCP-gateway endpoints, legacy fallback `?legacy=1`)*
- `packages/adapters/src/unified-mcp-gateway.ts` *(sync MCP servers across Claude Code, Codex CLI, Gemini CLI, OpenCode, Cursor)*
- `apps/lobby-web/companion.html` *(upgraded mobile diff-review + thread-steering + approval companion)*
- `agent-os/sub-agents/agents/desktop-workbench-ux-architect.md` & `agent-os/sub-agents/skills/tauri-workbench-ux-and-diff-ergonomics/SKILL.md`
- `agent-os/scripts/verify-phase37-workbench.ts` *(wired into `npm run verify-all`)*

## Acceptance Criteria
1. **Flagship "Wow" Thread Workbench UI (`apps/workbench-ui/`):** Zero-CDN offline build (bundled Inter/JetBrains Mono fonts, dark-first + crisp light themes, no `unsafe-inline` scripts in CSP). Three-pane IDE-grade layout: collapsible Workspace/Worktree Thread Sidebar, Streaming Multi-Agent Conversation & Tool-Call Timeline (with collapsible tool cards, live token/cost/VRAM telemetry, mid-thread model/provider switcher, and 2–4 model parallel compare split view), and Right Inspector Drawer (syntax-highlighted Inline Hunk-Level Diff Viewer + Integrated `xterm.js` PTY Terminal + Live Browser Viewport).
2. **Command Palette & Keyboard-First Speed:** Global `Cmd/Ctrl+K` Command Palette covering thread creation, worktree switching, model handoff, skill recall, agent summon, approval inbox, and theme/mode switching; sub-50 ms UI interaction latency on 500-message threads via virtualized list rendering.
3. **4 Governance-Bounded Permission Modes + 1-Click Diff-to-PR:** Renders `Supervised`, `Auto-Edits`, `Policy-Auto`, and `Full Access` pills bound directly to `packages/protocol-core/src/thread-workbench.ts`, with hunk-level accept/discard and 1-click Commit → Push → PR gated by a verified `DecisionReceipt` modal (`GOVERNANCE_RECEIPT_NON_REMOVABLE`).
4. **Unified Local MCP & CLI Gateway:** Single Desktop view detects installed local CLIs (Claude Code, Codex CLI, Gemini CLI, OpenCode, Cursor), previews dry-run config diffs, and syncs MCP servers + Agent OS governance proxy without exposing raw secrets (`CONNECT_SECRET_EXPOSURE_BLOCKED`).
5. **Zero-Friction Mobile Companion:** 1-click QR code in Desktop header pairs `companion.html` (LAN/Lobby/Tailscale) to watch live streaming threads, review diffs, pause/steer agents, and sign approvals via Passkey or WalletConnect.
6. **Pagination, Error Parsing & Loading States:** All paginated Workbench/Thread/Task/Audit API fetches unwrap `(res as any).data ?? []` per **R-23**; every mutation surfaces structured `err?.response?.data?.error ?? error.message` via `toast.error('Operation failed: ...')`; every async submit/action button implements `disabled={saving || loading}` with spinner and `aria-live="polite"` status text.
7. **Desktop Installer & Maturation Pass:** Refresh stale `tauri.conf.json` metadata (live catalog counts, icons, frameless titlebar support), wire all existing `v4.5–v5.0` drawers (Identity/Wallet, Spend Control, Marketplace, CBOM, SOC, Loop, Memory, Approvals) into progressive-disclosure views, add `desktop-workbench-ux-architect` + `tauri-workbench-ux-and-diff-ergonomics`, and pass `npm run verify-phase37-workbench` + `npm run verify-all`.

## Reuse Check (R-43)
- **Reusing:** `ThreadWorkbenchManager` (`packages/protocol-core/src/thread-workbench.ts`), `WorktreeManager` (`packages/relay/src/worktree-manager.ts`), `DecisionReceipt` verification (`packages/protocol-core/src/decision-receipts.ts`), `BrowserTakeoverSession` (`packages/browser-tools/src/takeover-and-recorder.ts`), and `agent-os connect` (`agent-os/scripts/connect-cli.ts`).
- **No match:** `apps/workbench-ui/` React 19 + Tailwind CSS v4 compiled SPA and `UnifiedMcpGateway` — legacy `agent-os-panel/` is unbundled vanilla JS and cannot deliver virtualized split-pane diffs, PTY terminals, or T3-class ergonomics.

## C.1 API Contract Trace
- Mount point: `agent-os/scripts/agent-os-panel-server.ts` → `/api/workbench/*`, `/api/mcp-gateway/*`, `/api/pty/*`
- Endpoints:
  - `GET /api/workbench/threads` → `{ data: WorkbenchThread[], total, page, page_size }` (unwrapped via `(res as any).data ?? []` per R-23)
  - `POST /api/workbench/threads` → required: `title`, `projectDir`, `provider`, `model`, `permissionMode`
  - `POST /api/workbench/threads/:id/handoff` → required: `toProvider`, `toModel`
  - `POST /api/workbench/threads/:id/compare` → required: `variants[]` (2–4 `{ provider, model }`)
  - `POST /api/workbench/threads/:id/pr` → required: `baseBranch`, `commitMessage`, `decisionReceipt`
  - `GET /api/mcp-gateway/clients` & `POST /api/mcp-gateway/sync` → required: `clientIds[]`, `dryRun`
  - `WS /api/pty/:sessionId` → loopback-only PTY stream bound to thread worktree cwd.

## C.2 Form Completeness Gate
- Entity reference check: Project selector, Provider/Model dropdown, Permission Mode selector, and Target CLI checklist use `<select>` / multi-select controls (never free-text IDs).
- Required field check: Matches backend route validation (`title`, `projectDir`, `provider`, `model`).
- Button state check: All submit/sync/PR buttons enforce `disabled={saving || loading}` with clear in-flight labels.

## B5 Accessibility (MANDATORY)
- WCAG 2.1 AA contrast (`>= 4.5:1` text, `>= 3:1` UI borders) across Dark and Light themes; full keyboard-navigable workspace (`Tab`, `Arrow` keys in tree/tabs, `Escape` closes modals/Command Palette with focus restoration); ARIA landmarks (`<nav>`, `<main>`, `<aside>`), `aria-live="polite"` for streaming updates, and accessible focus trap on all approval/receipt modals.

## Agent Assignment
| Role | Responsibility |
|---|---|
| `desktop-workbench-ux-architect` (Lead) | `apps/workbench-ui/` architecture, split-pane ergonomics, Command Palette, diff-to-PR |
| `frontend` | React 19 + Tailwind CSS v4 components, `xterm.js` PTY view, mobile companion polish |
| `backend` | `workbench-routes.ts`, `unified-mcp-gateway.ts`, PTY WebSocket bridge |
| Accessibility Specialist (Lead) | WCAG 2.1 AA audit, keyboard-navigable controls, ARIA live regions, focus traps |
| `test` | `verify-phase37-workbench.ts`, HTTP/browser smoke checks, zero-console-error gate |

## Out of Scope
| Item | Classification | Action |
|---|---|---|
| Local LLM training worker, model tuning & multi-source dataset exporter | Deferred improvement | Sub-sprint 37.2.0 (`AO-37B`) |
| NOCA zero-credential proxy & OS desktop computer-use | Deferred improvement | Sub-sprint 37.3.0 (`AO-37C`) |
| Removing `?legacy=1` fallback panel immediately | Scope boundary | Keep legacy fallback during `v5.x` for safe regression comparison; schedule removal review after `v6.0.0` |
