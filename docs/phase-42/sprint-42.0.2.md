<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 42.0.2 | Orders, Marketplace and seller operations (`v6.5.0`)

[Phase overview](README.md) · [Prev: Sprint 42.0.1](sprint-42.0.1.md) · [Next: Sprint 42.0.3](sprint-42.0.3.md) · [Checkpoint 1](execution.md#checkpoint-1)

## 1. Sprint Metadata & Agent Assignment

- **Release Target:** `v6.5.0` (Phase 42 — Functional Parity & Final Review)
- **Suggested Owner:** Commerce, marketplace and moderation maintainers
- **Entry Gate:** Review the prior checkpoint and evidence from sprint 42.0.1. Use the frozen baseline and a separate candidate ledger. Preserve all earlier gates.
- **Dependencies:** Sprint `42.0.1` evidence, `J01`, `J05`–`J07`, synthetic buyers/sponsor/moderator fixtures, `apps/website/{marketplace,services,launch,shared}/`.
- **Preserved Standards:** Three permanent UX principles ([`docs/ux-standard.md`](../ux-standard.md)), revised root [`DESIGN.md`](../../DESIGN.md) (visual/interaction rules only), Apache-2.0, Browse-Only `$0` defaults, locked `6.1.0`–`6.4.0` plans unchanged, draft PR `#647` untouched.

| Role | Responsibility |
|---|---|
| **Commerce, Marketplace & Moderation Maintainers** | Verify all 15 checks (`A19`–`A31`, `A34`–`A35`), including 9 `Add a case` items (`A19`, `A21`, `A23`, `A25`, `A26`, `A27`, `A28`, `A31`, `A35`) |
| **Independent Reviewer (Checkpoint 1)** | Independently review funds, interrupted checkout (`A29`), buyer-only recovery (`A30`, sponsor denied), moderation separation (`A23`, `A35`), and conditional `A34` gates |
| **Accessibility Specialist** | Verify Marketplace, Services, Seller Studio, Orders, and Moderation keyboard flows, error placement, and `320`–`1440px` responsiveness |

## 2. Repository Verification Gates (Gate -2 Contract)

- **C.1 API Contract Trace:** Trace workspace switching (`A19`), bounty/specialist/package CRUD (`A20`–`A23`), free preview & HTTP quote (`A24`), Seller Studio & scoped Lobby (`A25`–`A28`), interrupted order lookup (`A29`), buyer-only artifact retrieval (`A30`), receipts/support (`A31`), conditional Fizzl/Forge adapter (`A34`), and shared security inbox (`A35`).
- **C.2 Form Completeness Gate:** Verify bounty draft, specialist profile, Seller Studio offer, provider/rail terms, moderation action, and support-case forms enforce entity references, required fields, scope confirmation, safe cancel, and duplicate-submit prevention.
- **Pagination unwrap (R-23):** Verify paginated Marketplace listings, specialist search, signed package lists, Services catalog, Orders history, and Security Inbox unwrap responses via `.data ?? []` (`R-23`) while preserving filters and workspace boundaries.
- **Error parsing pattern:** Verify lost checkout replies, expired quotes, removed listings, unavailable artifacts, and denied sponsor/visitor calls surface secret-free `error.message` guidance and check existing order state before any retry.
- **Button loading/disabled state:** Verify checkout, bounty publish, offer update, pause/unlist/delete, moderation revoke, and support-case actions use `disabled={saving}` / `disabled={loading}` so double-taps create at most one order or listing.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Accessibility Specialist verifies WCAG 2.1 AA compliance across Services, Marketplace, Seller Studio, Orders, and Moderation at `320`, `390`, `768`, `1366`, and `1440px`, `200%` zoom, keyboard-only operation, and screen-reader status announcements.

## 3. Scope, Setup, Recovery & Acceptance Checks

## Setup

Use J01, J05–J07, mock service providers, disposable public and private workspaces, two distinct buyers, a sponsor and a moderator. Use a new service type.

## Work and observable outcome

Trace public discovery to free preview and the final decision. Exercise the seller lifecycle from blank offer or clone through tested revision, visibility changes and removal. Track the original order through settlement, artifact recovery, support and refund status. Check suspension and case handling separately.

## Failure and recovery

Force a lost response after acceptance, an expired price, a removed listing, a changed account and an unavailable artifact. Verify one authorized order at most, no second execution, buyer-only retrieval and a pending status when proof is insufficient. Test both authorized and denied moderation paths.

## Completion evidence

Produce redacted before and after records, operation counts and an independent review of the funds and recovery boundary. Keep unsatisfied partner conditions visibly unavailable. Close checkpoint one only when no unresolved money or access regression remains.

## Individual acceptance checks

### A19 · Marketplace workspace boundaries

- **Destination**  Marketplace / Workspaces
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Add a case
- **Reference**  [apps/website/marketplace/index.html at line 175](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/marketplace/index.html#L175) · [Sprint 38.0.5](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.5.md)

Create and select public and private workspaces. Distinguish wallet-only access and an authorized workspace session. Switching rooms clears drafts from view without publishing them.

### A20 · Bounty terms and private drafts

- **Destination**  Marketplace / Post a task
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/website/marketplace/index.html at line 216](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/marketplace/index.html#L216) · [Sprint 38.0.5](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.5.md)

Retain scope, amount, delivery requirement, acceptance checks and deadline. Reopen a saved draft. Prove duplicate submission cannot create a second listing.

### A21 · Specialist search and profile editing

- **Destination**  Marketplace / Specialists
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Add a case
- **Reference**  [apps/website/marketplace/index.html at line 258](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/marketplace/index.html#L258) · [Sprint 38.0.5](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.5.md)

Search by skill and runtime, load a Launch agent and review identity, samples and availability. Save once and verify the right workspace and visible profile.

### A22 · Signed package discovery

- **Destination**  Marketplace / Packages
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Broader scope
- **Reference**  [apps/website/marketplace/app.js at line 741](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/marketplace/app.js#L741) · [Sprint 38.0.5](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.5.md)

Distinguish skills, agents, verifiers and blueprints. Check publisher, revision and verification state before copy or install. A revoked package cannot appear installable.

### A23 · Package moderation and revocation

- **Destination**  Marketplace / Moderation
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/website/marketplace/app.js at line 742](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/marketplace/app.js#L742) · [Sprint 38.0.5](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.5.md)

Use an authorized moderator fixture. Distinguish hiding a listing from revoking the artifact. Confirm scope, cancellation and audit evidence. A visitor has no moderation action.

### A24 · Free preview and price review

- **Destination**  Services / Try
- **Review priority**  Standard
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [apps/website/services/index.html at line 225](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/services/index.html#L225) · [Sprint 38.0.6](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.6.md)

A visitor can inspect a labeled sample without a wallet. Inspect the HTTP quote and copy the prompt separately. Preserve the brief when changing the supported network.

### A25 · Clone and edit an offer

- **Destination**  Services / Seller Studio
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Add a case
- **Reference**  [apps/website/services/app.js at line 491](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/services/app.js#L491) · [Sprint 38.0.6](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.6.md)

Clone a template or start blank. Bind a user-trained agent, job and tested revision. Changing the offer requires review before publication. Leave the original listing intact.

### A26 · Service Lobby and provider setup

- **Destination**  Services / Seller workspace
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/website/services/index.html at line 279](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/services/index.html#L279) · [Sprint 38.0.6](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.6.md)

Create a scoped Lobby and inspect its provider status. Test provider selection, key binding, model refresh and MCP tool selection using simulator values. Public views reveal no provider secrets.

### A27 · Service rails and proof requirements

- **Destination**  Services / Terms
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Add a case
- **Reference**  [apps/website/services/index.html at line 453](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/services/index.html#L453) · [Sprint 38.0.6](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.6.md)

Review CCD, Ethereum, BNB, Base and Solana options independently. Validate enabled payees, units, assets and policy conditions. Explain eligibility requirements before checkout.

### A28 · Unlist, pause and remove

- **Destination**  Services / Manage offers
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/website/services/app.js at line 1257](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/services/app.js#L1257) · [Sprint 38.0.6](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.6.md)

Distinguish editing, pausing, unlisting, deleting and administrative quarantine. Require the correct scope, cancellation and confirmation. Retain access to orders already paid for.

### A29 · Interrupted checkout

- **Destination**  Orders / Check existing order
- **Review priority**  Critical
- **Earlier lab**  Shown · **Plan**  Explicit
- **Reference**  [apps/website/launch/app.js at line 5177](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/app.js#L5177) · [Sprint 38.0.7](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.7.md)

Force a lost response after simulated submission. Reopen from all four surfaces. One order, one dispatch, one provider execution and no second charge. Show unknown if unresolved.

### A30 · Buyer recovery and sponsor boundary

- **Destination**  Orders / Recover delivery
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [apps/website/services/index.html at line 224](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/services/index.html#L224) · [Sprint 38.0.7](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.7.md)

A paid order with a missing artifact stays on hold. Retrieve the original result as buyer for zero extra cost. A fee sponsor cannot recover the buyer’s result.

### A31 · Receipts, refunds and support

- **Destination**  Orders / History
- **Review priority**  Critical
- **Earlier lab**  Partial · **Plan**  Add a case
- **Reference**  [apps/website/launch/app.js at line 5017](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/launch/app.js#L5017) · [Sprint 38.0.7](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.7.md)

Export a sanitized receipt. Distinguish a support request from a confirmed credit. Reopen the same case without generating another claim. Keep completed delivery separate from settlement.

### A34 · External adapter readiness

- **Destination**  Integrations / Compatibility
- **Review priority**  Standard
- **Earlier lab**  Partial · **Plan**  Explicit
- **Reference**  [docs/phase-38/sprint-38.0.10.md at line 4](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.10.md#L4) · [Sprint 38.0.10](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.10.md)

Keep the planned Fizzl Pay and Forge path visibly conditional. Verify supported terms and recovery with fixtures. Require separate evidence for a partner run. No live order is part of this review.

### A35 · Shared case inbox and preservation

- **Destination**  Marketplace and Services / Security inbox
- **Review priority**  Critical
- **Earlier lab**  Not shown · **Plan**  Add a case
- **Reference**  [apps/website/shared/admin-security-inbox.js at line 269](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/apps/website/shared/admin-security-inbox.js#L269) · [Sprint 38.0.5](https://github.com/ronnikc/agent-os-protocol/blob/8f9e357fbe0d06e983e56ac3efd17634a2b682b8/docs/phase-38/sprint-38.0.5.md)

Review affected items, acknowledge, investigate, set a preservation hold and resolve a sample case. Case resolution must not lift publisher suspension. Only the permitted role sees evidence.

## Integration retests

See X01, X03, X04, X05, X08 in [`cross-surface-journeys.csv`](cross-surface-journeys.csv). Repeat the applicable parts after fixing a failure.

## If a check fails

Mark the exact ID and build as failed or blocked. Preserve safe state, isolate the affected operation, keep the original records and use the last supported recovery path. Fix the smallest confirmed loss, rerun the affected test and connected journeys, and attach independent results. Keep prior plans unchanged. No live action or release approval is granted by this draft.

## 4. Out of Scope

| Item | Classification | Action |
|---|---|---|
| Live paid orders or live Fizzl Pay / Forge partner execution (`A34`) | Scope boundary | Keep visibly `Conditional`; requires separate partner evidence and owner authorization |
| Closing Checkpoint 1 with unresolved money, duplicate-charge, or buyer-boundary gaps | Scope boundary | Release blocker; must fix and retest before proceeding |
| Exposing provider keys or moderator-only evidence to public visitors | Scope boundary | Permanently forbidden |
