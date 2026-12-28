<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 50 (`v7.3.0`) — Detailed Specification: Delegate One GitHub Queue Safely

**Roadmap Reference:** [`docs/roadmap-v7.1-to-v8.0.md`](../roadmap-v7.1-to-v8.0.md)  
**Released Baseline:** `v7.2.0` (`b7836664` + post-publication manifest sync `8e273427`)  
**Target Release:** `v7.3.0` (after stacked sprint CI green, Astra independent review + consolidated remediation PR, and separate Owner release authorization)  
**Machine-Readable Ledgers:** [`traceability-matrix.csv`](traceability-matrix.csv) · [`evidence-register.csv`](evidence-register.csv)

---

See [operator setup and verification](operator-setup.md) for the queue configuration, authorization boundaries and test commands.

## 1. Objective & Release-Earning Exit Criteria

Phase 50 (`v7.3.0`) lets an operator connect **one GitHub repository** starting in read-only **Observation Mode** (showing which open issues qualify under explicit operator-owned policy, why others are excluded, and current PR check freshness), and then opt into **bounded single-issue execution** (`maxConcurrentIssues: 1`) stopping strictly at an authorized draft PR (`readiness ≠ merge authority`) backed by visual browser assertions, defensive CI/SARIF remediation routing, human-reviewed executable review lessons, and initial mechanized formal models of the policy kernel:

1. **Success Case (Single-Repo Observation → Bounded Execution → Verified Draft PR):**
   - Connect one GitHub repository in default read-only **Observation Mode** and inspect eligibility/exclusion classifications and live PR check freshness.
   - Explicitly opt into bounded single-issue execution (`maxConcurrentIssues: 1`) for an eligible issue; execute inside an isolated worktree, turn a failing code-first `browser-assert` (Playwright/CDP) + unit test green, pass independent review, upsert **one reconciled marker-backed PR/issue status comment**, and open at most **one draft PR** backed by a Delivery Record.
2. **Refusal Cases (Always Fail-Closed):**
   - Untrusted fork PRs stay strictly `read_only` (`FORK_PR_READ_ONLY`) — OIDC job identity never implies repository write grants (`OIDC_WRITE_GRANT_SEPARATE`), and untrusted forks receive zero write permissions or secrets.
   - A failing current Windows required check blocks readiness (`REQUIRED_CHECK_FAILED`), and an older green check from a prior commit cannot clear it (`STALE_CHECK_CANNOT_CLEAR_HEAD`).
   - Missing `SECURITY.md` or missing owner/CODEOWNERS authorization refuses automated security remediation fail-closed (`SECURITY_POLICY_REQUIRED` / `OWNER_AUTHORIZATION_REQUIRED`), and any automated exploit generation or live-target offensive probing is strictly refused (`OFFENSIVE_ACTION_FORBIDDEN`).
   - `browser-assert` refuses private browser profile reuse (`PRIVATE_PROFILE_REUSE_FORBIDDEN`) and out-of-allowlist or SSRF origins (`BROWSER_ORIGIN_DENIED` / `BROWSER_SSRF_BLOCKED`).
   - Unapproved review-lesson regression tests never execute (`REVIEW_LESSON_APPROVAL_REQUIRED`).
3. **Recovery Case (Idempotency & Revision-Pinned Staleness):**
   - Duplicate webhook deliveries or polling restarts produce **exactly one** outbox assignment and **at most one** draft PR (`WEBHOOK_DUPLICATE_DEDUPLICATED`).
   - Any edit to issue scope/body, PR body, head SHA, target branch, or required check list immediately marks dependent readiness `stale` and halts further progression until re-verified.

---

## 2. Stacked Sprint Decomposition (R-35 Linear Stack)

