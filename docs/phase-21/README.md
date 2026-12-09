<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 21 — Zero-Token Reactive Control, Fixture-Tested Skill Compilation, Native ACP, Cooperative Steering & On-Demand Capability Packs (`v3.1.0`)

**Status** — **Shipped (`v3.1.0`)** · Sprints `21.0.0`–`21.5.0` shipped alongside the polyglot offline Ed25519 signature verification security upgrade (`d3c761c`) and `@agent-os-protocol/conformance` release packaging.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Release Evidence](release-evidence.md) · [Reactive Control & ACP Guide](../reactive-control-and-acp.md) · [Phase 20 plan](../phase-20/README.md)

---

## Release objective

Phase 20 (`v3.0.0`) established Agent OS Protocol as an open, independently verifiable industry governance standard (Open Protocol v1.0 RFC specs + 6 Draft 2020-12 JSON Schemas + `@agent-os-protocol/conformance`, hierarchical `DelegationChain` attenuation + cascading revocation, rootless Enterprise Docker/Helm Fleet Kit + signed `OrgPolicyDistributor`, zero-install W3C WebCrypto Browser Auditor Portal, air-gapped bundles, and four-language TS/Python/Go/Rust governance bridges with offline Ed25519 verification).

**Phase 21 (`v3.1.0`) introduces a four-tier automatic-control runtime that dramatically lowers token burn, hardens skill evolution with deterministic fixtures, brings native ACP editor & headless CLI/RPC ergonomics, and makes local human-agent coexistence seamless:**

1. **Zero-Token Reactive Behavior Tree & Priority Rule Engine (`AO-21A`):** Introduce a Git-backed deterministic reactive layer (`packages/protocol-core/src/reactive-engine.ts`) evaluating incoming events (file changes, GitHub/Slack/Lobby webhooks, FinOps threshold alerts, cron ticks) at **zero LLM token cost** strictly *after* Stage 1 Mandate/Policy/Delegation safety gates and *before* waking any language model. Escalates to an LLM only when novel judgment is required, while logging `savedLlmCalls` and `estimatedUsdSaved` in `UnifiedFinOpsCostLedger`.
2. **Fixture-Tested Skill Compilation & Self-Improvement Eval Loop (`AO-21B`):** Distill recurring verified traces from `ExecutionTraceDebugger` into bounded compiled skills and reactive rule candidates paired with auto-extracted `SkillAdmissionFixture`s (`packages/protocol-core/src/skill-compiler.ts`, `packages/loop/src/self-improve-eval.ts`). Enforce a fail-closed **Test-Before-Admit** gate (100% fixture pass inside sandbox + `TaskVerifierContract` + static safety linter + human/receipt promotion; never silent auto-activation) and ship `agent-os eval improve`.
3. **Native ACP (Agent Client Protocol) Server/Client & Headless CLI / JSONL RPC (`AO-21C`):** Expose Agent OS Protocol's governed multi-agent runtime directly to ACP-compatible editors (Zed, JetBrains, Neovim, VS Code, Cursor, Antigravity) via `agent-os acp` (`packages/relay/src/acp-server.ts`), enable governed delegation to external ACP coding agents (`packages/adapters/src/acp-client-adapter.ts`) under `DelegationChain` bounds, and ship developer-first `agent-os run "<task>" [--json]`, `agent-os run rpc` (streaming JSONL), and `agent-os replay <trace>`.
4. **Live Mid-Turn Steering, Cooperative Human Yield & Isolated Worker Boundaries (`AO-21D`):** Add `< 100 ms` cooperative `HUMAN_INPUT_YIELD` whenever a human operator touches an active workspace file lease, browser surface, or desktop window (freezing mutations and checkpointing state cleanly without fighting the user), live mid-turn steering (`steer` / `narrow_scope` / `abort_step`) hash-chained into `.agent-os-audit.json`, and explicit `EnvironmentWorkerBoundary` isolation separating the decision controller from target environment workers (`workspace`, `browser`, `desktop-surface`).
5. **On-Demand Capability Packs (`agent-os install`) & Local Model Service Manager (`agent-os models`) (`AO-21E`):** Ship modular on-demand capability pack activation (`agent-os install|list|remove <pack>`, verified via `agent-os-package/v1` SHA-256 + Ed25519 signatures) alongside a unified loopback-guarded Local Model Service Manager (`agent-os models status|up|down|health` across Ollama, LM Studio, Unsloth Desktop, and local OpenAI-compatible GPU servers with VRAM/memory caps) and live Desktop Panel Control Plane cards.
6. **Phase 21 E2E Gate, Zero-Token Savings Benchmark, 95th Bundled Skill & `v3.1.0` Release (`AO-21F`):** Ship deterministic offline `npm run verify-phase21-e2e` (wired into `verify-all`), reproducible `scripts/verify-phase-21-benchmark.mjs` proving `< 1 ms` p95 reactive rule evaluation and `> 80%` LLM call reduction on recurring event workloads, the 95th bundled v1.1.0 skill (`reactive-behavior-trees-acp-and-cooperative-steering`), 7 specialist agent upgrades, `docs/reactive-control-and-acp.md` & `docs/phase-21/release-evidence.md`, and release **`v3.1.0`** (including the Python/Rust offline Ed25519 cryptographic signature verification security upgrade on PyPI/npm/GitHub Releases).

