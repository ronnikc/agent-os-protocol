<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 23 — Release Evidence (`v3.3.0`)

[Phase 23 README](README.md) · [Architecture Spec](architecture-spec.md) · [User & Operator Guide](../workload-identity-and-security-audit.md)

---

## Shipped Sprints & Verification Gates

| Sprint | PR / Deliverable | Verification Gate | Result |
| :--- | :--- | :--- | :--- |
| **23.0.0 (`AO-23A`)** | PR #508 (`46b014d`) — `workload-authz-grant.ts`, `wag-token-endpoint.ts`, `McpGovernanceProxy` WAG Bearer enforcement & `WAG_CANNOT_REPLACE_HUMAN_RECEIPT` | `npm run verify-wag-verifier` · `npm run verify-mcp-proxy` · `npm run verify-execution-spine` | **3/3 · 8/8 · 6/6 PASS** (Dual-OS CI green) |
| **23.1.0 (`AO-23B`)** | PR #509 (`783728c`) — `AgentOsWagIssuerService` (`/.well-known/jwks.json` + online key rotation), `WagKeylessMcpClient`, `agent-os doctor --wag` | `npm run verify-wag-issuer` · `npm run verify-wag-verifier` | **3/3 · 3/3 PASS** (Dual-OS CI green) |
| **23.2.0 (`AO-23C`)** | PR #510 (`2fe1187`) — `security-audit-harness.ts` (`agent-os audit code`), Auditor Portal WebCrypto verify, root `THREAT_MODEL.md`, refreshed `security-and-hardening/SKILL.md` | `npm run verify-code-audit-harness` · `npm run verify-attack-catalogue` · `npm run verify-launch` | **4/4 · 4/4 · 58/58 PASS** (Dual-OS CI green) |
| **23.3.0 (`AO-23D`)** | PR #511 (`32ef89a`) — `security-recall-benchmark.ts` (`agent-os eval security-recall`), `invariant-patch-verifier.ts` (`PATCH_WEAKENS_SECURITY_GATE`) | `npm run verify-security-recall` · `npm run verify-eval-ablation` · `npm run verify-loop` | **4/4 (100% recall, 0 FP) · 4/4 · 29/29 PASS** (Dual-OS CI green) |
| **23.4.0 (`AO-23E`)** | PR #512 (`ee5cef5`) — `spec/v1.1/` additive schemas & golden vectors (TS↔Python), `fetchDeliveryProofFromFeed`, Panel `/api/ops/{wag-identities,code-audit/latest,payonce/*}` | `npm run verify-protocol-conformance` · `npm run verify-polyglot-conformance` · `npm run verify-payee-vop-and-delivery` · `npm run verify-ui` | **3/3 · 4/4 · 6/6 · 25/25 PASS** (Dual-OS CI green) |
| **23.5.0 (`AO-23F`)** | Integrated `verify-phase23-e2e`, 97th bundled v1.1.0 skill, 6 specialist agent upgrades, docs & 97-skill website sync | `npm run verify-phase23-e2e` · `npm run verify-launch` · `npm run verify-ui` · `npm run verify-memory` | **5/5 · 58/58 · 25/25 PASS** |
