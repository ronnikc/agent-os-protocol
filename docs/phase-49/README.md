<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 49 (`v7.2.0`) — Detailed Specification: Change Workers & Survive Quota Resets

**Roadmap Reference:** [`docs/roadmap-v7.1-to-v8.0.md`](../roadmap-v7.1-to-v8.0.md)  
**Released Baseline:** `v7.1.0` (`479bbf51` + post-publication manifest sync `537b3688`)  
**Target Release:** `v7.2.0` (after stacked sprint CI green, Astra independent review + consolidated remediation PR, and separate Owner release authorization)  
**Machine-Readable Ledgers:** [`traceability-matrix.csv`](traceability-matrix.csv) · [`evidence-register.csv`](evidence-register.csv)

---

## 1. Objective & Release-Earning Exit Criteria

Phase 49 (`v7.2.0`) lets an operator keep a real job moving through a quota limit, rate cap, or explicit provider switch **without copy-pasting conversations, silently exporting local-only work, or inheriting unapproved credentials/permissions**:

1. **Success Case (Cross-Provider Handoff & Completion):**
   - Interrupt a real disposable-repo repair mid-task (rate limit, quota cap, or operator pause).
   - Inspect the structured recovery surface showing last confirmed edit, last verified test, unconfirmed external actions, remaining allowance (`reported` / `stale` / `unavailable`), and three explicit paths: **Wait for reset**, **Continue locally**, or **Review another provider** (only when policy-eligible).
   - Review the exact **Handoff Preview** (files/excerpts leaving device, billing-mode delta, missing capabilities, SHA-256 preview digest), authorize the handoff, and finish the verified fix on a second eligible runtime in-thread without retyping the brief.
2. **Refusal Cases (Always Fail-Closed):**
   - A `local_only: true` Project refuses cloud handoff and cloud consultation with **zero outbound data transfer** (`LOCAL_ONLY_CLOUD_EXPORT_BLOCKED`).
   - Denying a second-opinion consultation leaves the original attempt, diff, and receipts completely untouched.
   - Recursive consultation (`depth > 1`) is blocked fail-closed (`CONSULT_RECURSION_FORBIDDEN`), and consultation advice stays `advisory_only: true` — strictly excluded from verified `project:<id>` facts and Forge training datasets.
   - Unapproved plugin executable hooks remain strictly disabled (`PLUGIN_HOOKS_APPROVAL_REQUIRED`) even under a valid Ed25519 / Concordium publisher signature (valid signature proves provenance only, never hook execution rights).
3. **Recovery Case (External Reconciliation Before Retry):**
   - If the interrupted first worker may have already opened a PR or triggered a metered spend before disconnecting, AOS enters `reconciliation_required` and reconciles external state before dispatching the second worker — or pauses with a named recovery action if reconciliation evidence is unavailable.

---

## 2. Stacked Sprint Decomposition (R-35 Linear Stack)

| Sprint | Branch | Scope | Verification Gate |
|---|---|---|---|
| **49.0.0** | `sprint/49.0.0-phase49-baseline` | Phase 49 specification, traceability matrix, and six-class evidence register anchored on released `v7.1.0` (`537b3688`). | CSV schema & roadmap alignment |
| **49.0.1** | `sprint/49.0.1-sessions-and-handoff` | **P06** named stateful sessions (`native_resume` vs `rebuilt_context` vs `fresh_start`, versioned NDJSON events `agent-os/session-event/v1`), quota-reset 3-choice recovery, explicit previewed in-thread cross-provider handoff & 1-command review routing (zero token/wallet/CoT/permission inheritance, `local_only` block, external reconciliation gate), Desktop & Hosted routes + UI modal. | `npm run verify-phase49-sessions-and-handoff` |
| **49.0.2** | `sprint/49.0.2-tools-and-consult` | **P23** task-scoped dynamic tool-manifest hygiene (concise per-turn tool scoping keeping governance gates permanently non-removable + structured recovery hints) & **P08** bounded single-hop second-opinion consultation (`agent-os consult --render` dry-run preview, hard cost cap, non-recursive, `local_only` block, `advisory_only` isolation from Project facts & Forge) + Desktop/Hosted API + UI modal. | `npm run verify-phase49-tools-and-consult` |
| **49.0.3** | `sprint/49.0.3-sync-and-plugins` | **P02** reversible idempotent AOS-managed `AGENTS.md` / repo skill sync (precedence & conflict preview first, preserves handwritten instructions, digest-pinned apply, intervening-edit-protected rollback) & **P03** signed plugin install preview (publisher trust, permission diff, static safety report, hooks disabled until separately approved `PLUGIN_HOOKS_APPROVAL_REQUIRED`) + Desktop/Hosted UI + real Chromium CDP responsive checks (`390px`/`1440px`) + umbrella `verify-phase49` wired into `verify-all`. | `npm run verify-phase49-sync-and-plugins` & `npm run verify-phase49` |

