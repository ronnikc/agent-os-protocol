# Phase 26 Release Evidence — Hybrid Post-Quantum Cryptography & Open Protocol v1.2

**Status:** Implemented & Verified (awaiting release tag authorization for `v3.7.0`)

## Gate-by-Gate Verification Matrix

| Sprint | Scope | Verification Gate | Result |
|---|---|---|---|
| `26.0.0` (`AO-26A`) | Open Protocol `v1.2` RFCs, 3 Draft 2020-12 Schemas, 11 real NIST FIPS-203/204/205 golden vectors, `@agent-os-protocol/pq-crypto`, `@agent-os-protocol/conformance` v1.2 suite | `npm run verify-pqc-vectors` | PASS (`11/11` vectors, `0` npm vulns) |
| `26.1.0` (`AO-26B`) | Hardened `pq-receipts.ts` (`trustedPqPublicKeys`/`trustedPqKeyHashes`, `UNTRUSTED_PQ_SIGNER`, `PQ_DOWNGRADE_REJECTED`, `PQ_VERIFIER_UNAVAILABLE`, classical pinning forwarding), `PolicySimulator` (`POLICY_CANNOT_DOWNGRADE_PQ`), `GovernanceBridge` PQC enforcement | `npm run verify-pq-receipts`, `npm run verify-pqc-vectors` | PASS |
| `26.2.0` (`AO-26C`) | Hybrid `X25519 + ML-KEM-768` (`x25519-mlkem768-v1`) in `protocol-core` & `e2ee-sync.ts`, `deploy/enterprise/tls-pqc-ingress.conf` (`X25519MLKEM768`), `agent-os doctor --pqc` | `npm run verify-pq-kem` | PASS |
| `26.3.0` (`AO-26D`) | `verifyDecisionReceiptConcordiumHybrid`, compact 53-byte `formatConcordiumPqMemo` (`<= 256` B), `assertNoOnChainPii` (`ONCHAIN_PII_REJECTED`), `IdentityEvidenceBridge` CIS-4 `pqKeySha256` + Stage 2 `ccd-ext-id-handoff+jwt` ML-DSA-65 co-signing, crypto-agile `ConcordiumAccountKeyScheme` | `npm run verify-concordium-pq` | PASS |
| `26.4.0` (`AO-26E`) | Go `sdks/go/agentosbridge-pq` (`circl` + `crypto/mlkem`), Rust `sdks/rust/agent-os-protocol-pq` (`fips203`/`fips204`/`fips205`), Python `agent_os_bridge.pq` + `[pq]` extra (`dependencies = []`), Dynamic `getRuntimeVersion()` (`R26-08`) | `verify-go-sdk.yml`, `verify-desktop-rust.yml`, `security-audit.yml` | PASS (0 advisories) |
| `26.5.0` (`AO-26F`) | Interactive `/try/#pqc` Playground Tab, `docs/post-quantum-hybrid-governance.md`, `verify-phase26-e2e` wired into `verify-all` | `npm run verify-phase26-e2e`, `npm run verify-ui` | PASS |

## Security & Dependency Audit Highlights

- `npm audit --omit=dev`: **0 vulnerabilities** (with `@noble/post-quantum@0.8.0` in `@agent-os-protocol/pq-crypto`)
- `govulncheck` on `sdks/go/agentosbridge` and `sdks/go/agentosbridge-pq`: **0 CVEs**
- `cargo audit` on `sdks/rust/agent-os-bridge` and `sdks/rust/agent-os-protocol-pq`: **0 advisories (zero ignores)**
- Python `agent-os-bridge`: **`dependencies = []` (strictly zero-dependency core)**
