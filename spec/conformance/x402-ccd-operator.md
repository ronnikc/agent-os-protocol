<!-- SPDX-License-Identifier: Apache-2.0 -->

# Concordium recovery run for x402 #4774

This opt-in operator procedure uses two real native CCD payments on each approved network. The runner **cannot sign, send, sponsor or refund**. A local wallet and a separate operator-controlled x402 facilitator handle authorization and submission. Keep all signing material in those systems. CI uses synthetic SDK inputs and loopback HTTP only.

For the completed first-party run, see the [two sanitized reports, combined results and operator exception](./evidence/ccd-4774/README.md). Their offline check needs no funds. Use this procedure only for a separately approved **new** run. Existing private records stay with their original checkout.

## What this measures

The runner checks finalized chain data on the pinned Concordium network. It binds each transfer to a pre-recorded QA order by its dedicated accounts, amount, payment mode, block interval, buyer nonce change and the transaction ID supplied by the operator. A plain transfer does not put the order ID on chain. Settlement alone proves neither delivery nor entitlement.

The QA merchant stores a deterministic response and entitlement for each verified receipt. Seven isolated branches reuse those two purchases. Each branch serves real HTTP responses on loopback using the reference recovery journal. Faults, caller identities, eligibility and delivery bytes are controlled locally. No fault is injected into a public service. The receipt, nonce and balance checks are live. This does not exercise a production provider, a mobile wallet UI, escrow, a cross-owner hire or an independent implementation.

| Local recovery branch | Original payment | Expected statuses | Paid IDs | Original bytes |
| --- | --- | --- | --- | --- |
| First response discarded | Direct | 409 → 200 | 1 | Yes |
| First response discarded | Sponsored | 409 → 200 | 1 | Yes |
| Finality hidden from the QA merchant | Sponsored | 503 | 0 | No |
| Foreign network label in the local lookup | Direct | 503 → 503 | 0 | No |
| Missing stored artifact | Sponsored | 503 → 202 | 1 | No |
| Fee sponsor requests the buyer's result | Sponsored | 404 | 1 | No |
| Restore the original entitlement | Direct | 404 → 200 | 1 | Yes |

Every step repeats the same lookup to check idempotency. Expect zero additional charges, provider calls, refunds and tokens in each local recovery path. These counters describe the loopback protocol only. The merchant has no provider or refund connection. The closing snapshot checks for net balance changes and buyer nonce changes across recovery. Use the operator's own wallet, merchant and facilitator logs to reconcile any external effects separately.

## Prepare once

Use a dedicated clean checkout of the reviewed draft commit. Use Node 22.19+ or 24 and run from the repository root.

```sh
git rev-parse HEAD
npm ci
npx tsc -b
npm run typecheck-scripts
npm run verify-x402-delivery-recovery-vectors
node --import tsx agent-os/scripts/x402-ccd-live.ts probe-testnet
```

The probe only reads Testnet consensus. The CLI pins the v4 fixture at `a9a258f1c92a550963843c040ba34adf6fe7ff6b`, verifies its SHA-256 after LF normalization, and records the current adapter commit, network genesis, identifiers, schemes and expected rows before payment.

Choose one private, persistent directory outside the checkout. Use a single operator, a single directory and one execution at a time. On POSIX use permissions 0700. On Windows restrict the directory ACL to the operator. Below, set `QA` to the absolute path in your shell, for example `QA="$HOME/qa647"` in Bash or `$QA = Join-Path $HOME 'qa647'` in PowerShell. Create the directory before running the commands.

In that directory create `testnet.json` with only the following public values. Use three dedicated, unfrozen, non-staking canonical accounts. A separate wallet alias does not count as another account. Keep them idle throughout the run. Avoid scheduled transfers and any unrelated deposits or payouts.

```json
{
  "buyer": "<canonical buyer address>",
  "merchant": "<canonical QA recipient address>",
  "sponsor": "<distinct facilitator fee-payer address>",
  "maxFeeMicroCcd": "10000000"
}
```

The fee ceiling is an **upper bound per transaction** (10 CCD ceiling to accommodate EUR-pegged Concordium energy rates around €0.01–€0.014 per simple transfer). Lower it to match approval. The runner verifies actual fees after settlement. The wallet and facilitator must independently enforce the approved maximum before dispatch. If either cannot enforce the limit, stop. Do not use the public demo merchant for the 5 CCD profile. It only accepts 1 or 10 CCD. Use your QA recipient and a self-hosted facilitator that supports the exact quote. Confirm both signing paths and their fee limits **before** making the first payment.

| Profile | Direct | Sponsored | Maximum buyer debit | Maximum sponsor debit |
| --- | --- | --- | --- | --- |
| Testnet v4 | 5 test CCD | 5 test CCD | 20 test CCD | 10 test CCD |
| Separate reduced Mainnet profile | 1 CCD | 1 CCD | 12 CCD | 10 CCD |

The buyer funds both transfers. The sponsor only pays the second fee. The merchant receives both amounts. There are no automatic returns of funds. Keep the QA treasury separate from any customer or production balance.

## Execute Testnet

```sh
node --import tsx agent-os/scripts/x402-ccd-live.ts prepare testnet "$QA"
node --import tsx agent-os/scripts/x402-ccd-live.ts check testnet "$QA"
```

