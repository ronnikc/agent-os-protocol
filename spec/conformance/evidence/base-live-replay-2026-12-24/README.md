# Base Mainnet Five-Purchase Live Replay Corroboration (24–25 December 2026)

**Evidence Classification:** `captured-public-evidence` (`independent-reproduction` — read-only Base Mainnet chain verification of Fizzl's published five-purchase live replay run, with payer/payee addresses and raw authorization nonces redacted to SHA-256 digests).
**Counts Toward Agent OS Independent Recovery Runs:** `false` (`additionalLiveRecoveryCases: 0`, `countedAsAgentOsResult: false`).

This directory preserves the independent read-only Base Mainnet (`eip155:8453`, `chainId = 8453`) verification of Fizzl's (`@Fizzl13`) five-purchase live replay published in [x402-foundation/x402#4774#issuecomment-8055134914](https://github.com/x402-foundation/x402/issues/4774#issuecomment-8055134914) and [Fizzl13/x402-doctor run 51668237938](https://github.com/Fizzl13/x402-doctor/actions/runs/51668237938) (commit `c590e67fb75ee372f65ea285acfe5818bec01bb6`, `2026-12-24T21:15:03Z`–`2026-12-24T21:22:30Z`), independently verified on `2026-12-25T04:15:47.743Z`.

## Preserved Files & LF SHA-256 Checksums

| File | Bytes (LF) | SHA-256 | Role |
| --- | ---: | --- | --- |
| `observations.json` | `14403` | `ff306ea134ab5aaf0342464f79cfa697fc64691cb363880e64a23598e69961b1` | Preserved immutable redacted read-only chain verification: 5 receipts, matching USDC `AuthorizationUsed` + `Transfer` logs (`34000` micro-USDC = `0.034 USDC`), 5 consumed original authorizations, 4 unused replacement authorizations past `validBefore`, `74782857`–`74784858` outgoing-transfer scan (`0` extra transfers), two-node `balanceOf` delta, separate Fizzl-reported application summary, and 6 qualifications |
| `corrections.json` | `2847` | `dfe5875842f77e941fd952653948762622fe7087a31c6ffabb585a086329c1f5` | Explicit superseding metadata preserving `observations.json` byte-for-byte while correcting two attribution details: (1) unpaid `retention_expired` checks over HTTP and MCP were qualitatively reported in `#8055134914` only (`measuredObservationCount: null`, `observedAtUtc: null`) and do NOT appear in paid replay run `51668237938`; (2) exact log-derived per-verdict first observation times (`21:16:00Z`, `21:16:01Z`, `21:16:08Z`, completion `21:22:27Z`) are separated from workflow creation/start (`21:15:03Z` / `21:15:12Z`) |
| `manifest.json` | — | — | Pinned checksums (`observations.json` + `corrections.json`), expected values, strict `claimSeparation` flags, and preserved qualifications |

## Independently Verified Base Mainnet Chain Facts

- **Receipts, `authorizationState`, and `balanceOf` verified across two independent RPC nodes (100% agreement):** `https://mainnet.base.org` (finalized `74890759`) and `https://base-rpc.publicnode.com` (finalized `74902047`).
- **Exhaustive outgoing USDC `Transfer` & `AuthorizationUsed` window scan (`74782857`–`74784858`):** `https://base-rpc.publicnode.com` — **5 outgoing transfers, 5 `AuthorizationUsed` logs, `0` additional outgoing transfers, exact `34000` micro-USDC (`0.034 USDC`) total**, matching the two-node `USDC.balanceOf` delta (`6456516` at block `74782856` → `6422516` at block `74784858`).
- **Redaction:** Payer address, payee addresses, and all 9 EIP-3009 authorization nonces are stored strictly as SHA-256 digests (`sha256:` over lowercase `0x`-prefixed hex); only the official USDC contract (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) and the 5 public transaction hashes from `#8055134914` appear in plaintext.

| Purchase | Service | Block | Timestamp | Transaction Hash (prefix) | Micro-USDC | Original Auth (`prior -> tx -> end`) | Replacement Auth at `74784858` (`1798147347`) |
| --- | --- | ---: | ---: | --- | ---: | :---: | --- |
| 1 | `x402 Doctor` | `74782920` | `1798146959` | `0x009a1464bc11...` | `1000` (`0.001`) | `false -> true -> true` | `false` (`+87s` past `validBefore`) |
| 2 | `x402 Doctor` (hangup) | `74782955` | `1798146966` | `0x6153ebe29076...` | `1000` (`0.001`) | `false -> true -> true` | N/A |
| 3 | `Presign Guard` | `74782980` | `1798146971` | `0x9bbb840a0576...` | `10000` (`0.010`) | `false -> true -> true` | `false` (`+76s` past `validBefore`) |
| 4 | `Ichimoku Signal` | `74783002` | `1798146976` | `0xbcc631690d0a...` | `10000` (`0.010`) | `false -> true -> true` | `false` (`+71s` past `validBefore`) |
| 5 | `Fizzl Pay` | `74783039` | `1798146983` | `0x2f32c3f63beb...` | `12000` (`0.012`) | `false -> true -> true` | `false` (`+64s` past `validBefore`) |

## Strict Separation: Independently Verified Chain Facts vs. Fizzl-Reported Application Behavior

| Claim | Status |
| --- | --- |
| 5 Base Mainnet receipts (`status=0x1`), single USDC `AuthorizationUsed` + matching `Transfer` logs, total `0.034 USDC` | **Independently verified read-only on 2 RPC nodes (`true`)** |
| 5 consumed original authorizations (`false -> true -> true`) & 4 unused replacement authorizations past `validBefore` at `74784858` | **Independently verified read-only on 2 RPC nodes (`true`)** |
| Zero additional outgoing USDC transfers during blocks `74782857`–`74784858` + matching `34000` micro-USDC `balanceOf` delta | **Independently verified read-only (`true`)** |
| HTTP `409 payment_already_used` (5×, first logged `21:16:01Z`), `409 request_mismatch` (4×, first logged `21:16:01Z`), concurrent/replay `200` (4×, first logged `21:16:00Z`), hangup recovery (1×, logged `21:16:08Z`) | **Fizzl-reported application behavior in run `51668237938`; NOT directly intercepted on the wire by Agent OS (`false`)** |
| Unpaid `retention_expired` checks over HTTP and MCP | **Qualitatively reported in `#8055134914` only (`reported_transport_coverage_uncounted`, `measuredObservationCount: null`, `observedAtUtc: null`); NOT present in published paid replay run `51668237938` (`unpaidRetentionExpiredProbesPresentInRun51668237938: false`, see `corrections.json`)** |
| Additional Agent OS live recovery runs | **`0` (`countsTowardIndependentRecoveryRuns: false`)** |
| `payment_in_use`, `used_on_chain`, `settlement_unclear`, provisional recheck, `settlement_vanished`, MPP refusals | **Remain `test_only` (`liveCount: 0`)** |

## Offline Reproduction

Zero network calls, zero wallet keys, zero payments required:

```sh
node --import tsx agent-os/scripts/verify-x402-base-live-replay-evidence.ts
node --import tsx agent-os/scripts/verify-x402-recovery-v6.ts
(cd sdks/go/agentosbridge-concordium && go test -v -run TestX402DeliveryRecoveryV6AndFzdlV2 ./...)
(cd sdks/rust/agent-os-protocol-concordium && cargo test --lib verifies_x402_delivery_recovery_v6_and_fzdl_v2_offline -- --nocapture)
```
