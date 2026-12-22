<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | UX, Copy & Experience Lab Alignment (`v6.3.0`)

[Phase overview](README.md) · [Architecture](architecture.md) · [Permanent UX Standard](../ux-standard.md) · [Root Design System](../../DESIGN.md)

## 1. Visual Language & Cross-Release Continuity

- **From `6.1.0`:** Shared design tokens (`--base: #080f1d`, `--paper: #101e31`, `--mint: #4ce4cd`, `--head: #f3f7ff`, `--ice: #c8d9ed`, `--grey: #a4b9d2`, `--amber: #ffd18a`, `--focus-ring: 3px solid #83d4ff`), spacing, action hierarchy, and owner/payer/sponsor/buyer wallet vocabulary.
- **From `6.2.0`:** Readable task history, visibility rules, canonical task labels (`Planned`, `In progress`, `Blocked`, `Complete`, `Cancelled`), and privacy-safe 5-chapter Presenter Mode.
- **Native to Desktop:** System Tray (Windows), Menu Bar (macOS), Status Menu + ordinary window fallback (Linux), command palette (`Ctrl/Cmd+K`), keyboard shortcuts, light/dark/system themes, large type, high contrast, reduced motion, and `960×640` minimum window resilience.

## 2. First-Screen Clarity & Navigation (Verified in Experience Lab)

Explored `Agent_OS_6.3.0_Desktop_Experience_Lab.html` across `1280×900`, `1366×768`, and `960×640` (zero horizontal overflow on all three sizes):

- **First-screen Home:** Displays `Sample data` & `Browse only · $0` chips, `"Meet your first agent"` hero (`Get started`, `Try sample`), 5-step progress strip (`1 Explore → 2 Set up → 3 Run a task → 4 Improve → 5 Offer a service`), `"This device"` honest capability card, and `"Your next steps"` (`Check your device`, `Start with your own job`, `Moving from an older version?`).
- **Returning users:** Surface resumable recent task, pending approvals, last delivered artifact, and optional pinned expert starting workspace.
- **Sidebar (4 groups, 11 workspaces):**
  - *Workspace:* `Home`, `My Agents`, `Teams`, `Work`
  - *Create:* `Learning Studio`, `My Services`, `Marketplace`
  - *Control:* `Wallet`, `Approvals`
  - *System:* `Advanced`, `Settings`
  - *Footer:* `Pause all work`

## 3. Core Flows & Plain-Language Copy Rules

1. **6-Step First Launch Wizard:** `Welcome` (choose goal or custom job) → `Device` (verified capability check; shared memory counted once) → `Model` (Guided sample / Local model / Connected provider — *"Agent OS ships without a model"*) → `Agent` (name, purpose, local draft ID vs verified Agent ID) → `First task` (review route, visibility, `$0` max cost) → `Result`.
2. **Learning Studio:** *"Learning starts off. Remembering a preference never changes model weights."* Separates Memory & Skills, Training-Data Consent (with explicit exclusions), Candidate Weights, A/B/C/D comparison on fresh blind batch, automatic rejection of unsafe/approval-failing candidates, single-agent activation (invalidating stale service trials), and one-click rollback.
3. **My Services & Marketplace:** Blank custom draft is equally prominent alongside example templates. Private-by-default (*"Only you · This device · $0"*). Separate explicit decisions for sharing with another device, public listing, and paid pricing.
4. **OS-Specific Native Menu Copy:**
   - Windows: `System tray` · `"Launch at login is off by default."`
   - macOS: `Menu bar` · `"Launch at login is off by default."` (`Cmd+W` closes window explaining what continues; `Cmd+Q` respects in-flight work)
   - Linux: `Status menu` · `"If the desktop has no status menu, use the same actions from Settings."`
5. **Presenter Mode & Safe Exit:** 5 chapters (`0:00 / 0:45`, `Sample replay` or separately approved live result), keyboard controls (`Space`, arrows, `Esc`), and explicit Safe Exit confirmation (*"Finished presenting? Stop sharing your screen before returning to the private workspace."*).

## 4. Documented Deviations From the Offline Experience Lab

| Lab Behavior (Simulated Only) | Production `6.3.0` Requirement | Reason |
|---|---|---|
| Hardcoded Windows/macOS/Linux OS switcher pill & `6.3.0 LAB` pill | Real OS detection; zero lab controls or `LAB` badge in production | Prototype inspection aid only; never ship lab switches |
| Static sample hardware (`Radeon 8060S / 64 GB`) & simulated training scores (`A/B/C/D`) | Live hardware & runtime backend probe; real Forge runs & fresh blind evals | Never fabricate measurements or simulated success in production |
| Simulated `Preview unlock` & `Simulate pass/failure` trial buttons | Real `6.1.0` Keychain/passphrase unlock & real revision-bound trial runner | Production security & integrity boundary |
| Fictional `Open an upgrade rehearsal` modal | Real copy-before-mutate migration engine tested on disposable snapshots | Production data safety |
