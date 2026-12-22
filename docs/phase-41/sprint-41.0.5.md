<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 41.0.5 | Creation and Commerce Continuity — Checkpoint B (`v6.4.0`)

[Phase overview](README.md) · [Prev: Sprint 41.0.4](sprint-41.0.4.md) · [Next: Sprint 41.0.6](sprint-41.0.6.md)

## 1. User Outcome & Owner

Connect the redesigned public website seamlessly to the established `6.1.0` `/launch/`, `/services/`, `/marketplace/`, and isolated `wallet.agent-os-protocol.com` applications — keeping each workflow owned by its dedicated surface, ensuring blank custom jobs are as prominent as examples, distinguishing discovery from purchase, and verifying cancel, interrupted return, repeat click, and original-delivery recovery.

- **Responsible Owner:** Commerce UX Lead
- **Dependencies:** Sprint `41.0.4`, shipped `v6.1.0` (Phase 38) `/launch/`, `/services/`, `/marketplace/`, `Orders` recovery, and isolated `wallet.agent-os-protocol.com`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Commerce UX Lead** | Website → `/launch/`, `/services/`, `/marketplace/`, `/wallet` handoff alignment & shared `DESIGN.md` chrome |
| **Wallet & Settlement Engineer** | Verify isolated wallet origin boundary, zero secrets on public pages, single-order recovery (`W64-08`, `W64-09`) |
| **Accessibility Specialist** | Mobile (`390×844`) & laptop (`1366×768`) continuity, keyboard focus & inline error preservation |

## 2. Affected Files, States, Negative Cases & Technical Requirements

- **Affected files:** `apps/website/launch/*`, `apps/website/services/*`, `apps/website/marketplace/*`, `apps/website/wallet/*` (informational guide linking to isolated `wallet.agent-os-protocol.com`), `agent-os/scripts/verify-phase41-commerce-continuity.ts`.
- **Ownership & boundary rules:**
  - `/launch/` accepts a visitor starting with a **blank custom job** alongside optional examples; clearly separates naming, Agent ID, model selection, trials, private activation, sharing, and publication (`W64-07`).
  - `/services/` explains inputs, outputs, availability, price, fees, maximum total, and receipt recovery; free preview works with zero wallet (`W64-08`).
  - `/marketplace/` focuses on discovery, reuse, and offering without splitting the same transaction across competing pages (`W64-08`).
  - `wallet.agent-os-protocol.com` remains strictly isolated with standalone guidance and safe return; **zero** signing keys, passphrases, or signing prompts on public marketing pages (`W64-09`).
- **C.1 API Contract Trace:** Reuses `6.1.0` `/api/*` and `Orders` reconciliation endpoints without creating duplicate checkout or signing paths.
- **C.2 Form Completeness Gate:** Blank custom job draft and preview forms preserve valid drafts on edit/cancel/refresh, require explicit separate action + exact-revision trial before sharing/publishing, and disable submit while in flight (`disabled={saving}`).
- **Pagination unwrap (R-23):** Verify Marketplace & Services catalogs unwrap paginated payloads (`res?.items ?? res?.data ?? []`) cleanly.
- **Error parsing pattern:** Parse interrupted return, cancelled checkout, or missing delivery (`err?.response?.data?.error || error.message`) into `Orders` reconciliation guidance — never initiating a duplicate charge or rerun (`W64-08`).
- **Button loading state pattern:** `Review draft`, `Try free preview`, `Review quote`, and `Check original order` enforce `disabled={loading}` with double-click guard.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Checkpoint B validates public, creator, and recovery journeys at both laptop (`1366×768`) and phone (`390×844`) sizes with full keyboard access (`W64-12`).

## 3. Tests, Evidence, Rollback & Exclusions

- **Tests & Evidence:** `verify-phase41-commerce-continuity` (controlled fixtures only; zero real-money spend) + Checkpoint B cold-cache recheck of `/panel` & `/panel/` (`W64-07`, `W64-08`, `W64-09`).
- **Rollback:** Public entry-link updates revert cleanly without affecting `6.1.0` vault/order schemas.

| Item | Classification | Action |
|---|---|---|
| Real Mainnet transactions or live listing creation | Scope boundary | Controlled fixtures only unless separately authorized |
| Hosting signing UI on `agent-os-protocol.com` | Scope boundary | Strictly forbidden (isolated `wallet.agent-os-protocol.com` only) |
| Trust/Concordium evidence pages | Scope boundary | Implemented in Sprint `41.0.6` |

## 4. Exit Criteria (Checkpoint B Gate)

1. Custom creator flow supports blank original job, private draft, edit/cancel, and enforces separate action + exact-revision trial for sharing/listing (`W64-07`).
2. Buyer flow separates discovery from purchase, runs free preview without wallet, and reconciles 1 original order with 0 duplicate charges/reruns (`W64-08`).
3. **Checkpoint B** signed off: public, creator, and recovery journeys demonstrated on laptop & phone, plus cold-cache `/panel` & `/panel/` recheck and independent visual review against `DESIGN.md`.
