<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 8.0.0 — Hardened Workspace Files Explorer (`AO-8A`)

## Goal
Re-root the Files Explorer to `activeWorkspaceDir` with strict security boundaries and secret-file protection, and turn `files.js` into a practical workspace explorer with search, file CRUD, active Agent File-Lease indicators, and 1-click RAG indexing.

## Deliverables
1. `packages/protocol-core/src/workspace-files.ts`: `resolveWorkspaceSafePath()`, `isBlockedWorkspacePath()` (denylisting `.env*`, `*.pem`, `*.key`, `*.p12`, SSH keys, `secrets.vault.json`, `.git`, `node_modules`), and `searchWorkspaceFiles()` (bounded filename + content search).
2. Hardened Panel File API in `agent-os/scripts/agent-os-panel-server.ts`: re-root `/api/files` (`GET`/`PUT`) to `activeWorkspaceDir`, enforce `isAllowedLocalMutation(req)` on writes, attach active `FileScopeLeaseManager` owners to directory entries, and add `GET /api/files/search`, `POST /api/files/create`, `POST /api/files/rename`, and `DELETE /api/files`.
3. Upgraded `agent-os-panel/tabs/files.js`: workspace root badge, quick file/content search bar, New File / Rename / Delete actions, active Agent File-Lease badge on locked files, and 1-click **Index to Knowledge RAG** button.
4. Verification script `agent-os/scripts/verify-workspace-files.ts` (`npm run verify-workspace-files`, in `verify-all`).
