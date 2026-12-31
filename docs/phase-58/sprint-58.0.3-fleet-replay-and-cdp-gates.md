<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `58.0.3` — Offline `100`-Actor / `20`-Worker Fleet Handoff Replay, Strict-CSP UI & Unified `verify-phase58` Gate

**Phase:** 58 (`v8.3.0`)  
**Branch:** `sprint/58.0.3-fleet-replay-and-cdp-gates` (stacked on `sprint/58.0.2-worker-slot-multiplexer`)  
**Traceability:** `V9-15`, `E58-04`

## 1. Deliverables
- Bundled zero-setup, zero-key deterministic `100`-actor / `20`-worker **Fleet Handoff Replay** engine (`apps/workbench-ui/src/lib/fleet-handoff-replay.ts` + strict-CSP `connect-src 'none'` standalone page `apps/website/proof-pack/fleet-handoff-replay.{html,css,js}`).
- Live **Elastic Slot Density & Hibernation** controls and replay panel inside Desktop Workbench (`apps/workbench-ui/src/views/ProcessFlowCanvas.tsx` & `MachinesAndEnvironmentsView.tsx`) and Hosted Panel (`apps/lobby-web/panel/hosted-process-flow.js` & `hosted-role-shell.js`):
  - Zero third-party graph libraries, zero external CDNs, zero inline scripts, zero inline `style=` attributes.
  - Explicitly labels `capacitySharingOnly: true` and separates live `20/4` slot telemetry from the bundled `100/20` offline replay (`offline_synthetic_replay`) and any separate hardware observations.
- `agent-os/scripts/verify-phase58-fleet-replay-ui.ts` (real Headless Chrome CDP across Desktop Workbench, Hosted Panel, and offline `/proof-pack/fleet-handoff-replay.html` at `1440×900` and `390×844` with `0px` horizontal overflow, `0` CSP/console errors, and `0` outbound network calls on offline replay).
- Unified `agent-os/scripts/verify-phase58.ts` (`58.0.1` + `58.0.2` + `58.0.3`) wired at the front of `verify-all` in `package.json` without dropping any prior suites.

## 2. Exit Criteria
- `npm run verify-phase58` passes 100% on Ubuntu and Windows CI.
- `docs/phase-58/evidence-register.csv` and `docs/phase-58/traceability-matrix.csv` updated honestly (keeping `E58-05`, `E58-06`, and `V9-24` Pending) while root `package.json` stays `8.2.0`.
