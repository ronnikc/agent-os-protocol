<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 21 Release Evidence (`v3.1.0`)

**Release Tag:** `v3.1.0` · **Date:** 2026-12-09 · **Status:** Verified Green (Ubuntu + Windows CI)

---

## 1. Sprint Delivery & Verification Matrix

| Sprint | Deliverable | PR | Verification Gate | Result |
| :--- | :--- | :--- | :--- | :--- |
| Security Upgrade | Python zero-dep RFC 8032 Ed25519 (`ed25519.py`) & Rust `ed25519-dalek` offline `DecisionReceipt` signature verification | PR #481 (`d3c761c`) | `verify-polyglot-conformance` + `rust-check` (Ubuntu + Windows) | PASS |
| Spec Suite | Phase 21 architecture spec, risk register & 6 sprint specs (`docs/phase-21/*`) | PR #482 (`fd53384`) | Dual-OS `verify` | PASS |
| `21.0.0` (`AO-21A`) | Zero-Token Reactive Behavior Tree & Priority Rule Engine (`reactive-engine.ts`), FinOps `savedLlmCalls`, trace `executionTier` | PR #484 (`01cb38e`) | `npm run verify-reactive-engine` (4/4) | PASS |
| `21.1.0` (`AO-21B`) | Fixture-Tested Skill Compiler & Test-Before-Admit (`skill-compiler.ts`), Locked Self-Improvement Eval (`self-improve-eval.ts`) | PR #486 (`bcab1b1`) | `npm run verify-skill-compiler` (4/4) | PASS |
| `21.2.0` (`AO-21C`) | Native ACP Server (`acp-server.ts`), ACP Client Adapter (`acp-client-adapter.ts`), Headless CLI (`run`, `run rpc`, `replay`, `acp`) | PR #487 (`388ccc6`) | `npm run verify-acp-and-cli` (3/3) · `verify-adapters` (30/30) | PASS |
| `21.3.0` (`AO-21D`) | Live Mid-Turn Steering, `< 100 ms` Cooperative `HUMAN_INPUT_YIELD` & `EnvironmentWorkerBoundary` (`task-steering-yield.ts`) | PR #488 (`62bcf9d`) | `npm run verify-steering-and-yield` (3/3) · `verify-browser-cdp` (7/7) | PASS |
| `21.4.0` (`AO-21E`) | Signed On-Demand Capability Packs (`capability-packs-cli.ts`), Loopback `LocalModelServiceManager`, Panel `/api/ops/*` cards | PR #489 (`a0d7a2f`) | `npm run verify-capability-packs-and-models` (4/4) · `verify-panel-live` (15/15) · `verify-ui` (25/25) | PASS |
| `21.5.0` (`AO-21F`) | Integrated Phase 21 E2E Gate, 500-event Zero-Token Benchmark, 95th Bundled Skill, 7 Specialist Upgrades, `@agent-os-protocol/conformance` packaging & Docs/Website Sync | Sprint 21.5.0 PR | `npm run verify-phase21-e2e` (5/5) · `npm run verify-phase-21-benchmark` · `verify-launch` (58/58) · `verify-ui` (25/25) | PASS |

---

## 2. Zero-Token Reactive Benchmark (`npm run verify-phase-21-benchmark`)

Executed deterministically offline against compiled `@agent-os-protocol/protocol-core` (`packages/protocol-core/dist/index.js`) across **500 mixed events** (425 recurring = 85% / 75 novel = 15%) inside `ExecutionGovernancePipeline` + `UnifiedFinOpsCostLedger`:

```json
{
  "benchmark": "phase-21-zero-token-reactive-savings",
  "totalEvents": 500,
  "zeroTokenHandled": 425,
  "llmEscalated": 75,
  "llmCallReductionPct": 85,
  "latencyMs": {
    "p50Ms": 0.0512,
    "p95Ms": 0.1176,
    "meanMs": 0.0609,
    "maxMs": 0.8642
  },
  "finOpsLedger": {
    "savedLlmCalls": 425,
    "estimatedReactiveSavingsUsd": 6.375
  }
}
```

- **Target `< 1 ms` p95 reactive latency:** **Met** (`0.1176 ms` p95 — 8.5x faster than target)
- **Target `> 80%` LLM call reduction:** **Met** (`85%` zero-token resolution)
- **Zero-token governance boundary:** All 425 zero-token events traversed Stage 1 Mandate/Policy + Stage 2 Prompt Firewall before execution; mutating reactive actions remain fail-closed without verified Ed25519 `DecisionReceipt`s.

---

## 3. Strategic & Security Invariants Preserved

- **Non-Custodial Human Authority:** Reactive rules, compiled skills, ACP sessions, and self-improvement evals can never forge or bypass operator `DecisionReceipt`s (`APPROVAL_REQUIRED`, `STEERING_SCOPE_WIDENING_FORBIDDEN`, `SKILL_SAFETY_LINT_FAILED`).
- **Four-Language Offline Ed25519 Verification:** TypeScript, Python (`ed25519.py`), Go (`crypto/ed25519`), and Rust (`ed25519-dalek`) all cryptographically verify Ed25519 signatures offline against Open Protocol v1.0 golden vectors.
- **Zero Custom Smart Contracts:** Concordium escrow remains **PLL-ready** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'` + `PllEscrowTransport`) awaiting Concordium's native Protocol-Level Locking upgrade.
- **Concordium Website ID:** Remains parked awaiting Concordium's official specification.
