<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 6.3.0 — Closed-Loop Self-Learning & Live A/B Eval Engine (`AO-6D`)

## Goal
Close the learning loop across Git and non-Git workspaces: turn real task retries, Sandbox Undos, and human edits into review-gated Skill Studio patch proposals backed by real A/B regression evaluation and outcome telemetry scorecards.

## Deliverables
1. `packages/memory/src/outcome-telemetry.ts`:
   - SQLite `outcome_telemetry` table tracking per-task/per-skill/per-agent `pass`, `retry_pass`, `fail`, `human_undo`, tokens, cost, and duration.
   - Scorecard queries: `getSkillScorecards()`, `getAgentScorecards()`, `getBestModelForRole(role)`.
2. `packages/memory/src/self-learning-engine.ts`:
   - Dynamic ownership resolver covering all 68 bundled specialists and workspace packages (replacing hardcoded legacy list in `process-spawn-requests.mjs`).
   - Post-task / Sandbox-Undo / PR-merge analyzer generating **review-gated** `SkillPatchProposal` (`pendingRefinement` — never mutates active skills) + deterministic `EvalCase` regression tests.
3. Upgrade `agent-os/scripts/eval-runner.ts` and `packages/relay/src/eval-harness.ts` to load real persisted regression cases, run A/B benchmarks (`skill@vN` vs `skill@vN+1` or two model/runtime pairs), and expose `/api/eval/run`, `/api/learning/scorecards`, and `/api/learning/proposals` in the Panel server.
4. Verification suite `agent-os/scripts/verify-self-learning.ts` (`npm run verify-self-learning`, wired into `verify-all`).

## Acceptance Criteria
- Retried failures and Sandbox Undos automatically record failure episodes, update scorecards, emit a regression `EvalCase`, and stage a review-gated `pendingRefinement` without mutating the active skill.
- Live A/B eval compares baseline vs. proposed skill revision and reports pass-rate, token, and cost deltas.
- `npm run verify-self-learning` passes on Ubuntu + Windows.
