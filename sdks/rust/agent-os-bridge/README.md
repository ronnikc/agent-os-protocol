# `agent-os-protocol-bridge` — Minimal Rust Governance Bridge for Agent OS Protocol

Lightweight Rust crate (`agent-os-protocol-bridge`) implementing **Agent OS Open Protocol v1.0 & v1.1**:

- Byte-identical `canonical_json` and `compute_terms_digest` (`agent-os-decision-terms-v1:`)
- `compute_receipt_payload_digest` (`agent-os-decision-receipt-v1:`) and offline cryptographic `verify_decision_receipt_ed25519` (`ed25519-dalek`)
- Open Protocol v1.1 `verify_workload_identity` (`oauth-wag+jwt`) and fail-closed `verify_pq_cosignature_envelope` (`PQ_DIGEST_BINDING_MISMATCH` / `PQ_VERIFIER_UNAVAILABLE`)
- Hierarchical `verify_delegation_chain` enforcing strict subset attenuation (`DELEGATION_ATTENUATION_VIOLATION`), depth caps (`DELEGATION_DEPTH_EXCEEDED`), and cascading revocation (`DELEGATION_CHAIN_REVOKED`)
- Zero-server in-process `LocalGovernanceBridge` failing closed on missing, tampered, or unsigned `DecisionReceipt`s, plus spend-cap enforcement, refusal ledger, and SHA-256 offline audit bundle export

## Run Conformance Tests & Packaging Verification

```bash
cd sdks/rust/agent-os-bridge
cargo test --verbose
cargo package --allow-dirty --list
```
