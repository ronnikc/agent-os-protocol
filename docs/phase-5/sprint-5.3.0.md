<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 5.3.0 — Non-Developer Onboarding Wizard & Workspace Mode UX (`AO-5D`)

**Goal:** Make the first 2 minutes after installing Agent OS intuitive for non-developers — zero `.env` editing, zero Git jargon, goal-based Starter Teams, visual sandbox diff approval, and one-click MCP client registration.

**Depends on:** Sprints `5.0.0`, `5.1.0`, `5.2.0`

---

## Scope

1. **First-Run 3-Step Onboarding Wizard (`agent-os-panel/tabs/onboarding.js`):**
   - **Step 1 — Mode & AI Fuel:** Choose **Local Mode (Private on this computer)** or **Connect to Swarm Lobby**. Paste an Anthropic / OpenAI / Gemini API key (saved straight to OS Keychain with 1-click **Test Connection**), OR select auto-detected installed CLI runtimes (Claude CLI, Codex CLI, Gemini CLI).
   - **Step 2 — Pick Your Folder & Sandbox Level:** Native OS folder picker (supports both Git repos and plain document/WordPress folders). Shows active sandbox badge (**Tier 1 Local Sandbox — Active**; optional **Tier 2 Strict Container** if Docker/Podman/OrbStack is detected).
   - **Step 3 — Choose a Goal-Based Starter Team:** Friendly cards mapped to `presets.json`:
     - *Privacy & Website Compliance* (`privacy-cmp`: Privacy & Consent Engineer, Frontend, WordPress, Security)
     - *Content, SEO & Proposals* (`content`, `seo`, `proposal-architect`, `ux`)
     - *Concordium Identity & x402* (`commerce-identity`)
     - *Build & Ship Software* (`starter-squad` / `sprint-full`)
2. **Workspace Mode vs. Developer Mode Toggle:**
   - **Workspace Mode (default for non-dev onboarding):** Clean 6-item surface — **Home / Chat**, **My Team**, **Files & Sandbox Diffs**, **Knowledge & Skills**, **Apps**, and **Spend & Safety**. Plain-English labels (e.g. "Review Proposed Changes" instead of "Git Worktree Diff").
   - **Developer Mode (1-click header toggle, default when launched via CLI):** Full 15-tab Agent OS Panel (`Tasks DAG`, `Gantt`, `Loop`, `Relay`, `Memory`, `Worktrees`, `Scheduled`, etc.).
3. **Visual Sandbox Diff & 1-Click Undo UI:**
   - Unified review drawer for both Git worktrees and non-Git folder snapshots: shows added/modified/deleted files, highlights redacted secrets if caught, and lets the user **Apply All**, **Apply Selected**, **Discard**, or **Undo Last Apply**.
4. **Drag-and-Drop Knowledge Base & Skill Studio Import:**
   - Drop PDFs, Markdown, text files, or folders directly onto the window to sanitize, chunk, and index into `@agent-os/knowledge-engine` or generate a reviewable `/train` skill draft.
5. **One-Click MCP Client Wiring:**
   - Optional button in Apps/Settings to register the bundled `aesirx-cmp-mcp` and `lobby-mcp-server` commands into detected local configs for Claude Desktop, Cursor, or Antigravity (preview-first diff before writing!).

## Verification Gate

- `npm run verify-ui` updated to test onboarding wizard state machine, Workspace Mode / Developer Mode toggle, and sandbox diff apply/undo controls.
- Accessibility check (`accessibility` agent checklist): full keyboard navigation, `aria-live` status updates, focus trap in onboarding modal, WCAG 2.1 AA contrast.
- Zero regression on existing 15-tab local & hosted Panel views.
