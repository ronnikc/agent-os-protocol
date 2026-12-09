<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 17.1.0 — Universal External Agent Governance Bridge (TS + Python) (`AO-17B`)

## Goal
Ship the **5th public standalone npm SDK** (`@agent-os-protocol/governance-bridge`) and a **zero-dependency pure Python 3.10+ thin client** (`sdks/python/agent_os_bridge/`) so any external agent framework (LangGraph, CrewAI, AutoGen, OpenAI Agents SDK, Claude Agent SDK, Vercel AI SDK) can plug into Agent OS approvals, verifier gates, receipt-gated x402 commerce, and compliance packs in ~5 lines of code.

## Deliverables
1. **5th Public Standalone SDK (`packages/governance-bridge/` — `@agent-os-protocol/governance-bridge`):**
   - Compiled ESM + `.d.ts`, referenced in root `tsconfig.json`, `verify-sdk-packages.ts`, and `.github/workflows/publish-sdk.yml`.
   - Implements `AgentOsGovernanceBridge`: `requireApproval()`, `verifyDeliverable()`, `authorizeX402Payment()`, `exportAuditAndCompliance()`, plus LangGraph/Vercel AI SDK tool wrapper helper (`wrapGovernedTool()`).
2. **Zero-Dependency Python 3.10+ Thin Client (`sdks/python/agent_os_bridge/`):**
   - Pure stdlib `agent_os_bridge/client.py` (`AgentOsGovernanceClient` using `urllib.request`, `json`, `hashlib`, `dataclasses`), `pyproject.toml`, and `README.md` with LangGraph & CrewAI drop-in examples.
3. **Verification (`agent-os/scripts/verify-governance-bridge.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Boots a live Lobby Server, verifies `AgentOsGovernanceBridge` (`requireApproval`, `wrapGovernedTool` fail-closed without receipt & pass with signed receipt, `verifyDeliverable`, `authorizeX402Payment` with Fizzl/self-hosted facilitator selection, and Compliance Evidence Pack export), verifies Python client syntax/tests if `python3`/`python` is present, and verifies all 5 public SDKs in `verify-sdk-packages`.
