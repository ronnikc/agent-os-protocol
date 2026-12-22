<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 40.0.6 | My Services and Marketplace (`v6.3.0`)

[Phase overview](README.md) · [Prev: Sprint 40.0.5](sprint-40.0.5.md) · [Next: Sprint 40.0.7](sprint-40.0.7.md)

## 1. Goal & User Story

Enable desktop owners to create a custom service from a tested agent or a blank draft (with templates clearly marked as examples), bind every trial strictly to the exact service and agent revision, invalidate stale trials immediately on any edit, preview as a buyer, default strictly to private/local (`$0`), and enforce separate explicit decisions and revocation for two-device sharing, public listing, and monetization.

**User Story:** As a desktop owner who trained an agent on my workflow, I want to package it into a private service, verify a fresh trial on the exact revision, and keep sharing, public listing, and pricing strictly separate decisions I can revoke anytime.

## 2. Owner, Dependencies & Agent Assignment

- **Responsible Owner:** Services & Forge Lead
- **Dependencies:** Checkpoint B (`40.0.5`), `apps/workbench-ui/src/views/{JobDefinitionEditor.tsx,JobServiceConsole.tsx,JobTrials.tsx,LaborMarket.tsx}`, Phase 38 `/marketplace/` vocabulary.
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Services & Forge Lead** | Revision-bound trial engine, automatic stale-trial invalidation, private-by-default & two-device revocation enforcement |
| **Desktop Frontend Engineer** | Blank draft & custom service editor, Buyer Preview modal, Marketplace view aligned with Phase 38 |
| **Accessibility Specialist** | Form validation, Buyer Preview modal accessibility, clear status badges (`Draft`, `Trial reviewed`, `Trial stale`, `Private active`, `Revoked`) |

## 3. Affected Paths, States & Technical Requirements

- **Affected paths:** `apps/workbench-ui/src/views/{JobDefinitionEditor.tsx,JobServiceConsole.tsx,JobTrials.tsx,LaborMarket.tsx}`, `agent-os/scripts/panel-routes/`, `agent-os/scripts/verify-phase40-services.ts`.
- **States & copy:** `Blank draft` equally prominent alongside example templates; `Audience: Only you · This device · $0`; `Trial bound to revision <rev>`; `Edit detected — trial invalidated, re-run required`; separate confirmation gates for (1) Private activation, (2) Share with another device, (3) Public listing, and (4) Paid pricing.
- **C.1 API Contract Trace:** `GET/POST/PUT /api/services/definitions` (name, Agent ID, inputs, deliverable, acceptance rule, permitted tools, visibility, price), `POST /api/services/:id/trials` (binds `serviceRevisionHash` + `agentRevisionHash`), `POST /api/services/:id/{activate-private,share-device,revoke-access}`.
- **C.2 Form Completeness Gate:** Service editor validates required name, input schema, deliverable, acceptance rule, and agent `<select>`, shows Buyer Preview before activation, and disables submit while saving (`disabled={saving}`).
- **Pagination unwrap (R-23):** Unwrap service definitions, trial runs, access grants, and marketplace listings defensively (`res?.items ?? res?.data ?? []`).
- **Error parsing pattern:** Parse stale-trial activation blocks, revoked-token denials (`401`/`403`), or validation errors (`err?.response?.data?.error || error.message`) into plain-language guidance.
- **Button loading state pattern:** `Run trial`, `Activate private service`, `Share with device`, and `Revoke access` enforce `disabled={loading}` while in flight.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Buyer Preview & activation modals trap focus, support `Escape`, restore focus on close, and announce trial invalidation via `aria-live="polite"`.

## 4. Tests, Evidence & Rollback

- **Tests & Evidence:** `verify-phase40-services` verifies blank draft creation, revision-bound trial, edit invalidating trial, private default (`$0`, unlisted), and revocation denial (`D07`, `D08`, `W13`, `W14`). Separate physical two-device run (`D08`/`W14`) recorded in ledger.
- **Rollback:** Pausing or revoking a service immediately denies external invocations while preserving local draft history.

## 5. Exclusions (Out of Scope)

| Item | Classification | Action |
|---|---|---|
| Live Mainnet listing or real-money charges | Scope boundary | Explicitly unauthorized under this plan |
| Second wallet or approval queue for service monetization | Scope boundary | Must reuse `6.1.0` wallet & `Approvals` (`40.0.7`) |
| Public website `/services/` & `/marketplace/` pages | Scope boundary | Owned by Phase 38 (`6.1.0`) & Phase 41 (`6.4.0`) |

## 6. Exit Criteria

1. Blank custom service (non-template) created, trialed on fresh input, and activated for single private revision (`D07`).
2. Any edit to service rule, prompt, or active agent revision immediately invalidates stale trials and blocks activation until re-trialed.
3. Two-device authorized invocation succeeds and revoking access denies subsequent requests immediately with zero unapproved public listing or charge (`D08`).
