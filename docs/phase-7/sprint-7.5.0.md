<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 7.5.0 — Ops & FinOps Cockpit UI, OTel Export, Workspace Backup & Release `v1.5.0` (`AO-7F`)

## Goal
Unify all Phase 6 + Phase 7 operational intelligence into one clean Panel Cockpit with OpenTelemetry JSON export, secret-free portable workspace backups, full E2E verification, and complete docs/website synchronization ahead of `v1.5.0`.

## Deliverables
1. `packages/lobby-server/src/otel-export.ts`: `exportOpenTelemetryTraces()` emitting OTLP/JSON `resourceSpans` from Run Traces & Outcome Telemetry.
2. `packages/protocol-core/src/workspace-bundle.ts`: `exportWorkspaceBundle()` & `importWorkspaceBundle()` producing secret-free, redacted `.agent-os-bundle.json` portable workspace backups (custom agents, skills, pinned memories, blackboards, automation rules — guaranteed zero API keys/vault files).
3. Panel Operations & FinOps Cockpit (`agent-os-panel/tabs/ops-cockpit.js` + Panel API `/api/ops/otel`, `/api/ops/workspace-export`, `/api/ops/workspace-import`): surfaces Learning Scorecards, Pending Skill Proposals (1-click A/B Eval & Approve/Dismiss), Goal Blackboard, Active File Leases, Durable Loops, Local-vs-Cloud Savings, OTel export, and Workspace Backup/Restore.
4. Full E2E test `agent-os/scripts/verify-phase7-e2e.ts` (`npm run verify-phase7-e2e`, in `verify-all`), `docs/phase-7/release-evidence.md`, README/docs/website sync → `v1.5.0` multi-OS desktop release.
