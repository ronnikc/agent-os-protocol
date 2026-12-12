<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 27.1.0 (`AO-27B`) — Drop-In Framework Middleware Adapters & Starter CLI

## Objective
Enable 3-line Agent OS governance integration across major TypeScript and Python agent frameworks with zero bloated dependencies.

## Deliverables
- TypeScript adapters in `packages/governance-bridge/src/framework-adapters.ts`:
  - `wrapVercelAiTools` (Vercel AI SDK tool map middleware)
  - `createOpenAiAgentGuardrail` (OpenAI Agents SDK tool guardrail)
  - `createClaudePreToolHook` (Anthropic Claude Agent SDK / Claude Code PreToolUse JSON hook)
  - `createLangGraphToolGuard` (LangGraph.js tool node wrapper)
- Python adapters in `sdks/python/agent_os_bridge/agent_os_bridge/adapters.py`:
  - `wrap_langgraph_tool`, `wrap_crewai_tool`, `create_openai_agents_guardrail`, `create_google_adk_plugin` (zero external runtime deps).
- `agent-os init --framework <vercel-ai|langgraph|openai-agents|claude-sdk|crewai|google-adk>` scaffolding support.
- Verification gate: `agent-os/scripts/verify-framework-adapters.ts` (`npm run verify-framework-adapters`).
