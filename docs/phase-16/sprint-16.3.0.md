<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 16.3.0 — Deterministic Trace-to-Eval Replay Lab & Evidence-Based Model Router (`AO-16D`)

## Goal
Turn production Swarm runs, Loop runs, and `CapabilityRefusalRecord`s into secret-scrubbed, reproducible golden eval fixtures (`agent-os eval replay`) and benchmark local & cloud models side-by-side on `TaskVerifierContract` pass rate, latency, and USD cost to drive human-approved `SmartDispatcher` routing improvements.

## Deliverables
1. **Trace-to-Eval Golden Fixture Exporter (`packages/relay/src/eval-replay.ts`):**
   - Exports completed Swarm/Loop traces and refusal incidents into `.agent-os-eval.json` golden benchmarks containing prompt, deterministic tool stubs, expected `TaskVerifierContract` checks, and baseline latency/cost metrics.
   - Runs strict secret/PII denylist scrubbing before export and fails closed if any raw credential pattern is detected.
2. **Multi-Provider Replay Runner & Evidence-Based Router (`agent-os/scripts/eval-replay-cli.ts`, `packages/providers/src/evidence-router.ts`):**
   - CLI `agent-os eval replay <fixture.json> --models <list> [--json]` replays tasks across configured providers (`unsloth-local`, `ollama-local`, `lmstudio-local`, `anthropic`, `openai`, `gemini`) and emits a deterministic scorecard (verifier pass rate, p50/p95 latency, USD per passed task).
   - Generates a human-reviewable routing diff proposal for `SmartDispatcher` / `HybridModelTierRouter` (applied only after explicit operator approval — never silently mutating routing).
3. **Verification (`agent-os/scripts/verify-eval-replay.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies trace-to-fixture export + fail-closed secret scrubbing, deterministic offline multi-model replay scoring via mock providers, scorecard ranking by verifier pass rate & USD cost, and human-gated routing proposal apply.
