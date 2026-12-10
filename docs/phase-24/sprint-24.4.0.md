<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 24.4.0 — 100-Agent Panel UX, Concordium Audit Card & SmartDispatch-100 Benchmark (`AO-24E`)

[Phase 24 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Make the 100-agent × 100-skill catalog fast and intuitive inside the Desktop/Web Panel, expose live loopback Concordium contract auditing in the Control Plane, and prove empirically that `SmartDispatcher` routes accurately and fast across all 100 specialists (`>= 95%` top-3 precision, `< 5 ms` p95 latency).

## Deliverables

1. **IDF-Weighted 100-Agent Routing Upgrade (`SmartDispatcher` / `packages/protocol-core/src/roster-auditor.ts`):**
   - Adds deterministic IDF-weighted specialist scoring (`routeTaskAcrossRoster(task, agents)`) so hyper-specific technical tokens (`concordium-std`, `oauth-wag+jwt`, `ml-dsa-65`, `fizzl-fzdl-v1`, `cyclonedx`, `tauri`, `helm`, `cis-2`) select the exact specialist cleanly instead of collapsing onto broad generalists.
2. **100-Task SmartDispatch Benchmark & Gate (`agent-os/scripts/verify-smart-dispatch-100.ts`, `npm run verify-smart-dispatch-100`):**
   - Evaluates 100 canonical task prompts (1 per specialist agent across all 100 agents).
   - Fails closed (`SMART_DISPATCH_PRECISION_BELOW_THRESHOLD`) if top-1 accuracy `< 85%`, top-3 accuracy `< 95%`, or p95 dispatch latency `>= 5 ms`.
3. **Panel 100-Agent Cohort Filter & Instant Search UX (`agent-os-panel/tabs/agents.js`, `agent-os-panel/index.html`):**
   - Adds cohort filter pills (`All`, `Engineering`, `Auditing`, `CMS & Platform`, `Growth & Sales`) with live counters + instant search input filtering by title, slug, keywords, and skills.
   - Displays all 16 Team Presets cleanly in the preset picker.
4. **Loopback Concordium Contract Audit Panel Route & Live Card (`agent-os/scripts/panel-routes/ops-routes.ts`, `agent-os-panel/tabs/control-plane-live.js`):**
   - Adds `POST /api/ops/concordium-contract/audit` accepting `{ sourceCode, fileName }` or workspace-jailed `{ relativePath }` (blocking `..`, absolute escapes, and non-`.rs`/`.toml` files fail-closed).
   - Renders the live **Concordium Smart Contract Auditor** card in the Ops/Control Plane tab displaying `CCD-SC-001..008` findings, severities, line numbers, and `auditSha256`.

## Exit Criteria

- `npm run verify-smart-dispatch-100`, `npm run verify-ui`, `npm run verify-panel-live`, and `npm run verify-coordination` pass 100% on dual-OS CI.
- Path-traversal probe against `POST /api/ops/concordium-contract/audit` returns HTTP `400`/`403` fail-closed.
