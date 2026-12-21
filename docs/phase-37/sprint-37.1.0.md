<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.1.0 — Desktop Workbench Renaissance & Feature Maturation (`v5.1.0` / `AO-37A`)

**Phase:** 37

**Created:** 2026-12-20 (follow-up contract)

**Priority:** Preserve shipped behavior

**Status:** Delivered in `v5.1.0` (PRs #666–#668, #670; legacy `/` default preserved pending installed offline desktop verification; pipe-backed scoped shell sessions shipped in place of native `xterm.js` PTY — native `xterm.js` PTY & p95 latency evidence tracked as follow-up)
**Target Release:** `v5.1.0`
**Catalog Milestone:** `134 × 134 × 28` → `135 × 135 × 28`

## Goal
Deliver a compiled, zero-CDN **React 19 + TypeScript + Vite + Tailwind CSS v4 + `xterm.js`** Workbench. Make the first complete workflow a keyboard-driven path from an existing worktree through selected-hunk review to one receipt-authorized pull request. Preserve the `v4.5–v5.0` desktop workflows and the legacy fallback.

## Dependencies
- `v5.0.1` baseline (`packages/protocol-core/src/thread-workbench.ts`, `packages/relay/src/worktree-manager.ts`, `apps/desktop/src-tauri/`).
- No changes to draft `PR #647` (`258fd99`) or `x402#4774` delivery-recovery routes.

## Affected Modules
- `apps/workbench-ui/` *(new Vite + React 19 + TypeScript + Tailwind CSS v4 + `xterm.js` SPA compiled to `dist/workbench-ui/`)*
- Root workspace and build scripts, lockfile, `packages/protocol-core/src/runtime-paths.ts`, `apps/desktop/src/index.html`, sidecar resources and `.github/workflows/release-desktop.yml`.
- `apps/desktop/src-tauri/tauri.conf.json` & `apps/desktop/src-tauri/src/` *(strict CSP, refreshed metadata/catalog counts, native window chrome & PTY bridge)*
- `agent-os/scripts/agent-os-panel-server.ts` & `agent-os/scripts/panel-routes/workbench-routes.ts` *(serve compiled `dist/workbench-ui/`, thread/diff/PTY/MCP-gateway endpoints, legacy fallback `?legacy=1`)*
- `packages/adapters/src/unified-mcp-gateway.ts` *(sync MCP servers across Claude Code, Codex CLI, Gemini CLI, OpenCode, Cursor)*
- `apps/lobby-web/companion.html` *(upgraded mobile diff-review + thread-steering + approval companion)*
- `agent-os/sub-agents/agents/desktop-workbench-ux-architect.md` & `agent-os/sub-agents/skills/tauri-workbench-ux-and-diff-ergonomics/SKILL.md`
- `agent-os/scripts/verify-phase37-workbench.ts` *(wired into `npm run verify-all`)*

## Acceptance Criteria
1. **Flagship "Wow" Thread Workbench UI (`apps/workbench-ui/`):** Zero-CDN offline build (bundled Inter/JetBrains Mono fonts, dark-first + crisp light themes, no `unsafe-inline` scripts in CSP). Three-pane IDE-grade layout: collapsible Workspace/Worktree Thread Sidebar, Streaming Multi-Agent Conversation & Tool-Call Timeline (with collapsible tool cards, live token/cost/VRAM telemetry, mid-thread model/provider switcher, and 2–4 model parallel compare split view), and Right Inspector Drawer (syntax-highlighted Inline Hunk-Level Diff Viewer + Integrated `xterm.js` PTY Terminal + Live Browser Viewport).
2. **Command Palette & Keyboard-First Speed:** Global `Cmd/Ctrl+K` Command Palette covering thread creation, worktree switching, model handoff, skill recall, agent summon, approval inbox, and theme/mode switching. Measure p95 input-to-next-paint below 50 ms for palette open, thread selection and hunk expansion on a 500-message fixture. Record the reference machine, build, warm-up and sample count.
3. **4 Governance-Bounded Permission Modes + 1-Click Diff-to-PR:** Renders `Supervised`, `Auto-Edits`, `Policy-Auto`, and `Full Access` pills bound directly to `packages/protocol-core/src/thread-workbench.ts`, with hunk-level accept/discard and 1-click Commit → Push → PR gated by a verified `DecisionReceipt` modal (`GOVERNANCE_RECEIPT_NON_REMOVABLE`). Bind approval to repository, worktree, source and target refs and SHAs, selected tree, message and destination. Verify the receipt on the server against the immutable operation before any publish step.
4. **Unified Local MCP & CLI Gateway:** Single Desktop view detects installed local CLIs (Claude Code, Codex CLI, Gemini CLI, OpenCode, Cursor), previews dry-run config diffs, and syncs MCP servers + Agent OS governance proxy without exposing raw secrets (`CONNECT_SECRET_EXPOSURE_BLOCKED`).
5. **Mobile Companion.** Preserve existing QR pairing for approval inspection and co-signing only (`allowRemoteExecution: false`). Require separate revocable per-thread grants to view a redacted stream or request pause/steer. Recheck grants at the desktop. Steering is a policy-evaluated request with no direct PTY, signing or execution authority.
6. **Pagination, Error Parsing & Loading States:** All paginated Workbench/Thread/Task/Audit API fetches unwrap `(res as any).data ?? []` per **R-23**. Every mutation surfaces structured `err?.response?.data?.error ?? error.message` via `toast.error('Operation failed: ...')`. Each ordinary submit button implements `disabled={saving || loading}` with spinner and `aria-live="polite"` status text. Stop and revoke stay responsive during pending operations.
7. **Desktop Installer & Maturation Pass:** Refresh stale `tauri.conf.json` metadata (live catalog counts, icons, frameless titlebar support), wire all existing `v4.5–v5.0` drawers (Identity/Wallet, Spend Control, Marketplace, CBOM, SOC, Loop, Memory, Approvals) into progressive-disclosure views, add `desktop-workbench-ux-architect` + `tauri-workbench-ux-and-diff-ergonomics`, and pass `npm run verify-phase37-workbench` + `npm run verify-all`.

### Release evidence

- Build the UI before packaging. Include it in the installed sidecar resource paths and move the inline bootstrap into a bundled script. Run the installed app offline on Windows, macOS and Linux. Verify fonts, icons, PTY availability, strict script CSP and `?legacy=1` recovery. Keep the legacy default until the installed checks pass.
- Apply [the shared execution policy](architecture-spec.md) before enabling CLI changes or PTY access. Test hosted and legacy access independently of UI flags, revoked companion grants, disconnect and reconnect. Preview and restore config changes per client.
- Use the exact Git tree for approval. The redacted, possibly truncated diff is for display. Test two hunks in one file, unrelated staged edits and an untracked file. Publish only the approved selection, preserve other edits and reject changed inputs before further effects.
- Persist the operation ID and commit, push and PR checkpoints. Reconcile remote state before retrying an uncertain step. Simulate restart after push and timeout after PR creation. Expect one commit and one PR with the approved tree.

## Reuse Check (R-43)
- **Reusing:** `ThreadWorkbenchManager` (`packages/protocol-core/src/thread-workbench.ts`), worktree functions (`packages/relay/src/worktree-manager.ts`), `DecisionReceipt` verification (`packages/protocol-core/src/decision-receipts.ts`), `BrowserTakeoverSession` (`packages/browser-tools/src/takeover-and-recorder.ts`), and `agent-os connect` (`agent-os/scripts/connect-cli.ts`). `prepareOneClickPr` returns a plan. Add durable execution and independent receipt verification.
- **No match** for the compiled Workbench, selection-aware publication coordinator or unified gateway. Reuse legacy panel behavior as the migration baseline.

## C.1 API Contract Trace
- Mount point: `agent-os/scripts/agent-os-panel-server.ts` → `/api/workbench/*`, `/api/mcp-gateway/*`, `/api/pty/*`
- Endpoints:
  - `GET /api/workbench/threads` → `{ data: WorkbenchThread[], total, page, page_size }` (unwrapped via `(res as any).data ?? []` per R-23)
  - `POST /api/workbench/threads` → required: `title`, `projectDir`, `provider`, `model`, `permissionMode`
  - `POST /api/workbench/threads/:id/handoff` → required: `toProvider`, `toModel`
  - `POST /api/workbench/threads/:id/compare` → required: `variants[]` (2–4 `{ provider, model }`)
  - `POST /api/workbench/threads/:id/selection` → `expectedHead`, `hunkIds[]` and `action`. Return a reviewable immutable plan with `planId` and `treeOid`. Require separate confirmation for destructive discard.
  - `POST /api/workbench/threads/:id/pr-preview` → `planId`, destination, `baseBranch` and `commitMessage`. Return the exact publish terms and digest for review and signing.
  - `POST /api/workbench/threads/:id/pr` → `operationId`, `planId`, `treeOid`, `baseBranch`, `commitMessage`, `decisionReceipt`. Reject reuse of an ID with changed terms.
  - `GET /api/workbench/threads/:id/operations/:operationId` → checkpoint, reconciliation status and PR URL when known.
  - `GET /api/mcp-gateway/clients` lists available clients. `POST /api/mcp-gateway/sync` takes `clientIds[]` and `dryRun`. Apply requires the unchanged preview digest and scoped authorization.
  - `POST /api/workbench/threads/:id/companion-grants` → paired principal, scopes, expiry and local authorization. `DELETE /api/workbench/threads/:id/companion-grants/:grantId` revokes access, including active streams.
  - `WS /api/pty/:sessionId` → authenticated loopback stream bound to the active principal, thread, worktree and revocable session. Close on expiry or revocation.

## C.2 Form Completeness Gate
- Entity reference check: Project selector, Provider/Model dropdown, Permission Mode selector, and Target CLI checklist use `<select>` / multi-select controls (never free-text IDs).
- Required field check covers `title`, `projectDir`, `provider`, `model`, `permissionMode` and the current publication plan. Generate evidence references from server state.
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

## Status after the `v5.1.0`–`v5.3.0` release review
The independent review of `v5.1.0`–`v5.3.0` found three Workbench issues. All three are fixed for `v5.4.0`:

- **The header always highlighted Supervised** (a constant comparison, whatever the thread's mode): **fixed.** The header shows the permission mode the server returns for the selected thread (`GET /api/workbench/threads/:id` on every selection) as a read-only status, with a neutral state for the shared workspace, a thread that is not loaded yet or an unknown mode. The internal `PR 1` / `PR 3` / sprint labels are replaced by the active project and path, thread, workspace kind, branch and next action.
- **Two Workbench threads could show the same edits** (the form never asked for a worktree, and review fell back to the project directory): **fixed.** The New Thread form offers "Dedicated worktree (own branch)" (the default in a Git repository with a commit) or "Shared project directory", and the selector and header show the actual path and branch. The worktree is created before the thread is recorded (`500 WORKBENCH_WORKTREE_CREATE_FAILED` leaves nothing behind); a missing dedicated worktree is `409 WORKBENCH_WORKTREE_MISSING` with a recovery choice (`POST /api/workbench/threads/:id/workspace` → `recreate-worktree` or `convert-to-shared`), never a silent fallback.
- **The UI lost the route back to a durable publication** (operation ids lived only in component state): **fixed.** Threads persist in `<user-data>/workbench/workbench-threads.json`, each publication operation is bound to its thread and keeps its approved terms and receipt, and `GET /api/workbench/threads/:id/publications`, `POST …/operations/:operationId/resume` and `POST …/operations/:operationId/abandon` let the review pane rediscover an unfinished operation after a reload and resume it with the same operation id and branch (fresh approval when the signer rotated or the terms drifted).

Verified by `verify-phase37-workbench-recovery` (9 checks): it boots the real Panel, creates one thread per mode across a hard restart, checks that a change in dedicated thread A is absent from B and from the shared workspace, and SIGKILLs the Panel once after the push and once after remote PR creation, expecting the original branch, one commit and one PR. The routes above follow the C.1 conventions (strict bodies, loopback guard, hosted `403`); see the [Sprint 37.4.0 C.1 trace](sprint-37.4.0.md#c1-api-contract-trace).

Still open from this sprint's release evidence: the installed offline desktop checks on Windows, macOS and Linux and the 500-message UI measurements, so the legacy Panel stays the default (see [Remaining acceptance evidence](README.md#remaining-acceptance-evidence)). The recovery UI is checked through compiled-bundle markers and its pure helpers, not a browser-driven test.

## Work Breakdown for release regression

Repeat the installed offline and publish-once cases in 37.6.0 and 37.6.10. Record the migration and performance results in 37.8.0 and 37.8.2. See the [execution order](execution.md).

## Risk Assessment for follow-up work

An installation can depend on source paths that are absent on a new computer. Keep the legacy recovery interface until the clean build passes.
