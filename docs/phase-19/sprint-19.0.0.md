<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 19.0.0 — Time-Travel Trace Debugger & Unified FinOps Cost Ledger (`AO-19A`)

## Goal
Give operators full step-by-step visibility and replayability over every `ExecutionGovernancePipeline` run alongside a unified USD + CCD/PLT FinOps Cost Ledger exportable for engineering and finance teams.

## Deliverables
1. **Execution Trace Debugger (`packages/protocol-core/src/trace-debugger.ts`):**
   - Records secret-scrubbed `ExecutionStepFrame` entries for every pipeline stage (mandate/policy check, prompt firewall, `DecisionReceipt`, confined tool / `mcp-proxy` / CDP browser action + redacted screenshot hash, verifier verdict).
   - `forkExecutionTraceAtStep(trace, stepIndex)` slices state cleanly up to step `N` and exports a deterministic `.agent-os-eval.json` fixture or Local Sandbox replay descriptor.
2. **Unified FinOps Cost Ledger (`packages/protocol-core/src/cost-ledger.ts`, Panel route `GET /api/ops/cost-ledger`):**
   - Aggregates LLM token USD cost, x402 CCD/PLT spend, and sponsored facilitator gas savings grouped by `organizationId`, `lobbyId`, `agentId`, and `taskId`, exporting deterministic CSV and JSON reports.
3. **Panel Waterfall UI (`agent-os-panel/tabs/ops-cockpit.js`):**
   - Interactive step waterfall inspector with 1-click **Fork & Replay from Step N** and FinOps CSV/JSON export controls.
4. **Verification (`agent-os/scripts/verify-time-travel-debugger.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies secret-scrubbed frame capture, Step-N fork & Eval Replay fixture export, and deterministic USD + CCD/PLT cost ledger aggregation + CSV/JSON output.
