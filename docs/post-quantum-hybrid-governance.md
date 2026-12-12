# Post-Quantum Hybrid Governance & HNDL Defense (Open Protocol v1.2)

Agent OS Protocol implements **Open Protocol `v1.2` Hybrid Post-Quantum Cryptography (PQC)** across TypeScript, Go, Rust, Python, Enterprise Fleet TLS ingress, and Concordium off-chain governance commitments.

## 1. Security Principle: Always Hybrid (`Classical AND Post-Quantum`)

Classical signatures (`Ed25519`, `ES256`, Concordium Account Threshold Signatures) and `X25519` key agreement remain **mandatory**. NIST Post-Quantum standards run strictly alongside classical cryptography:

- **NIST FIPS-204 (`ML-DSA-65`)**: Operational hybrid co-signing for `DecisionReceipt`, `DelegationChain`, Marketplace Packs, and Stage 2 Identity Handoff JWTs (`ccd-ext-id-handoff+jwt`).
- **NIST FIPS-205 (`SLH-DSA-SHA2-128s`)**: Stateless hash-based multi-decade archival seals for Offline Audit Bundles and Compliance Evidence Packs.
- **NIST FIPS-203 (`ML-KEM-768`)**: Hybrid `x25519-mlkem768-v1` key encapsulation (`X25519 + ML-KEM-768 → HKDF-SHA256 → AES-256-GCM`) for E2EE Sync & Workstation Bridge pairing, paired with TLS 1.3 `X25519MLKEM768` ingress (`deploy/enterprise/tls-pqc-ingress.conf`).

## 2. Fail-Closed Refusal Codes

| Refusal Code | Meaning |
|---|---|
| `PQ_DOWNGRADE_REJECTED` | Policy sets `requirePostQuantum: true` but `pq_cosignature` was stripped/absent |
| `UNTRUSTED_PQ_SIGNER` | PQ public key or its `pqKeySha256` hash is not in `trustedPqPublicKeys` / `trustedPqKeyHashes` |
| `PQ_DIGEST_BINDING_MISMATCH` | `pq_cosignature.classicalPayloadDigest` does not match the verified classical artifact digest |
| `PQ_COSIGNATURE_INVALID` | FIPS-204/205 signature verification failed, domain prefix mismatch, or malformed bytes |
| `PQ_PROVIDER_REQUIRED` / `PQ_VERIFIER_UNAVAILABLE` | Missing FIPS-204/205 verifier or non-FIPS reference provider rejected in production mode |
| `POLICY_CANNOT_DOWNGRADE_PQ` | `PolicySimulator` blocked a candidate policy attempting to turn `requirePostQuantum` off |
| `KEM_DOWNGRADE_REJECTED` | Peer attempted to downgrade `x25519-mlkem768-v1` to classical-only key exchange |
| `ONCHAIN_PII_REJECTED` | Zero-PII HNDL guard blocked raw PII from Concordium memos or CIS-4 public metadata |

## 3. Companion SDK Packages (Zero Bloat on Core Bridges)

| Language | Core Bridge (Unchanged, Minimal) | Optional PQC Companion (FIPS-203 / 204 / 205) |
|---|---|---|
| TypeScript | `@agent-os-protocol/protocol-core`, `@agent-os-protocol/governance-bridge` | `@agent-os-protocol/pq-crypto` (`@noble/post-quantum`) |
| Go | `sdks/go/agentosbridge` (0 deps, Go 1.22+) | `sdks/go/agentosbridge-pq` (`cloudflare/circl` + stdlib `crypto/mlkem`) |
| Rust | `agent-os-protocol-bridge` (`ed25519-dalek 3`, 0 advisories) | `sdks/rust/agent-os-protocol-pq` (`fips203`, `fips204`, `fips205`) |
| Python | `agent-os-bridge` (`dependencies = []`, stdlib only) | `agent-os-bridge[pq]` (`agent_os_bridge.pq`) |

## 4. Honest Concordium L1 vs. Off-Chain Boundary

- **Quantum-Safe Today:** Off-chain `DecisionReceipt`s (`verifyDecisionReceiptConcordiumHybrid`), `DelegationChain`s, Audit Bundles, E2EE Sync / Workstation Bridges (`x25519-mlkem768-v1`), Identity Handoff JWTs (`agent-os-pq-id-handoff-v1:`), and compact 53-byte on-chain SHA-256 memo commitments (`agent-os:pq-receipt:<16>:<16>`).
- **Classical L1 Today:** Concordium Layer-1 transactions, account threshold signatures (`Ed25519`), and on-chain BLS12-381 Anonymity Revoker ZKPs remain classical until Concordium upgrades L1 consensus. Agent OS abstracts on-chain account verification behind `ConcordiumAccountKeyScheme` (`ed25519` | `ml-dsa-65-future`) for seamless future upgradeability.

## 5. Quick CLI Diagnostics

```bash
npx agent-os doctor --pqc
npx agent-os doctor --pqc --json
```

Try the live client-side inspector at `/try/#pqc`.
