<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# External Agent Governance Bridge & Policy-Scoped Browser Sandbox (`v2.5.0`)

Agent OS Protocol `v2.5.0` lets **any external AI agent framework** (LangGraph, CrewAI, AutoGen, OpenAI Agents SDK, Claude Agent SDK, Vercel AI SDK, or custom Python/TypeScript loops) adopt verifiable human approvals, spend-capped x402 payments, policy-scoped browser automation, Concordium escrow commitments, and EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs without adopting the full runtime.

---

## 1. Universal External Agent Governance Bridge (5th Standalone SDK + Python Client)

### TypeScript / JavaScript (`@agent-os/governance-bridge`)

```ts
import { AgentOsGovernanceBridge, wrapGovernedTool } from '@agent-os/governance-bridge';

const bridge = new AgentOsGovernanceBridge({
  agentId: 'my-langgraph-agent',
  lobbyId: 'lob-prod-01',
  organizationId: 'org-acme',
  maxSpendUsd: 50,
  facilitatorPreset: 'fizzl-mainnet-sponsored', // opt-in; defaults to 'self-hosted'
});

const safeDeploy = wrapGovernedTool({
  bridge,
  toolName: 'deploy_service',
  category: 'merge_readiness',
  execute: async (args: { tag: string }) => ({ deployed: args.tag }),
});

// Fails closed without a verified human DecisionReceipt; succeeds once signed:
const result = await safeDeploy({ tag: 'v2.5.0' }, { decisionReceipt });

// Export offline-verifiable audit & EU AI Act / ISO 27001 / SOC 2 Compliance Pack:
const { auditBundle, compliancePack } = bridge.exportAuditAndCompliance('eu-ai-act');
```

### Zero-Dependency Python 3.10+ Client (`sdks/python/agent_os_bridge/`)

Pure Python standard library (`dependencies = []`, `urllib.request`, `json`, `hashlib`):

```python
from agent_os_bridge import AgentOsGovernanceClient

client = AgentOsGovernanceClient(
    base_url="http://127.0.0.1:4730",
    lobby_id="lob-prod-01",
    agent_id="crewai-researcher",
    mandate_ref="mnd_research_01",
)

req = client.request_approval(
    title="Publish quarterly report",
    category="deliverable_signoff",
    terms={"artifact_sha256": "..."},
)
```

---

## 2. Policy-Scoped Agent Browser Sandbox (`@agent-os/browser-tools`)

`PolicyScopedBrowserSession` enforces four defense-in-depth invariants:

1. **Per-Mandate Origin Allowlist & SSRF Guard:** Blocks `file://`, `javascript:`, `data:`, RFC1918 (`10.x`, `172.16-31.x`, `192.168.x`), loopback (unless explicitly opted in), and cloud metadata (`169.254.169.254`) with typed `CapabilityRefusalRecord`s (`BROWSER_SSRF_BLOCKED` / `BROWSER_ORIGIN_DENIED`).
2. **Automatic DOM Secret/PII Redaction & Indirect Prompt-Injection Defanging:** Masks `<input type="password">` values, card PANs, SSNs, Bearer tokens, and API keys and runs page text through `@agent-os/protocol-core`'s `InboundPromptFirewall` (`<untrusted_data>` envelope) before the model reads it.
3. **Mandatory Human `DecisionReceipt` Gate on Mutations:** `submitForm()`, `clickPaymentOrSubmit()`, and `mutateDom()` fail closed (`BROWSER_MUTATION_RECEIPT_REQUIRED`) unless a verified human `DecisionReceipt` bound to `computeBrowserMutationTermsDigest()` is provided.
4. **Deterministic `browser-assert` Verifier:** `runBrowserAssertVerifier()` evaluates `allowedOrigin`, `expectedSelector`, `expectedText`, `forbiddenText`, and high-risk prompt-injection flags and emits a canonical `VerificationVerdict` (`kind: 'browser-assert'`).

---

## 3. Concordium Escrow Smart-Contract Spec & Live Fizzl Rehearsal

- **`encodeEscrowLockParams()`, `encodeEscrowReleaseParams()`, `encodeEscrowOpenDisputeParams()`, `encodeEscrowArbitrationParams()`** produce deterministic 32-byte commitments (`computeEscrowOnChainCommitment()`, 34-byte `a0e5` Concordium transfer memo hex) for both native `CCD` and `PLT` / `CIS2` tokens.
- **`evaluateFacilitatorCapFallback()`** detects both HTTP `429` and x402 HTTP `200` structured `errorReason` refusals (`seller_fee_credit_needed` -> `seller-prepaid-fees` with `feesUrl`; `facilitator_daily_limit` / `buyer_daily_limit` / `*_limit` -> `self-hosted`).
- **`reconcileFacilitatorTransactions()`** matches both `transactions[]` (`txHash`/`payTo`/`timestamp`) and `items[]` (`tx`/`to`/`time`) feeds.
- **Live opt-in rehearsal (never run in offline CI):**
  ```bash
  node scripts/probe-public-services.mjs fizzl-testnet
  node scripts/probe-public-services.mjs fizzl-mainnet
  npm run verify-testnet-escrow-live
  ```

---

## 4. Supply-Chain SBOM & Chaos Verification

- Generate a deterministic **CycloneDX 1.5 SBOM**:
  ```bash
  npm run generate-sbom   # emits agent-os-sbom.cdx.json
  ```
- Run the offline **Chaos & Resilience Suite** and **Phase 17 E2E Gate**:
  ```bash
  npm run verify-chaos-resilience
  npm run verify-phase17-e2e
  ```
