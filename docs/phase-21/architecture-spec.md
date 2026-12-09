<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 21 Architecture Specification (`v3.1.0`)

## 1. Zero-Token Reactive Behavior Tree & Priority Rule Engine (`AO-21A`)

- **Core Engine (`packages/protocol-core/src/reactive-engine.ts`):**
  - Introduces a deterministic, pure-TypeScript **Behavior Tree & Priority Reactive Rule Engine** operating strictly *inside* `ExecutionGovernancePipeline` (after Stage 1 Mandate/Policy/OPA/Delegation verification and Stage 2 Prompt Firewall, and *before* any LLM provider call).
  - Node primitives (`BehaviorNode`):
    - `sequence` — runs child nodes in order, failing fast on first `FAILURE` or `ESCALATE`.
    - `selector` — runs child nodes by priority until the first `SUCCESS`.
    - `condition` — pure, bounded predicate over incoming event payload (file glob, webhook event type, budget utilization ratio, CI status, room ACL).
    - `action` — invokes a bounded local compiled skill or read-only/receipt-gated tool at **zero LLM tokens**.
    - `escalate_to_llm` — explicitly wakes an on-demand LLM / specialist agent when deterministic rules cannot safely resolve the event.
  - **Git-Backed Rule Store:** Rules serialize cleanly to versioned JSON/YAML under `.agent-os/reactive-rules/` with deterministic SHA-256 rule-set digests, strict loop/recursion depth caps (`maxTicksPerEvent = 64`), and zero arbitrary `eval()` / shell injection.
  - **FinOps & Trace Integration:** Records `executionTier: 'reactive-zero-token' | 'compiled-skill' | 'llm-decision'` in `ExecutionTraceDebugger` and logs `savedLlmCalls` + `estimatedUsdSaved` in `UnifiedFinOpsCostLedger`.

## 2. Fixture-Tested Skill Compilation & Self-Improvement Eval Loop (`AO-21B`)

- **Skill Compiler & Admission Gate (`packages/protocol-core/src/skill-compiler.ts`):**
  - Analyzes repeated successful traces from `ExecutionTraceDebugger` (matching recurring tool sequences and verified `TaskVerifierContract` outcomes) to synthesize candidate bounded skills (`CompiledSkillCandidate`) or reactive rules (`ReactiveRuleCandidate`) together with deterministic **replay fixtures** (`SkillAdmissionFixture`: input event/args, mocked/sandboxed tool outputs, expected output assertions, and negative regression cases).
  - **Fail-Closed Test-Before-Admit Gate (`evaluateSkillAdmission`):**
    1. Static safety lint (`validateSkillRecord` + secret/shell-pipe rejection).
    2. Isolated replay of 100% of positive AND regression fixtures against `TaskVerifierContract`.
    3. Emits a cryptographically hash-bound `SkillAdmissionProof` (`candidateSha256`, `fixturesPassed`, `tokenSavingsEstimate`, `latencyDeltaMs`).
    4. Writes candidate as `pending_approval` — **never silently self-activates**; activation requires explicit human approval (and verified `DecisionReceipt` when `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`).
- **Locked Self-Improvement Eval Loop (`packages/loop/src/self-improve-eval.ts`, `agent-os eval improve`):**
  - Replays locked failure/regression suites, evaluates candidate skill/rule patches against frozen baseline metrics, blocks regressions (`EVAL_REGRESSION_BLOCKED`), and emits a reviewable promotion bundle for 1-click Panel or CLI approval.

## 3. Native ACP (Agent Client Protocol) Server/Client & Headless CLI / JSONL RPC (`AO-21C`)

- **ACP Server (`packages/relay/src/acp-server.ts`, `agent-os acp`):**
  - Implements Agent Client Protocol (ACP) JSON-RPC 2.0 over stdio (`initialize`, `session/new`, `session/prompt`, `session/cancel`, `session/update` notifications, `session/request_permission`) so editors (**Zed, JetBrains, Neovim, VS Code, Cursor, Antigravity**) can connect directly to Agent OS Protocol's governed runtime.
  - Every mutating tool call requested in an ACP session traverses `ExecutionGovernancePipeline` and maps missing approvals cleanly to ACP permission requests carrying canonical Open Protocol v1.0 `terms_digest` and Desktop/Mobile signing deep-links.
- **ACP Client Runtime Adapter (`packages/adapters/src/acp-client-adapter.ts`):**
  - Lets Agent OS Boss Agents delegate bounded sub-tasks to external ACP-compliant coding agents under their own local sign-ins while strictly confining actions with `DelegationChain` (`maxDelegationDepth`, allowed tools/origins, spend caps, cascading revocation) and `InboundPromptFirewall`.
