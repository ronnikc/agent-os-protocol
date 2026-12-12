# `agentosbridge-pq` (Optional Go Post-Quantum Companion)

Optional Open Protocol `v1.2` Hybrid Post-Quantum Cryptography companion for [`agentosbridge`](../agentosbridge/README.md).

- **NIST FIPS-204 (`ML-DSA-65`)** & **NIST FIPS-205 (`SLH-DSA-SHA2-128s`)** via `github.com/cloudflare/circl`.
- **NIST FIPS-203 (`ML-KEM-768`)** via Go's standard library `crypto/mlkem`.
- Keeps the core `sdks/go/agentosbridge` module strictly zero-dependency.

```bash
go test -v ./...
```
