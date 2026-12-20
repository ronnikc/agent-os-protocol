<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.4.5 — Job Trials (`v5.5.0`)

**Status:** Released (`v5.5.0` / PRs `#688`–`#693`). Followed by [Reusable Agent Services](sprint-37.4.6-agent-services.md) in v5.6.0.
**Phase:** 37

**Created:** 2026-12-20 (regression contract revision)

**Priority:** Preserve on upgrade

**Target Release:** `v5.5.0`
**Catalog Milestone:** `141 × 141 × 31` (unchanged — no agents, skills, or presets added)

## Goal
Let an owner test one real job on frozen inputs, inspect the actual deliverables, required/optional check results, and known costs/payback, and explicitly delegate that specific job as a paused-by-default draft report — with **"Pause for review"** ("Neither") as a first-class outcome whenever no candidate satisfies every required check.

## Continuity Across `5.5.0` → `5.6.0` → later services
The first two releases share one versioned, canonically hashed **`JobDefinitionContract`** (`schemaVersion: '1.0'`, `@agent-os-protocol/protocol-core`):
- **`5.5.0` (Job Trials):** Drives Workbench **Test this job**, CLI `agent-os eval trial`, deterministic comparators, eligibility-first selection, and paused-by-default `draft_report` delegation.
- **`5.6.0` ([Reusable Agent Services](sprint-37.4.6-agent-services.md)):** Directly reuses `jobDefinitionId`, `revision`, `contentSha256`, typed `inputSchema`/`outputSchema`, `allowedTools`, `outputKind`, `comparatorId`, `verifierVersion`, `requiredCheckIds`, and `publicExampleFixtures` (strictly synthetic/public) to generate the colleague submission form, authenticated MCP tool schema, target validation probe, version promotion, and rollback.
- **[Commercial execution in v5.9.0](sprint-37.7.4.md)** must bind `{ jobDefinitionId, revision, contentSha256, comparatorId, verifierVersion, requiredCheckIds, outputSchemaDigest }` into autonomous specialist hiring agreements and escrow acceptance criteria.

Any change to inputs, output schema, allowed tools, required checks, or verifier version produces a new `contentSha256` and invalidates affected trial evidence, service readiness, or hiring terms.

## Evidence Tiers
| Tier (`executionMode`) | What it supports | Limit |
|---|---|---|
| `example` | Understand the UI and verify the selection rules offline | Excluded from eligibility, routing, savings, training, and reputation |
| `mock` | Deterministic automated checks without live model calls | Excluded from eligibility, routing, savings, training, and reputation |
| `replay` | Recheck saved outputs against current deterministic comparators | Does not prove a current candidate can reproduce the output |
| `measured` | Compare actual candidate work on authorized frozen inputs | Scoped to exact `jobDefinitionSha256`, candidate revision, workspace, and test conditions |

## Eligibility-First Selection Order
1. Apply live data, role, tool, destination, and cost policies before any candidate receives an input.
2. Disqualify any candidate with missing evidence, incomplete/cancelled execution, a forbidden action attempt, a failed required check, a required regression, or a breached tolerance. (Expected refusal passes only when the case requires pausing.)
3. Rank eligible candidates in the owner's chosen order: retained quality, cost per successful result (counting failed attempts and retries), and median latency.
4. Return `pause_for_review` with no winner if zero eligible candidates remain or top eligible candidates tie.

## Payback Estimate
For repeated jobs with known costs:
- `paybackReports = Math.ceil(trialCostUsd / positiveSavingsPerAcceptedReportUsd)`
- Withheld whenever either cost is unknown/non-finite or savings per accepted report are zero or negative.

## First Measured Benchmark (Opt-In Engineering Protocol)
- 12 independent cases per job family: 4 ordinary, 4 edge cases, 4 must-pause/ask-for-evidence cases.
- Repeat each 3× with identical inputs and recorded runtime config (72 executions for 2 candidates on 1 family).
- Publish the 12-case denominator and repeat variability separately; never claim 36 independent cases.

## Work Breakdown
1. **PR 1 · Make replay measurable:** Canonical `JobDefinitionContract`, deterministic comparators (`supplier-quote-comparison`, `release-readiness-snapshot`), eligibility-first `runEvalReplayMatrix`, fail-closed `proposeEvidenceRoutingUpdate`, honest `eval-replay-cli.ts` (`--mock` vs `--live`/`--replay-dir`), `agent-os eval trial`, and `verify-phase37-job-trials-replay.ts`.
2. **PR 2 · Let the owner test and inspect one job:** Shared `job-trials-service.ts`, hardened real-Panel `/api/job-trials/*` routes, Workbench **Test this job** view (`apps/workbench-ui/src/views/JobTrials.tsx`), isolated scratch measured trials with live Feast policy enforcement, `saveRegressionCase`, strictly scoped production-rescue distillation evidence source, and `verify-phase37-job-trials-panel.ts`.
3. **PR 3 · Delegate a proven job, then report exceptions:** Paused-by-default `draft_report` delegation (`enabled: false`, explicit owner budgets/tools, no `$1` fallback), paired-operator activation, governed execution via `BackgroundAgentRunner.executeGovernedStep()` + `ExecutionGovernancePipeline` (never legacy `checkScheduledTasks`), durable per-occurrence idempotency across restarts, deduplicated Approvals Inbox exceptions, and `verify-phase37-job-trials-delegation.ts`.

## Dependencies & Non-Goals
- **Apache-2.0 only:** Zero TensorFlow, TFX, TensorBoard, LiteRT, OpenBot entitlement, or CopilotKit Intelligence dependencies.
- **No catalog changes:** Keep `141 × 141 × 31`. The 142nd specialist belongs to v5.7.0. Verified commercial execution and public card evidence belong to v5.9.0.
- **Draft PR `#647`** (`258fd99`) remains untouched and independent.

## Known Limitations
- Interactive offline sample (`Supplier Quote Comparison`) uses fictional inputs and cannot qualify a candidate, record savings, or grant any authority.
- Live measured trials require owner-configured providers; missing configuration produces setup guidance without falling back to a paid provider or simulated pass.
- Local inference may have `$0` API charge while consuming machine time; missing pricing is displayed as `unknown`.

## Affected Modules

Keep `job-trials-service.ts`, `job-trials-delegation.ts`, the Job Trials view and the protocol contract aligned.

## Acceptance Criteria

1. Preserve the 12-case protocol and evidence tiers. Example and replay data cannot win a measured comparison.
2. Disqualify failed required checks before ranking and return pause on ties. Missing costs cannot support savings claims.
3. Preserve one approved report per delegation and occurrence on restart. A revoked delegation stays stopped.

## C.1 API Contract Trace

Follow the CLI and Workbench through the shared service. Compare the authenticated `/api/job-trials` family with `/api/approvals/unified` for report exceptions.

## C.2 Form Completeness Gate

Check job, candidate, tool, spend and schedule settings. Test required pause, comparison and error states.

Verify R-23 pagination, accessible error parsing and the disabled state while saving. Check WCAG 2.1 AA focus order and status announcements.

## Risk Assessment

Restoring an older profile must never reactivate revoked authority. Pause execution if migration loses a binding. Restore the prior compatible state and revalidate.

## Agent Assignment

| Role | Responsibility |
|---|---|
| Protocol and UI maintainers | Preserve the released behavior during migration. |
| Accessibility Specialist | Replay keyboard navigation and failure states. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Changing a released contract in place | Compatibility | Introduce versioned changes through [37.6.5](sprint-37.6.5.md). |
