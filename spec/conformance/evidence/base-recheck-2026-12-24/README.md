# Base Mainnet Provisional-to-Confirmed Recheck Evidence (24–25 December 2026)

**Evidence Classification:** `captured-public-evidence` (`independent-reproduction` — read-only public chain verification across two independent Base Mainnet RPC nodes and conditional policy comparison).
**Counts Toward Independent Recovery Runs:** `false` (`additionalLiveRecoveryCases: 0`, `countedAsAgentOsResult: false`).

This directory preserves the independent read-only Base Mainnet (`eip155:8453`, `chainId = 8453`) verification of Fizzl's (`@Fizzl13`) provisional-to-confirmed header pair published in [x402-foundation/x402#4774#issuecomment-8036086766](https://github.com/x402-foundation/x402/issues/4774#issuecomment-8036086766), independently corroborated across `https://mainnet.base.org` and `https://base-rpc.publicnode.com` on `2026-12-25T01:47:15.912Z`, pinned against `demo-evm-v1` (`sha256:01d98d2ec7d7be33f792e082439d7abf0cd3544f2a4b4701ba4b1e469cdbcbb0`).

## Preserved Files & LF SHA-256 Checksums

| File | Bytes (LF) | SHA-256 | Role |
| --- | ---: | --- | --- |
| `observations.json` | `6482` | `4cae8aa851f6242318b506f344843270f3be2d4cdc3abb1c39116f06c3253708` | Captured two-node Base Mainnet read: 3 block observations, tx receipt `0x53f0b897...03`, single USDC `AuthorizationUsed` + matching `Transfer` log, `authorizationState` transition, headers, `1s`/`68s` + `decide-by` math, and 5 qualifications |
| `manifest.json` | — | — | Pinned checksums, expected values, `demo-evm-v1` policy digest pin, strict `claimSeparation` flags, and preserved qualifications |

## Verified Public Chain Observations (Two Independent Base Mainnet RPC Nodes)

- **RPC nodes verified (100% agreement):** `https://mainnet.base.org` (finalized height `74859945`) and `https://base-rpc.publicnode.com` (finalized height `74858086`).
- **USDC contract (`eip155:8453`):** `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`.
- **Transaction receipt:** `0x53f0b897a145b9aeb534c7d9d1a157652cb77fdfffc6026784a71e6a0a7baa03` (`status = 0x1`, `blockNumber = 74634052`, `transactionIndex = 5`, `totalLogCount = 2`, `usdcLogCount = 2`: `1` `AuthorizationUsed` at logIndex `10` + `1` matching `Transfer` from the same authorizer at logIndex `11` for `20000` micro-USDC = `0.02 USDC`). No unrelated third-party buyer/payee addresses or raw nonce values are published.

| Role | Block Height | Timestamp | Reported | Agrees | Block Hash (prefix) | `authorizationState` |
| --- | ---: | ---: | ---: | :---: | --- | --- |
| Event block | `74634052` | `1798117186` | `1798117186` | Yes | `0x872c1b2f08d0...` | `false` at `74634051` → `true` at `74634052` |
| Initial provisional read | `74634061` | `1798117187` | `1798117187` | Yes | `0x53508f30dcca...` | `true` |
| Confirmed recheck read | `74634392` | `1798117254` | `1798117254` | Yes | `0xfe5307fc91db...` | `true` |

## Verified Margin & Decision-Deadline Calculations

| Stage | Header | Block | Anchor (`event-block-time`) | Elapsed (`s`) | Rule (`margin-rule=more_than`, `60s`) | Verdict | Decision Deadline (`decide-by`) |
| --- | --- | ---: | ---: | ---: | :---: | --- | --- |
| Initial read | `X-Payment-Id-Check` + `X-Payment-Id-Recheck` | `74634061` | `1798117186` | `1` | `1 > 60` (`false`) | `paid_provisional` + `pending` | `1798117186 + 60 + 3600 = 1798120846` |
| Recheck (+70s wall) | `X-Payment-Id-Recheck` | `74634392` | `1798117186` | `68` | `68 > 60` (`true`) | `paid_confirmed` (`1798117254 <= 1798120846`) | `1798120846` (within deadline) |

## Strict Claim Separation & Preserved Qualifications

| Claim | Status |
| --- | --- |
| All 3 Base Mainnet block timestamps, block hashes, and `74634052 <= 74634061 <= 74634392` order | **Verified read-only on 2 independent RPC nodes (`true`)** |
| Transaction receipt `0x53f0b897...03` (`status=0x1`), single USDC `AuthorizationUsed` + matching `Transfer` (`20000` micro-USDC) | **Verified read-only on 2 independent RPC nodes (`true`)** |
| Historical USDC `authorizationState` transition (`false` at `74634051` → `true` at `74634052`/`74634061`/`74634392`) | **Verified read-only on 2 independent RPC nodes (`true`)** |
| Elapsed times (`1s` → `paid_provisional`, `68s` → `paid_confirmed`), strict `> 60s` margin, and `decide-by = 1798120846` | **Verified offline in TS, Go, and Rust (`true`)** |
| Fizzl-controlled buyer request, signature, service execution, buyer receipt, or live recovery | **NOT established (`false`; `0` additional live recovery cases)** |
| `settlement_vanished` live observation or protocol-level finality | **NOT established (`false`; `settlement_vanished` stays `test_only`, `liveCount = 0`)** |
| Vendor profile ID or Foundation approval | **NOT implied (`false`)** |

## Offline Reproduction

Zero network calls, zero wallet keys, zero payments required:

```sh
node --import tsx agent-os/scripts/verify-x402-base-recheck-evidence.ts
node --import tsx agent-os/scripts/verify-x402-recovery-v6.ts
(cd sdks/go/agentosbridge-concordium && go test -v -run TestX402DeliveryRecoveryV6AndFzdlV2 ./...)
(cd sdks/rust/agent-os-protocol-concordium && cargo test --lib verifies_x402_delivery_recovery_v6_and_fzdl_v2_offline -- --nocapture)
```
