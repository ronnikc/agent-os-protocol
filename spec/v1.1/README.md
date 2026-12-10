<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Open Protocol v1.1 — Additive Interop Extensions

Open Protocol `v1.1` is **100% backward-compatible with `v1.0`**. Every `v1.0` golden vector, canonical JSON rule, and `DecisionReceipt` digest remains byte-identical across TypeScript, Python, Go, and Rust.

`v1.1` standardizes three optional, additive envelopes:

1. **`workload-identity-v1.1.schema.json`:** Verifiable IETF Workload Authorization Grant (`oauth-wag+jwt`, `draft-carleton-workload-authz-grant` + MCP `ext-auth`) attribution block attached to traces, MCP proxy metadata, and audit bundles.
2. **`pq-cosignature-v1.1.schema.json`:** Additive Hybrid Post-Quantum co-signature (`ML-DSA-65` FIPS-204 or `SLH-DSA-SHA2-128s` FIPS-205) bound to `agent-os-pq-cosig-v1:<receipt.payload_digest>`.
3. **`vop-close-match-v1.1.schema.json`:** Canonical EU Regulation 2024/886 Verification of Payee (`CLOSE_MATCH`) `terms_digest` envelope for human `DecisionReceipt` approval prior to `payable_registry_v3.acknowledge_payee` / x402 settlement.

Run conformance offline with `npm run verify-protocol-conformance` and `npm run verify-polyglot-conformance`.
