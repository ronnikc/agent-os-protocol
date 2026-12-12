# `@agent-os-protocol/pq-crypto`

Optional NIST **FIPS-203 (`ML-KEM-768`)**, **FIPS-204 (`ML-DSA-65`)**, and **FIPS-205 (`SLH-DSA-SHA2-128s`)** Hybrid Post-Quantum Cryptography provider for Agent OS Open Protocol `v1.2`.

- Zero native C++ build steps (pure audited `@noble/post-quantum` across Node 22+, browsers, and edge runtimes).
- Always paired in **Hybrid (`Classical AND Post-Quantum`)** mode with `@agent-os-protocol/protocol-core` and `@agent-os-protocol/governance-bridge`.
