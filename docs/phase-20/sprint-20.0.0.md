<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 20.0.0 — Open Protocol v1.0 Spec & Independent Conformance Suite (`AO-20A`)

## Goal
Formalize Agent OS Protocol's core wire formats as versioned, implementation-agnostic RFC specifications + JSON Schemas (Draft 2020-12) and ship a standalone conformance test runner (`@agent-os-protocol/conformance`) that any third-party framework, facilitator, or auditor can run independently.

## Deliverables
1. **Normative Open Protocol v1.0 Specs & JSON Schemas (`spec/v1/`):**
   - `spec/v1/canonical-json-and-digests.md`, `decision-receipt-v1.md`, `audit-and-compliance-v1.md`, `verifier-and-marketplace-v1.md`.
   - JSON Schemas (Draft 2020-12) under `spec/v1/schemas/` covering `DecisionReceipt`, `GovernanceAuditBundle`, `ComplianceEvidencePack`, `TaskVerifierContract`, `agent-os-package/v1`, and `FederatedAgentCard`.
   - Canonical golden positive & negative test vectors (`spec/v1/vectors/conformance-vectors-v1.json`).
2. **Standalone Conformance Runner (`packages/conformance/`, `@agent-os-protocol/conformance`):**
   - CLI (`npx @agent-os-protocol/conformance`) + programmatic runner validating wire artifacts and cryptographic signatures against `spec/v1` and emitting a deterministic JSON Conformance Report.
3. **Verification (`agent-os/scripts/verify-protocol-conformance.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Validates all 6 JSON Schemas, executes every positive & negative vector in `conformance-vectors-v1.json`, and confirms `@agent-os-protocol/conformance` passes clean ESM & `npm pack --dry-run`.
