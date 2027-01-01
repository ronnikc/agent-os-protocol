# What a payment receipt tells us when a response is lost

**R Digital and Valid8 · Approved comparison · 31 December 2026**

[Original evidence ZIP](./valid8-x402-evidence-v1.zip?raw=true)

**A buyer can receive the result immediately or lose the entire first response and still see the same `BOUND` verdict.** In cases 01 and 03, the inputs to each verification stage were identical. Only the delivery records showed which buyer experience occurred.

## 1. What both teams reproduced

R Digital and Valid8 independently ran the same three synthetic examples through the TypeScript and Python verifiers at [Valid8 revision 556317e8](https://github.com/TyFuGotchu/valid8tion-x402/tree/556317e889f7a1bac6f2492e826aceeb3f33b827). Both teams reported identical full result objects for every applicable stage.

| Example | Pre-settlement check | Post-settlement check with fixture time |
|---|---|---|
| 01 · Immediate delivery | `BOUND` | `BOUND` |
| 02 · Changed recipient | `PAYMENT_NOT_TERMS` | Skipped after rejection |
| 03 · Interrupted delivery | `BOUND` | `BOUND` |

The examples are alternative runs of the same [signed public test fixture](https://github.com/TyFuGotchu/valid8tion-x402/blob/556317e889f7a1bac6f2492e826aceeb3f33b827/test-fixtures/receipt-first/vectors.json).

In case 02, only the proposed authorization's `to` field changed. The receipt digest stayed the same across all three cases. The recipient check still caught the mismatch.

Both teams also matched **137 of 137 published expectations in each language**, covering:

- 117 core cases.
- 16 buyer-list cases.
- 4 policy-fetch cases.

## 2. What R Digital observed locally

R Digital adapted the [V6-01 recovery scenario](https://github.com/ronnikc/x402/blob/af9240a9425309b256c5b954d37ab1bbddec4d1b/typescript/packages/extensions/test/delivery-recovery/vectors.json). Valid8 reviewed the reported observations and limited its independent replay to the verifier inputs.

In case 03, the local HTTP server committed a 48-byte result to SQLite, then closed the connection before sending headers.

At that point, the buyer had received zero bytes and the outcome was unknown.

Two identical retries each returned HTTP 200 and exactly the saved bytes. The simulated settlement and execution counts both stayed at one.

Case 01 returned the result immediately. Case 02 stopped with both counts at zero.

The HTTP exchange and database reads were real local operations. The harness assumed an authenticated buyer and modeled settlement and service execution. No funds moved. The fixtures contained no payer signature or live chain evidence.

## 3. How the records fit together

| Question | Record to consult |
|---|---|
| Is this a retry of the same operation? | A scoped `payment-identifier` and the original request fingerprint |
| Which check does this authorization reference? | The Mode 1 receipt digest carried in the authorization nonce, with the receipt and terms verified |
| Did the intended transfer settle? | Separate settlement evidence for that authorization and transfer |
| Who can recover the result, and what happened on retry? | Buyer entitlement, execution, stored result and delivery records |

This is a proposed way to associate the records. The local harness kept the operation ID outside the signed receipt. It did not test a deployed integration of the two extensions.

## 4. Limits of the tested revision

**Distinct purchases**

Two issuances with identical covered fields produce the same digest. The required fields do not guarantee a unique value per issuance. Reusing one fixture in this comparison did not test two live purchases.

**Signing order**

The nonce commits to receipt contents excluding the issuer signature. Verifying that signature separately leaves the order of signing unproven.

**Payout ownership**

The fixture has `payToProof.outcome = absent`. Recipient equality establishes agreement with the accepted terms. A buyer requiring evidence of seller control needs a separate policy check.

## 5. Reproduction

Use the nested `pre` and non-null `post` objects in the three files under `cases/` in `valid8-x402-evidence-v1.zip`.

Preserve the supplied fixture times. Compare full results against `results/`. The original archive includes the file manifest and pinned source references.

**Evidence ZIP SHA-256**

`d53163346d1807f91af85aa08e0ecc276b1c222e47978ba3898accb5b6ca5283`

**Valid8 verifier revision**

`556317e889f7a1bac6f2492e826aceeb3f33b827`

**Conformance suite commit**

`1955161f0ea86e5605452d4e8fda727560ac2883`

**Reconstructed receipt digest**

`0x77e1f97d8b45eda22d419f6f3906eedd6eb0463e4aae843c4fefd4cb490ca9c3`

**Saved and recovered result SHA-256**

`6cf1075b0825ec3e8750caddfe80c5f04bbe6aa1315378743c080f8a248eb4ff`
