<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 56 (`v8.1.0`) — Operator Setup & Verification Guide

Use a clean checkout with Git, Node `22.19` or later, Python `3.10` or later, and Chromium, Chrome, or Edge installed locally for CDP browser checks. Install dependencies and build before running offline verification or replay suites.

## 1. Planned Verification Commands (Implemented Across Sprints `56.0.1`–`56.0.3`)

```sh
npm ci
npx tsc -b
npm run build-workbench-ui
npm run verify-phase56
```

| Command | Sprint Introduced | What It Establishes |
|---|---|---|
| `npm run verify-phase56-projection-and-acl` | `56.0.1` | Deterministic `agent-os/process-flow/v1` graph projection (`2` Coordinators, `7` work units, `+3` nested fan-out), exact `decision-summary.ts` exception parity, fail-closed 6-role × private-thread ACL redaction (`0` private node/count leaks), `leaseToken` stripping, out-of-checkout atomic `Mark seen` persistence & auto-invalidation on digest change, non-approval refusal (`400 MARK_SEEN_DONE_NODES_ONLY`), and stale/unavailable quota degradation. |
| `npm run verify-phase56-canvas-ui` | `56.0.2` | Strict-CSP pure SVG/DOM `ProcessFlowCanvas` across Desktop Workbench & Hosted Panel (`0` inline scripts, `0` inline `style=` attrs, `0` third-party graph libraries), `Flow ↔ Board` toggle parity, semantic Bézier edges (color + dash + icon + text), `+3` cluster expand/collapse, bottom-docked source-and-age multi-window quota bar, and `prefers-reduced-motion: reduce`. |
| `npm run verify-phase56-live-and-cdp` | `56.0.3` | Real headless Chrome CDP at `1440×900` & `390×844` exercising Anchor Tests A & B (live `DecisionReceipt` inline resolution `waiting_for_user` → `working`, live ACL revocation removing private nodes immediately, stream disconnect degrading edges to `stale` with `observedAt`, WCAG AA keyboard traversal, `0` console/CSP errors, `0px` horizontal overflow) plus `connect-src 'none'` offline Process Flow replay. |
| `npm run verify-phase56` | `56.0.3` | Runs all three Phase 56 gates sequentially and is wired at the front of `npm run verify-all` alongside `verify-phase55` through `verify-phase41`. |

## 2. Baseline Carry-Forward Check (Available Immediately in `56.0.0`)

Before writing Sprint `56.0.1` code, confirm the `v8.0.0` baseline and carry-forward suite remain intact:

```sh
npm run verify-phase47-carry-forward
npm run verify-phase55
```

## 3. Private State, Storage & Security Boundaries

- **Out-of-Checkout `Mark seen` State (Desktop):** Stored exclusively inside the private operator profile directory (`0700` dir / `0600` file, exclusive atomic rename, symlink and hardlink paths refused fail-closed). Never stored inside a tracked Git repository checkout.
- **Hosted Persistence:** Stored in Hosted SQLite WAL v4 scoped by `(lobbyId, operatorId, nodeId, revisionDigest)` and guarded by `resolveAndAuthorizeProjectScope()` / `canActorAccessRoom()` on every read and write.
- **Authority Boundary:** `Mark seen` records personal operator triage acknowledgement only; it never signs a `DecisionReceipt`, never satisfies an independent review gate, never approves spend, and never merges or deploys.
- **Zero-Network Offline Replay:** Bundled Process Flow replay runs cleanly under `connect-src 'none'` with zero provider keys, zero wallet keys, and zero local models, clearly labeled as a replay fixture.

## 4. Release & Evidence Boundary

- Keep all six evidence classes (`[CI-FIXTURE]`, `[CANDIDATE-BROWSER]`, `[NATIVE-CANDIDATE]`, `[AUTH-PROVIDER-LIVE]`, `[DEPLOYED-PROBE]`, `[OWNER-HARDWARE]`) strictly separated in [`evidence-register.csv`](evidence-register.csv).
- Keep `package.json` at `8.0.0` until Astra clears Sprint `56.0.4` remediation and the Owner separately authorizes cutting, tagging, and publishing `v8.1.0`.
- Leave `docs/phase-38/` through `docs/phase-42/`, `DESIGN.md`, and Draft PRs `#647` and `#781` untouched.
