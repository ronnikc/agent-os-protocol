<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Zero-Token Reactive Control, Skill Compilation, Native ACP & Cooperative Steering (`v3.1.0`)

Agent OS Protocol `v3.1.0` (Phase 21) introduces a **four-tier automatic-control runtime** inside the protocol's fixed cryptographic governance boundary, paired with native **Agent Client Protocol (ACP)** editor/delegation ergonomics, `< 100 ms` cooperative human yield, signed on-demand capability packs, a loopback-guarded Local Model Service Manager, and **full four-language (TypeScript, Python, Go, Rust) offline Ed25519 `DecisionReceipt` signature verification**.

---

## 1. Zero-Token Reactive Behavior Tree Engine (`AO-21A`)

**Module:** `packages/protocol-core/src/reactive-engine.ts` (`@agent-os-protocol/protocol-core`)

Rather than waking an LLM for every routine workspace save, green CI webhook, or budget threshold event, `ReactiveBehaviorEngine` evaluates deterministic priority-ordered behavior trees (`sequence`, `selector`, `condition`, `action`, `escalate_to_llm`) at **zero LLM token cost**:

- **Strict Safety Pre-Gate:** Every reactive action runs *inside* `ExecutionGovernancePipeline` (Stage 1 Mandate/Policy/OPA/Delegation + Stage 2 Prompt Firewall + Stage 3 `DecisionReceipt` gate for mutating actions).
- **Bounded Execution:** Rule sets serialize to Git-backed JSON (`agent-os-reactive-ruleset/v1`) with deterministic SHA-256 digests (`computeReactiveRuleSetDigest`) and a strict tick budget (`maxTicksPerEvent = 64`, failing closed with `REACTIVE_TICK_LIMIT_EXCEEDED`).
- **FinOps & Trace Telemetry:** Every zero-token hit logs `executionTier: 'reactive-zero-token'` in `ExecutionTraceDebugger` and increments `savedLlmCalls` + `estimatedReactiveSavingsUsd` in `UnifiedFinOpsCostLedger`.

**Benchmark (`npm run verify-phase-21-benchmark` — 500 mixed recurring/novel events):**
- **p50 evaluation latency:** `0.0512 ms`
- **p95 evaluation latency:** `0.1176 ms` (`< 1 ms` target)
- **LLM call reduction:** `85%` (`425/500` events handled at 0 tokens; `$6.375` estimated savings)

---

## 2. Fixture-Tested Skill Compilation & Self-Improvement Eval Loop (`AO-21B`)

**Modules:** `packages/protocol-core/src/skill-compiler.ts`, `packages/loop/src/self-improve-eval.ts`

1. **Trace-to-Fixture Distillation:** `compileSkillCandidateFromTraces()` extracts recurring verified execution traces into a bounded `CompiledSkillCandidate` paired with auto-generated positive and negative regression `SkillAdmissionFixture`s.
2. **Fail-Closed Test-Before-Admit (`evaluateSkillAdmission`):**
   - Runs static safety linting (`validateSkillRecord` — rejecting embedded secrets and `curl | sh` pipes with `SKILL_SAFETY_LINT_FAILED`).
   - Replays 100% of positive and regression fixtures inside an isolated `ReactiveBehaviorEngine` + `ExecutionGovernancePipeline` (`FIXTURE_VERIFICATION_FAILED` on any failure).
   - Emits a hash-bound `SkillAdmissionProof` in `pending_approval` state — **never silently auto-activating**.
3. **Human + Receipt Promotion (`promoteCompiledSkillCandidate`):** Requires explicit human approval and a verified Ed25519 `DecisionReceipt` binding `computeSkillPromotionTermsDigest()`.
4. **Locked Self-Improvement Eval (`runLockedSelfImprovementEval`):** Compares candidates against frozen baseline accuracy/token/latency metrics and blocks regressions fail-closed (`EVAL_REGRESSION_BLOCKED`).

---

## 3. Native ACP Server/Client & Headless CLI / JSONL RPC (`AO-21C`)

**Modules:** `packages/relay/src/acp-server.ts`, `packages/adapters/src/acp-client-adapter.ts`, `agent-os/scripts/run-cli.ts`

- **Editor Integration (`agent-os acp`):** Runs `AcpGovernanceServer` over stdio JSON-RPC 2.0 (`protocolVersion: "2025-03-01"`) supporting `initialize`, `session/new`, `session/prompt`, `session/cancel`, `session/status`, and streaming `session/update` notifications for ACP-compatible editors (Zed, JetBrains, Neovim, VS Code, Cursor, Antigravity). Mutating tool calls without a signed `DecisionReceipt` fail closed with JSON-RPC `-32001 APPROVAL_REQUIRED` and emit `session/request_permission` carrying the canonical Open Protocol v1.0 `termsDigest`.
- **Governed Outbound ACP Delegation (`AcpClientRuntimeAdapter`):** Delegates bounded sub-tasks to external ACP coding agents under cryptographic `DelegationChain` + `DelegationRevocationRegistry`, strips host secrets via `buildSanitizedToolEnv()`, and sanitizes external outputs through `InboundPromptFirewall`.
- **Headless CLI & Terminal Replay:**
  ```bash
  agent-os run "Audit release readiness" --json --agent release --budget-usd 2.5
  agent-os run rpc                    # interactive NDJSON JSON-RPC driver
  agent-os replay ./trace.json        # deterministic timeline player for traces & .agent-os-audit.json
  ```

---

