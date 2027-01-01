<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 59.0.3 — Protocol Picker, Live Message-Flow & Consensus Comparison UI + CDP Gates

**Branch:** `sprint/59.0.3-protocol-ui-and-cdp-gates` (stacked on `59.0.2`)  
**Traceability:** `V9-17`, `E59-04`

## Scope
- Shared deterministic offline replay model (`apps/workbench-ui/src/lib/swarm-protocol-replay.ts`) distinguishing `scripted_offline_fixture` from `live_model_run` with `$0` default and recommendation-only authority labels.
- Desktop Workbench `SwarmProtocolComparisonPanel.tsx` wired into `ProcessFlowCanvas.tsx` (protocol picker across all 4 topologies, live message-flow edges, send-budget utilization bars, verified vote & dissent charts, side-by-side 3-protocol comparison table, zero inline `style=` attributes).
- Hosted Panel `apps/lobby-web/panel/hosted-process-flow.js` integration (Guest zero-error offline comparison + Manager click-to-inspect live `/swarm-protocols/status` & comparison runner).
- Standalone strict-CSP `connect-src 'none'` Proof Pack replay (`apps/website/proof-pack/swarm-protocol-replay.{html,css,js}`) linked from `/proof-pack/` and `/resources/`.
- Real Headless Chrome CDP verifier `agent-os/scripts/verify-phase59-protocol-ui.ts` (`1440×900` & `390×844`, `0px` overflow, `0` CSP/console errors, `0` inline styles, `0` outbound calls on offline replay) + unified `agent-os/scripts/verify-phase59.ts` prepended to `verify-all` in `package.json`.
