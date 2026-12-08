# `@agent-os/governance-bridge`

Universal drop-in governance, non-custodial `DecisionReceipt` approval gating, `TaskVerifierContract` deliverable checks, pluggable Concordium x402 payment authorization (self-hosted + opt-in Fizzl sponsored facilitators), and EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack export for any TypeScript/JavaScript agent framework (Vercel AI SDK, LangGraph.js, Claude Agent SDK, OpenAI Agents SDK).

## Operating Modes

- **Zero-server in-process (default):** `AgentOsGovernanceBridge`, `wrapGovernedTool()`, `authorizeX402Payment()`, `verifyDeliverable()`, and `exportAuditAndCompliance()` run **100% locally in-process with no Agent OS server required**.
- **Optional Remote / Hosted Lobby:** Connect to `https://lobby.agent-os-protocol.com` or your local Agent OS Desktop Panel only when you want live multi-human or Mobile Companion PWA co-signing.

## Installation

> **Registry status:** Pre-built `.tgz` release tarballs are attached to every [GitHub Release](https://github.com/ronnikc/agent-os-protocol/releases). Publishing to npmjs under the `@agent-os-protocol/*` org is in progress.

```bash
# Install directly from the v2.5.0 GitHub Release tarball today:
npm install https://github.com/ronnikc/agent-os-protocol/releases/download/v2.5.0/agent-os-governance-bridge-2.5.0.tgz
```

## Quickstart (Zero-Server In-Process)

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