---

## 3. Permanent Security & Honesty Guardrails (Carried from `#840`)

- **Zero Inherited Ambient Authority on Handoff:** Handoff bundles carry only explicit approved context excerpts, base commit/tree digest, and acceptance check IDs — never prior worker auth tokens, env credentials, wallet grants, hidden chain-of-thought reasoning, or unspent approvals.
- **Explicit Session Resume Truthfulness:** Every named session explicitly declares its negotiated capability (`native_resume`, `rebuilt_context`, or `fresh_start`); AOS never fabricates native vendor session continuity where an adapter only supports context rebuild.
- **Operator-Owned Verifiers & Checks:** Proposed fixes from handoffs or second-opinion consultations still require independent AOS test verification (`aos_verified`) before acceptance — advice or caller booleans never substitute for verified checks.
- **Honest Freshness & Evidence Separation:** Quota reset windows without provider headers report `'unavailable'` (never invented countdowns). Deferred physical laptop checks (`O1`–`O8`) remain honestly `Pending` in the evidence register.
- **Strict Boundaries Preserved:** Apache-2.0, `DESIGN.md`, strict CSP (`script-src 'self'`, zero inline handlers/styles/scripts), 6-role RBAC, isolated Wallet (`Browse only · $0`), locked `docs/phase-38/`..`docs/phase-42/`, and untouched Draft PRs `#647`/`#781`.

## 4. Independent review and remediation · Sprint 49.0.4

[PR #847](https://github.com/ronnikc/agent-os-protocol/pull/847) is based on #846. Use its head checks for candidate evidence. The release remains a separate owner decision.

- Run `npm run verify-phase49` for the session, handoff, consultation, tool, sync, signed package and browser fixtures. The three Phase 49 suites and consult CLI also participate in `npm run typecheck-scripts`.
- Run `npm run verify-phase48-review-and-publish` for the integrated repair case. The fixture interrupts an assignment with a partial edit, rejects stale revisions, changed editor configuration and intervening edits, then gives the replacement the original brief and redacted patch. Linux and Windows CI require native confinement, an initial failing assertion and an independent verifier pass before selection review.
- Desktop recovery resolves zero-cost local editors from operator-owned `project-editors.json`. Billing, runtime capabilities and local status come from the approved profile. Hosted recovery is a preview surface. A provider listed in a preview does not establish live credentials or authority to run.
- Desktop second opinions use a distinct project agent with a bound, digest-verified Ollama model or a trusted provider adapter. A missing binding leaves dry-run preview and denial available. The operator sees sanitized advisory output. A consultation ID cannot be cited as verified knowledge or used as training input.
- Publisher keys come from trusted host policy or the operator environment variable `AGENT_OS_PLUGIN_PUBLISHER_PINS`, a JSON object mapping publisher DIDs to SPKI public PEM keys. Unpinned packages can be inspected. Pinning alone cannot enable a hook.
- Rollback manifests live under `~/.agent-os-sync/<workspace-hash>/<backup-id>/` outside the checkout. Keep this operator directory private. A backup ID is scoped to the canonical workspace and rollback refuses intervening edits.

The CDP fixtures exercise the Desktop panels. Hosted API authorization, browser checks, real provider usage, deployed probes and owner hardware runs are separate evidence classes.
