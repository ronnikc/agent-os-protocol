<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `57.0.2` — Async Collaboration, Personal Decisions Reply-Back & Side-by-Side Rich Preview

**Phase:** 57 (`v8.2.0`)  
**Branch:** `sprint/57.0.2-collaboration-and-previews`  
**Traceability:** `V9-09`, `V9-10`, `V9-11`, `E57-03`

## 1. Async Collaboration (`V9-09`)
- `@mentions` extraction and personal scoped mentions feed (`GET .../mentions`).
- Bounded emoji reactions (`POST/DELETE .../messages/:messageId/reactions`) with per-actor toggle and live room/thread ACL checks.
- Full-text message search (`GET .../search?q=...`) filtering strictly by live room/thread ACLs BEFORE assembling snippets or counts.
- Personal follow/mute notification preferences (`PUT .../threads/:threadId/notifications`) strictly independent from personal Saved/Pinned Threads (`PUT/DELETE .../threads/:threadId/saved`, `GET .../saved-threads`).
- Immediate revocation purge: losing access to a private room/thread immediately strips its snippets, search counts, mentions, saved items, and notifications.

## 2. Personal Decisions → Originating Thread Reply-Back (`V9-10`)
- Carry Phase 56 clarification `request_id` into Desktop (`WalletAndApprovalsView.tsx` / `approvals-inbox`) and Hosted (`hosted-role-shell.js`) personal Decisions surfaces.
- Answering a clarification from Decisions commits **exactly one** verified reply into the exact authorized originating source thread with a durable bidirectional link (`reply_id` ↔ `request_id` ↔ `thread_id`), preserving audit trails and never granting approval or permission escalation.
- If access to the originating thread is revoked between read and write, fail closed (`403`) and keep the request pending without leaking or writing.

## 3. Side-by-Side Rich Artifact & Media Preview (`V9-11`)
- Support side-by-side preview of Markdown, HTML, PDF, Image (+ inline markup), Audio, and Video across Desktop (`ThreadWorkspaceView.tsx`) and Hosted (`hosted-threads-view.js`).
- Enforce room/thread/project ACLs on full reads, thumbnails (`?variant=thumbnail`), AND HTTP `Range` (`206 Partial Content`) byte requests.
- Isolate untrusted HTML previews in credential-free sandboxes (`sandbox=""` with zero `allow-scripts`, zero `allow-same-origin`, zero remote subresources), cap decoded preview sizes, and offer a clean **Safe Download** fallback when a media/document type is unsupported.

## 4. Acceptance Gate
- `npm run verify-phase57-collaboration-ui` exercising live Desktop & Hosted HTTP routes plus real headless Chrome CDP at `1440×900` and `390×844` (`0px` overflow, `0` CSP/console errors, `0` inline `style=` attributes, keyboard navigation & revocation purge).
