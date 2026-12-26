# Base Mainnet December 25 Round & Provisional/Recheck Corroboration (2026-12-25)

**Evidence Classification:** `captured-public-evidence` (`independent-reproduction` — read-only historical Base Mainnet chain verification of Fizzl's December 25 round, separate from the December 24 round, with payer/payee addresses and raw nonces redacted to SHA-256 digests).
**Counts Toward Agent OS Independent Recovery Runs:** `false` (`additionalLiveRecoveryCases: 0`, `countedAsAgentOsResult: false`).

This directory preserves the independent read-only Base Mainnet (`eip155:8453`, `chainId = 8453`) verification of `@Fizzl13`'s December 25 provisional/recheck pair ([x402#4774#issuecomment-8066883076](https://github.com/x402-foundation/x402/issues/4774#issuecomment-8066883076)) and five-purchase round ([x402#4774#issuecomment-8067208559](https://github.com/x402-foundation/x402/issues/4774#issuecomment-8067208559)), independently queried read-only on `2026-12-26T03:46:48.288Z`.

## Preserved Files & LF SHA-256 Checksums

| File | Bytes (LF) | SHA-256 | Role |
| --- | ---: | --- | --- |
| `observations.json` | `20269` | `256818e5ee5d6f7420970991cf2ea33b720e5e1f1be544fe802bb4fd994e26f2` | Immutable redacted read-only Base Mainnet verification: 9 block headers, 5 receipts + direct USDC `transferWithAuthorization` (`0xe3ee160e`) calldata (`validAfter`/`validBefore`/`value`/`nonce`), 5 matching `AuthorizationUsed` + `Transfer` pairs (`34000` micro-USDC = `$0.034`), 5 consumed original authorizations, 4 replacement `authorizationState=false` reads at `75064754` (unverified expiry & same-ID pairing labeled `publisher-reported`), two-node `balanceOf` delta, `75062819..75064754` `eth_getLogs` scan (`0` extra transfers / `0` cancellations), provisional/recheck `2s`/`67s` arithmetic, and distinct denominators |
| `manifest.json` | — | — | Pinned SHA-256 checksum, expected values, strict `claimSeparation` flags, and 7 preserved qualifications |

## Independently Verified Chain Facts vs. Recomputed Arithmetic vs. Publisher-Reported Claims

| Layer | Observation | Verification Status & Limits |
| --- | --- | --- |
| **Chain facts (2 RPCs agreed)** | `chainId = 8453`, USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, all 9 block hashes & timestamps (`75062818`, `75062819`, `75062830`, `75062856`, `75062879`, `75062899`, `75062934`, `75063154`, `75064754`), all 5 receipts (`status=0x1`) + direct `transferWithAuthorization` calldata + matching USDC `AuthorizationUsed`/`Transfer` events totaling `34000` micro-USDC (`$0.034`), two-node `balanceOf` delta (`6421516 -> 6387516 = 34000`), all 5 original `authorizationState` transitions (`false -> true -> true`), and all 4 replacement `authorizationState` reads (`false` at `75064754`) | Independently verified read-only across `mainnet.base.org` (finalized `75326568`) and `base-rpc.publicnode.com` (finalized `75324448`). **Limitation:** Two distinct hostnames do **not** prove independent backend infrastructure. |
| **Chain log scan (1 RPC)** | `eth_getLogs` across `75062819..75064754` (`1936` blocks) for USDC `Transfer` (`5`), `AuthorizationUsed` (`5`), `AuthorizationCanceled` (`0`), `0` additional outgoing transfers | Verified on `base-rpc.publicnode.com` only; `mainnet.base.org` returned JSON-RPC `-32011` (`request limit reached`). Scope is strictly Base Mainnet Circle USDC within `75062819..75064754`. |
| **Recomputed arithmetic** | Purchase 1 (`75062819`, `1798202939`) -> obs 1 (`75062830`, `1798202941`) = **`2s`** (`> 60s` false) -> obs 2 (`75063154`, `1798203006`) = **`67s`** (`> 60s` true, margin rule only, NOT chain finality); original nonce digest matches `#8066883076` | Independently recomputed from verified block timestamps; initial observation preserved and recheck linked. |
| **Publisher-reported (NOT chain-verified)** | Signed `validBefore` of the 4 unused replacement authorizations (and claimed `64s` margin after last replacement `validBefore`), same-identifier pairing of the 4 replacement nonces with purchases 1/3/4/5, `4/4` second signatures returning first answer over plain HTTP, exact wire `X-Payment-Id-Check` / `X-Payment-Id-Recheck` headers, original RPC call wall-clock time, silent test facilitator, `35` total checks, and `0` live `wrong-nonce-refused` | Explicitly labeled `publisher-reported` (`false` in `claimSeparation`). Unused EIP-3009 signatures never appear on chain, and historical block headers cannot verify wire headers or server behavior. |

## Distinct Denominators (Never Collapsed)

- **35** publisher-reported checks
- **5** independently verified Base Mainnet purchases (`34000` micro-USDC = `$0.034`)
- **4** publisher-reported second-signature replayed answers (**4** independently verified `authorizationState=false` replacement reads at `75064754`)
- **1** provisional/recheck observation pair (`2s` -> `67s`, read beside purchase 1)
- **0** live `wrong-nonce-refused` runs (publisher-reported)
- **0** new Agent OS independent live recovery runs

## Offline Reproduction

Zero network calls, zero wallet keys, zero payments required:

```sh
node --import tsx agent-os/scripts/verify-x402-base-dec25-evidence.ts
node --import tsx agent-os/scripts/verify-x402-recovery-v6.ts
(cd sdks/go/agentosbridge-concordium && go test -count=1 -v -run TestX402DeliveryRecoveryV6AndFzdlV2 ./...)
(cd sdks/rust/agent-os-protocol-concordium && cargo test --lib verifies_x402_delivery_recovery_v6_and_fzdl_v2_offline -- --nocapture)
```
