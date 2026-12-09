Title: Zero-Token Reactive Behavior Trees, Skill Compilation, Native ACP & Cooperative Steering
Keywords: reactive-behavior-tree, zero-token, skill-compiler, test-before-admit, self-improve-eval, acp-server, acp-client, headless-cli, jsonl-rpc, human-input-yield, mid-turn-steering, worker-boundary, capability-packs, local-model-service-manager, ed25519-offline
Agents: api, backend, infrastructure, security, frontend, test, boss-agent
When to use: Implementing or operating Phase 21 four-tier automatic control — deterministic zero-token `ReactiveBehaviorEngine` rules inside `ExecutionGovernancePipeline`, trace-to-fixture `compileSkillCandidateFromTraces` + fail-closed **Test-Before-Admit** (`evaluateSkillAdmission`) & `runLockedSelfImprovementEval`, native ACP editor integration (`agent-os acp` / `AcpGovernanceServer` & `AcpClientRuntimeAdapter`), headless CLI (`agent-os run`, `agent-os run rpc`, `agent-os replay`), `< 100 ms` cooperative `HUMAN_INPUT_YIELD` & live mid-turn steering (`TaskRunCoordinator` / `EnvironmentWorkerBoundary`), signed on-demand capability packs (`agent-os install|list|remove`), loopback-guarded `LocalModelServiceManager` (`agent-os models`), or polyglot Python/Rust offline Ed25519 `DecisionReceipt` verification.
Version: 1.1.0
Last updated: 2026-12-09

# Zero-Token Reactive Behavior Trees, Skill Compilation, Native ACP & Cooperative Steering

## Overview

Phase 21 (`v3.1.0`) introduces a four-tier automatic-control architecture on top of Agent OS Protocol's immutable governance boundary, paired with full four-language offline Ed25519 cryptographic signature verification:

1. **Zero-Token Reactive Behavior Tree & Priority Rule Engine (`AO-21A`):** Evaluates recurring workspace, CI, webhook, Lobby, and FinOps events locally at **0 LLM tokens** strictly *after* Stage 1 Mandate/Policy/OPA/Delegation verification and Stage 2 Prompt Firewall (`packages/protocol-core/src/reactive-engine.ts`), logging `executionTier: 'reactive-zero-token'` in `ExecutionTraceDebugger` and `savedLlmCalls` + `estimatedReactiveSavingsUsd` in `UnifiedFinOpsCostLedger`.
2. **Fixture-Tested Skill Compilation & Self-Improvement Eval Loop (`AO-21B`):** Distills recurring verified traces into `CompiledSkillCandidate`s paired with positive & regression fixtures (`packages/protocol-core/src/skill-compiler.ts`), enforces a fail-closed **Test-Before-Admit** gate (`SKILL_SAFETY_LINT_FAILED`, 100% sandbox fixture pass, human + Ed25519 `DecisionReceipt` promotion), and blocks eval regressions via `runLockedSelfImprovementEval` (`EVAL_REGRESSION_BLOCKED`).
3. **Native ACP Server/Client & Headless CLI / JSONL RPC (`AO-21C`):** Exposes Agent OS Protocol to ACP-compatible editors via `agent-os acp` (`packages/relay/src/acp-server.ts`, fail-closed `-32001 APPROVAL_REQUIRED` + canonical `termsDigest`), delegates bounded sub-tasks to external ACP agents under `DelegationChain` + `InboundPromptFirewall` (`packages/adapters/src/acp-client-adapter.ts`), and ships `agent-os run`, `agent-os run rpc`, and `agent-os replay`.
4. **Live Mid-Turn Steering, Cooperative Human Yield & Worker Boundaries (`AO-21D`):** `TaskRunCoordinator` yields in `< 100 ms` (`HUMAN_INPUT_YIELD`) on human pointer/keyboard/file-claim/focus signals with atomic rollback & checkpointing, supports hash-chained live steering (`steer`, `narrow_scope`, `pause_after_step`, `abort_step`) rejecting scope widening fail-closed (`STEERING_SCOPE_WIDENING_FORBIDDEN`), and enforces `EnvironmentWorkerBoundary` typed `placeScopes` (`WORKER_PLACE_SCOPE_DENIED`).
5. **On-Demand Capability Packs, Local Model Service Manager & Polyglot Ed25519 Verification (`AO-21E` + `d3c761c`):** Modular signed `agent-os-package/v1` packs (`agent-os install|list|remove`, `PACK_SIGNATURE_INVALID`), loopback-only `LocalModelServiceManager` (`LOCAL_MODEL_LOOPBACK_ONLY`, `LOCAL_MODEL_MEMORY_EXCEEDED`, `agent-os models status|up|down|health`), Panel Control Plane `/api/ops/reactive-rules|compiled-skills|local-models` cards, and offline RFC 8032 Ed25519 `DecisionReceipt` verification across TypeScript, zero-dep Python (`ed25519.py`), Go, and Rust (`ed25519-dalek`).

