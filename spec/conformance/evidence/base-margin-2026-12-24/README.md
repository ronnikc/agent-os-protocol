# Base Mainnet Margin Observations Evidence (24 December 2026)

**Evidence Classification:** `captured-public-evidence` (`independent-reproduction` — read-only public chain verification and conditional policy comparison).
**Counts Toward Independent Recovery Runs:** `false` (`additionalLiveRecoveryCases: 0`, `countedAsAgentOsResult: false`).

This directory preserves Astra's independently captured read-only Base Mainnet (`eip155:8453`) verification of the seven header observations published by Fizzl (`@Fizzl13`) in [x402-foundation/x402#4774#issuecomment-8022568263](https://github.com/x402-foundation/x402/issues/4774#issuecomment-8022568263), pinned against the draft v6 threshold evaluator (`demo-evm-v1`, `sha256:01d98d2ec7d7be33f792e082439d7abf0cd3544f2a4b4701ba4b1e469cdbcbb0`).

## Preserved Files & LF SHA-256 Checksums

| File | Bytes (LF) | SHA-256 | Role |
| --- | ---: | --- | --- |
| `observations.json` | `8054` | `6e6e747b4f65441413a2ed3820a16ef1d61e33358ed1f330700c5f9cf5447ca5` | Verbatim captured Base Mainnet JSON: 8 block observations, 3 `authorizationState` reads, 7 reported header rows, 7 margin comparisons, and 5 qualifications |
| `manifest.json` | — | — | Pinned checksums, expected counts, `demo-evm-v1` policy digest pin, strict `claimSeparation` flags, and remaining gaps |

## Verified Public Chain Observations (8 Blocks, 3 `authorizationState` Reads)

USDC contract on Base Mainnet (`eip155:8453`): `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`.
Published unsigned expiry input: address `0x2e4f4a4fcef47bdf5fe6587c171b251a126abe64`, nonce `0xebd4465b96495175d62c713e5c68764402dd4b864c9c6bc985d41f81ce53b7c2`, supplied `validBefore = 1798091196`.

| Block Height | Timestamp | Reported | Agrees | Block Hash (prefix) | Chain State Observation |
| ---: | ---: | ---: | :---: | --- | --- |
| `74504400` | `1798091255` | `1798091255` | Yes | `0x2b0eb7907869...` | `authorizationState = false` |
| `74504405` | `1798091256` | `1798091256` | Yes | `0x714df602b9f2...` | `authorizationState = false` |
| `74504410` | `1798091257` | `1798091257` | Yes | `0x35040ef76e4e...` | `authorizationState = false` |
| `74504667` | `1798091309` | `1798091309` | Yes | `0x0cb7dcb8c8de...` | Read block (`other_transfer`, 60s) |
| `74504673` | `1798091310` | `1798091310` | Yes | `0x64c6c30a17f8...` | Read block (`other_transfer`, 61s) |
| `74504670` | `1798091309` | `1798091309` | Yes | `0xe831522f6772...` | Read block (`this_payment`, 60s) |
| `74504677` | `1798091311` | `1798091311` | Yes | `0x56ecab95042f...` | Read block (`this_payment`, 62s) |
| `74504370` | `1798091249` | `1798091249` | Yes | `0xcf66112808f6...` | Reference event block: `authorizationUsedCount = 2`, `withMatchingTransferInTransaction = 2` |

## Verified Margin Calculations (7 Rows, Threshold `> 60s` under `demo-evm-v1`)

| # | Reported Branch | Policy Branch / Mode | Block | Anchor | Age (`s`) | Reported Verdict | Computed Verdict | Method |
| ---: | --- | --- | ---: | ---: | ---: | --- | --- | --- |
| 1 | `expired` | `unused_expiry` | `74504400` | `1798091196` | `59` | `pending_finality` | `pending_finality` | Draft v6 threshold evaluator (assumed expiry coverage) |
| 2 | `expired` | `unused_expiry` | `74504405` | `1798091196` | `60` | `pending_finality` | `pending_finality` | Draft v6 threshold evaluator (assumed expiry coverage; strict `>` fails at `60`) |
| 3 | `expired` | `unused_expiry` | `74504410` | `1798091196` | `61` | `free` | `free` (`eligible_under_policy`) | Draft v6 threshold evaluator (assumed expiry coverage) |
| 4 | `other_transfer` | `used_for_other_transfer` | `74504667` | `1798091249` | `60` | `pending_finality` | `pending_finality` | Draft v6 threshold evaluator (assumed match & amount mismatch) |
| 5 | `other_transfer` | `used_for_other_transfer` | `74504673` | `1798091249` | `61` | `free` | `free` (`eligible_under_policy`) | Draft v6 threshold evaluator (assumed match & amount mismatch) |
| 6 | `this_payment` | `this_payment` (`arithmetic_time_only`) | `74504670` | `1798091249` | `60` | `paid_provisional` | `paid_provisional` | Time comparison only (`60 > 60` is `false`; exact transfer selection unverified) |
| 7 | `this_payment` | `this_payment` (`arithmetic_time_only`) | `74504677` | `1798091249` | `62` | `paid` | `paid` | Time comparison only (`62 > 60` is `true`; exact transfer selection unverified) |

## Strict Claim Separation & Preserved Qualifications

| Claim | Status |
| --- | --- |
| All 8 Base Mainnet block timestamps match reported values | **Verified offline against captured RPC reads (`true`)** |
| All 3 historical USDC `authorizationState(address,bytes32)` reads returned `false` | **Verified offline against captured RPC reads (`true`)** |
| All 7 margin subtractions (`59`, `60`, `61`, `60`, `61`, `60`, `62`) and strict `> 60` verdicts match | **Verified offline in TS, Go, and Rust (`true`)** |
| Exact transfer selection among the 2 distinct USDC `AuthorizationUsed` + `Transfer` events in block `74504370`, intended terms, and one-unit change | **Unverified (`false`)** |
| Protocol-level finality from the `> 60s` margin (`free` means policy-eligible only) | **NOT established (`false`)** |
| Durable recheck of a provisionally served response (the two `this_payment` rows are separate point-in-time observations) | **NOT established (`false`)** |
| Buyer request, test transaction, signature, service execution, recovery, proof of receipt, or cancellation | **NOT performed or inferred (`false`; `0` additional live recovery cases)** |
| Vendor profile ID or Foundation approval | **NOT implied (`false`)** |

## Remaining Gaps Noted in `#8022568263`

- The printed header does not yet include the event block timestamp or `validBefore`, so an independent verifier cannot recompute the subtraction from the header alone.
- `cancelled` uses the same arithmetic as `other_transfer`, with no live observed example yet.
- Durable provisional recheck (`paid_provisional` retained + appended `paid_confirmed` / `settlement_vanished` / `unresolved` with block and decision time) is not yet built.
- After `held_until`, the `id` is currently forgotten rather than emitting `expired_unknown`.

## Offline Reproduction

Zero network calls, zero wallet keys, zero payments required:

```sh
node --import tsx agent-os/scripts/verify-x402-base-margin-evidence.ts
node --import tsx agent-os/scripts/verify-x402-recovery-v6.ts
(cd sdks/go/agentosbridge-concordium && go test -v -run TestX402DeliveryRecoveryV6AndFzdlV2 ./...)
(cd sdks/rust/agent-os-protocol-concordium && cargo test --lib verifies_x402_delivery_recovery_v6_and_fzdl_v2_offline -- --nocapture)
```
