<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 43 | Unified Threads & Full Operational Workspace Parity (`v6.6.0`)

**Start here** · [Master Roadmap (`v6.6.0` → `v7.0.0`)](../roadmap-v6.6-to-v7.0.md) · [Phase 47 (`v7.0.0` Projects & Signing)](../phase-47/README.md) · [Provider Integration Checklist](provider-integration-checklist.md) · [Release Evidence Ledger](release-evidence-ledger.md) · CSVs: [Traceability Matrix (`T01`–`T20`)](traceability-matrix.csv) · [Evidence Register](evidence-register.csv)

**Target Release:** `v6.6.0` (Documentation-only planning PR; **STOP** after planning review and checks — no product code changes, version bumps, tagging, publishing, or deployments are authorized here.)  
**Verified `origin/main` Baseline:** `2514a5bfa71400c41dc0f074c86da567bb7bd795` (`v6.5.0` + merged PR `#795`)  
**Current `package.json` Version:** `6.5.0` (remains frozen until Sprint `43.0.7` release authorization)

---

## 1. Mission & Approved Design Decisions

Phase 43 (`v6.6.0`) folds in the production fix sprint already merged on `main` ([PR `#795`](https://github.com/ronnikc/agent-os-protocol/pull/795), `2514a5bf`) and completes the daily operational workspace across **both** the **Hosted Web Panel** (`https://lobby.agent-os-protocol.com/panel/`) and the **Installed Desktop Panel** (`apps/workbench-ui/`) under root [`DESIGN.md`](../../DESIGN.md):

1. **Unified Threads, Bounded Pagination, Non-Destructive Archiving & Explicit Per-Thread Boss (`43.0.1`, `43.0.2`, `43.0.5`):**
   - Every message lives inside a canonical workspace-scoped **Thread** (`#general` preserved as default for existing workspaces with 100% historical compatibility).
   - Operators can open new Threads, assign a **Team Preset** (with explicit member/revision provenance) or **individual specialist agents**, and choose explicit **`boss_mode`**: `inherit` (workspace Boss), `assigned` (specific authorized Boss agent for that thread), or `none` (direct specialist mode).
   - All thread/message/event read routes enforce **bounded cursor pagination** (`?limit=all` removed from normal reads); full export is provided only via a separately authorized, bounded, audit-logged Owner/Admin export route (`GET /threads/:threadId/export`).
   - Deleting/archiving a thread performs a **non-destructive archive** (`status: 'archived'`, `409 THREAD_ARCHIVED` on subsequent writes) while preserving 100% of historical messages and audit receipts immutably.
   - New unassigned threads never implicitly dispatch to all workspace agents; disagreements between `thread_id` and `room_id` fail closed (`400`/`409`); exact read/write authorization is enforced across all 6 roles × Public/Private visibility × workspace/thread scope (including cross-thread denial and revocation); thread membership stays strictly separate from visibility, repo grants, execution authority, and financial authority.
2. **Complete Server-Side 6-Role Grouped Navigation (`43.0.2`):**
   - Owner/Admin left sidebar expands cleanly into **10 grouped destinations** (`Workspace`: Overview, Threads, Agents · `Delivery`: Plan & Sprints, Files & Code, Memory & KB · `Governance`: Approvals, Activity · `Admin`: Team & access, Integrations), while Members see **6 destinations** and Guests/Visitors/Invited keep **4 read-only views** (`Browse only · $0`) in public lobbies (`401`/`403` in private lobbies).
   - Enforced by a complete **server-side 6-role × visibility × scope action and data matrix** (never UI-only hiding), with safe modern redirects for all legacy bookmarks (`/panel/#messages`, `#tasks`, `#requests`, `#apps`, `?legacy=1`) and zero restored classic code.
3. **First-Class Operational Surfaces (`43.0.3`, `43.0.4`):**
   - **`Plan & Sprints`:** 4-column Sprint Kanban board, Phases & Gantt timeline (`HostedState` authoritative operational store + explicit opt-in sanitized branch sync to `agent-os/planning.json`, never silently overwriting `planning.json` or pushing to protected `main`), Scheduled automations, and Hosted Loop/Run supervision.
   - **`Files & Code`:** Split repo tree + code viewer + branch selector + live CI Checks + active PR + UI Assist.
   - **`Memory & KB`:** Hosted Living Memory (`HostedState.memories` + explicit opt-in sanitized previewed sync with `agent-os/shared-memory/` `LESSONS.md`/`facts.jsonl`, search/pin/forget/conflict handling) + Knowledge Base upload, query, and sync.
   - **`Agents`:** Full 142-specialist Cloud Roster & Controls (compact horizontal row actions), **Skills Studio** (`/skills`), **Identity & DIDs**, and Drafts/Provider Keys.
4. **Measured Large-Dataset Performance & Compatibility (`43.0.6`):**
   - Verified against **both** a **25,000+ event production-scale workload** and a **5,000-event / 500-message workload**, reporting actual measured `p50`/`p95` cold and warm timings, bounded pagination payload sizes, and resource usage.

---

## 2. Eight-Sprint Execution Map (`43.0.0`–`43.0.7`)

| Sprint | Title | Status / Gate | Specification |
|---|---|---|---|
| **`43.0.0`** | Folded `#795` (`2514a5bf`) Baseline Verification | Delivered on `main`; re-verify exact head | [sprint-43.0.0.md](sprint-43.0.0.md) |
| **`43.0.1`** | Unified Thread Protocol, Complete Per-Thread Boss Contract & Routing | Planned (`T01`) | [sprint-43.0.1.md](sprint-43.0.1.md) |
| **`43.0.2`** | Hosted Web Panel — 2-Pane `Threads` Workspace & 6-Role Grouped Sidebar (`4 / 6 / 10`) | Planned (`T01`, `T02`) | [sprint-43.0.2.md](sprint-43.0.2.md) |
| **`43.0.3`** | Hosted Web Panel — First-Class `Plan & Sprints` (`Kanban`, `Phases & Gantt`, `Scheduled & Loop`) | Planned (`T03`) | [sprint-43.0.3.md](sprint-43.0.3.md) |
| **`43.0.4`** | Hosted Web Panel — `Files & Code`, `Memory & KB`, `Skills Studio` & `Identity & DIDs` | Planned (`T04`, `T05`) | [sprint-43.0.4.md](sprint-43.0.4.md) |
| **`43.0.5`** | Installed Desktop Panel — Unified Threads, Per-Thread Boss & Existing Runtime Profiles | Planned (`T01`) | [sprint-43.0.5.md](sprint-43.0.5.md) |
| **`43.0.6`** | Cross-Surface Verification, 25,000+ Event Performance Benchmark, Compatibility & Docs | Planned (`T01`–`T05`) | [sprint-43.0.6.md](sprint-43.0.6.md) |
| **`43.0.7`** | Astra Independent Review, Dedicated Remediation PR & Separately Authorized `v6.6.0` Cut | Mandatory Gate | [sprint-43.0.7.md](sprint-43.0.7.md) |

---

## 3. Preserved Boundaries

- **Locked `docs/phase-38/` through `docs/phase-42/`:** Preserved strictly without modification.
- **Draft PRs `#647` & `#781`:** Preserved untouched in draft (`isDraft: true`).
- **Apache-2.0, `DESIGN.md`, strict CSP (`script-src 'self'`), zero classic `agent-os-panel/`, isolated Agent Wallet, Browse-Only `$0`:** Enforced across every sprint and verified automatically in CI.
- **Automatic `main` Deploy vs. Authorized Release Cut:** Routine approved sprint PR merges to `main` trigger the existing `.github/workflows/deploy.yml` sync (pre-gated by `[CI-FIXTURE]` + `[CANDIDATE-BROWSER]`, verified post-merge via `[DEPLOYED-PROBE]`, with `package.json` frozen at `6.5.0`); version bumps, git tags (`v6.6.0`), desktop installers, SDK publishes, and public release announcements remain strictly gated on Astra's review, fix PR, and separate Owner release authorization (see [sprint-43.0.7.md](sprint-43.0.7.md)).
