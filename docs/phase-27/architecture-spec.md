<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 27 Architecture Specification (`AO-27A`–`AO-27F`)

## 1. Async Human-in-the-Loop Approval Channels (`AO-27A`)

```mermaid
sequenceDiagram
    participant Agent as External Agent (LangGraph / Claude / Vercel AI)
    participant Bridge as AgentOsGovernanceBridge
    participant Relay as ApprovalChannelDispatcher
    participant Human as Human Operator (Panel / Mobile PWA / Slack)
    Agent->>Bridge: requestAndWaitForApproval(title, terms, timeoutMs)
    Bridge->>Relay: publishApprovalRequest(requestId, termsDigest, handoffUrl)
    Relay-->>Human: Non-authorizing ping (terms_digest + VoP + spend + handoffUrl)
    Note over Relay,Human: Chat buttons NEVER sign (CHAT_NOTIFICATION_CANNOT_SIGN)
    Human->>Bridge: Submit signed DecisionReceipt (Ed25519 / Concordium / Hybrid ML-DSA-65)
    Bridge->>Bridge: Fail-closed verify (termsDigest + pinned signer + optional PQ)
    Bridge-->>Agent: Resume with verified DecisionReceipt
```

- **Zero-trust notification boundary:** Slack, Discord, Email, and generic webhook adapters carry ONLY read-only metadata (`requestId`, `termsDigest`, `action`, `spendUsd`, `vopVerdict`, `approvalUrl`). They NEVER carry private keys and NEVER accept unsigned webhook callbacks as approval (`APPROVAL_CHANNEL_CANNOT_SIGN`).
- **Idempotency & timeout:** Duplicate submissions for the same `requestId` resolve idempotently if identical; expired requests fail closed with `APPROVAL_WAIT_TIMEOUT`.

## 2. Drop-In Framework Middleware Adapters (`AO-27B`)

- **Zero extra runtime dependencies in core packages:** Adapters accept framework-shaped tool/hook objects using structural TypeScript interfaces and duck-typed Python protocols—no hard dependency on `ai`, `@langchain/langgraph`, `crewai`, or `openai-agents`.
- **Fail-closed interception:** Every mutating tool invocation computes canonical `terms_digest`, checks `KillSwitchController` & `BehavioralCircuitBreaker`, enforces `requireApproval()` (or `requestAndWaitForApproval()`), and records `CapabilityRefusalRecord` on any block.

## 3. Unified Governed x402 Commerce Orchestrator (`AO-27C`)

`payGovernedX402(input)` composes six deterministic fail-closed stages:
1. **Preflight (`402`):** `inspectX402Endpoint` + `parseBuyerRequirementsFrom402` (rejects SSRF `challenge.url` and unknown facts).
2. **Seller Identity:** Optional `x402-doctor` Concordium badge + CIS-8004 verification (`SELLER_BADGE_INVALID`).
3. **Payee VoP & Idempotency:** EU Reg 2024/886 `evaluatePayeeVerificationGate` + `PayOnceIdempotencyLedger` (`NO_MATCH` blocks fail-closed; `CLOSE_MATCH` requires explicit `DecisionReceipt`; duplicate invoice returns `PAYABLE_ALREADY_PAID`).
4. **Human Approval & Linkability Consent:** Verifies `DecisionReceipt` (classical or Hybrid PQ `v1.2`) bound to exact terms + `buyer-requirements` disclosure consent (`BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED`).
5. **Settlement:** Attaches echoed `buyer-requirements` + `concordium-buyer-proof` (v1 or v2) + `agent-os-decision-receipt`, routes via `FacilitatorRouter` (failing closed on mandate refusals without failing over).
6. **Delivery Proof & Escrow Hook:** When delivery proof is required, verifies `fizzl-fzdl-v1` Merkle proof + Jev verdict (`verifyFizzlDeliveryProofForEscrow`) and emits a complete `GovernedCommerceProofChain` ready for `.agent-os-audit.json` and `PllEscrowTransport`.

## 4. Cryptographic `ExecutionAttestation` (`AO-27D`)

Additive Open Protocol `v1.2` schema (`spec/v1.2/schemas/execution-attestation.schema.json`):
- `schema`: `"agent-os-execution-attestation/v1.2"`
- `attestation_id`, `task_id`, `agent_id`, `lobby_id`, `started_at`, `completed_at`
- `intent`: `{ promptSha256, decisionReceiptDigest, delegationRootDid?, policySha256? }`
- `runtime`: `{ provider, modelId, harnessProfile, skillDigests: string[] }`
- `execution`: `{ toolCallsMerkleRoot, fileDiffsMerkleRoot, toolCallCount, refusedCount, totalCostUsd }`
- `verification`: `{ verifierContractSha256?, verdictSha256?, passed: boolean }`
- `payload_digest`: SHA-256 of canonical JSON payload
- `signature` (Ed25519) + optional `pq_cosignature` (`ML-DSA-65` / `SLH-DSA-SHA2-128s` under domain prefix `agent-os-pq-attestation-v1:`).
- Strictly zero raw prompts, secrets, or PII—only deterministic SHA-256 digests and Merkle roots.

## 5. Fleet Kill-Switch & Behavioral Circuit Breakers (`AO-27E`)

- **`KillSwitchController`**: In-memory + event-stream revocation registry supporting `global`, `agent:<id>`, `mandate:<ref>`, and `delegation:<grantId>` scopes. Every governed tool call checks `killSwitch.assertAllowed(ctx)` in `O(1)` before executing (`KILL_SWITCH_ACTIVE`).
- **`BehavioralCircuitBreaker`**: Sliding-window deterministic detector tracking:
  - `maxCallsPerMinute` (runaway loop guard)
  - `maxConsecutiveRefusals` (adversarial probing / stuck agent guard)
  - `maxSpendUsdPerWindow` (cost spike guard)
  - Trips fail-closed into `OPEN` state (`CIRCUIT_BREAKER_TRIPPED`) requiring explicit human reset (`DecisionReceipt` or operator confirmation).

## 6. Real Browser-Side FIPS-204/205 Verification (`AO-27F`)

- Bundle audited pure-JS `@noble/post-quantum` (`ml_dsa65` + `slh_dsa_sha2_128s`) into a self-contained static ESM helper (`apps/auditor-portal/pq-browser-verifier.mjs`) with zero external CDNs.
- Wire real cryptographic verification into both `apps/auditor-portal/verifier.mjs` and `/try/#pqc`, verifying actual NIST FIPS-204/205 signatures offline inside the browser alongside Ed25519.
