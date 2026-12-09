# `agent-os-bridge` — Minimal Rust Governance Bridge for Agent OS Protocol

Lightweight Rust crate implementing Open Protocol v1.0:

- Byte-identical `canonical_json` and `compute_terms_digest` (`agent-os-decision-terms-v1:`)
- `compute_receipt_payload_digest` (`agent-os-decision-receipt-v1:`)
- Zero-server in-process `LocalGovernanceBridge` with spend-cap enforcement, refusal ledger, and SHA-256 offline audit bundle export

## Run Conformance Tests

```bash
cd sdks/rust/agent-os-bridge
cargo test --verbose
```
