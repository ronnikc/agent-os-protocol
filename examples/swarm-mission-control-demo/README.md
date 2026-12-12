<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Live Swarm Mission Control Runtime Demo

Runs a 3-specialist parallel-wave `SwarmSessionRuntime` DAG with per-node `DelegationChain` caps, live SSE telemetry events, signed `ExecutionAttestation`s, and tamper-evident `.agent-os-swarm-run.json` bundle verification.

```bash
npm run build-sdk
node examples/swarm-mission-control-demo/index.mjs
```
