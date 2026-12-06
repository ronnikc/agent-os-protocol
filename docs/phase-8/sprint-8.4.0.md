<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 8.4.0 — Unified Approvals Inbox & Messages v2 (`AO-8E`)

## Goal
Give users one single-pane inbox for every human-in-the-loop approval gate across Agent OS, and upgrade the Messages tab with search, local RAG file attachments, `@agent` quick-insert, and Prompt-Injection Firewall indicators.

## Deliverables
1. Unified Approvals aggregation endpoint `GET /api/approvals/unified` & decision router `POST /api/approvals/unified/decide` (guarded by `isAllowedLocalMutation(req)`, `R8-04`) combining Lobby Requests, Durable Loop Checkpoints, Self-Learning Skill Proposals, Maker-Checker Handoffs, Sandbox Diffs, and FinOps Spend Pauses.
2. Upgraded `agent-os-panel/tabs/requests.js`: source filter pills (`All`, `Lobby`, `Loops`, `Skills`, `Handoffs`, `Sandbox`, `FinOps`), live pending counter, and 1-click Approve / Reject / Inspect actions directly inside the unified inbox.
3. Upgraded `agent-os-panel/tabs/messages.js`: instant full-text search box, `@agent` quick-mention chips, local file attachment uploader wired to `/api/kb/v2/ingest` (parity with hosted attachments), and Firewall sanitized-content warning badges.
4. Verification script `agent-os/scripts/verify-approvals-inbox.ts` (`npm run verify-approvals-inbox`, in `verify-all`).
