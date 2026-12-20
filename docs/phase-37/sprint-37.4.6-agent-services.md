<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.4.6 — Reusable Agent Services (`v5.6.0`)

**Status:** Released (`v5.6.0` / PRs `#695`–`#699`). Followed by [37.5.0](sprint-37.5.0.md) in v5.7.0.
**Phase:** 37

**Created:** 2026-12-20 (regression contract revision)

**Priority:** Preserve on upgrade

**Target Release:** `v5.6.0`
**Catalog Milestone:** `141 × 141 × 31` (unchanged — no catalog additions)

## Goal
Give the owner of a passing `v5.5.0` Job Trial one action — **Share as a service** — so a named colleague gets a constrained form and their authorized agent gets an authenticated MCP tool, both invoking the exact approved job revision and returning a deterministically verified result.

## Shared Foundation from `v5.5.0`
Directly reuses the versioned **`JobDefinitionContract`** (`schemaVersion: '1.0'`, `@agent-os-protocol/protocol-core`):
- Typed `inputSchema` / `outputSchema` generate the colleague form and MCP tool contract from one source of truth.
- `jobDefinitionId`, `revision`, and `contentSha256` bind every service revision, validation probe, and caller request to the exact job contract that passed Job Trials.
- `comparatorId`, `verifierVersion`, and `requiredCheckIds` verify fresh submissions (including changed freight and incomplete/missing-freight must-pause cases) without trusting self-reported totals.
- `publicExampleFixtures` accompany the service strictly as synthetic public examples; private owner examples, credentials, memory, run history, and training permissions remain with the owner.

## Feasibility Gate (PR 1 Go/No-Go)
Before expanding service UX, prove with two identities on one supported deployment that a second authorized caller can invoke the approved trial runner on fresh inputs without exposing the owner's desktop control panel, copying credentials, or building a new hosting platform. The released scope uses loopback. [37.7.0](sprint-37.7.0.md) adds stable access from a second machine.

## Work Breakdown
1. **PR 1 · Preserve and validate the tested execution environment:** Bind a measured passing job to one supported runner, `JobDefinitionContract` revision, model/skill revisions, permitted tools, and verifier; run a fresh synthetic probe from a clean second session; disclose mutable provider aliases honestly.
2. **PR 2 · Private service sharing, generated form & MCP invocation:** Add **Share as a service** in Workbench, a constrained submission form (plus one focused Interactive Decision Report comparison view), and one authenticated MCP tool backed by the same handler. Enforce per-caller access and owner grant checks on every request, return only the agreed report and evidence, show who pays for inference, and start read-only with no buyer payment.
3. **PR 3 · Controlled updates, deployment validation, rollback & recovery:** Stage candidate revisions, probe and verify before promotion, pause, roll back new requests to the prior approved revision, pin in-flight requests to their original revision, and recover retries without silent revision drift.

## Boundaries of v5.6.0
- **Apache-2.0 only:** Zero TensorFlow Serving, TFX, OpenBot platform, or CopilotKit Intelligence runtime dependencies.
- **No autonomous payment/listing/reputation:** Sharing grants no spending authority, public listing, reputation credit, or training permission. Seller Studio commercialization, funded agreements, dispute resolution, and escrow require the [v5.9.0 commercial workflow](execution.md#v590).
- **Draft PR `#647`** (`258fd99`) remains untouched and independent.
- **Install and Retest** (portable signed job definitions executed on a recipient's own infrastructure) is deferred past `v6.0.0`.

## Private loopback deployment

1. Set `AGENT_OS_JOB_SERVICES_PORT=0` before starting the local Panel to request a separate ephemeral caller port. Leave it unset to keep the listener off. The listener binds only to `127.0.0.1`.
2. Pair Workbench and complete a measured Job Trial with a loopback winner. Choose **Share as a service** and enter both owner caps. Each probe or request reserves the per-call cap against the UTC daily budget. Either cap at zero prevents dispatch. Unknown costs retain this estimate. An upstream overrun can only be recorded after the provider responds.
3. In **Shared Services**, validate the candidate, promote it, and issue a named caller grant. Share only the caller URL, service ID and grant through a private channel. Keep the Panel URL and operator pairing code private. The caller opens the form on the same host or uses the caller origin with `POST /mcp/job-services` and the bearer grant. Use a fresh idempotency key for new inputs and retain the same key on retries. A new ephemeral URL is assigned on restart.
4. To change the model, run a new measured trial of the same job and stage its trial ID. Validate before promotion. Rollback accepts only a prior active revision. Check interrupted calls before marking them failed or aborted. Reconciliation never launches another call.

The standalone lobby requires an application-provided `resolveJobServiceTrial` that resolves verified passing evidence by authenticated owner and trial ID. It refuses creation and staging without that evidence. The local Panel and standalone lobby do not exchange trial records or credentials.

## Known Limitations
- Automated PR 1–3 suites exercise real `lobby-server`, real local Panel HTTP, and real loopback OpenAI-compatible runner servers; the supported Panel deployment uses a measured loopback winner. Remote providers and multi-user hosted deployment are unverified and outside this local path.
- Mutable model aliases (without an immutable `sha256:` or dated snapshot pin) are disclosed on descriptors and validation reports because provider weights may drift after validation.
- Service execution uses owner-paid per-call/daily spend caps (`buyerPaymentEnabled: false`); autonomous buyer payment, marketplace escrow, and disputes require the [v5.9.0 commercial workflow](execution.md#v590).

## Dependencies

Requires a passing measured 5.5.0 Job Trial and a supported execution target.

## Affected Modules

Preserve the shared `job-services-runtime.ts`, both service route adapters and the Workbench console.

## Acceptance Criteria

1. Preserve the winning trial identity and require a fresh validation before promotion.
2. Verify fresh form and MCP inputs, zero and missing freight, scope and revocation. Check owner caps and concurrent reservations.
3. Preserve in-flight revisions through rollback and reconciliation without duplicate provider calls.

## C.1 API Contract Trace

Compare the paired `/api/job-services` management flow with caller invocation and `/mcp/job-services`. Keep the caller origin separate.

## C.2 Form Completeness Gate

Check each generated field against the pinned input schema and distinguish omitted values from numeric zero.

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
