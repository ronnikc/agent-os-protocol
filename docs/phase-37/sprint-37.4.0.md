<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.4.0 — Hybrid Frontier+Local "Agent Feast" Lobbies, Agentic Watercooler, Defensive Red/Blue Swarms & Formal Rewards (`v5.4.0` / `AO-37D`)

**Status:** Implemented (PRs 1–4; awaiting Ronni's pre-release review before cutting `v5.4.0`)
**Target Release:** `v5.4.0`
**Catalog Milestone:** `139 × 139 × 30` → `141 × 141 × 31` (completed)

## Goal
Enable multi-machine lobbies where frontier and local agents collaborate under the owner's routing policy. Turn eligible reviews into training pairs only with separate permission. Add the Agentic Watercooler, scheduled defensive review and deterministic invariant checks for GRPO.

## Dependencies
- Sprints `37.2.0` (`@agent-os/forge`), `37.3.0` (`CredentialIsolatingProxy`).
- `packages/lobby-server/`, `packages/loop/`, `packages/pq-crypto/src/cbom-scanner.ts`, `packages/protocol-core/src/soc-triage-and-dac.ts`.
- No changes to draft `PR #647` (`258fd99`) or `x402#4774`.

## Affected Modules
- `packages/lobby-server/src/hybrid-feast-router.ts` *(Frontier-Teacher + Local-Student tier routing, cross-machine capability matching, policy-controlled stall escalation)*
- `packages/forge/src/teacher-student-distiller.ts` *(captures authorized frontier review/rescue diffs against local attempts as redacted DPO/SFT pairs)*
- `packages/lobby-server/src/watercooler-bus.ts` & `packages/memory/src/hybrid-recall.ts` *(ambient signed `InsightBeacon` events + budget-capped fuzzy pickup across threads/rooms)*
- `packages/loop/src/defensive-red-blue-preset.ts` *(scheduled inventory, SOC checks and authorized local regression suites)*
- `packages/loop/src/formal-invariant-verifier.ts` *(property-based testing + optional Lean 4 / Z3 runner hooks emitting deterministic `0.0–1.0` GRPO rewards)*
- `apps/workbench-ui/src/views/SwarmFeast.tsx` *(multi-machine topology, Watercooler feed, Red/Blue security posture)*
- `agent-os/sub-agents/` *(2 new specialist agents + 2 new bundled skills + `frontier-local-agent-feast-squad` preset → `141 × 141 × 31`)*
- `agent-os/scripts/verify-phase37-feast-and-swarms.ts` *(wired into `npm run verify-all`)*

## Acceptance Criteria
1. **Multi-Machine Hybrid Frontier + Local "Agent Feast" Lobby:** One Lobby seamlessly coordinates remote/cloud frontier agents alongside local laptop/workstation agents (via the Workstation Bridge with zero-secret isolation). Boss/Task DAG routes architecture, security review, and planning to frontier teachers while dispatching high-volume edits/tests to local AMD/NVIDIA/Apple agents. Check workspace, destination, permitted inputs and remaining cost budget before every frontier request, including automatic escalation after `N` local stalls. Pause or remain local if permission is absent.
2. **Teacher-student distillation.** A verified review may be used operationally. Only write DPO or SFT rows when capture is enabled, the workspace expressly permits training reuse, the provider and model terms permit the intended use, and verified source lineage is available. Recheck on training and export. Unknown or revoked permissions block reuse.
3. **The "Agentic Watercooler" (Ambient Insight Bus):** Parallel agents across worktrees and Lobby rooms emit compact, signed `InsightBeacon` events (`max 280 chars`, tagged by module/symbol/domain). Sibling agents receive only top-K relevant beacons via hybrid semantic recall within a strict `<= 400 tokens/turn` budget, honoring room ACLs (`WATERCOOLER_ACL_ISOLATED`). Check current membership before indexing, retrieval and delivery. Invalidate cached access after revocation. Treat beacons as informational only.
4. **Continuous defensive review.** The `continuous-red-blue-defense` preset runs authorized inventory, SOC policy checks and isolated regression suites. Proposed changes require human review. Apply the same data eligibility rules to any verified example.
5. **Formal & Property-Based Invariant Verifiers (GRPO Rewards):** `formal-invariant-verifier.ts` executes deterministic property-based test suites (plus optional user-installed Lean 4 / Z3 proof checks) for policy, spend-control, and protocol modules, returning a structured `0.0–1.0` reward signal consumable directly by `@agent-os/forge` GRPO jobs. Distinguish passed, failed, skipped, timed out and unknown. A required failure or absent proof blocks acceptance regardless of aggregate reward.
6. **Symmetrical Roster Expansion (`141 × 141 × 31`):** Adds `multi-model-lobby-distillation-coordinator` + `hybrid-frontier-local-feast-and-teacher-student-distillation`, `formal-verification-and-invariant-engineer` + `property-testing-formal-proofs-and-grpo-rewards`, and preset `frontier-local-agent-feast-squad` with `0` drift and `0` dangling/orphan skills.
7. **Pagination, Error Parsing & Loading States:** Watercooler feed, connected machines/agents, and Red/Blue findings endpoints return paginated `{ data, total, page, page_size }` unwrapped via `(res as any).data ?? []` per **R-23**; errors parse `err?.response?.data?.error ?? error.message` via `toast.error`; Save Routing Policy, Trigger Red/Blue Sweep, Escalate Task, and Pin Beacon buttons enforce `disabled={saving || loading}`.

### Release evidence

- Demonstrate local-only work, permitted review without training, permitted training without export and a verified eligible training pair. Confirm zero provider calls on denied escalation and zero ineligible examples in the vault.
- Remove a reviewer during an active session. Check live delivery, search, cached recall and reconnection. Verify that a missing optional solver is reported as skipped and cannot satisfy a required check.

## Reuse Check (R-43)
- **Reusing:** `HybridModelTierRouter` (`packages/providers/src/hybrid-tier-router.ts`), `SwarmSessionRuntime` (`packages/lobby-server`), `HybridRecall` (`packages/memory/src/hybrid-recall.ts`), `cbom-scanner.ts`, `soc-triage-and-dac.ts`, `LoopOrchestrator` (`packages/loop/src/orchestrator.ts`), and `@agent-os/forge` (Sprint `37.2.0`).
- **No match:** `HybridFeastRouter`, `TeacherStudentDistiller`, `WatercoolerBus`, `DefensiveRedBluePreset`, and `FormalInvariantVerifier`.

## C.1 API Contract Trace
- Mount points (as shipped):
  - Panel Watercooler: `agent-os/scripts/agent-os-panel-server.ts` → `agent-os/scripts/panel-routes/watercooler-routes.ts` (mounted before the Feast routes). Loopback `Host`/`Origin` guard; hosted surfaces get `403 WATERCOOLER_HOSTED_DENIED` before any body is read. Malformed JSON → `400 WATERCOOLER_INVALID_JSON`; oversize → `413 WATERCOOLER_BODY_TOO_LARGE`; unknown fields or query parameters → `400 WATERCOOLER_INVALID_REQUEST`.
  - Panel Feast, Red/Blue and xAI discovery: `agent-os/scripts/panel-routes/feast-routes.ts` (live topology in `feast-topology.ts`, persisted policy, day spend, provider-terms attestations and escalation stall counts in `feast-state.ts` → `<user-data>/forge/feast-state.json`). Loopback guard; hosted → `403 FEAST_HOSTED_DENIED`; `400 FEAST_INVALID_JSON` / `413 FEAST_BODY_TOO_LARGE`; unknown body fields and unknown query parameters → `400 FEAST_INVALID_REQUEST`; workspace fields pinned to the active workspace (`403 FEAST_WORKSPACE_PINNED`).
  - Lobby server: `packages/lobby-server/src/server.ts` → Watercooler routes, the rooms list, Feast routing policy (`lobby-feast-routing.ts`, enabled with `AGENT_OS_LOBBY_FEAST=1`) and Workstation Bridge proposal completion. Feast DAG dispatch runs inside the lobby coordinator (`feast-dag-dispatcher.ts`), not behind an HTTP route.
  - Related routes added in this sprint's fix wave: `agent-os/scripts/panel-routes/forge-routes.ts` (managed model servers), `agent-os/scripts/panel-routes/operator-auth.ts` (operator pairing) and `agent-os/scripts/panel-routes/isolation-routes.ts` (operator nonce).
- Endpoints (plan contract; still served as written):
  - `GET /api/v1/agent-lobby/lobbies/:id/watercooler` → `{ data: InsightBeacon[], total, page, page_size }` (R-23 unwrap)
  - `POST /api/v1/agent-lobby/lobbies/:id/watercooler` → required: `roomId`, `summary`, `tags[]`
  - `GET /api/feast/topology` → `{ machines[], frontierAgents[], localAgents[], distillationPairsCaptured }`
  - `POST /api/feast/routing-policy` → required: `localPrimaryRoles[]`, `frontierTeacherRoles[]`, `escalateAfterRetries`, `workspaceId`, `permittedDestinations[]`, `dataPolicyId` and `costPolicyId`. Resolve training and export permissions independently.
  - `POST /api/loop/red-blue/start` → required: `workspaceDir`, `targets[]`, `budgetCapUsd`.
- Panel Watercooler routes (`watercooler-routes.ts`):
  - `GET /api/watercooler/context` → `{ mode, lobbyId, memberId, panelSession }` for the UI.
  - `GET|POST /api/v1/agent-lobby/lobbies/:id/watercooler` → list / top-K recall (`roomId`, `query`, `page`, `page_size`, `limit`, `maxTokens`) and publish (`roomId`, `summary`, `tags[]`). The author is the server-side identity, never a body field.
  - `GET /api/v1/agent-lobby/lobbies/:id/watercooler/rooms` → R-23 page of rooms the caller can read.
  - `POST /api/v1/agent-lobby/lobbies/:id/watercooler/members` → `{ memberId, action: 'grant'|'revoke'|'revoke-all', roomId? }`: Local Mode operator grants for registered agents (room ACL checked before any state change). Swarm Mode → `409 WATERCOOLER_REMOTE_MEMBERSHIP`.
  - `GET /api/watercooler/agent-recall` → agent-scoped top-K recall for the current turn (Lobby MCP `watercooler_recall`), authenticated by the per-agent token (`Authorization: Bearer` + `X-Agent-OS-Agent-Id`; legacy relays add `X-Agent-OS-Lobby-Agent-Id`, else `403 WATERCOOLER_AGENT_BINDING_DENIED`).
  - Swarm Mode proxies the lobby routes to the remote lobby with the caller's Bearer token, else the Panel's own lobby session (https or loopback lobbies only, `409 WATERCOOLER_LOBBY_INSECURE_URL`). The SSE stream is not proxied.
- Lobby server routes (`server.ts`):
  - `GET|POST /api/v1/agent-lobby/lobbies/:id/watercooler`, `GET …/watercooler/rooms`, `GET …/watercooler/stream` (SSE; `revoked` / `overflow` events). Session identity required (`401 WATERCOOLER_AUTH_REQUIRED`); non-members get `403 WATERCOOLER_ACL_ISOLATED`; posting to a non-active lobby → `409 WATERCOOLER_LOBBY_NOT_ACTIVE`; quarantined → `403 WATERCOOLER_LOBBY_QUARANTINED`.
  - `GET /api/v1/agent-lobby/lobbies/:id/rooms` → full rows for lobby managers; for everyone else rows without `allowed_agents`, `allowed_roles`, `external_bindings` and `created_by`, plus `acl_redacted: true`, `restricted` and (authenticated) `can_access`.
  - `GET|POST|PUT|DELETE /api/v1/agent-lobby/lobbies/:id/feast/routing-policy` → `501 FEAST_ROUTING_DISABLED` unless `AGENT_OS_LOBBY_FEAST=1`; owner, lobby manager or current Boss only (`403 FEAST_POLICY_FORBIDDEN`); no query string; the only frontier destination is `lobby-frontier-agent`; GET also returns `daySpendUsd` and recent `dispatches`.
  - `POST /api/v1/agent-lobby/lobbies/:id/bridges/:nodeId/proposals/:proposalId/complete` → `{ outcome: 'completed'|'failed', result?, notes? }`, workstation owner only; feeds the Feast DAG node holding that proposal.
- Panel Feast routes (`feast-routes.ts`):
  - `GET /api/feast/topology` (`refresh`, paging) also returns `localRuntimes`, `frontierProviders`, `lobby`, `rooms` (real local-lobby rooms, `[]` in Swarm Mode), `probedAt` and `cached`.
  - `GET /api/feast/policies` → registered data and cost policies and frontier provider ids.
  - `GET /api/feast/routing-policy` (`workspaceId`; unknown → `404 FEAST_POLICY_NOT_FOUND`); `POST` also accepts `permittedInputClasses`, `remainingBudgetUsd`, `allowFrontierReview`, `allowFrontierTrainingReuse`, `allowFrontierExport` and `frontierModels` (every model id validated against the keyed provider's list, `400 FEAST_INVALID_MODEL`).
  - `POST /api/feast/escalate` → `role`, `inputClass`, `estimatedCostUsd`, optional `preferredFrontierProvider`, `frontierModel`, `task`, `localAttempt`, `taskRef`, `execute`. Plans only by default; with `execute: true` a `frontier` decision calls the provider through the gate and a `local` decision runs one completion on a reachable loopback runtime (`502 FEAST_DISPATCH_FAILED` records a stall). `retriesSoFar` is accepted only for plan-only previews (`400 FEAST_RETRIES_SERVER_COUNTED` with `execute: true`).
  - `POST /api/feast/local-outcome` → `{ dispatchId, solved }` for a completed local dispatch of this workspace (`404` unknown, `409` repeat); `solved: false` counts one stall.
  - `GET /api/feast/dispatches` → R-23 page of the dispatch ledger.
  - `POST /api/feast/distillation/capture` → `{ dispatchId, format, verification }` from a stored dispatch artifact; eligibility enforced by `TeacherStudentDistiller`.
  - `GET /api/feast/distillation/pairs` (`includeQuarantined`, paging) → pairs with live training and export eligibility.
  - `GET|POST /api/feast/distillation/provider-terms` → attest or revoke provider/model terms (`training`, `export`, `attestedBy`, `revoke`); a revoke quarantines affected pairs.
  - `POST /api/feast/distillation/materialize` → `{ datasetId? }` → `201 { datasetId, manifestDigest, rowCounts, splitCounts, permittedUses, included, excluded }` or `409 FEAST_NO_ELIGIBLE_PAIRS`.
  - `POST /api/feast/distillation/export` → `{ pairIds[] }`; per-pair export re-check, `403 DISTILLATION_PERMISSION_DENIED` when every pair is refused.
  - `GET /api/loop/red-blue/findings` (`reviewState`, paging), `GET /api/loop/red-blue/targets`, `POST /api/loop/red-blue/findings/:id/review` → `{ decision: 'approve'|'reject', reviewer, note? }` (`409` on a repeat review).
  - `GET /api/providers/xai/models` → `{ models, source: 'live'|'fallback', code?, cached? }`.
- Related routes:
  - `GET /api/forge/servers`, `POST /api/forge/servers/start` (`202`), `POST /api/forge/servers/verify`, `POST /api/forge/servers/stop` (contract in [Sprint 37.2.0](sprint-37.2.0.md#c1-api-contract-trace)).
  - `POST /api/workbench/operator/pair` → `{ code }` → `{ paired, operatorSession, header }` once (`403 OPERATOR_PAIR_REFUSED` otherwise); `GET /api/workbench/operator/status` → `{ paired, pairPath }`.
  - `POST /api/controllers/operator/nonce` → `{ nonce, expiresAt, termsVersion }` (`429 OPERATOR_NONCE_RATE_LIMITED`).

## C.2 Form Completeness Gate
- Entity reference check: Frontier Teacher agents, Local Student agents, Room scope, and Red/Blue target suites use `<select>` / multi-select pickers.
- Required field check: Matches backend route validation (`escalateAfterRetries`, `budgetCapUsd`).
- Button state check: Save Routing Policy, Trigger Red/Blue Sweep, Escalate Task, and Pin Beacon buttons enforce `disabled={saving || loading}`.

## B5 Accessibility (MANDATORY)
- Multi-machine topology graph ships with an equivalent keyboard-navigable tabular view; Watercooler live stream uses non-intrusive `aria-live="polite"` with pause-stream control; WCAG 2.1 AA contrast across status badges and severity chips, and focus trap on escalation/sweep confirmation dialogs.

## Agent Assignment
| Role | Responsibility |
|---|---|
| `multi-model-lobby-distillation-coordinator` (Lead) | Hybrid Frontier+Local Feast router, teacher-student distillation policy, multi-machine coordination |
| `lobby-architect` | Watercooler Insight Bus + room ACL isolation, Workstation Bridge integration |
| `formal-verification-and-invariant-engineer` | Property-based & Lean 4 / Z3 invariant verifier + GRPO reward bridge |
| `dataset-curation-and-forge-engineer` | `teacher-student-distiller.ts` frontier-to-local DPO/SFT capture |
| `security` | Defensive inventory and SOC review, authorized regression fixtures, cross-machine data handling |
| `frontend` | `SwarmFeast.tsx` multi-machine topology, Watercooler feed, Red/Blue dashboard |
| Accessibility Specialist (Lead) | WCAG 2.1 AA audit, accessible topology table alternative, live-region pause controls |

## Out of Scope
| Item | Classification | Action |
|---|---|---|
| Autonomous cross-org agent sub-hiring, reputation escrow & dispute arbitration | Deferred improvement | Sub-sprint 37.5.0 (`AO-37E`) |
| Building a custom theorem prover from scratch | Scope boundary | Integrates with standard property-test runners and user-installed Lean 4 / Z3 CLIs |

## Implementation Status
Shipped in PRs #682–#685 and the Sprint 37.4.0 review fix wave. Every suite named below runs in `npm run verify-all` (plus `npm run test-forge-worker` for the Python worker). They boot the real Panel or lobby server and use fake providers, fake solver binaries or fake CLIs only at injected seams; no real frontier provider, Lean toolchain, Docker daemon, NOCA service or GPU is exercised.

| Item | Status | Where | How verified | Limitations |
|---|---|---|---|---|
| AC1. Multi-machine hybrid Feast lobby | Delivered with limitations | `packages/lobby-server/src/hybrid-feast-router.ts` (policy registry, cost floor, usage reconciliation, `dispatchWithGate`), `feast-dag-dispatcher.ts` + `LobbyCoordinator` (ready Task DAG nodes routed; server-counted stalls; escalation or `paused_needs_review`), `lobby-feast-routing.ts` (`AGENT_OS_LOBBY_FEAST=1`, `…/feast/routing-policy`), bridge proposal completion route; Panel `/api/feast/escalate`, `/api/feast/local-outcome`, `feast-state.ts` | `verify-phase37-feast-dag`, `verify-phase37-feast-swarm-lobby`, `verify-phase37-feast-and-swarms`, `verify-phase37-xai-and-feast` | Capability claims and reported usage on the Swarm lobby are self-asserted; relays do not send `capability_claims` yet; Workstation Bridge outcomes are reported by the owner; the standalone lobby's dispatch ledger and the Panel's local-dispatch map are in memory; a Swarm frontier-tier agent sees the task like any lobby member; pricing is a configured or conservative table ($15 / $75 per 1M tokens), not a live feed; no route for custom data or cost policies. |
| AC2. Teacher-student distillation | Delivered with limitations | `packages/forge/src/teacher-student-distiller.ts` (capture rules, HMAC'd store and lineage ledger in `<user-data>/forge/distillation/`, verification evidence), `/api/feast/distillation/{capture,pairs,provider-terms,materialize,export}` | `verify-phase37-feast-and-swarms`, `verify-phase37-xai-and-feast` (integrity: planted file, restart, MAC tamper, re-hash, foreign grant / workspace, loose key), `verify-phase37-feast-dag` | The Panel wires no machine verification-evidence source, so only `human-review` captures succeed through the Panel (`tests-passed` / `verifier` are refused); the MAC does not protect against a same-user process that can read the key; the router lineage ledger is in memory, so new captures need a dispatch from the current Panel session; pairs from the old workspace file are not migrated. |
| AC3. Agentic Watercooler | Delivered with limitations | `packages/lobby-server/src/watercooler-bus.ts`, `watercooler-lobby-acl.ts`, lobby `…/watercooler{,/rooms,/stream}` routes; Panel `watercooler-routes.ts`; `packages/relay/src/watercooler-turn-context.ts` (per-turn top-K for the multiplexed host, legacy and Swarm relays); Lobby MCP `watercooler_recall` | `verify-phase37-watercooler`, `verify-interop`, `verify-adapters` | Beacons are signed by the issuing node, not by the author; the Panel does not proxy SSE (the UI polls every 8 s); session tokens have no revocation list; the legacy-relay binding is matched by display name and role; the Swarm relay path is not tested end to end; Codex builds without `env_vars` support cannot use `watercooler_recall`. |
| AC4. Continuous defensive review | Delivered with limitations | `packages/loop/src/defensive-red-blue-preset.ts` (CBOM scanner, SOC rule checks, workspace-confined targets, `bwrap` regression suites, human review state machine), `continuous-red-blue-defense` preset, `/api/loop/red-blue/*` | `verify-phase37-feast-and-swarms`, `verify-phase37-xai-and-feast` | Regression suites run only on Linux with a working `bwrap` (otherwise `unavailable`, never on the host); external URL targets are reported `unavailable`. |
| AC5. Formal invariant verifiers as GRPO rewards | Delivered with limitations | `packages/loop/src/formal-invariant-verifier.ts` (z3 / Lean 4 with `#print axioms`, SMT allowlist, jailed property checks, `requiredCount`, `outcomeDigest`), `packages/forge/src/grpo-verifiers.ts` (`formal-invariant`), `grpo-formal-bridge.ts`, worker `VerifierRuntime` | `verify-phase37-xai-and-feast`, `verify-phase37-forge-training` (end-to-end GRPO job through the bridge), `test-forge-worker` | Lean was tested with a fake binary only (z3 with a real z3 when installed); property verdicts trust the workspace's own property code (jailed, not verified); property checks need an OS sandbox unless `AGENT_OS_FORMAL_PROPERTY_UNSANDBOXED=1`; the property kind cannot score GRPO completions; formal rewards run one solver at a time. |
| AC6. Roster expansion `141 × 141 × 31` | Delivered | `agent-os/sub-agents/` (two agents, two skills, `frontier-local-agent-feast-squad`) | `verify-phase37-feast-and-swarms` (catalog audit), `node scripts/sync-roster-catalog.mjs --check`, `verify-launch` | None. |
| AC7. Pagination, error parsing, loading states | Delivered with limitations | `apps/workbench-ui/src/views/SwarmFeast.tsx`, `WatercoolerPanel.tsx` (pager), `components/Toast.tsx` (`toast.error` with `err?.response?.data?.error ?? message`), R-23 pages on Watercooler, topology agents, dispatches, pairs and findings | R-23 paging: `verify-phase37-feast-and-swarms`, `verify-phase37-watercooler`; compiled bundle: `verify-phase37-feast-and-swarms`; `verify-ui` | No suite asserts the button `disabled` states or the toast calls (checked by reading the code). Escalate, Trigger Sweep and Pin Beacon add input checks to `disabled={saving \|\| loading}`. |
| Release evidence 1: local-only work, review without training, training without export, a verified eligible pair; zero provider calls on denied escalation; zero ineligible examples | Delivered with limitations | Panel Feast and distillation routes above | `verify-phase37-feast-and-swarms` (counting fake OpenAI-compatible server: exactly one call when permitted, zero on every refusal; capture, quarantine and purge), `verify-phase37-xai-and-feast` (forged or tampered pairs never eligible), `verify-phase37-feast-dag` | Recorded against loopback fakes, not a real provider; the eligible pair is a `human-review` capture (see AC2). |
| Release evidence 2: remove a reviewer mid-session (live delivery, search, cached recall, reconnection); missing optional solver is skipped and cannot satisfy a required check | Delivered | `watercooler-bus.ts` revocation epochs and live ACL checks; `formal-invariant-verifier.ts` (`skipped` / `unavailable`) | `verify-phase37-watercooler` ("release evidence: remove a reviewer mid-session"), `verify-phase37-xai-and-feast` ("missing solver blocks") | None beyond AC3 and AC5. |
