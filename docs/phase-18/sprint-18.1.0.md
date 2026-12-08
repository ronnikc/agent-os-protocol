<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 18.1.0 — Unified `ExecutionGovernancePipeline` Spine (`AO-18B`)

## Goal
Unify all Agent OS execution paths behind a single composable `ExecutionGovernancePipeline` so local CLI loops, Local API agents, Background Tray Agents, external Governance Bridge callers, and `agent-os mcp-proxy` enforce identical fail-closed security invariants and emit into one shared evidence trail.

## Deliverables
1. **`ExecutionGovernancePipeline` (`packages/protocol-core/src/execution-pipeline.ts`):**
   - Deterministic 6-stage execution contract:
     1. Mandate + `PolicyRuleSet` / optional OPA preflight (`CapabilityRefusalRecord` on denial)
     2. `InboundPromptFirewall` input scan
     3. Human / M-of-N `DecisionReceipt` gate (rejecting bare SSO & voice-only commands)
     4. Confined executor dispatch (OS sandbox, Browser sandbox, x402 Facilitator, or MCP proxy)
     5. Independent `TaskVerifierContract` / `browser-assert` verdict check
     6. Unified evidence sink (`.agent-os-audit.json`, Compliance Evidence Pack, optional SIEM dispatcher, `.agent-os-eval.json` trace buffer)
2. **Platform-Wide Integration:**
   - Wire `LocalWorkspaceToolExecutor` (`packages/adapters`), `LocalApiRuntimeAdapter`, `BackgroundAgentRunner` (`packages/lobby-server`), `AgentOsGovernanceBridge`, and `agent-os mcp-proxy` through `ExecutionGovernancePipeline`.
3. **Verification (`agent-os/scripts/verify-execution-spine.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves identical fail-closed behavior (mandate revocation, policy denial, missing/mismatched `DecisionReceipt`, prompt injection, verifier failure) and unified hash-chained audit/compliance export across Local Tool, Background Agent, Governance Bridge, and MCP Proxy callers.
