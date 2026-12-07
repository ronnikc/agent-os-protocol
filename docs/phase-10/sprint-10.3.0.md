<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 10.3.0 — Tamper-Evident Governance Audit Bundles & OTel Receipt Attribution (`AO-10D`)

## Goal
Enable offline-verifiable, secret-free governance audit exports bundling hash-chained lobby events, signed `DecisionReceipt` records, and x402 payment receipt digests, plus OpenTelemetry span attribution for signed approvals.

## Deliverables
1. `packages/protocol-core/src/audit-bundle.ts` (re-exported from `index.ts`): `exportGovernanceAuditBundle()` & `verifyGovernanceAuditBundle()` with hash-chained event integrity, fail-closed secret denylist, top-level `bundleSha256`, and cryptographic receipt re-verification.
2. `agent-os/scripts/audit-cli.ts` + `bin/agent-os.mjs`: `agent-os audit export [--out <file>]` and `agent-os audit verify <file> [--json]`.
3. `packages/lobby-server/src/otel-export.ts`: attach `agent_os.decision_receipt.payload_digest`, `agent_os.terms_digest`, and `agent_os.mandate_ref` attributes to OTel spans when present.
4. `agent-os/scripts/agent-os-panel-server.ts` & `agent-os-panel/tabs/ops-cockpit.js`: add `GET /api/ops/audit-bundle` and 1-click **Export Governance Audit Bundle** button in Ops Cockpit.
5. Verification script `agent-os/scripts/verify-audit-bundle.ts` (`npm run verify-audit-bundle`, wired into `verify-all` and `tsconfig.scripts.json`).
