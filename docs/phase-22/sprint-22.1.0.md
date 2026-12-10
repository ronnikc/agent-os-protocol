<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 22.1.0 — Automated Harness Ablation Lab (`AO-22B`)

## Goal
Let teams empirically test removing legacy agent scaffolding against locked `.agent-os-eval.json` fixture suites (`agent-os eval ablate`), proving token-cost and latency savings without accuracy regression while strictly forbidding ablation of governance boundaries.

## Deliverables
1. **Deterministic Ablation Runner (`packages/loop/src/ablation-runner.ts`):**
   - Implement `runHarnessAblationSuite()` comparing baseline vs. candidate `AblationToggle` runs (`disablePerStepLlmReviewer`, `disableForcedSubAgentSplit`, `switchToMinimalShell`, `stripPromptRitualBoosters`).
   - Enforce fail-closed `GOVERNANCE_ABLATION_FORBIDDEN` whenever an ablation attempts to weaken `ExecutionGovernancePipeline`, `DecisionReceipt`, `InboundPromptFirewall`, `WorkspaceFinOpsGuard`, or `TaskVerifierContract`.
   - Enforce fail-closed `EVAL_REGRESSION_BLOCKED` whenever ablated pass rate drops below baseline, and emit deterministic SHA-256 `HarnessAblationReport` (`ablationReportSha256`) with exact `passRateDelta`, `tokenCostDeltaPct`, and `latencyDeltaPct`.
2. **CLI & Panel Wiring (`agent-os/scripts/eval-replay-cli.ts`, `bin/agent-os.mjs`, `control-plane-live.js`):**
   - Wire `agent-os eval ablate <fixture.agent-os-eval.json> [--toggle <name>] [--json]`.
   - Surface latest ablation savings delta in Panel Control Plane Eval Lab.
3. **Verification (`agent-os/scripts/verify-eval-ablation.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves cost/latency savings on non-essential scaffolding removal, fail-closed `EVAL_REGRESSION_BLOCKED` on accuracy drop, fail-closed `GOVERNANCE_ABLATION_FORBIDDEN` on attempted safety-gate removal, and CLI `agent-os eval ablate --json`.
