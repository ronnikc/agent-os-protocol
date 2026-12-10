<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 23.4.0 — Open Protocol v1.1 Additive Conformance & Live Commerce UX (`AO-23E`)

[Phase 23 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Lock Phases 22–23’s wire extensions (**WAG identity binding**, **Hybrid Post-Quantum `ML-DSA-65` co-signatures**, and **EU VoP `CLOSE_MATCH` `DecisionReceipt` terms**) into a backward-compatible **Open Protocol v1.1** conformance suite across all four SDK languages, elevate PayOnce non-custodial signing into the Desktop Panel / local Concordium Vault UX, and surface live WAG + Code Audit cards in the Control Plane.

## Deliverables

1. **Open Protocol v1.1 Additive Spec & Polyglot Conformance (`spec/v1.1/`, `packages/conformance/`, `sdks/{python,go,rust}/`):**
   - Additive JSON Schemas and golden vectors for `workload_identity`, `pq_cosignature`, and `vop_close_match` envelopes — strictly optional and 100% backward-compatible with every Open Protocol `v1.0` vector.
   - Verified byte-identical across `@agent-os-protocol/conformance` (TS), `agent_os_bridge` (Python), `agentosbridge` (Go), and `agent-os-bridge` (Rust).
2. **Non-Custodial PayOnce Panel / Local Vault Signing UX (`agent-os/scripts/panel-routes/`, `agent-os-panel/tabs/`):**
   - Wires `probePayOnceVop()`, `buildPayOnceAcknowledgePayeeUpdate()`, `buildPayOncePayCcdUpdate()`, and `preparePayOnceSponsoredUpdate()` into the Desktop Panel Commerce view & local Concordium Vault so operators can run live PayOnce VoP (`<10115,0>` Mainnet / `<13172,0>` Testnet), sign `CLOSE_MATCH` human `DecisionReceipt`s, and non-custodially sign `acknowledge_payee` & `pay_ccd` end-to-end (still authoring zero custom smart contracts).
3. **Live Delivery-Hash Ready Hook (`packages/concordium-commerce/src/delivery-proof-verifier.ts`):**
   - Adds a clean pluggable HTTP fetcher interface for facilitator `/transactions.json` delivery-hash + `GET /delivery/:tx` Merkle proofs — clearly marked schema-ready and only wired to a live facilitator preset once upstream confirms production schema.
4. **Panel Control Plane Live Cards (`ops-routes.ts`, `control-plane-live.js`):**
   - Loopback-only `GET /api/ops/wag-identities` (trusted issuers, active workload sessions, replay blocks, instant revoke) and `GET /api/ops/code-audit/latest` (latest `agent-os-code-audit/v1` chains, confirmed/unclear counts, invariant recommendations).
5. **Verification Gates:**
   - `npm run verify-protocol-conformance` (v1.0 + v1.1 vectors), `npm run verify-polyglot-conformance` (TS/Python/Go/Rust), `npm run verify-payee-vop-and-delivery`, and `npm run verify-ui`.