> **Strategic Boundaries Preserved:**
> - **No custom Rust/WASM smart contracts:** Escrow remains **PLL-ready** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'` + `PllEscrowTransport`) waiting for Concordium's native Protocol-Level Locking upgrade.
> - **Concordium Website ID:** Remains cleanly parked awaiting Concordium's official specification.
> - **Non-Custodial Human Authority:** Reactive rules, compiled skills, ACP sessions, and self-improvement evals can never bypass `ExecutionGovernancePipeline` Stage 1–3 safety boundaries or forge operator `DecisionReceipt`s.

---

## Architecture overview

```mermaid
flowchart TB
    SAFE["Layer 1 · Fixed Safety Boundary\n(Mandate / Policy / OPA / DelegationChain /\nDecisionReceipt / Place Scopes / Human Yield)"]
    REACT["Layer 2 · Zero-Token Reactive Layer (21.0)\n(Git-Backed Behavior Tree & Priority Rules — 0 LLM tokens)"]
    PROG["Layer 3 · Compiled Skills & Bounded Programs (21.1)\n(Fixture-Tested Test-Before-Admit + Eval Self-Improve)"]
    LLM["Layer 4 · On-Demand LLM & ACP Decision Layer (21.2)\n(Model / ACP Delegates + Live Mid-Turn Steering 21.3)"]
    ENV["Isolated Environment Workers & Capability Packs (21.3–21.4)\n(workspace | browser | desktop-surface | local-models)"]

    SAFE --> REACT
    REACT -- "match (0 tokens)" --> PROG
    REACT -- "novel / escalate_to_llm" --> LLM
    LLM -- "distill + fixture verify" --> PROG
    PROG & LLM --> ENV
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [21.0.0 — Zero-Token Reactive Behavior Tree & Priority Rule Engine (`AO-21A`)](sprint-21.0.0.md) | `reactive-engine.ts` (`sequence` / `selector` / `condition` / `action` / `escalate_to_llm`), Git-backed rule loader, Stage 1 safety pre-gate, FinOps `savedLlmCalls` telemetry | `npm run verify-reactive-engine` · `npm run verify-execution-spine` |
| [21.1.0 — Fixture-Tested Skill Compilation & Self-Improvement Eval Loop (`AO-21B`)](sprint-21.1.0.md) | `skill-compiler.ts` + `self-improve-eval.ts`, trace-to-fixture extraction, fail-closed **Test-Before-Admit** sandbox + `TaskVerifierContract` + human/receipt promotion, `agent-os eval improve` | `npm run verify-skill-compiler` · `npm run verify-eval-replay` |
| [21.2.0 — Native ACP Server/Client & Headless CLI / JSONL RPC (`AO-21C`)](sprint-21.2.0.md) | `acp-server.ts` (`agent-os acp`), `acp-client-adapter.ts` (delegation-bounded external ACP agents), `agent-os run "<task>" [--json]`, `agent-os run rpc`, `agent-os replay <trace>` | `npm run verify-acp-and-cli` · `npm run verify-adapters` |
| [21.3.0 — Live Mid-Turn Steering, Cooperative Human Yield & Worker Boundaries (`AO-21D`)](sprint-21.3.0.md) | `task-steering-yield.ts` (`< 100 ms` `HUMAN_INPUT_YIELD` + clean checkpointing, hash-chained mid-turn steering `steer`/`narrow_scope`/`abort_step`, `EnvironmentWorkerBoundary` place scopes) | `npm run verify-steering-and-yield` · `npm run verify-browser-cdp` |
| [21.4.0 — On-Demand Capability Packs & Local Model Service Manager (`AO-21E`)](sprint-21.4.0.md) | `agent-os install\|list\|remove <pack>` (signed `agent-os-package/v1` verification), `local-model-service-manager.ts` (`agent-os models status\|up\|down\|health`, loopback SSRF & VRAM guard), Panel Control Plane cards | `npm run verify-capability-packs-and-models` · `npm run verify-ui` |
| [21.5.0 — Phase 21 E2E Gate, Zero-Token Benchmark, 95th Skill & `v3.1.0` Release (`AO-21F`)](sprint-21.5.0.md) | `verify-phase21-e2e` (in `verify-all`), `scripts/verify-phase-21-benchmark.mjs`, 95th bundled v1.1.0 skill, 7 specialist agent upgrades, docs & website sync + folded Python/Rust Ed25519 verification fix (`d3c761c`) → **`v3.1.0`** | `npm run verify-phase21-e2e` · `npm run verify-phase-21-benchmark` · `npm run verify-all` · `npm run verify-launch` |
