<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 41.0.4 | Meeting and Demonstration Experience (`v6.4.0`)

[Phase overview](README.md) · [Prev: Sprint 41.0.3](sprint-41.0.3.md) · [Next: Sprint 41.0.5](sprint-41.0.5.md)

## 1. User Outcome & Owner

Enable anyone to rehearse and deliver a public task demonstration in **under 60 seconds** without signing in — supporting an explicitly selected sample or permitted live result, keyboard/manual controls, safe full screen, privacy-preserving exit, unavailable-room rehearsal, and an isolated illustrative **What-if quote calculator** (`W64-06`) that never mutates the underlying task.

- **Responsible Owner:** Demo & UX Lead
- **Dependencies:** Sprint `41.0.3`, `6.2.0` 5-chapter Presenter Mode, revised `Agent_OS_6.4.0_Lobby_Experience_Lab.html`.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Demo & UX Lead** | 5-step story (`Brief` → `Delivery`), isolated What-if quote exercise (`W64-06`), `< 60s` meeting flow |
| **Privacy & Security Reviewer** | Seeded private-canary audit across Presenter slides, overlays, tab hiding, and exit states (`W64-05`) |
| **Accessibility Specialist** | `Space`, `ArrowLeft`/`ArrowRight`, `Escape`, slider keyboard/ARIA value announcements, `prefers-reduced-motion` |

## 2. Affected Files, States, Negative Cases & Technical Requirements

- **Affected files:** `apps/lobby-web/*` (Presenter & What-if modules), `apps/website/services/*` (link to interactive preview), `agent-os/scripts/verify-phase41-whatif-calculator.ts`.
- **What-if quote calculator contract (`W64-06`, strictly synthetic/illustrative):**
  - Editable `Total budget` and `Delivery deadline` inputs in isolated client state; every recalculation clearly labeled `"Illustrative example — original task stays unchanged"`.
  - Exact deterministic outcomes verified in CI:
    - `$750` & `12 days` → **Birch Paper** wins at `$620` (`8 days`, `$130` under budget)
    - `$750` & `7 days` → **Fjord Print** wins at `$710` (`6 days`, `$40` under budget)
    - `$650` & `7 days` → **No quote qualifies** (Cedar Late, Birch Late, Fjord Over budget)
    - `$650` & `17 days` → **Cedar Pack** wins at `$560` (`16 days`, `$90` under budget)
  - `Original limits` reset restores `$750` / `12 days` and confirms zero mutation to the underlying source task.
- **C.1 API Contract Trace:** What-if runs 100% locally with **zero network writes** (`POST`/`PUT`/`PATCH` forbidden); Presenter reads strictly allowlisted public/approved task payloads.
- **C.2 Form Completeness Gate:** Budget and deadline controls include visible `<label>`s, numeric units (`USD`, `days`), keyboard step increments, `aria-valuetext`, and a clear `Reset` action.
- **Pagination unwrap (R-23):** N/A — bounded 3-supplier illustrative dataset and 5-chapter story.
- **Error parsing pattern:** Unavailable live room parses `error.message` into an honest prompt offering explicit `Watch sample replay` — never silently switching to sample data (`W64-05`).
- **Button loading state pattern:** `Present`, `Play/Pause`, `Toggle full screen`, and `Exit` enforce `disabled={loading}` during transitions.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Full keyboard control (`Space`, arrows, `Escape`), tab-hiding pause behavior, screen-reader announcements for recalculation results & chapter changes, and `prefers-reduced-motion` (`W64-05`, `W64-12`).

## 3. Tests, Evidence, Rollback & Exclusions

- **Tests & Evidence:** `verify-phase41-whatif-calculator` (all 4 `W64-06` cases + reset + zero-mutation assertion) + canary-seeded `W64-05` Presenter test + `< 60s` rehearsal timing (`W64-02`).
- **Rollback:** Isolated read-only frontend module; disabling or reverting leaves live tasks untouched.

| Item | Classification | Action |
|---|---|---|
| Mutating real orders or tasks from What-if controls | Scope boundary | Explicitly forbidden (illustrative local state only) |
| Silent fallback to sample replay on live outage | Scope boundary | Explicitly forbidden |
| Creator/buyer commerce flows | Scope boundary | Handled in Sprint `41.0.5` |

## 4. Exit Criteria

1. `< 60s` public meeting demonstration passes across homepage, Lobby root, task bookmark, and Guest Panel without login (`W64-02`).
2. All 4 `W64-06` What-if scenarios + reset pass deterministically with `"Illustrative"` labeling and zero source mutation.
3. Seeded private canaries never appear in Presenter slides, overlays, tab-hide states, or exit (`W64-05`).
