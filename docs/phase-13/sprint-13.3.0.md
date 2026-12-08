<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 13.3.0 — Verifier-Gated Task Completion, Recomputed Mandate Gate & Typed Refusal Ledger (`AO-13D`)

## Goal
Add OS-grade execution discipline on top of Agent OS Protocol's cryptographic mandates so agents cannot self-certify completion without passing runnable verifiers, cannot escalate privileges through conversation or task state, and every denial or verification outcome is recorded as a typed, auditable ledger event.

## Deliverables
1. **Declarative Task Verifier Engine (`packages/protocol-core/src/task-verifiers.ts`):**
   - Define `TaskVerifierContract` (`command` | `file-exists` | `json-schema` | `skill-verifier`) and `VerificationVerdict` (`verdictId`, `taskId`, `verifierId`, `passed`, `artifactSha256`, `summary`, `executedAt`, `durationMs`).
   - Execute `command` verifiers strictly with `buildSanitizedToolEnv()`, bounded timeouts, and workspace path confinement (`resolveWorkspaceSafePath`).
   - Enforce fail-closed completion gating on Lobby tasks, Maker-Checker Handoffs, and Loop steps: when `required` verifiers are attached, marking `done` returns `409 VERIFICATION_REQUIRED` until every required verifier executes and records `passed: true`.
2. **Review-Gated Skill Studio Verifiers (`agent-os/sub-agents/skills/` & Skill Studio validator):**
   - Allow skills to declare an optional `verifier.json` descriptor alongside `SKILL.md`.
   - Enforce strict review gating via `validateSkillRecord()`: new or modified `verifier.json` files reject unsafe shell pipes/secrets, stay in `pendingRefinement`, and require explicit human approval before activation.
3. **Recomputed Per-Action Mandate Gate & Typed Refusal Ledger (`packages/adapters/`, `packages/lobby-server/`):**
   - Recompute live `AgentDelegationGrant` (active status, expiry, `accountAuthorityFingerprint`, allowed actions, spend cap) intersected with Workspace/Room ACLs on every `LocalWorkspaceToolExecutor`, `StdioMcpToolBridge`, and commerce action.
   - Emit typed `CapabilityRefusalRecord` (`capability_refused`) and `VerificationVerdict` (`verification_verdict`) events into SQLite WAL and include them in `.agent-os-audit.json` Governance Audit Bundles (`exportGovernanceAuditBundle` / `verifyGovernanceAuditBundle`).
4. **Verification (`agent-os/scripts/verify-verifier-gate.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves a model claiming "done" is blocked (`409`) when a required verifier fails, passes cleanly once the verifier succeeds, rejects revoked/expired mandates on recomputed tool checks, blocks unsafe unapproved `verifier.json`, and verifies `capability_refused` + `verification_verdict` entries offline inside `.agent-os-audit.json`.
