<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | UX & Design System (`v6.2.0`)

[Phase overview](README.md) · [Baseline & Backlog](baseline-and-backlog.md) · [Permanent UX Standard](../ux-standard.md) · [Root Design System](../../DESIGN.md)

## 1. Visual Foundation & Prototype Parity

Phase 39 reuses the shared dark-navy design tokens (`--base: #080f1d`, `--paper: #101e31`, `--header-bg: #0b1525`, `--mint: #4ce4cd`, `--head: #f3f7ff`, `--ice: #c8d9ed`, `--grey: #a4b9d2`, `--amber: #ffd18a`, `--focus-ring: 3px solid #83d4ff` with `4px` offset) established in Sprint `38.0.0` (`apps/website/shared/phase38-design-system.css`).

**Reference exploration verified (`Agent_OS_6.2.0_Hosted_Experience_Lab.html`):**
- Desktop (`1280×900`) and mobile (`390×844`) layouts render with **zero horizontal overflow**.
- Mobile top header wraps cleanly into 2 rows and shortens `Presenter mode` to `Present`; cards stack in reading/task order.

## 2. Public Lobby Layout (Observation First)

- **Workspace header:** Room switcher (`<h1>` opening **Lobby directory** distinguishing public rooms from invite-only private workspaces), live connection pill (`Connected` / `Loading` / `Update delayed` / `Offline`), and role badge (`Guest · Read-only`).
- **2×2 primary grid:**
  1. **Featured task** (`FEATURED TASK` + outcome pill, plain-language summary, primary `View result` + secondary `Follow the task` 5-step modal).
  2. **Agent team** (compact roster of active agents with plain role names + `All agents` link).
  3. **Recent tasks** (title, owner agent, timestamp, canonical status label + `Open board` link).
  4. **Team activity** (human-readable timestamped timeline + `All activity` link; raw JSON payloads behind labeled disclosure only).
- **Telemetry grouping:** Global stats (`total lobbies`, `connected agents`) are visually separated from selected-room metrics and never mixed with room empty states.

## 3. Role-Aware Panel Navigation Matrix

| Role | Visible Primary Tabs | Primary Action / Banner | Wallet Treatment | Server Capability Contract |
|---|---|---|---|---|
| **Signed-out Visitor / Guest** | `Overview`, `Agents`, `Tasks`, `Activity` (4 tabs) | Read-only banner (`Guest view · Read public work. No wallet needed.`) + `Switch view` / `Back to Lobby` | **Zero red wallet warning.** Browse-Only `$0`. | Read-only public room endpoints only; all writes return `401`/`403`. |
| **Member** | `Overview`, `Agents`, `Tasks`, `Activity`, `Messages` (5 tabs) | `New task` CTA on `Overview` and `Tasks`; team notes in `Messages` | Optional; clearly separated from workspace login. | Can create/coordinate scoped tasks & messages; admin/approval routes return `403`. |
| **Owner / Administrator** | `Overview`, `Agents`, `Tasks`, `Activity`, `Messages`, `Approvals` (badge), `Team & access`, `Integrations` (8 tabs) | Pending approval review banner on `Overview`; full governance controls | Wallet signing isolated on `wallet.agent-os-protocol.com`; connecting never grants spend. | Full workspace governance enforced server-side with audit trail. |

## 4. Seven Mandatory Connection & Recovery States

Verified against `Agent_OS_6.2.0_Hosted_Experience_Lab.html` (`zero` is **never** substituted for unknown counts in any state):

| State | Badge | User-Facing Copy | Metric Display | Required Safe Actions |
|---|---|---|---|---|
| **Healthy** | `Connected` | Normal live workspace | Confirmed room counts | Normal navigation |
| **Slow first load (`>10s` stall)** | `Loading` | *"Loading the team… Waiting for the first response."* | Counts hidden (skeleton only) | `Retry` / `Finish loading`, `Watch sample replay` |
| **Delayed updates** | `Update delayed` | *"Updates are delayed. Last confirmed update at `<time>`. Changes are paused. Drafts stay in this tab."* | Last confirmed counts preserved | `Reconnect`, `Sample replay` |
| **Connection lost** | `Offline` | *"Connection lost. Last confirmed update at `<time>`. Changes are paused. Drafts stay in this tab."* | Last confirmed counts preserved | `Reconnect`, `Sample replay` |
| **Access expired / Permission required** | `Access expired` | *"Your session ended. Team access is paused."* | Counts hidden | `Sign in / Resume session`, `Continue as guest` |
| **Panel startup failed** | `Startup failed` | *"The Panel couldn't start. The workspace files did not load."* (works without JS bundle) | Counts hidden | `Reload Panel`, `Back to Lobby` |
| **Confirmed empty room** | `Connected` | *"No activity yet. This room has no connected agents."* | Zero-count KPIs hidden | `Switch room`, `Watch sample replay` |

## 5. Meeting-Ready Interactive Guest Demo & Presenter Mode

- **60-second guest path:** From a single public link (`lobby.agent-os-protocol.com/` or homepage demo CTA), a first-time visitor sees the active team, opens one task, identifies who performed each step, and inspects the deliverable in `< 60s` with zero login.
- **5-chapter Presenter Mode (`0:00 / 0:45`):**
  - Chapters: `01 Brief` → `02 Assignment` → `03 Comparison` → `04 Review` → `05 Delivery`.
  - Chrome stripped: hides primary nav, role switcher, workspace switcher, wallet addresses, internal IDs, approvals, and private work.
  - Controls: `Play/Pause` (`Space`), `Previous/Next` (`←`/`→`), `Restart`, `Full screen`, `Exit` (`Esc`).
  - **Explicit sample replay rule:** Whenever live room data is unavailable, display a clear choice to enter `• SAMPLE REPLAY` with an explicit return to live data. **Never** silently substitute a curated sample replay for live workspace activity.
