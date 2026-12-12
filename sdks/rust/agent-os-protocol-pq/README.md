# `agent-os-protocol-pq` (Optional Rust Post-Quantum Companion)

Optional Open Protocol `v1.2` Hybrid Post-Quantum Cryptography companion crate for [`agent-os-protocol-bridge`](../agent-os-bridge/README.md).

- Pure Rust, zero-unsafe NIST standard implementations: **`fips203`** (`ML-KEM-768`), **`fips204`** (`ML-DSA-65`), and **`fips205`** (`SLH-DSA-SHA2-128s`).
- Keeps the core `agent-os-protocol-bridge` crate minimal and zero-ignore under `cargo audit`.

```bash
cargo test --verbose
```
