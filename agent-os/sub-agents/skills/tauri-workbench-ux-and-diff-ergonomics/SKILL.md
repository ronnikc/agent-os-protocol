Title: Tauri Workbench UX, Exact-Tree Diff & Scoped Execution Ergonomics
Keywords: desktop-workbench-ux, tauri-webview-csp, react-19-split-panes, hunk-selection-tree-oid, unified-mcp-gateway, scoped-pty-grants, companion-thread-grants, keyboard-command-palette, exact-tree-pr-recovery, legacy-panel-fallback
Agents: desktop-workbench-ux-architect
When to use: Build, audit, or verify the zero-CDN React 19 Desktop Workbench, strict CSP packaging, exact-tree hunk PR publication, unified MCP gateway, scoped PTY, and revocable companion grants.
Version: 1.0.0
Last updated: 2026-12-19

# Tauri Workbench UX, Exact-Tree Diff & Scoped Execution Ergonomics

## Overview

Guide end-to-end engineering of Agent OS Protocol's compiled offline Desktop Workbench (`apps/workbench-ui/`), ensuring T3-grade speed and keyboard ergonomics alongside fail-closed cryptographic receipts, exact Git tree selection, minimal-env scoped PTY execution, and revocable mobile companion grants.

## Workflow

1. **Zero-CDN Packaging & Strict Script CSP:** Bundle React 19, Tailwind CSS v4, and offline `.woff2` fonts into `dist/workbench-ui/` with `assetsInlineLimit: 0`; move Desktop boot logic to `bootstrap.js`; remove `'unsafe-inline'` from `script-src`; preserve the legacy `/` default and `?legacy=1` override.
2. **Exact-Tree Hunk Review & Recoverable Publication:** Inspect worktrees read-only with deterministic `hunkId`s and redacted display patches; compute immutable `treeOid` inside an isolated temporary `GIT_INDEX_FILE` without mutating `.git/index` or unselected edits; invalidate approval on drift (`409 SELECTION_DRIFT_DETECTED`); verify signed `DecisionReceipt`s server-side; checkpoint commits/pushes/PRs atomically and reconcile remotes before retrying.
3. **Shared Execution Policy & Unified MCP Gateway:** Gate CLI config writes, restores, and PTY sessions with short-lived scoped `ExecutionGrant`s; block hosted/legacy surfaces fail-closed; block secret literals (`CONNECT_SECRET_EXPOSURE_BLOCKED`); require unchanged `previewDigest` and save timestamped backups before applying CLI config updates.
4. **Scoped PTY & Companion Thread Isolation:** Spawn shells using `buildMinimalChildEnv()` (stripping all API keys/tokens/wallet vars); close sockets and kill shells immediately on grant revocation; issue distinct revocable per-thread companion grants keeping `allowRemoteExecution: false`.

## Quality Gate

- `npm run verify-phase37-workbench-packaging` passes with 0 CDN references and 0 inline `<script>` tags
- `npm run verify-phase37-workbench-publish` proves single-hunk isolation, drift `409`, forged receipt `403`, and crash-after-PR reconciliation
- `npm run verify-phase37-workbench` verifies execution grants, MCP gateway restore, scoped PTY kill-on-revoke, companion isolation, and hosted denial

## Chain Metadata

```yaml
slug: tauri-workbench-ux-and-diff-ergonomics
stage: S2
suggested_next:
  - agent-harness-reliability-streams-and-idempotency
  - runtime-verification
```
