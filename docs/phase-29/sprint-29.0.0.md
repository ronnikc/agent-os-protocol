<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 29.0.0 (`AO-29A`) — Visual Live Swarm Mission Control & Time-Travel Canvas

## Objective
Deliver a real-time interactive Swarm Governance Topology Canvas in Agent OS Panel, Desktop, and the zero-install `/try/#mission-control` browser tour—making delegation attenuation, x402 payment/ZKP shields, sub-50 ms Kill-Switch shockwaves, and Time-Travel step scrubbing/forking instantly visible.

## Deliverables
- Pure zero-CDN HTML5 Canvas / SVG **Swarm Mission Control** engine (`apps/panel/js/mission-control.js` + shared client model) rendering:
  - Root human `did:ccd:` anchor node → attenuated `DelegationChain` edges (scope, spend cap, TTL pills) → active specialist agent nodes.
  - Live `x402` commerce badges (seller badge verified, PayOnce EU VoP `MATCH`, `concordium-buyer-proof` ZKP shield, Hybrid `ML-DSA-65` lock).
  - Real-time red **Kill-Switch shockwave** animation halting targeted branches in `< 50 ms` on `KILL_SWITCH_ACTIVE`.
  - Click-any-node **Time-Travel Scrubber** wired to `ExecutionTraceDebugger` to inspect step digests and fork from Step N.
- Loopback Panel SSE projection (`GET /api/ops/mission-control/snapshot`) + live `/api/events` streaming (zero PII, zero secret material).
- Zero-wallet interactive tab `/try/#mission-control` on `apps/website/try/index.html` with preset multi-agent attack & Kill-Switch demos.
- Verification gate: `agent-os/scripts/verify-mission-control.ts` (`npm run verify-mission-control`).
