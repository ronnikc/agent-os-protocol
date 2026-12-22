<!-- SPDX-License-Identifier: Apache-2.0 -->

# Concordium delivery recovery for x402 #4774

On 22 December 2026, Agent OS Protocol verified **four finalized native CCD payments** across Concordium Testnet and Mainnet. We used one direct transfer and one sponsored transfer per network. We then exercised seven recovery cases per network against isolated local merchant state. **All 14 observations matched the seven predeclared outcomes.**

[Sanitized Testnet report](./testnet.json) · [Sanitized Mainnet report](./mainnet.json) · [Profile](../../x402-delivery-recovery-4774.md) · [Operator procedure](../../x402-ccd-operator.md)

## What the payments establish

| Network | Each transfer | Direct fee paid by buyer | Sponsored fee paid by sponsor | Merchant received | Total network fees |
| --- | ---: | ---: | ---: | ---: | ---: |
| Testnet (test CCD) | 5 | 6.930803 | 8.784551 | 10 | 15.715354 |
| Mainnet (CCD) | 1 | 6.942084 | 8.799595 | 2 | 15.741679 |

The buyer sent both payments. The sponsor paid only the second fee. Each fee was below the 10 CCD limit. On Mainnet the buyer spent 8.942084 CCD and the sponsor spent 8.799595 CCD. We checked the finalized network, sender, recipient, amount, payment mode, sponsor, fees, transfer event and transaction interval against private records. Each network had two original buyer transactions. All three balances and the buyer's next nonce were unchanged across recovery.

## What the merchant returned

Each case starts from a copy of the relevant original purchase. Paid IDs count distinct confirmed payments in that branch. The last two columns apply to both networks.

| Case | Purchase | Testnet HTTP | Mainnet HTTP | Paid IDs | Original bytes returned |
| --- | --- | --- | --- | ---: | --- |
| First delivery discarded | Direct | 409 → 200 | 409 → 200 | 1 | Yes |
| First delivery discarded | Sponsored | 409 → 200 | 409 → 200 | 1 | Yes |
| Finality withheld locally | Sponsored | 503 | 503 | 0 | No |
| Wrong network in local lookup | Direct | 503 → 503 | 503 → 503 | 0 | No |
| Stored result removed | Sponsored | 503 → 202 | 503 → 202 | 1 | No |
| Fee sponsor requests buyer's result | Sponsored | 404 | 404 | 1 | No |
| Buyer's entitlement removed and restored | Direct | 404 → 200 | 404 → 200 | 1 | Yes |

The sponsor received an opaque `404` even though the purchase was confirmed. Restoring the buyer's verified entitlement recovered the original bytes with the same paid ID. Each lookup was repeated. No recovery branch produced another charge, provider call, refund or retrieval token.

The chain payments were real. The HTTP faults, caller identities, unavailable artifact and entitlement changes were controlled on loopback. The counters describe those replies only. This run did not exercise a live provider, escrow, wallet UI or third-party implementation. The `202 reconciliationRequired` outcome belongs to the Agent OS profile. [verify402 confirmed coverage](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7932315888) of `409 → 200` and `503` only.

## Evidence and reproduction

- The operator used [adapter v1 at d6fddc2](https://github.com/ronnikc/agent-os-protocol/commit/d6fddc2ebd65b60bd242dd3752343a28d8101f9b) and the [v4 fixture at a9a258f](https://github.com/ronnikc/agent-os-protocol/blob/a9a258f1c92a550963843c040ba34adf6fe7ff6b/spec/conformance/x402-delivery-recovery-4774-vectors.json). Both reports retain those original pins, network genesis identifiers and expected rows.
- These are first-party records (`independent: false`). The independent Concordium Testnet table remains empty. A second implementation should record its own adapter, inputs and discrepancies against the same seven rows.
- The public JSON uses synthetic operation and payment identifiers. Account addresses, transaction hashes, signed data, private journals and authorizations are excluded. The reports permit an offline comparison. Verifying the original chain transactions requires the private receipt references.

From the repository root, after `npm ci` and `npx tsc -b`, run the following on the revision containing these reports.

```sh
node --import tsx agent-os/scripts/verify-x402-ccd-evidence.ts
```

The [offline check](../../../../agent-os/scripts/verify-x402-ccd-evidence.ts) pins the reports by SHA-256 after normalizing line endings, reconstructs the two plans and runs the loopback cases with synthetic transaction references. It compares every report field, including the original and replayed digests, entitlement transitions and side effects. It needs no wallet or chain connection. The broader `npm run verify-x402-delivery-recovery-vectors` suite includes this check.

## Operator exception

The first Mainnet sponsorship attempt stopped during sponsor unlock after the buyer had signed. The operator reported no sponsor signature or broadcast from that attempt, preserved the initial journal and continued in a second journal containing the verified direct entry. A later interrupted prompt required stale lock cleanup. The operator verified no active process or additional payment before continuing. The buyer signed the sponsored order again.

This departed from the single-journal procedure. The chain review confirmed a single finalized sponsored payment. Chain data alone cannot establish how many local signatures or submission attempts occurred. This run does not establish automatic crash recovery for the signer. The [sponsored signing hold](../../x402-ccd-operator.md#sponsored-signing-hold) was added after the run for future operators. Never use a replacement journal as a retry mechanism.
