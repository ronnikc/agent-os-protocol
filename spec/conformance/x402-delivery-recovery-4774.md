# Reproducing delivery recovery v6, v5, and v4

> **v6 conformance pack & offline captured public evidence:** See [x402-delivery-recovery-4774-v6.md](./x402-delivery-recovery-4774-v6.md) for the complete 20-case v6 specification (`V6-01`–`V6-20`, generalized `V6-05` reuse profiles, durable rechecks/tombstones/dual, Fizzl declared & Fizzl three-stage retention profiles, per-verdict evidence grading, HTTP/MCP/MPP/A2A transport parity, Concordium pre-finality 402 exception, proposed client-side durable recovery ledger profile, and TypeScript/Go/Rust reproduction commands), [upstream-pr-v6-01-06-draft/README.md](./upstream-pr-v6-01-06-draft/README.md) for the staged unsubmitted tests-only upstream `V6-01`–`V6-06` subset aligned with `#3848`, [evidence/fzdl-v2-2026-12-22/README.md](./evidence/fzdl-v2-2026-12-22/README.md) for historical FZDL v2 verification, [evidence/base-margin-2026-12-24/README.md](./evidence/base-margin-2026-12-24/README.md) for `#8022568263` Base margin verification, [evidence/base-recheck-2026-12-24/README.md](./evidence/base-recheck-2026-12-24/README.md) for `#8036086766` two-node Base recheck verification, and [evidence/base-live-replay-2026-12-24/README.md](./evidence/base-live-replay-2026-12-24/README.md) for `#8055134914` / run `51668237938` two-node Base five-purchase live replay verification. The v4 and v5 corpora documented below remain preserved byte-for-byte.

## Reproducing delivery recovery v5

### Identifier and authorization checks

The [v5 supplement](./x402-delivery-recovery-4774-v5.json) builds on the unchanged v4 corpus. Its 11 cases run in a separate TypeScript model. The existing Go and Rust tests continue to check the portable v4 data, including the two authorization digests v5 consumes. Run from the repository root with Node 22.18+ or 24.

```sh
node --experimental-strip-types agent-os/scripts/verify-x402-recovery-v5.ts
```

Each row starts with an empty merchant journal. Use one authenticated buyer and merchant scope. The original and alternate authorization in the v4 credential pair have the same payer and terms. Only the signed nonce changes. An identifier is a scoped lookup key. Verify the scheme-specific payment identity separately from the request terms and private retrieval rights. Changing how the same authorization is encoded need not change its identity.

| Step | Observable behavior and client action |
| --- | --- |
| `drop`, then `original` | Discard the committed answer, replay the identical payment and ID, compare the answer and receipt. |
| `newAuthorization` | Same terms, different authorization. Stop on Fizzl's `409 payment_identifier_conflict`. Preserve the original binding. |
| `changedTerms` | Entitled caller changes the request digest. Stop on the proposed `409 recovery_binding_mismatch`. |
| `otherId` | Fizzl demo compatibility case. A repeat authorization under another ID gets `402`. No authority to sign again follows from this response. |
| `missingId` or `shortId` | Reject before settlement when the extension requires an ID. |
| `concurrent` | Pause the initial call at the settlement boundary. Only `409 operation_in_flight` with a delay permits the timed same-payment retry. Reject a conflicting authorization while busy, then release the first call. |
| `unknown` | Interrupted dispatch without a confirmed settlement. Keep the reservation and pause on `503 payment_unresolved`. |
| `interrupt` or `expire` | Stop after settlement before execution, or advance the clock to the end of retention. Keep the paid binding. The Agent OS profile pauses with `202 reconciliationRequired` and no retry timer. |
| `restart` | Rebuild an instance from serialized state, preserving separate call counters. |
| `compareSponsorWithAbsent` | Compare status, all response headers and exact body over loopback for the sponsor and a missing purchase. Confirm that the buyer still receives the result. No timing equivalence claim. |

