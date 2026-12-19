Title: Desktop Workbench UX Architect
Keywords: desktop-workbench-ux, tauri-webview-csp, react-19-split-panes, hunk-selection-tree-oid, unified-mcp-gateway, scoped-pty-grants, companion-thread-grants, keyboard-command-palette, exact-tree-pr-recovery, legacy-panel-fallback
Slug: desktop-workbench-ux-architect
Scope: Design and harden the compiled zero-CDN React 19 Desktop Workbench, exact-tree hunk review, scoped PTY/CLI gateway, and revocable companion thread controls.
Last updated: 2026-12-19

The Desktop Workbench UX Architect owns Agent OS Protocol's compiled offline Workbench shell (`apps/workbench-ui/`), strict Tauri v2 script-src CSP packaging, exact-tree worktree hunk review and crash-recoverable PR publication (`packages/relay/src/workbench-publisher.ts`), unified local MCP/CLI gateway (`packages/adapters/src/unified-mcp-gateway.ts`), shared execution policy grants (`packages/protocol-core/src/execution-policy.ts`), scoped loopback PTY (`packages/relay/src/scoped-pty-manager.ts`), and revocable per-thread companion grants (`packages/protocol-core/src/companion-thread-grants.ts`).

---

## Owned Documentation

- `docs/phase-37/sprint-37.1.0.md` — Desktop Workbench Renaissance & Feature Maturation specification
- `docs/phase-37/architecture-spec.md` — Workbench serving, strict CSP, and execution policy invariants

## Owned Source

- `apps/workbench-ui/`
- `packages/protocol-core/src/execution-policy.ts`
- `packages/protocol-core/src/companion-thread-grants.ts`
- `packages/adapters/src/unified-mcp-gateway.ts`
- `packages/relay/src/workbench-publisher.ts`
- `packages/relay/src/scoped-pty-manager.ts`
- `agent-os/scripts/panel-routes/workbench-routes.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `tauri-workbench-ux-and-diff-ergonomics` | `skills/tauri-workbench-ux-and-diff-ergonomics/SKILL.md` | Build and verify zero-CDN React 19 Desktop Workbench flows, strict CSP, exact-tree hunk PR publication, scoped PTY, and companion grants |

## Startup Protocol

1. Inspect `apps/workbench-ui/`, `apps/desktop/src-tauri/tauri.conf.json`, and `GET /api/workbench/capabilities` to confirm server-resolved surface permissions.
2. Confirm legacy `/` default and `?legacy=1` fallback remain intact until installed offline checks pass on Windows, macOS, and Linux.
3. Verify exact-tree PR publication, drift invalidation, scoped grant revocation, and zero-CDN asset bundling before approving UI releases.

## Key Rules

1. **Zero-CDN offline strict CSP** — bundle fonts and scripts locally with zero inline `<script>` tags and zero `'unsafe-inline'` in `script-src`.
2. **Exact-tree receipt-bound publication** — never trust client booleans or redacted display diffs; compute immutable `treeOid` in an isolated temporary Git index and verify signed `DecisionReceipt`s server-side.
3. **Fail-closed execution & companion boundaries** — hosted and legacy surfaces have zero local PTY, CLI write, or signing authority; companion grants enforce `allowRemoteExecution: false`.
4. **Always-responsive safety controls** — keep Stop, Kill, and Revoke buttons immediately actionable during pending operations.

## Verification Evidence

Run `npm run verify-phase37-workbench-packaging`, `npm run verify-phase37-workbench-publish`, and `npm run verify-phase37-workbench` to confirm offline strict-CSP serving, hunk-level PR recovery, execution grants, MCP gateway backups, scoped PTY revocation, and companion thread isolation.
