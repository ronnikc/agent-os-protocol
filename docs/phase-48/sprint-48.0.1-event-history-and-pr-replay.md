<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `48.0.1` — Shared Event History, Offline `#827` Replay & Public PR Check

**Phase:** 48 (`v7.1.0`)  
**Proposals Covered:** `P03` (zero-key offline cookbook job), `P09` (read-only PR status), `P17` (`#827` permanent regression), `P15`/`P16` (semantics & invariant seed specs)  
**Primary Modules:** `packages/protocol-core/src/pr-event-reconciler.ts` (new), `packages/protocol-core/src/project-orchestration.ts`, `packages/lobby-server/src/hosted/operations-evidence.ts`, `apps/workbench-ui/src/views/HomeView.tsx`, `apps/workbench-ui/src/views/ProjectsWorkspaceView.tsx`, `apps/lobby-web/panel/`

---

## 1. Purpose

Deliver a **useful first minute before setup** and guarantee that neither Desktop nor Hosted ever lets a stale CI event overturn a current revision's verdict. Both the public PR checker and live Project status views must read from the **same revision-pinned event reconciler**, persisting observation timestamps across restarts.

---

## 2. Functional Requirements

### 2.1 Shared Revision-Pinned Event Reconciler
- Model every CI/check/deploy observation with:
  - `subject_kind`: `'pr' | 'project_outbox' | 'deployment'`
  - `commit_sha` (exact 40-char SHA), `revision_role`: `'reviewed' | 'earlier' | 'merged' | 'current_head'`
  - `check_name`, `required: boolean`, `verdict`: `'passed' | 'failed' | 'timed_out' | 'running' | 'unknown'`
  - `completed_at`, `observed_at`, `source_kind`: `'bundled_replay' | 'github_api' | 'local_verifier' | 'worker_reported'`
- **Reconciliation Invariants:**
  1. **Stale Red Cannot Overturn Current Pass:** An observation for an `earlier` SHA arriving *after* a passing check on the `reviewed` or `merged` SHA is retained in test-reliability history with an explicit explanation (*"An earlier revision timed out 94 seconds after the reviewed revision passed"*) and never flips current readiness to red.
  2. **Stale Green Cannot Mask Current Failure (Dangerous Inverse):** An older passing check arriving out-of-order or cached from a previous commit can *never* clear a current `failed` or `timed_out` required check on `current_head`.
  3. **Deployment Confirmation Is Per-Service:** A green deployment workflow job marks services `"Deployment finished — awaiting live probe"` until each service's own `/health` probe matches the exact merged SHA.
  4. **Silent / Offline Honesty:** When live data cannot be fetched or a worker has gone silent, preserve the last confirmed event + `observed_at` timestamp and label the state `stale` or `offline` (never fabricating freshness).
  5. **Restart Durability:** Persist normalized observations and `observed_at` timestamps to Desktop JSON/CAS and Hosted SQLite v3 so restarting Desktop/Lobby reproduces the exact same verdict and timestamps.

### 2.2 Bundled Offline PR `#827` Replay (Zero Setup, Zero Network)
- Ship the exact `2026-12-27` PR `#827` timeline as a deterministic, bundled offline fixture (`connect-src 'none'` compatible, zero model account, zero wallet, zero GitHub token):
  - `01:05:35` (`UTC+7`): Windows passed on reviewed revision `bb4105aa`
  - `01:06:15`: PR `#827` merged as `e567cd8f`
  - `01:07:09`: Windows timed out on earlier revision `d07ea7e4` (+94s after reviewed pass)
  - `01:27:28`: Windows passed on merged revision `e567cd8f`
  - `01:30:10`: Deployment job succeeded → per-service `/health` probe check
- Accessible directly from the first screen via **See an example** on Desktop Home, Hosted Overview, and `/proof-pack/` without adding another top-level navigation tab.
- Answers four questions on screen: *What changed? What is blocking it? What could the next step cost or disclose? What can I do now?*

### 2.3 Read-Only "Check a PR" (Rate-Limit & SSRF Safe)
- Accepts an explicit strict GitHub PR URL (`^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+$`). Rejects non-GitHub URLs, private IPs, credentials in URL, and arbitrary redirects fail-closed.
- **Desktop:** Uses existing local `gh` / GitHub token if configured, or unauthenticated public GitHub REST API with **ETag conditional caching** (`If-None-Match` → `304 Not Modified` preserves quota), displaying `X-RateLimit-Remaining`, reset timestamp, and `observed_at`. When anonymous quota (`60/hr`) is exhausted, degrades cleanly with a prompt to sign in with GitHub or open the offline replay.
- **Hosted:** Never opens an unauthenticated arbitrary outbound proxy for anonymous visitors; Hosted live lookup requires an authenticated rate-limited session against the strict GitHub PR allowlist (anonymous visitors get the bundled offline `#827` replay).

### 2.4 Early Contract Seeds (`P15` & `P16`)
- Commit `docs/phase-48/governance-invariants-v1.md` specifying the exact atomic reservation/settlement transitions and the three formal invariant sets (Spend Ledger, `Org ∩ Workspace ∩ Thread` monotonic policy intersection, single-use `DecisionReceipt` replay) so Phases 50–53 share one canonical specification.

---

## 3. Acceptance & Regression Tests (`verify-phase48-event-history.ts`)

| Case | Verification Requirement | Evidence Class |
|---|---|---|
| **Forward `#827` Replay** | Step-by-step replay reproduces all 5 exact timestamps, messages, and per-service probe gating. | `[CI-FIXTURE]` + `[CANDIDATE-BROWSER]` |
| **Out-of-Order Arrival** | Deliver `01:07:09` earlier timeout before and after `01:05:35` reviewed pass; verdict remains identical and records the earlier timeout in reliability history. | `[CI-FIXTURE]` |
| **Reversed Green/Red** | Invert `#827` so current revision fails/times out while an earlier revision passes and arrives later; readiness MUST remain blocked (`BLOCKED_REQUIRED_CHECK_FAILED`). | `[CI-FIXTURE]` |
| **Offline, Stale & Silent Worker** | Simulated network loss and silent worker preserve last confirmed event + `observed_at` across restart with explicit `stale`/`offline` status. | `[CI-FIXTURE]` |
| **Rate-Limit & SSRF Refusal** | Mocked HTTP `403`/`429` rate limit returns graceful guidance; ETag `304` reuses cache; non-GitHub / loopback URLs rejected fail-closed (`400 INVALID_PR_URL`). | `[CI-FIXTURE]` |
| **First-Minute UI & Accessibility** | Real Chromium (`320px`, `390px`, `1440px`) verifies zero overflow, strict CSP (`0` console/CSP errors), keyboard traversal, and no added top-level nav tab. | `[CANDIDATE-BROWSER]` |
