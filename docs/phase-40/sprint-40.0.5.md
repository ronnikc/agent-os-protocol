<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 40.0.5 | Learning Studio — Checkpoint B (`v6.3.0`)

[Phase overview](README.md) · [Prev: Sprint 40.0.4](sprint-40.0.4.md) · [Next: Sprint 40.0.6](sprint-40.0.6.md)

## 1. Goal & User Story

Deliver **Learning Studio** starting strictly **off by default**, separating memory/skills from training-data consent, candidate weights, and single-agent activation, enforcing Phase 37 A/B/C/D blind-repeat and safety gates, rejecting mismatched or approval-failing candidates, and providing instant one-click rollback with honest alternatives on unsupported/low-memory hosts.

**User Story:** As a desktop owner improving an agent from my corrections, I want full control over what data is eligible, clear separation between remembering a preference and changing model weights, proof on fresh blind tasks that the candidate is better and safe, and one-click rollback if I change my mind.

## 2. Owner, Dependencies & Agent Assignment

- **Responsible Owner:** Forge & Evaluation Lead
- **Dependencies:** Sprints `40.0.3`–`40.0.4`, `apps/workbench-ui/src/views/ForgeStudio.tsx`, `docs/phase-37/windows-learning-acceptance.md` (`W04`–`W12`).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Forge & Evaluation Lead** | Learning-off default, memory vs weights isolation, A/B/C/D + blind repeat evaluator, adapter signature/match check, rollback |
| **Desktop Frontend Engineer** | Learning Studio consent review, exclusions viewer, candidate comparison chart + text table, activation/rollback modals |
| **Accessibility Specialist** | Text equivalents for A/B/C/D comparison charts, modal focus management, screen-reader gate verdicts |

## 3. Affected Paths, States & Technical Requirements

- **Affected paths:** `apps/workbench-ui/src/views/ForgeStudio.tsx`, `packages/relay/src/local-training.ts`, `agent-os/scripts/panel-local-training.ts`, `agent-os/scripts/verify-phase40-learning-consent.ts`.
- **States & copy:** `Learning: Off`, `Memory: Off`, `Automatic capture: Off`, `Model weights: Baseline`; *"Remembering a preference never changes model weights."* Explicit exclusions (`Private work, keys, passphrases and receipts`), licenses, local vs paired compute, resource ceilings, checkpoints, cancellation, `Candidate rejected — Required approval missed` (higher score cannot override safety/approval failure), single-agent activation warning (*"Invalidates any existing private service trial"*), and `Roll back to baseline`.
- **C.1 API Contract Trace:** `GET /api/forge/consent`, `POST /api/forge/memory-consent` (memory only; asserts weights hash unchanged), `POST /api/forge/dataset/review` (eligible examples + exclusions + license), `POST /api/forge/runs` (start/cancel/checkpoint with resource ceilings), `GET /api/forge/runs/:id/compare` (A Baseline / B Memory / C Weights / D Combined + fresh blind repeat), `POST /api/forge/agents/:id/{activate,rollback}`.
- **C.2 Form Completeness Gate:** Consent approval, compute-route selection (local vs paired), and activation dialogs show exact scope, agent target, data transmission (`None` if local), and trial-invalidation impact before enabling action buttons (`disabled={saving}`).
- **Pagination unwrap (R-23):** Unwrap eligible examples, exclusions, checkpoints, and evaluation cases defensively (`res?.items ?? res?.data ?? []`).
- **Error parsing pattern:** Parse mismatched adapters, OOM/low-memory ceilings, or cancelled runs (`err?.response?.data?.error || error.message`) into honest alternative guidance (paired compute or memory-only mode) with zero silent cloud fallback.
- **Button loading state pattern:** `Approve example`, `Withdraw consent`, `Start run`, `Cancel run`, `Activate candidate`, and `Roll back` enforce `disabled={loading}` while active.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** A/B/C/D comparisons provide full tabular text equivalents alongside visual bars; rejection/activation dialogs trap focus, support `Escape`, and announce verdicts via `aria-live="polite"`.

## 4. Tests, Evidence & Rollback

- **Tests & Evidence:** `verify-phase40-learning-consent` verifies learning-off default, memory-only leaving weights hash identical, exclusion enforcement, consent withdrawal, mismatched adapter rejection, unsafe candidate rejection, and rollback (`D05`, `D06`, `W04`–`W12`). Physical Windows/low-memory runs tracked separately.
- **Rollback:** Baseline weights stay immutable and selectable in one click; next inference confirms restored baseline.

## 5. Exclusions (Out of Scope)

| Item | Classification | Action |
|---|---|---|
| Silent background dataset capture or auto-training | Scope boundary | Explicitly forbidden by privacy boundary |
| Silent cloud training fallback on low-memory hosts | Scope boundary | Explicitly forbidden; must explain alternatives |
| Publishing a trained agent as a service | Scope boundary | Implemented in Sprint `40.0.6` |

## 6. Exit Criteria (Checkpoint B Gate)

1. Fresh profile starts with learning OFF; approving memory alone leaves model weights cryptographically unchanged (`D05`).
2. Unsafe/approval-failing candidates and mismatched adapters are rejected automatically; valid candidates require Phase 37 thresholds + fresh blind repeat before single-agent activation, and rollback confirms baseline on next inference (`D06`).
3. Low-memory/unsupported hosts explain alternatives honestly without crashing or falling back to cloud.
4. **Checkpoint B** signed off: real local inference, user-authored job, rejected candidate, and recovery with zero silent cloud fallback.