| Sprint | Branch | Scope | Verification Gate |
|---|---|---|---|
| **50.0.0** | `sprint/50.0.0-phase50-baseline` | Phase 50 specification, traceability matrix, and six-class evidence register anchored on released `v7.2.0` (`8e273427`). | CSV schema & roadmap alignment |
| **50.0.1** | `sprint/50.0.1-github-queue-oidc-action` | **P05** single-repo GitHub Queue Observation Mode & bounded single-issue execution (`github-queue-autopilot.ts`: operator-owned policy outside checkout, webhook/poll dedup, head/scope/required-check staleness invalidation, Windows check blocking, single reconciled marker-backed comment with close/merge strictly human proposals) & **P09** official short-lived OIDC GitHub Action (`oidc-github-action.ts`, `actions/agent-os-action/action.yml`, `oidc-action-cli.ts`, separating OIDC job identity from write grants and keeping untrusted forks read-only). Also raises `go test -race` timeout in `verify-phase44-dropin-govern.ts` (30s → 90s) to eliminate Windows CI flakes. | `npm run verify-phase50-github-queue-oidc` |
| **50.0.2** | `sprint/50.0.2-browser-assert-and-assurance` | **P13** code-first browser & UI verification (`browser-assert-verifier.ts` wired into `task-verifiers.ts` `kind: 'browser-assert'`: disposable isolated profile, explicit origin allowlist + SSRF block, secret-redacted SHA-256 screenshots, failing-before → passing-after proof via real headless Chrome CDP) & **P14** defensive Application Assurance (`defensive-assurance.ts` + `scan-cli.ts`: authorized CI/SARIF 2.1.0 intake, `SECURITY.md` + owner routing enforcement, regression-verified remediation, hard refusal of exploit generation or live-target probing). | `npm run verify-phase50-browser-assert-assurance` |
| **50.0.3** | `sprint/50.0.3-review-lessons-formal-and-ui` | **P17** human-reviewed executable review lessons (`review-lessons.ts`: scoped regression test proposals with owner, provenance, target paths, expiry, redundant/expired check pruning, zero permanent prompt bloat), **P16 (initial)** mechanized formal policy-kernel state-machine models & trace replay (`spec/formal/policy-kernel-v1.md`, 3 bounded FSM models + `formal-policy-checker.ts` replaying traces against live `DecisionReceipt`, `PolicyHierarchy`, and budget reservation stores), Desktop Workbench + Hosted Panel GitHub Queue / Assurance / Review Lessons UI & routes verified via real Chrome CDP (`390px` & `1440px`), and umbrella `verify-phase50` wired into `verify-all`. | `npm run verify-phase50-lessons-formal-and-ui` & `npm run verify-phase50` |

---

## 3. Permanent Security & Honesty Guardrails (Carried from `#840` & `#847`)

- **Operator-Owned Policy Outside the Checkout:** Repository queue execution policy, OIDC issuer/JWKS pins, origin allowlists, and `SECURITY.md` remediation authority are loaded strictly from operator-owned config/env snapshotted before workspace inspection — never trusted from caller request fields (`isFork: false`, `writeGrantAuthorized: true`, `securityMdPresent: true`) or untrusted repo edits.
- **Identity Is Never Write Authority:** Valid GitHub Actions OIDC JWTs prove job identity (`repository`, `sha`, `workflow_ref`, `event_name`) only; write operations require a distinct operator write grant and fail closed on untrusted forks.
- **Model Proofs Never Substitute for Runtime Checks:** Every formal model in `spec/formal/` publishes exact version, state-space bounds, and assumptions explicitly alongside live-store trace replay results.
- **Strict Boundaries Preserved:** Apache-2.0, `DESIGN.md`, strict CSP (`script-src 'self'`, `script-src-attr 'none'`, zero inline scripts/styles/handlers), 6-role RBAC, isolated Wallet (`Browse only · $0`), `VOICE_CANNOT_SIGN`, `readiness ≠ merge authority`, locked `docs/phase-38/`..`docs/phase-42/`, untouched Draft PRs `#647`/`#781`, and honest `Pending` status for deferred physical hardware (`O1`–`O8`) and live provider checks.
