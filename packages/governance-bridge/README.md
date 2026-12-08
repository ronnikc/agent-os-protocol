# `@agent-os/governance-bridge`

Universal drop-in governance, non-custodial `DecisionReceipt` approval gating, `TaskVerifierContract` deliverable checks, pluggable Concordium x402 payment authorization (self-hosted + opt-in Fizzl sponsored facilitators), and EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack export for any TypeScript/JavaScript agent framework (Vercel AI SDK, LangGraph.js, Claude Agent SDK, OpenAI Agents SDK).

## Quickstart

```ts
import { AgentOsGovernanceBridge, wrapGovernedTool } from '@agent-os/governance-bridge';

const bridge = new AgentOsGovernanceBridge({
  organizationId: 'org-acme',
  lobbyId: 'prod-lobby',
  agentId: 'langgraph-billing-agent',
  facilitatorPreset: 'self-hosted', // or 'fizzl-mainnet-sponsored' (opt-in)
});

const safeDeploy = wrapGovernedTool({
  bridge,
  toolName: 'deploy_production',
  category: 'merge_readiness',
  execute: async (args) => ({ deployed: true, target: args.env }),
});
```