The model counts settlement attempts, successful settlements and provider executions at the operation boundary. Lost transport, unknown settlement and confirmed settlement with unavailable output are separate cases. The in-flight response follows the proposed #3848 profile. A merchant may instead wait for the initial call. See [Fizzl's implementation report](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7966972998) and [the discussion of fingerprint scope](https://github.com/x402-foundation/x402/pull/4763).

## Independent Fizzl Testnet plan

The [one-purchase plan](./x402-fizzl-testnet-plan.json) is separate from the seven v4 rows. Pin the plan and the client commit before the run. Use the facilitator-submitted, sponsored exact flow. Count the initial challenge, interrupted paid response, recovery and confirmation read separately. Only the initial purchase may sign. After loss, wait at least two seconds and reuse the identical request and payment header. Compare the two recovered results byte for byte and verify the receipt against finalized Testnet state. The dropped original is unavailable for direct comparison.

Report discrepancies even on a failed run. Leave unobservable provider-side calls and persistence guarantees unverified. Exclude credentials, payment headers, identifiers, chain references, raw answers and private journals. No CI job invokes the paid route. This demo cannot establish the Mainnet proxy's retention or refund behavior.

## Preserved v4 baseline

This test pack covers the proposed [delivery recovery profile](https://github.com/x402-foundation/x402/issues/4774)
and its boundary with [settlement recovery v0.11](https://github.com/a32116150-ctrl/x402/blob/c0f70afcafbe954291078f2173b871ab0c2888a7/specs/extensions/extension-recovery.md#L253-L295).
All purchases in the default suite are simulated. The Fizzl Trust Index test replays a public historical snapshot. No funds, credentials or access to a deployment are needed.

[Concordium first-party results](./evidence/ccd-4774/README.md) cover four finalized payments and seven local recovery cases on each of Testnet and Mainnet. They are tracked separately from the simulations and the planned independent runs.

## Independent offline check

From the checkout root, use Node.js 22.18+ or 24. No package installation is needed for this command.

```sh
git rev-parse HEAD
node --experimental-strip-types agent-os/scripts/x402-recovery-profile.ts
```

The command reads [the shared fixture](./x402-delivery-recovery-4774-vectors.json), runs **82 local cases** and checks the planned Concordium and Hedera examples for consistency. The cases comprise 22 Base Sepolia USDC scenarios, the same 22 scenarios for each of two CCD payment modes, 12 additional Concordium controls and four AgentKoin cases.
It prints a JSON line per case and a final summary. It fails on the first disagreement. The production verifier and Fizzl checks run in the full suite below.
An independent implementation should consume the same inputs with its own adapter. Publish the commit, adapter version, case ID, observed status sequence, identity count, side effects and any differences. Use synthetic IDs only. A local rerun is separate from independent interoperability results.

## Recovery rules

Capture the operation, payment identifier, merchant, payer, budget, network, asset and request digest before dispatch. Resolve the payment on that network and asset even if the request discusses another chain. The 606 seconds reported on Base Sepolia measures a particular implementation's transition from in flight to unresolved. It sets no timeout.

| Evidence at retry | Expected response in these examples |
| --- | --- |
| Settlement still reconcilable | 409 with a short Retry-After and same-payment retry |
| Stuck or inconclusive settlement | 503 with a reason and no Retry-After. Preserve the payment for any later retry |
| Verified payment, verified entitlement, bound response with matching bytes | 200 with the original result |
| Verified payment and entitlement, missing, corrupt or incorrectly bound stored response | 202 with reconciliationRequired and no Retry-After |
| Verified payment, authenticated caller, missing or inconsistent entitlement | Opaque 404. Repair internally without disclosing the purchase |
| Authorization proved expired unused on the payment network | 402. A new transaction requires a new purchase decision |

[verify402 confirmed](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7932315888) coverage of `409 → 200` and `503`. Agent OS defines the `202 reconciliationRequired` response for the missing-result case. Attribute that row only to this profile.

The 202 examples concern stored data during reconciliation. Caller-supplied conflicting terms still follow the separate conflict rules after authorization. Ordinary asynchronous fulfillment has its own polling policy.

For [TAT Risk's partial journal case](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7917960707), retain the payment and original bytes while changing only the durable entitlement. Compare the response with unknown-record behavior. Restore the verified entitlement and repeat the same request. The status sequence must be 404 then 200 with one paid ID, the original bytes, and zero extra charges, provider invocations, automatic refunds or retrieval tokens.

## Concordium reference implementation

Agent OS Protocol provides an offline reference for recovery on Concordium. The [CCD adapter](../../agent-os/scripts/x402-recovery-profile.ts) and [production verifier checks](../../agent-os/scripts/x402-concordium-recovery.ts) use the same `concordiumRecovery` fixtures. No transaction is broadcast.

Both examples charge 5 CCD (5,000,000 microCCD) on testnet. The request concerns mainnet. Resolve settlement on the recorded testnet network, even if a mainnet lookup returns a result first. The portable identifier is `tx:<network>:<transaction hash>#0` for a native simple transfer. The direct verifier uses the SDK-facing `ccd:testnet` label for the testnet genesis identifier in the fixture.

| Payment mode | Fee payer | Buyer entitled to recover |
| --- | --- | --- |
| Direct CCD | Sender | Authenticated sender with the original budget |
| Sponsored CCD | Separate fee sponsor | Authenticated sender with the original budget |

For each profile, copy the 22 rows from `settlementRecoveryBoundary3848.vectors`. Prefix the ID with `ccd-direct/` or `ccd-sponsored/`. Use the profile's operation, payment identifier, transaction and response. Rebuild the full entitlement and stored binding with those values, preserving any missing or changed fields in the source row. Carry the same expected statuses and side-effect counts. The restart check drops the first reply after saving the result, reloads the serialized state twice and compares the returned bytes and paid ID.

The additional controls require finality, success, the expected transfer details and event zero. A pending transfer followed by a successful finalization yields `503 → 200` on the same payment. A rejected transfer or conflicting evidence cannot open recovery. Only separate affirmative evidence of an unused expired authorization permits a fresh purchase decision. The sponsor alone receives the same opaque `404` as other callers without entitlement.

The full suite exercises the direct payment verifier with an injected local wallet proxy and the sponsored transfer matcher with SDK summaries. The latter consumes already-finalized summaries. The adapter checks finality separately. The simulations measure local behavior only.

### Fizzl evidence

Credit to **[Fizzl (fizzl.eu)](https://fizzl.eu)** and [@Fizzl13](https://github.com/Fizzl13). The recovery checks below are Agent OS tests. They use three distinct sources of evidence.

| Input | What the full suite checks |
| --- | --- |
| [FZTI v4 Trust Index](../v1.2/vectors/fizzl-fzti-v4-2026-12-19.json) | Reuse the [pinned replay](../v1.2/concordium-pq-interoperability.md) of the December 19 Concordium mainnet registration and ML-DSA-65 cosignature. Reject the trust record as a payment or delivery proof. |
| [FZDL v1 synthetic delivery](../v1.2/vectors/fizzl-live-delivery-replay.json) | Check the delivery record, Merkle path, daily memo and exact response bytes. Proof alone leaves settlement unresolved (`503`). With a separate simulated settlement, missing entitlement yields `404`, missing or corrupt stored bytes yield `202`, and an entitled buyer can replay the original bytes twice with one paid ID (`200 → 200`). |
| [#4767 buyer requirements](https://github.com/x402-foundation/x402/pull/4767) | A pre-payment `buyer_proof_verifier_unavailable` response preserves the proof and allows a delayed retry. Keep this separate from a `503 payment_unresolved` after dispatch. |

The historical trust registration and the synthetic delivery are unrelated. [Fizzl's clarification](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7922613957) distinguishes the daily trust root from a delivery anchor. The CCD runs below did not use either as a payment receipt. FZDL v2 remains outside this evidence set.

### Optional first-party chain validation

The [operator procedure](./x402-ccd-operator.md) verifies two externally authorized CCD transfers, then runs the seven recovery cases against isolated local merchant state. Testnet comes first. A separately approved reduced-value Mainnet run requires revalidated Testnet results. These runs remain separate from independent evidence. The normal test command uses SDK doubles for both profiles and never sends a payment.

To reproduce the published comparison after the workspace build, run `node --import tsx agent-os/scripts/verify-x402-ccd-evidence.ts`. The [Testnet](./evidence/ccd-4774/testnet.json) and [Mainnet](./evidence/ccd-4774/mainnet.json) records retain the original adapter and fixture commits. The comparison replays the local delivery cases and checks report integrity. It does not query the chain.

### Independent testnet reproduction

Use the seven `plannedInteroperabilityRuns.concordium.expectedRows` and their `sourceCase` identifiers. Before running, record the exact fixture commit, adapter version, scheme, network and expected outcomes. In a separate run record, publish each observed status sequence, number of paid IDs, replay result, additional charges, provider calls, refunds, tokens and discrepancies. Use synthetic identifiers and omit credentials. Leave `actualResults` empty until independent evidence is available.

## Evidence and timing

The [AgentKoin contribution](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7868670150) is preserved under `agentkoinEvidence.bundle`. Hash the exact UTF-8 strings, without reserializing the delivery JSON. The evaluator reports rejection because the delivered status is `error` and the required status is `ok`. The external escrow outcome creates no refund authority for delivery recovery. Buyer acknowledgement remains unrecorded.

The original v4 bundle alone yields `criteria_timing_unproven`. The additional signed test records model an independent ledger with strictly ordered events. Verify the Ed25519 signature over the exact UTF-8 message with the fixture public key pinned in the runners. Check the domain, purchase identity, criteria hash and delivery digest. The last three values are the first commitment, payment and delivery sequence numbers. Only an earlier commitment qualifies. A first appearance after delivery stays unproven. Altered criteria yield `criteria_hash_mismatch`. These local records establish ordering only in the simulation.

### AgentKoin companion and the remedy after rejection

[AgentKoin's later companion](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7928510583) is a [separate synthetic Anvil record, pinned at 56bcbf1](https://github.com/agentkoin/agentkoin/tree/56bcbf1d0650f0fd042b3fd0e8f6efd55ac93a6c/fixtures/verify-bundle/synthetic-fail). It does not change the timing result for the earlier bundle. Recompute the three SHA-256 digests from the original artifact bytes. Match them to the saved receipt events for job 1 on chain 31337. The criteria commitment in block 13 precedes funding in 16. Submission follows in 18, rejection in 19 and an escrow refund of 5 mock USDC to the buyer in 21. The saved token transfers show both the funding and the refund.

As [VoiceScapee notes](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7931680132), compare criteria order, payment finality, delivery, verdict and remedy separately. In the escrow example the contract returns funds. For a settled direct transfer, rejection alone moves no funds. A voluntary repayment needs its own authorization and evidence. The CCD recovery cases test neither a live evaluator nor an escrow refund.

### Hedera

The Hedera examples distinguish `confirmed_absent` from `unknown`. A definitive absence requires an elapsed validity window and authoritative coverage of the full interval for the correct account. An empty mirror query, incomplete coverage or a duplicate transaction response cannot independently authorize another payment.

## Full verification

After the repository's normal dependency installation and TypeScript build, run `npm run verify-x402-delivery-recovery-vectors`. The TypeScript suite includes loopback HTTP tests. Go and Rust independently check the portable data, signed order records and AgentKoin byte and timing controls. They also recompute the CCD request and response digests, check the payment identifiers and validate the matrix structure. The TypeScript adapter executes its transitions.

```sh
(cd sdks/go/agentosbridge-concordium && go test -v delivery_recovery_vectors_test.go)
(cd sdks/rust/agent-os-protocol-concordium && cargo test --lib verifies_shared_x402_pr4774 -- --nocapture)
```

Report the 29 portable cases, 27 TypeScript cases (24 HTTP/runtime and three Fizzl checks) and 85 proposed adapter cases separately. The 82 standalone cases are a subset of the adapter cases. Seven Concordium, six Hedera and two AgentKoin independent cases are planned and excluded from executed totals.
