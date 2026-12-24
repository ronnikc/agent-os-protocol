<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `43.0.5` — Installed Desktop Panel Unified Threads, Per-Thread Boss & Existing Runtime Profiles

**Release:** `v6.6.0` (Phase 43)  
**Traceability:** `T01` (`E43-05`)  
**Target Files:** `apps/workbench-ui/src/views/ThreadWorkspaceView.tsx`, `apps/workbench-ui/src/views/TeamsLobbyView.tsx`, `apps/workbench-ui/src/App.tsx`, `agent-os/scripts/panel-routes/workbench-routes.ts`

---

## 1. Objective

Bring the **Installed Desktop Panel** (`apps/workbench-ui/`) into 1:1 mental-model parity with the Hosted Web Panel on **Threads, Team/Agent Assignment, Non-Destructive Archiving, and Per-Thread Boss**, while preserving every local-only Desktop power capability (`Terminal PTY`, `Dedicated Git Worktrees`, `Hunk Diff & Review`, `Local Offline Inference`, `Forge Studio`, `Emergency Takeover`, and `Isolated Wallet`).

---

## 2. Deliverables

1. **Upgraded 2-Pane `ThreadWorkspaceView.tsx`:**
   - **New Thread Composer & Thread Detail Header:**
     - Choose **Team Preset** (from `agent-os/sub-agents/presets.json`) or **individual agents**.
     - Select explicit **Boss Mode** (`Inherit Workspace Boss` | `Assign Thread Boss` | `No Boss (Direct)`).
     - Select **Existing Runtime & Provider Profile** cleanly from shipped adapters: **`acp`** (generic ACP, ready for the dedicated first-class **`antigravity-agy`** / `agy acp` Gemini Neon integration in Sprint `44.0.1`), legacy **`gemini-cli`**, **`claude-cli`**, **`codex-cli`**, **`api` (BYOK)**, and **Local Offline (`ollama` / `lmstudio` / `unsloth`)** — displaying truthful capability & billing status (`local-offline $0` / `cli-account` / `byok-api` / `unavailable`) without fabricating unconfigured CLI availability or silently switching billing modes!
   - **Unified Bounded Thread Message Stream:**
     - Messages inside a Desktop Thread flow through the unified bounded thread/room store (`room_id = thread.lobbyRoomId || thread.threadId`, paginated `limit=100` with `Load older`) with target selector (`Thread Boss` / `@Assigned Team` / specific specialist), preserving Phase 42 `C14` room-scoped file attachments (`readRoomFile`, `reconcileScopedAttachment`, immediate clear on workspace/thread switch).
     - Supports non-destructive thread archiving (read-only audit view, composer disabled on archived threads) and keeps **`Messages & Prompt`**, **`Terminal (PTY)`**, and **`Diff & Review`** side-by-side inside the same Thread Detail pane.
   - **1-Click Cross-Workspace Links:** From any Thread Detail header, jump directly to that thread's linked **Sprint / Phase (`Work & Threads → Sprint & Gantt`)**, **Workspace Files**, or **Living Memory**.
2. **Compatible Retirement of Disconnected Flat `Messages` Tab (`TeamsLobbyView.tsx`):**
   - Only **after** compatible migration binds existing `#general` and custom room messages into Desktop Threads with zero message loss, replace the isolated flat `Teams & Lobbies → Messages` tab with a direct **Open Thread in Work & Threads** / embedded thread switcher scoped to the active Local or Remote Lobby — ensuring **every message on Desktop belongs to a Thread**.
   - Preserve Watercooler and Swarm Feast tabs cleanly wired to Thread IDs.

---

## 3. Acceptance & Verification (`verify-phase43-desktop-threads.ts`)

- `[CI-FIXTURE]` & `[CANDIDATE-BROWSER]`:
  - `npm run build-workbench-ui` passes with zero TypeScript errors.
  - Existing Phase 40 (`verify-phase40-*`) and Phase 42 (`verify-phase42-desktop-workspace-and-learning`, `verify-phase42-connected-journeys`) suites remain 100% green (including `C14` room-scoped attachments and `C17` Living Memory/KB contracts).
  - Demonstrates selecting and assigning existing **`acp`, legacy `gemini-cli`, `claude-cli`, `codex-cli`, `api`, and local runtime profiles** through the unified Thread interface (with truthful `unavailable` disclosure when a binary is absent in CI and zero silent billing switches).
  - Verifies Desktop connected to Local Lobby AND connected to Remote Lobby preserves Thread IDs, per-thread Boss, non-destructive archive state, and bounded message history cleanly.
- `[NATIVE-CANDIDATE]`: Verify packaged Desktop shell startup & thread persistence where runner supports it (environment-bounded if runner lacks GUI/installer prerequisites).
