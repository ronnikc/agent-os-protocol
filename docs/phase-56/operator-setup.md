<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 56 (`v8.1.0`) — Operator Setup & Verification Guide

Use a clean checkout with Git, Node `22.19` or later, Python `3.10` or later, and Chromium, Chrome, or Edge installed locally for CDP browser checks. Install dependencies and build before running offline verification or replay suites.

## 1. Implementation commands

The `verify-phase56*` commands below are planned. They do not exist on the planning branch. For `56.0.0` use section 2. In later sprints run each newly introduced command on the PR that adds it. Run the aggregate from `56.0.3` onward.

```sh
npm ci
npx tsc -b
npm run build-workbench-ui
npm run verify-phase56
```

| Command | Sprint Introduced | What It Establishes |
|---|---|---|
| `npm run verify-phase56-projection-and-acl` | `56.0.1` | Deterministic `agent-os/process-flow/v1` graph projection (`2` Coordinators, `7` work units, `+3` nested fan-out), node partition and scoped decision-ID reconciliation, fail-closed 6-role × private-thread ACL redaction (`0` private node/count leaks), `leaseToken` stripping, out-of-checkout atomic `Mark seen` persistence & auto-invalidation on digest change, non-approval refusal (`400 MARK_SEEN_DONE_NODES_ONLY`), and stale/unavailable quota degradation. |
| `npm run verify-phase56-canvas-ui` | `56.0.2` | Strict-CSP pure SVG/DOM `ProcessFlowCanvas` across Desktop Workbench & Hosted Panel (`0` inline scripts, `0` inline `style=` attrs, `0` third-party graph libraries), `Flow ↔ Board` toggle parity, semantic Bézier edges (color + dash + icon + text), `+3` cluster expand/collapse, bottom-docked source-and-age multi-window quota bar, and `prefers-reduced-motion: reduce`. |
| `npm run verify-phase56-live-and-cdp` | `56.0.3` | Real headless Chrome CDP at `1440×900` & `390×844` exercising Anchor Tests A & B (live `DecisionReceipt` inline resolution `waiting_for_user` → `working`, live ACL revocation removing private nodes immediately, stream disconnect degrading edges to `stale` with `observedAt`, WCAG AA keyboard traversal, `0` console/CSP errors, `0px` horizontal overflow) plus `connect-src 'none'` offline Process Flow replay. |
| `npm run verify-phase56` | `56.0.3` | Runs all three Phase 56 gates sequentially and is wired at the front of `npm run verify-all` alongside `verify-phase55` through `verify-phase41`. |

## 2. Baseline Carry-Forward Check (Available Immediately in `56.0.0`)

After the planning revision merges, fetch tags and use updated `main`. Confirm `git rev-parse 'v8.0.0^{commit}'` resolves to `782de63bf596a2eb535cc01f97c3ee442e78db0e`. Record the actual base SHA, plan PR, successful Verify and security runs, job links and results. The root package must still be `8.0.0`. The website commit `d7d71ce4` was the base of #897 only.

For planning-only PRs, the lightweight checks cover roadmap Markdown, Phase 56 and later planning Markdown, both named CSV registers and the initial Phase 56 schema proposal. A change to the website, the Agent Wallet relay, the README, the changelog or other Markdown in `docs/` runs every check of `verify-all` that reads those files, listed by `python3 -I scripts/ci/content_checks.py --list`. Any code or workflow change, an edit to the existing schema, a move out of those folders or an uncertain diff requires full CI. Run `python3 -I scripts/ci/test_pr_scope.py` to check the selection policy. A lightweight pass supplies no product, security-audit or release evidence.

Before product code, use a clean checkout and disposable profile with no live credentials. Run the baseline below or retain equivalent exact-revision CI step logs covering both suites. Evidence for the approved planning revision can close the documentation gate without an empty PR. Recheck changed inputs on the actual implementation base.

```sh
npm ci
npx tsc -b
npm run build-workbench-ui
npm run verify-phase47-carry-forward
npm run verify-phase55
```

## 3. Private State, Storage & Security Boundaries

- **Out-of-Checkout `Mark seen` State (Desktop):** Stored exclusively inside the private operator profile directory (`0700` dir / `0600` file, exclusive atomic rename, symlink and hardlink paths refused fail-closed). Never stored inside a tracked Git repository checkout.
- **Hosted Persistence:** Stored in an additive private table compatible with native Hosted SQLite WAL v3 and v4, scoped by `(lobbyId, projectId, operatorId, nodeId, revisionDigest)`. Re-evaluate project, linked-work and ancestor ACLs for every read, event delivery and mutation.
- **Authority Boundary:** `Mark seen` records personal operator triage acknowledgement only; it never signs a `DecisionReceipt`, never satisfies an independent review gate, never approves spend, and never merges or deploys.
- **Zero-Network Offline Replay:** Bundled Process Flow replay runs cleanly under `connect-src 'none'` with zero provider keys, zero wallet keys, and zero local models, clearly labeled as a replay fixture.

## 4. Release & Evidence Boundary

- Keep all six evidence classes (`[CI-FIXTURE]`, `[CANDIDATE-BROWSER]`, `[NATIVE-CANDIDATE]`, `[AUTH-PROVIDER-LIVE]`, `[DEPLOYED-PROBE]`, `[OWNER-HARDWARE]`) strictly separated in [`evidence-register.csv`](evidence-register.csv).
- Keep `package.json` at `8.0.0` until Astra clears Sprint `56.0.4` remediation and the Owner separately authorizes cutting, tagging, and publishing `v8.1.0`.
- Leave `docs/phase-38/` through `docs/phase-42/`, `DESIGN.md`, and Draft PRs `#647` and `#781` untouched.

## 5. Evidence handoff

Use the same gate IDs in both CSVs. Each status needs its own class, source SHA, test command or procedure, result and immutable run or artifact reference. A link to a redacted per-run record is sufficient when a row covers several checks. Record failures, recorded limitations and superseding reruns. `Pending` confers no pass. `Not Applicable` requires an explanation when the class could apply. Keep Owner authorization outside the hardware column.

| Gate | Evidence needed to close |
|---|---|
| E56-01 | Reviewed plan, exact tag and base, CSV/schema checks, carry-forward and Phase 55 logs. |
| E56-02 | Both real store paths, authorization matrix, projection, malformed input and marker restart/refusal tests. |
| E56-03 | Both clients and both sizes with [UX evidence](../ux-standard.md), including keyboard and error states. |
| E56-04 | Both anchors with real actions, delayed delivery, revocation, offline replay isolation and full suite wiring. |
| E56-05 | Independent audit, any remediation, final green head, separate approval, publication, manifest handoff and deployment evidence. |
| E56-06 | Carry-forward across phases, checked again on every candidate. |
| E56-07 | Future integration proof in Phases 61–62. It stays open at `8.1.0`. |
| V9-24 | Per-channel and per-host records. Track missing external inputs independently of core feature checks. |