1. Read the private `testnet/plan.json`. Confirm the buyer, merchant, sponsor, Testnet genesis, per-transfer amount, nonce, fee cap and deadline against the authorized local setup. The plan includes unsigned direct parameters and the exact sponsored payment requirements. The printed waiting state never authorizes a new payment.
2. For the direct order, record the intent in the local wallet journal before dispatch. Submit one native, non-sponsored simple transfer to the QA merchant, with no memo. Save the original 64-character lowercase transaction hash as plain UTF-8 in `testnet/direct.tx` under the private directory. Never store a signing key or signed payload here.
3. Run the check below. Continue only on `awaiting-sponsored-receipt`, after reconciling the direct transfer and checking the sponsor has not already submitted the second order.

```sh
node --import tsx agent-os/scripts/x402-ccd-live.ts check testnet "$QA"
```

4. Use `requests.sponsored` in the plan with an approved x402 v2 exact client and self-hosted facilitator. Match every quote field including `extra.feePayer`. The buyer remains the sender. Require a native sponsored simple transfer without memo. Preserve the original signed attempt privately in the operator's transaction journal. Save only the returned transaction hash as `testnet/sponsored.tx`. Do not substitute an ordinary sponsor-funded transfer.
5. Run the same check again. The runner verifies both receipts, reopens the stored deliveries, runs the seven cases and writes `testnet/report.json`. Compare the two payments against local logs. Each payment must finalize within one hour of its preceding checkpoint.

## Mainnet requires a separate owner decision

Proceed only after the Testnet report passes, the local operator has reconciled both transfers, and the owner explicitly approves the Mainnet recipient, payer, sponsor, two 1 CCD payments and both fee limits. Record that approval outside the repository. The command flag is an operator acknowledgment, not a wallet authorization. Do not reuse any Testnet account.

Create `mainnet.json` alongside `testnet.json` using the same schema and separate Mainnet accounts. Preserve the same checkout and Testnet journal. The following command rechecks the Testnet evidence against the Testnet node before opening a Mainnet plan.

```sh
node --import tsx agent-os/scripts/x402-ccd-live.ts prepare mainnet "$QA" --owner-approved-2x1-ccd-plus-capped-fees
node --import tsx agent-os/scripts/x402-ccd-live.ts check mainnet "$QA"
```

Repeat steps 1–5 above using `mainnet/plan.json`, the authorized **1 CCD** amount, and `mainnet/direct.tx` then `mainnet/sponsored.tx`. Use the Mainnet check command after each. The reduced profile is additional first-party evidence. Leave the independent Testnet table empty.

## Sponsored signing hold

If the buyer signed but sponsor unlock or co-signing was interrupted, stop the wallet and facilitator. Preserve the full original journal, including the partial attempt. On revisions that support this command, record the hold immediately, even when a node is unavailable. Use the network of that run.

```sh
node --import tsx agent-os/scripts/x402-ccd-live.ts hold-sponsored testnet "$QA"
node --import tsx agent-os/scripts/x402-ccd-live.ts check testnet "$QA"
```

1. The operator command writes a private, write-once `sponsored.hold.json` under the existing run lock. It binds the operation and original plan. Repeating the command checks the existing record. A subsequent `check` returns `sponsored-reconciliation-required` while the receipt is absent. A held Testnet order cannot open Mainnet preparation.
2. In the same private signer journal, record the time, operation ID, attempted nonce, expiry, last completed signing step, any original hash and the operator's decision. Compare the wallet and facilitator records with finalized history and pending activity. An empty hash field, stale lock or unchanged nonce alone cannot prove non-submission. If any record is missing or contradictory, keep the hold.
3. If the original transaction is located, reconcile **only that transaction**. Save its original hash in `sponsored.tx` and run `check`. The usual receipt and delivery checks still apply. The hold remains on disk and a successful check includes `sponsoredHoldRecorded: true`. Never issue another signature or submission to complete an existing run.
4. If non-dispatch is established, document the evidence and close the attempt without payment in the original journal. Keep the hold. Any future purchase requires a separate decision. Do not copy selected entries into a replacement journal.

This command controls the QA runner only. Before reusing an external signer, confirm it enforces a single journal and blocks a new signature for a held operation. The runner cannot enforce policy in another process. On an older checkout, preserve the stop in the original journal and do not migrate an in-progress run.

## Stop, resume and report

- If any status is uncertain, a transfer fails or a deadline expires, stop. Reconcile the original nonce, transaction ID, wallet history and facilitator log. **Never send a replacement, change the transaction hash, restart in another directory or make a compensating payment.**
- After a confirmed network interruption retry only `check` with the same files and commit. If a crash leaves `.qa647.lock`, verify no other process is active and reconcile every submission before clearing the stale lock. Preserve incomplete journals for investigation. A mismatch, missing evidence or unavailable historical block is a hold.
- Only the reviewed `report.json` files are intended to be shared. Check `pass`, the seven rows, digests, entitlement transitions, repeated responses and discrepancies. Keep all accounts, hashes, raw receipts, approvals and local state private. The report is an operator record, not a signed third-party attestation.
- Record failed or blocked observations separately. Do not label a controlled fault as a live outage or modify `plannedInteroperabilityRuns.concordium.actualResults`. No merge, tag or publication is part of this procedure.
