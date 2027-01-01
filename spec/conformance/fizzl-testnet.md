# Fizzl delivery recovery on Concordium Testnet

This operator test implements the [predeclared case in draft #647](https://github.com/ronnikc/agent-os-protocol/blob/5a9e455d3d753c97fac4d6140a084f606b7edf31/spec/conformance/x402-fizzl-testnet-plan.json).
The only authorized resource is Fizzl's [paid-dropped demo](https://github.com/Fizzl13/x402-examples/pull/732). The buyer pays 1,000 microCCD (0.001 test CCD) once. Fizzl sponsors the network fee. The mainnet Fizzl Pay adapter remains quote-only.

## Observed on 23 December 2026

The [redacted run record](./evidence/fizzl-4774/testnet.json) pins the plan and buyer commits. Fizzl returned 402, then 502 after the signed request, followed by two 200 responses with identical bytes and settlement receipts. Comparing the parent block to the settlement block showed one buyer nonce increment and a debit of 1,000 microCCD. A later finalized read found no further change or pending buyer transaction. The transaction summary attributed a positive fee to the pinned sponsor.

## Inspect without spending

From a built checkout, run the offline suite and optionally read the current unpaid challenge.

```sh
npm run verify-fizzl-testnet
node --import tsx agent-os/scripts/pay-cli.ts fizzl-testnet quote
```

The endpoint must return one x402 v2 exact CCD offer on Testnet, with the pinned recipient and sponsor, a 120-second timeout and a required payment identifier. Any change requires review. The client uses the sender-signed sponsored flow. It never contacts a prepare URL.

## One approved live run

Use an isolated OS user with a private `~/.agent-os/fizzl-testnet-4774` directory (0700 on POSIX, owner-only ACL on Windows). Place an encrypted Agent OS LocalConcordiumVault at `buyer.vault.json` there. Use a confirmed, dedicated, idle Testnet account with a single signing key. Keep this directory across attempts. Never share a production wallet, passphrase or seed. No live calls in CI.

An operator-controlled process supplies one JSON object by private stdin. For `agent-os pay fizzl-testnet run --approve-1000-microccd` it contains `passphrase` and `recoveryKeyHex`. Generate the latter independently as 32 random bytes encoded in lowercase hex and retain it privately. Do not put secrets on the command line or in logs. The source checkout equivalent replaces `agent-os pay` with `node --import tsx agent-os/scripts/pay-cli.ts`.

The private spending ledger reserves the budget before signing. The client records an encrypted, authenticated copy of the exact PAYMENT-SIGNATURE header, including a fresh payment-identifier, before dispatch. A 502 or lost connection triggers a wait of at least two seconds. The finalized buyer nonce must advance once and the balance must fall by exactly 1,000 microCCD before the client can replay. Recovery sends the original header twice and compares both receipt headers and response bytes. The finalized transaction must be a sponsored transfer to the pinned recipient within the observation interval.

## If interrupted

Use `agent-os pay fizzl-testnet recover` with only `recoveryKeyHex` on private stdin. This path never unlocks a wallet. It can succeed after a buyer restart only while the demo still holds the answer. The local one-hour cutoff is an upper bound. An unobserved first response cannot establish the expected drop. Only a typed in-flight 409 with a valid Retry-After allows delayed manual recovery. Identifier conflicts are terminal. If finality is unclear, the journal is missing, or recovery fails, keep the reservation and reconcile. Never reset the directory or sign a replacement.

Publish only aggregate observations. A matching pair of recovered responses cannot prove the contents of the lost response, seller execution count, restart durability on the seller, or delivery across Forge and Base. This test does not exercise Fizzl Pay's Mainnet retention or refunds.
