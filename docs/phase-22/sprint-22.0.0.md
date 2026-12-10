<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 22.0.0 — Unhobbled Adaptive Harness & Scaffolding Bloat Auditor (`AO-22A`)

## Goal
Make Agent OS Protocol's adaptive harness model-capability-aware (lean direct execution on frontier models; richer structured scaffolding on smaller local models) and ship an offline `agent-os harness audit` scanner that separates immutable governance boundaries from obsolete prompt/reviewer bloat.

## Deliverables
1. **Model-Capability-Aware `AdaptiveHarness` (`packages/adapters/src/adaptive-harness.ts`):**
   - Classify models into `frontier` | `mid-tier` | `compact-local`.
   - Default `frontier` runs under `profile: 'auto'` to lean direct execution (disabling forced per-step LLM reviewer loops and unnecessary single-scope sub-agent splits) while keeping full `ExecutionGovernancePipeline` Stage 1–3 safety gates and end-of-task `TaskVerifierContract` checks.
2. **Scaffolding Bloat Auditor (`packages/protocol-core/src/harness-auditor.ts`, `agent-os/scripts/harness-audit-cli.ts`, `bin/agent-os.mjs`):**
   - Scan workspace rules (`CLAUDE.md`), custom agents, skills, and harness config, classifying every finding into `keep_governance_or_domain` (`removable: false`), `retune_model_conditional`, or `ablate_candidate`.
   - Expose `agent-os harness audit [--dir <path>] [--json]` and loopback Panel `GET /api/ops/harness-audit`.
3. **Lean Context Audit (`packages/relay/src/spawn-prompt-context.ts`):**
   - Trim redundant reminder boilerplate on `frontier` tiers while preserving strict conditional `SKILL.md` loading and governance invariants.
4. **Verification (`agent-os/scripts/verify-harness-audit.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves `frontier` vs `compact-local` profile selection, `harness-auditor.ts` 3-bucket classification (`removable: false` on governance gates), and `agent-os harness audit --json` CLI execution.
