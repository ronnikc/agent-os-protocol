<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 28.4.0 (`AO-28E`) — Enterprise Governance Analytics & External Auditor Workspaces

## Objective
Provide CISOs, compliance officers, and external auditors with real-time fleet governance analytics, scheduled compliance evidence drops, and zero-trust read-only auditor portals.

## Deliverables
- Org-wide governance KPI aggregation API & dashboard (approval latency p50/p95, refusal breakdown by code, Hybrid PQ `v1.2` coverage %, FinOps spend attribution by team/agent/model).
- Time-scoped, read-only External Auditor Capability Tokens linked directly into Browser Auditor Portal (`apps/auditor-portal`) with client-side Ed25519 + NIST FIPS-204/205 verification.
- Scheduled EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack exporter.
- Verification gate: `agent-os/scripts/verify-enterprise-analytics.ts` (`npm run verify-enterprise-analytics`).
