# FZDL v2 Historical Delivery-Anchor Evidence (22–23 December 2026)

**Evidence Classification:** `captured-public-evidence` (`independent-verification-of-first-party-published-record`).
**Counts Toward Independent Recovery Runs:** `false`.

This directory holds an offline historical snapshot of public endpoints and chain reads captured independently on 23 December 2026 for Fizzl's (`fizzl.eu`, `@Fizzl13`) FZDL v2 Concordium Mainnet delivery anchor, referenced in [x402-foundation/x402#4774#issuecomment-7985773131](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7985773131).

## Preserved Files & LF SHA-256 Checksums

| File | Bytes (LF) | SHA-256 | Role |
| --- | ---: | --- | --- |
| `record.json` | `1371` | `509b7cefb5dbfa9c581305a5e08062dcbded8e2d766bdd0db6222ffe3fb50194` | Published delivery record (`2026-12-22`), single-leaf Merkle proof (`count=1`, `path=[]`) |
| `pq.json` | `8259` | `2555a68265f360180d429254368ec9517c3fa45f32a4d93290e5b06b45c57929` | ML-DSA-65 (NIST FIPS-204) cosignature envelope and on-chain `pq` commitment metadata |
| `concordium-read.json` | `3110` | `70bae969b45dd37b401940f9534dfb6b68b314ffb07911d7c2f61621ef703c97` | Finalized Concordium Mainnet `registerData` read for FZDL v2 tx `87fb9661...` and Dec 19 FZTI v4 tx `dac3f047...` |
| `base-read.json` | `412` | `82b8256e1cce7eeb5e94473a375c8f24a02a1367fdf25a6f7262f6afb8665dad` | Supplemental finalized Base Mainnet transaction receipt corroboration (`0x355c76fc...`, block `73649046`) |
| `manifest.json` | — | — | Pinned anchors, Dec 19 FZTI v4 continuity pin, file checksums, and explicit `claimSeparation` flags |

## Strict Claim Separation

| Claim | Status |
| --- | --- |
| Published delivery record structure, wire field order, and single-leaf Merkle root (`d09ab213...`) | **Verified offline** |
| Finalized Concordium Mainnet CBOR `registerData` anchor (`87fb9661...`, height `55950243`) and `pq = SHA-256(root \|\| sig)` (`c71edb96...`) | **Verified offline** |
| NIST FIPS-204 ML-DSA-65 signature over `agent-os-pq-attestation-v1:<root>` (TS, Go `circl`, Rust `fips204`) | **Verified offline** |
| Key (`4ea8590d...`) and Concordium sender (`3t4YnWTT...`) continuity with Dec 19 FZTI v4 (`spec/v1.2/vectors/fizzl-fzti-v4-2026-12-19.json`) | **Verified offline** |
| Supplemental Base Mainnet tx existence/finality (`0x355c76fc...`) | **Corroborated only** |
| Payment settlement for a buyer purchase, buyer receipt / body fidelity, buyer entitlement, handler execution count, or delivery recovery / refund | **NOT established (`false`)** |
| Link to the separate Agent OS × Fizzl Concordium Testnet run (`spec/conformance/evidence/fizzl-4774/testnet.json`) | **NOT linked (`false`)** |

## Offline Reproduction

```sh
node --import tsx agent-os/scripts/verify-x402-fzdl-v2-evidence.ts
(cd sdks/go/agentosbridge-concordium && go test -v -run TestX402DeliveryRecoveryV6AndFzdlV2 ./...)
(cd sdks/go/agentosbridge-pq && go test -v -run TestFZDLv2HistoricalMLDSA65Verification ./...)
(cd sdks/rust/agent-os-protocol-concordium && cargo test --lib verifies_x402_delivery_recovery_v6_and_fzdl_v2_offline)
(cd sdks/rust/agent-os-protocol-pq && cargo test --lib verifies_fzdl_v2_historical_ml_dsa_65_cosignature)
```