- **Headless CLI & Terminal Replay (`bin/agent-os.mjs`, `agent-os/scripts/run-cli.ts`):**
  - `agent-os run "<task>" [--json] [--agent <id>] [--budget-usd <n>]` — one-shot governed execution printing clean final output or structured JSONL lifecycle events.
  - `agent-os run rpc` — line-delimited JSON-RPC interactive session driver (`prompt`, `steer`, `approve`, `cancel`, `status`) for CI, scripts, and custom frontends.
  - `agent-os replay <trace-or-audit-file>` — deterministic terminal timeline player for `ExecutionTraceDebugger` sessions and `.agent-os-audit.json` bundles.

## 4. Live Mid-Turn Steering, Cooperative Human Yield & Worker Boundaries (`AO-21D`)

- **Cooperative Human Input Yield (`packages/protocol-core/src/task-steering-yield.ts`):**
  - `TaskRunCoordinator` tracks active human input signals (`human_pointer`, `human_keyboard`, `human_file_claim`, `human_window_focus`) on controlled surfaces (`workspace`, `browser`, `desktop-surface`).
  - On any human activity signal, the active agent yields within `< 100 ms` (`HUMAN_INPUT_YIELD`), aborts pending non-committed mutations cleanly, checkpoints `TaskRun` state, emits a typed trace/SSE event, and waits for explicit human handback (`resumeTaskRun`) — never fighting the human for cursor, focus, or files.
- **Live Mid-Turn Steering (`steerTaskRun`):**
  - Supports injecting live operator directives (`steer`, `narrow_scope`, `pause_after_step`, `abort_step`) into an in-flight `TaskRun` via Panel SSE, `agent-os run rpc`, or ACP without restarting the conversation.
  - `narrow_scope` can strictly attenuate remaining actions/budget on the fly (never widen authority without a new signed `DecisionReceipt`); every steering directive is hash-chained into the trace and exported `.agent-os-audit.json`.
- **Strict Controller / Target-Environment Worker Boundary (`EnvironmentWorkerBoundary`):**
  - Separates the decision controller from environment workers (`workspace`, `browser`, `desktop-surface`) behind typed request/receipt envelopes and per-place permissions (`placeScopes`), ensuring the controller process never holds ambient host authority.

## 5. On-Demand Capability Packs & Local Model Service Manager (`AO-21E`)

- **On-Demand Capability Packs (`agent-os/scripts/capability-packs-cli.ts`, `agent-os install|list|remove <pack>`):**
  - Modular pack registry (`browser-cdp`, `local-models`, `acp-bridge`, `enterprise-auditor`, `commerce-x402`) activating optional capabilities on demand while keeping base installs lean.
  - Every activated pack verifies its `agent-os-package/v1` SHA-256 digest and Ed25519 signature offline before registration (`PACK_SIGNATURE_INVALID` fail-closed).
- **Local Model Service Manager (`packages/providers/src/local-model-service-manager.ts`, `agent-os models status|up|down|health`):**
  - Unified lifecycle and health probe manager across local inference backends (Ollama `:11434`, LM Studio `:1234`, Unsloth Desktop `:8888`, and local OpenAI-compatible GPU servers).
  - Enforces loopback-only SSRF guards (`127.0.0.1` / `localhost` / `::1`) and explicit VRAM / memory ceiling policies (`LOCAL_MODEL_MEMORY_EXCEEDED`).
- **Desktop Panel Live Control Plane Integration:**
  - Adds live **Reactive Rules**, **Compiled Skills & Fixtures**, and **Local Model Services** sections to `agent-os-panel/tabs/control-plane-live.js` backed by loopback `/api/ops/*` routes.

## 6. Phase 21 E2E Gate, Zero-Token Benchmark, 95th Skill & `v3.1.0` Release (`AO-21F`)

- **`verify-phase21-e2e.ts`:** Deterministic offline E2E gate proving: recurring event → Zero-Token Reactive Rule execution (0 LLM tokens) → novel event escalation → trace-to-fixture Skill Compilation & fail-closed Test-Before-Admit → live ACP / `run rpc` mid-turn steering + `HUMAN_INPUT_YIELD` → signed capability pack activation & `.agent-os-audit.json` verification.
- **`scripts/verify-phase-21-benchmark.mjs`:** Reproducible benchmark measuring reactive rule evaluation latency (target `< 1 ms` p95) and LLM call reduction (`> 80%`) on a 500-event mixed recurring/novel workload.
- **95th Bundled Skill & `v3.1.0` Release:** Adds `reactive-behavior-trees-acp-and-cooperative-steering` (v1.1.0), upgrades 7 specialist agents, publishes `docs/reactive-control-and-acp.md` & `docs/phase-21/release-evidence.md`, and releases **`v3.1.0`** (including the folded Python/Rust offline Ed25519 signature verification security upgrade `d3c761c`) across GitHub Releases, npm (`@agent-os-protocol/*`), and PyPI (`agent-os-bridge`).