## Workflow

1. **Author & Verify Zero-Token Reactive Rules (`AO-21A`):**
   - Define Git-backed `ReactiveRuleSet` (`agent-os-reactive-ruleset/v1`) with bounded `maxTicksPerEvent` (default `64`) and deterministic `computeReactiveRuleSetDigest()`.
   - Run events through `ReactiveBehaviorEngine` backed by `ExecutionGovernancePipeline`, ensuring novel events explicitly hit `escalate_to_llm` while recurring events resolve at `0` LLM tokens.
2. **Compile & Gate Skills via Test-Before-Admit (`AO-21B`):**
   - Call `compileSkillCandidateFromTraces(...)` from recurring verified `ExecutionTraceSession`s.
   - Run `evaluateSkillAdmission(...)` and `runLockedSelfImprovementEval(...)`; never auto-activate a skill without explicit human approval and verified Ed25519 `DecisionReceipt` (`promoteCompiledSkillCandidate`).
3. **Connect Editors via ACP & Script via Headless CLI/RPC (`AO-21C`):**
   - Start `agent-os acp` for ACP editors or `agent-os run rpc` for JSONL automation; use `agent-os run "<task>" --json` for CI scripts and `agent-os replay <file>` for trace/audit timelines.
   - Confine outbound external ACP agents inside `AcpClientRuntimeAdapter` with attenuated `DelegationChain`, `buildSanitizedToolEnv()`, and `InboundPromptFirewall`.
4. **Coexist Safely via Human Yield & Live Steering (`AO-21D`):**
   - Register uncommitted-mutation rollback hooks on `TaskRunCoordinator` so `signalHumanInput(...)` yields in `< 100 ms` with clean state checkpoints.
   - Use `steerTaskRun(...)` to inject guidance or narrow actions/spend/placeScopes mid-turn, and dispatch isolated environment actions strictly through `EnvironmentWorkerBoundary`.
5. **Activate Signed Packs & Manage Local Models (`AO-21E`):**
   - Verify & install optional packs with `agent-os install <pack>` (`browser-cdp`, `local-models`, `acp-bridge`, `enterprise-auditor`, `commerce-x402`) and manage loopback local backends via `agent-os models status|up|down|health`.

## Input Schema

```yaml
mode: reactive-rules | skill-compiler | acp-server | acp-client | steering-yield | capability-packs | local-models
ruleSetPath: string                 # optional .agent-os/reactive-rules/*.json
maxTicksPerEvent: integer           # default: 64
requireSignedApprovals: boolean     # default: true for mutating actions
maxVramMb: integer                  # default: 12288
placeScopes:
  - workspace
  - browser
  - desktop-surface
```

## Output Schema

```yaml
ok: boolean
executionTier: reactive-zero-token | compiled-skill | llm-decision
llmTokensUsed: integer
savedLlmCalls: integer
admissionStatus: pending_approval | rejected | promoted
yieldLatencyMs: number
auditBundleValid: boolean
```

## Quality Gate

- `npm run verify-reactive-engine` passes (4/4)
- `npm run verify-skill-compiler` passes (4/4)
- `npm run verify-acp-and-cli` passes (3/3)
- `npm run verify-steering-and-yield` passes (3/3)
- `npm run verify-capability-packs-and-models` passes (4/4)
- `npm run verify-phase21-e2e` passes (5/5)
- `npm run verify-phase-21-benchmark` passes (`< 1 ms` p95 target, `> 80%` LLM reduction)

## Chain Metadata

```yaml
slug: reactive-behavior-trees-acp-and-cooperative-steering
stage: S4
suggested_next:
  - open-protocol-conformance-delegation-chains-and-enterprise-fleet
  - verifiable-decision-receipts
  - security-and-hardening
```

## Error Handling

- **Reactive tick budget overflow:** Halt fail-closed with `REACTIVE_TICK_LIMIT_EXCEEDED`.
- **Unsafe compiled skill or failed fixture replay:** Block admission with `SKILL_SAFETY_LINT_FAILED` or `FIXTURE_VERIFICATION_FAILED`; block eval regression with `EVAL_REGRESSION_BLOCKED`.
- **Mutating ACP call without valid signed approval:** Return JSON-RPC `-32001 APPROVAL_REQUIRED` with canonical `termsDigest`.
- **Mid-turn scope widening or out-of-scope worker place:** Reject fail-closed with `STEERING_SCOPE_WIDENING_FORBIDDEN` or `WORKER_PLACE_SCOPE_DENIED`.
- **Tampered capability pack, non-loopback model URL, or VRAM overflow:** Reject fail-closed with `PACK_SIGNATURE_INVALID`, `LOCAL_MODEL_LOOPBACK_ONLY`, or `LOCAL_MODEL_MEMORY_EXCEEDED`.
