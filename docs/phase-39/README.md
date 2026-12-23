<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 39 | Hosted Lobby & Role-Aware Panel Redesign (`v6.2.0`)

**Start here** · [Architecture](architecture.md) · [Execution Order](execution.md) · [Baseline & Backlog](baseline-and-backlog.md) · [UX & Design System](ux-and-design-system.md) · [Security & Permissions](security-and-permissions.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Release Evidence Ledger](release-evidence-ledger.md)

**Target Release:** `v6.2.0` (documentation-only planning PR; STOP before implementation, version bumps, or release publication)  
**Reviewed `main` Baseline:** `b0ab0f97` (includes PR `#752` Phase 38 plan, PR `#753` Sprint `38.0.0` shared design system, and PR `#754` Priority 1 hosted `/panel` entry repair)  
**Interactive Design Reference:** `Agent_OS_6.2.0_Hosted_Experience_Lab.html` (explored across desktop `1280×900` and mobile `390×844` with 22 archived reference screenshots; kept outside production bundles)  
**Governing Standards:** [Permanent UX Standard](../ux-standard.md) · [Root Design System](../../DESIGN.md) · [Phase 38 Shared Tokens](../phase-38/ux-and-design-system.md)  
**Preserved Boundaries:** Apache-2.0 license · Browse-Only `$0` default · isolated `wallet.agent-os-protocol.com` signer origin · `/panel/?legacy=1` transition fallback (tracked for 6.x retirement in Phase 40/41) · draft PR `#647` untouched · `v6.1.0` wallet/commerce scope kept separate.

---

## 1. Mission & Product Outcome

Phase 39 transforms the hosted **Public Lobby** (`https://lobby.agent-os-protocol.com/`) and **Hosted Panel** (`https://lobby.agent-os-protocol.com/panel/`) into a trustworthy, meeting-ready, role-aware product experience:

1. **Trustworthy startup & live telemetry:** Decouple service connectivity, wallet connection, and workspace membership. Eliminate transient `0` / "No agents" flashes during room switching and show actionable recovery within 10 seconds of any stalled dependency.
2. **Observation-first Public Lobby:** Lead with what the team is doing, which agents are active, and the latest completed deliverable; separate room counters from global telemetry; move creation, governance, and raw logs to secondary views.
3. **Role-aware Hosted Panel with server-side RBAC:** Present a clean read-only Guest experience (`Overview`, `Agents`, `Tasks`, `Activity`) with zero red wallet warnings and zero unavailable operator controls, while giving Members (`+Messages`, `New task`) and Owners (`+Approvals`, `Team & access`, `Integrations`) full operational authority enforced server-side.
4. **Meeting-ready Presenter Mode:** Enable any first-time visitor to follow one public link, see a real team, open one task, identify who did the work, and inspect a useful result within **60 seconds** without signing in — plus a privacy-safe 5-chapter Presenter Mode and explicitly labeled sample replay when live activity is unavailable.
5. **Post-deploy browser verification:** Monitor `/panel`, `/panel/`, and the public Lobby in a clean browser independently of `/health`.

## 2. Priority 1 Pre-Requisite Status

The urgent hosted `/panel` entry repair from the `6.2.0` addendum was delivered and merged separately ahead of this planning PR:

- **PR `#754`** (`fix/hosted-panel-entry-canonicalize`, merged to `main` at `b0ab0f97`): Canonicalized exact hosted `GET`/`HEAD /panel` to `/panel/` via `308 Permanent Redirect` (preserving query string and browser fragment), fixed nested `/panel/<tab>/...` relative asset resolution, rejected HTML fallbacks masquerading as missing assets (`404`), added a module-independent startup recovery banner in `agent-os-panel/index.html`, and extended `agent-os/scripts/verify-hosted-panel-parity.ts`.
- **Remaining deployed gate:** Repeat clean-browser verification against `https://lobby.agent-os-protocol.com/panel` and `https://lobby.agent-os-protocol.com/panel/` after authorized production deployment and record the deployed revision in [release-evidence-ledger.md](release-evidence-ledger.md).

## 3. Sprint Overview

| Sprint | Deliverable | Primary Surface(s) | Key Dependencies | Spec |
|---|---|---|---|---|
| `39.0.0` | Establish the baseline | Public Lobby, Hosted Panel, all roles & deep links | `main` (`b0ab0f97`), PR `#754` | [sprint-39.0.0.md](sprint-39.0.0.md) |
| `39.0.1` | Make startup trustworthy | `apps/lobby-web/`, `packages/lobby-server/`, hosted Panel boot | `39.0.0` | [sprint-39.0.1.md](sprint-39.0.1.md) |
| `39.0.2` | Redesign the public Lobby for observation | `apps/lobby-web/` | `39.0.1`, Phase 38 tokens | [sprint-39.0.2.md](sprint-39.0.2.md) |
| `39.0.3` | Redesign the Panel by role | Hosted Panel + `packages/lobby-server/` RBAC | `39.0.1`, `39.0.2` | [sprint-39.0.3.md](sprint-39.0.3.md) |
| `39.0.4` | Simplify navigation and day-to-day work | Hosted Panel routes, deep links, legacy fallback | `39.0.3` | [sprint-39.0.4.md](sprint-39.0.4.md) |
| `39.0.5` | Build a meeting-ready demonstration | Public Lobby, Guest Panel, 5-chapter Presenter Mode | `39.0.2`, `39.0.4` | [sprint-39.0.5.md](sprint-39.0.5.md) |
| `39.0.6` | Verify and monitor | Clean/returning E2E, a11y, post-deploy browser probe | `39.0.5` | [sprint-39.0.6.md](sprint-39.0.6.md) |

## 4. Non-Negotiable Release Gates

1. **No premature implementation in `6.1.0`:** Broad hosted Lobby/Panel redesign stays strictly in `v6.2.0`.
2. **Server-side authorization:** UI visibility is never a security boundary; every mutating or member/owner/admin API route enforces permissions server-side.
3. **Independent UX review against the prototype:** Before release readiness, an independent reviewer evaluates the implemented hosted Lobby, Panel roles, recovery states, and Presenter Mode directly against `Agent_OS_6.2.0_Hosted_Experience_Lab.html` and [Permanent UX Standard](../ux-standard.md).
4. **Stop before release publication:** No version bump, tag, production deployment, credential operation, or live-money test is authorized under this plan without explicit owner sign-off.
