# Reproducing delivery recovery v3

This test pack covers the proposed [delivery recovery profile](https://github.com/x402-foundation/x402/issues/4774)
and its boundary with [settlement recovery v0.11](https://github.com/a32116150-ctrl/x402/blob/c0f70afcafbe954291078f2173b871ab0c2888a7/specs/extensions/extension-recovery.md#L253-L295).
The public test data describes synthetic purchases. No funds, credentials or access to a deployment are needed.

## Independent offline check

From the checkout root, use Node.js 22.18+ or 24. No package installation is needed for this command.

```sh
git rev-parse HEAD
node --experimental-strip-types agent-os/scripts/x402-recovery-profile.ts
```

The command reads [the shared fixture](./x402-delivery-recovery-4774-vectors.json), runs 22 settlement and recovery cases plus four AgentKoin cases, and checks the planned Hedera lookup examples for consistency.
It prints a JSON line for each local case and fails on the first disagreement.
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

The 202 examples concern stored data during reconciliation. Caller-supplied conflicting terms still follow the separate conflict rules after authorization. Ordinary asynchronous fulfillment has its own polling policy.

For [TAT Risk's partial journal case](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7917960707), retain the payment and original bytes while changing only the durable entitlement. Compare the response with unknown-record behavior. Restore the verified entitlement and repeat the same request. The status sequence must be 404 then 200 with one paid ID, the original bytes, and zero extra charges, provider invocations, automatic refunds or retrieval tokens.

## Evidence and timing

The [AgentKoin contribution](https://github.com/x402-foundation/x402/issues/4774#issuecomment-7868670150) is preserved under `agentkoinEvidence.bundle`. Hash the exact UTF-8 strings, without reserializing the delivery JSON. The evaluator reports rejection because the delivered status is `error` and the required status is `ok`. The external escrow outcome creates no refund authority for delivery recovery. Buyer acknowledgement remains unrecorded.

The supplied bundle alone yields `criteria_timing_unproven`. The additional signed test records model an independent ledger with strictly ordered events. Verify the Ed25519 signature over the exact UTF-8 message with the fixture public key pinned in the runners. Check the domain, purchase identity, criteria hash and delivery digest. The last three values are the first commitment, payment and delivery sequence numbers. Only an earlier commitment qualifies. A first appearance after delivery stays unproven. Altered criteria yield `criteria_hash_mismatch`. These local records establish ordering only in the simulation.

The Hedera examples distinguish `confirmed_absent` from `unknown`. A definitive absence requires an elapsed validity window and authoritative coverage of the full interval for the correct account. An empty mirror query, incomplete coverage or a duplicate transaction response cannot independently authorize another payment.

## Full verification

After the repository's normal dependency installation and TypeScript build, run `npm run verify-x402-delivery-recovery-vectors`. The TypeScript suite includes loopback HTTP tests. Go and Rust independently check the portable data, signed order records and AgentKoin byte and timing controls. They validate the structure of the settlement matrix. The TypeScript adapter executes its transitions.

```sh
(cd sdks/go/agentosbridge-concordium && go test -v delivery_recovery_vectors_test.go)
(cd sdks/rust/agent-os-protocol-concordium && cargo test --lib verifies_shared_x402_pr4774 -- --nocapture)
```

Report the 29 portable cases, 24 TypeScript runtime cases and 29 proposed adapter cases separately. Six Hedera and two AgentKoin partner cases are planned and excluded from all executed totals.