## 4. Live Mid-Turn Steering, Cooperative Human Yield & Worker Boundaries (`AO-21D`)

**Module:** `packages/protocol-core/src/task-steering-yield.ts`

- **`< 100 ms` Cooperative Yield (`HUMAN_INPUT_YIELD`):** `TaskRunCoordinator.signalHumanInput()` handles `human_pointer`, `human_keyboard`, `human_file_claim`, and `human_window_focus` events, firing an immediate `AbortSignal`, executing registered uncommitted-mutation rollback hooks in LIFO order, checkpointing run state, and waiting for explicit `resumeTaskRun()` handback.
- **Live Mid-Turn Steering (`steerTaskRun`):** Injects `steer`, `narrow_scope`, `pause_after_step`, or `abort_step` directives without restarting the session. Scope attenuation is strictly one-way — attempting to widen actions, spend caps, or place scopes fails closed with `STEERING_SCOPE_WIDENING_FORBIDDEN`. Every yield and steering event is SHA-256 hash-chained and exports directly into `.agent-os-audit.json` (`exportLobbyAuditEvents()`).
- **Controller / Environment Worker Isolation (`EnvironmentWorkerBoundary`):** Isolates decision controllers from `workspace`, `browser`, and `desktop-surface` environment workers using typed `placeScopes` (`WORKER_PLACE_SCOPE_DENIED`) and freezes worker dispatches immediately while yielded to a human.

---

## 5. On-Demand Capability Packs & Local Model Service Manager (`AO-21E`)

**Modules:** `agent-os/scripts/capability-packs-cli.ts`, `packages/providers/src/local-model-service-manager.ts`

- **Signed Modular Packs:** Activate optional capabilities (`browser-cdp`, `local-models`, `acp-bridge`, `enterprise-auditor`, `commerce-x402`) on demand while keeping base installs minimal:
  ```bash
  agent-os list --json
  agent-os install acp-bridge --json
  agent-os remove acp-bridge --json
  ```
  Every pack verifies its `agent-os-package/v1` SHA-256 artifact digest and Ed25519 signature offline before activation (`PACK_SIGNATURE_INVALID` fail-closed).
- **Local Model Service Manager:** Unified lifecycle and health management for Ollama (`:11434`), LM Studio (`:1234`), Unsloth Desktop (`:8888`), and local OpenAI-compatible GPU servers (`:8000`) with strict loopback-only SSRF enforcement (`LOCAL_MODEL_LOOPBACK_ONLY`) and VRAM budget ceilings (`LOCAL_MODEL_MEMORY_EXCEEDED`):
  ```bash
  agent-os models status --json
  agent-os models health ollama
  agent-os models up ollama --max-vram-mb 8192
  agent-os models down ollama
  ```
- **Live Desktop Panel Control Plane:** Loopback endpoints `/api/ops/reactive-rules`, `/api/ops/compiled-skills`, and `/api/ops/local-models` power live cards in `agent-os-panel/tabs/control-plane-live.js`.

---

## 6. Four-Language Offline Ed25519 Cryptographic Verification (`d3c761c`)

In `v3.1.0`, offline cryptographic verification of operator-signed `DecisionReceipt`s now enforces real RFC 8032 Ed25519 signature verification across **all four governance SDKs** (never trusting unsigned digests or `"approved"` strings alone):

- **TypeScript (`@agent-os-protocol/governance-bridge` / `@agent-os-protocol/protocol-core`):** Node WebCrypto / `node:crypto` Ed25519 + ES256.
- **Python (`agent-os-bridge`):** Pure zero-dependency Python 3.10+ stdlib RFC 8032 Ed25519 implementation (`agent_os_bridge/ed25519.py`) + fail-closed `verify_decision_receipt()` & optional `trusted_public_keys` pinning.
- **Go (`sdks/go/agentosbridge`):** Go 1.22+ `crypto/ed25519` stdlib verifier.
- **Rust (`sdks/rust/agent-os-bridge`):** `ed25519-dalek` + `base64` offline verifier (`verify_decision_receipt_ed25519`) validated on Linux and Windows CI against `spec/v1/vectors/conformance-vectors-v1.json`.

---

## 7. Open Protocol v1.0 x402 Facilitator Interop (`@agent-os-protocol/concordium-commerce`)

- **Normative `terms_digest` Spec Clarity:** `spec/v1/canonical-json-and-digests.md` §4–§5 explicitly specifies the `agent-os-decision-terms-v1:` domain-separation prefix and both `structured-terms` and `request-summary` modes matching the golden vectors byte-for-byte.
- **Native Facilitator Refusal `reasonCode`s:** `FacilitatorRouter` reads `body.reasonCode` directly and fails closed immediately (`code: 'MANDATE_REFUSED'`, never triggering sponsorship-cap failover) on `MANDATE_REVOKED`, `SPEND_CAP_EXCEEDED`, `APPROVAL_REQUIRED`, `TERMS_DIGEST_MISMATCH`, `INVALID_DECISION_RECEIPT`, `DELEGATION_CHAIN_REVOKED`, and `DELEGATION_ATTENUATION_VIOLATION`.
- **Owner-Approved x402 `/prepare` Extension:** `buildX402DecisionReceiptTerms()` and `buildFacilitatorDecisionReceiptExtension()` construct the canonical `{ title: 'x402 payment', category: 'payment', terms: { network, payer, payTo, asset, amount, ticket } }` `terms_digest` and `extensions["agent-os-decision-receipt"] = { receipt, ownerProof }` payload for conforming Concordium x402 facilitators.
