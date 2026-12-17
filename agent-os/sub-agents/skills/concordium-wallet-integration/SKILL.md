Title: Concordium Wallet Integration
Keywords: concordium, wallet, browser-wallet, web-sdk, ccd, balance, account-transaction, sponsored-transaction, cis-3, did-ccd, wallet-handoff, decision-sign, decision-receipt
Agents: frontend, backend, api, infrastructure, identity, commerce-payments
When to use: Connect browser apps to Concordium wallets to read balances, sign non-custodial approval receipts, and submit regular or sponsored transactions.
Version: 1.3.0
Last updated: 2026-12-17

Integrate a Concordium browser wallet the right way: detect the provider, read balances without NaN, and build **real SDK-typed** transaction payloads so `sendTransaction` serializes correctly. Encodes the hard-won failure modes from the Agent OS lobby wallet work (NaN balance, `A.mod is not a function`, gas paid by the user instead of the sponsor). Keys never leave the wallet — the app only ever assembles payloads and calls the wallet to sign.

---

## Workflow

### Step 1 — Detect the wallet provider
Use the Browser Wallet API, not a bespoke injection. Prefer `@concordium/browser-wallet-api-helpers` `detectConcordiumProvider()` (resolves when the extension injects, rejects on timeout); fall back to `window.concordium` only as a legacy probe. Request accounts with `provider.connect()` / `provider.requestAccounts()` and keep the returned account address string — that is the sender for every transaction.

### Step 2 — Load the real SDK, never hand-roll serialization
Dynamically import the versioned SDK (`@concordium/web-sdk@12`, e.g. `await import('https://esm.sh/@concordium/web-sdk@12')` in a no-build browser app). Build **actual SDK instances** for every payload field:
- `CcdAmount.fromMicroCcd(0n)` for amount
- `ContractAddress.create(index, subindex)` for the contract
- `ReceiveName.fromString('<contract>.<entrypoint>')`
- `Energy.create(maxEnergy)`
- `Parameter.fromHexString(hex)` for the serialized parameter

Passing plain numbers/objects/hex strings where the SDK expects class instances is what throws `A.mod is not a function` at submit time — the wallet's serializer calls BigInt/Buffer methods on those instances. Match the SDK major version to the wallet.

### Step 3 — Read balance defensively (avoid NaN)
The wallet-proxy / gRPC returns `finalizedBalance` (and `accountAmount`) as a **structured amount**, not a plain number. `Number(obj)` → `NaN`. Coerce through the SDK: `CcdAmount.toMicroCcd(amount)` (or read `amount.microCcdAmount` / `amount.value`) and only then divide by `1_000_000n` for display. Use a strategy chain — browser-wallet API → wallet-proxy REST → gRPC — and fall back to an explicit "balance unavailable" string; never let a coercion failure render `NaN`.

### Step 4 — Build and submit the Update transaction
Assemble the payload from Step 2 instances and submit:
```js
const txHash = await provider.sendTransaction(
  senderAddress,
  AccountTransactionType.Update,          // === 2
  { amount, address, receiveName, message, maxContractExecutionEnergy: energy },
);
```
Log the exact payload (contract, entrypoint, hex, energy) before submit so a contract rejection can be diagnosed against the parameter. Surface `txHash` and poll finalization; render explorer link `<explorer>/transaction/<txHash>`.

### Step 5 — Prefer 2-step gasless sponsored transactions on `<10082,0>`
The live Concordium Mainnet CIS-8004 Agent Registry (`<10082,0>`) is **sponsor-gated**: self-paid calls reject on-chain, while sponsored mints cost **0 CCD**. Follow the 2-step flow used in `apps/lobby-web/app.js` and `apps/website/launch/app.js`:
1. **Step 1 (Sign & Host Card):** Sign the canonical `application/a2a-agent-card+json` identity fields via `provider.signMessage(account, payload)`, attach `signature`/`signedBy`, compute `cardSha256` over the exact hosted bytes, and POST to `/api/v1/agent-lobby/agent-cards` (CORS `OPTIONS` enabled).
2. **Step 2 (Sponsor Co-Sign + Submit):** Call `/api/v1/agent-lobby/registry/call` (`build_register` or `build_set_agent_uri`), fetch live nonce from `wallet-proxy` `/v0/accNonce/<account>`, POST the unsigned update to `/api/v1/agent-lobby/registry/sponsor`, load `@concordium/wallet-connectors` sharing the exact `@concordium/web-sdk@12.0.2` instance via `?deps=`, call `connector.signAndSendSponsoredTransaction(AccountAddress.fromBase58(sender), Transaction.signableFromJSON(partiallySigned))`, and poll CCDScan GraphQL until finalized.

Note: Never emit a restrictive `<meta http-equiv="Content-Security-Policy">` tag on wallet-enabled pages (it blocks Concordium Browser Wallet's injected `window.concordium` script); listen for `concordium#initialized` and always check `getMostRecentlySelectedAccount()` / `connect()` before calling `signMessage()` so whitelisting succeeds cleanly.

### Step 6 — Non-custodial `DecisionReceipt` signing via `/wallet-handoff` (Phase 9–10)
- Start a handoff session via `POST /api/wallet-handoff/start` with `action: 'decision_sign'`, `request_id`, `decision`, `terms`, and `terms_digest`.
- Open `/wallet-handoff?nonce=<nonce>` — the page enforces a strict nonce-based CSP, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and XSS-safe DOM `textContent` rendering of the verbatim terms.
- Sign `canonicalDecisionReceiptBytes(receipt_payload)` using `window.concordium.signMessage(...)` (or browser WebCrypto ES256 passkey fallback) and submit the non-custodial `DecisionReceipt` back to `POST /api/wallet-handoff/complete`.
- Verify Concordium account receipts server-side or offline via `verifyDecisionReceiptConcordium(receipt, accountInfo, { expectedTermsDigest })` (`@agent-os-protocol/concordium-commerce`) or `agent-os verify-receipt`. Remember under `@concordium/web-sdk@12` to pass `ArrayBuffer` (not Node `Buffer`) to `AccountAddress.fromBuffer()` and `AccountSigner.sign()`.

---

## Input Schema

```yaml
input:
  operation:
    type: string
    required: true
    enum: [detect, read_balance, build_update, submit_update, sponsored_permit]
    description: "Which wallet operation to perform"
  contract_address:
    type: object
    required: false
    properties:
      index: { type: integer }
      subindex: { type: integer }
    description: "Target smart contract (<index,subindex>) for build/submit"
  receive_name:
    type: string
    required: false
    description: "'<contractName>.<entrypoint>' for the Update call"
  parameter_hex:
    type: string
    required: false
    description: "Serialized parameter as hex (from a build service or SDK serializer)"
  max_energy:
    type: integer
    required: false
    default: 30000
    description: "Max contract execution energy"
  sdk_version:
    type: string
    required: false
    default: "12"
    description: "@concordium/web-sdk major version, must match the wallet"
```

## Output Schema

```yaml
output:
  wallet:
    type: object
    properties:
      detected: { type: boolean }
      account: { type: string }        # sender address, or "" if not connected
  balance:
    type: object
    properties:
      micro_ccd: { type: string }      # bigint as string, never NaN
      display_ccd: { type: string }    # e.g. "4.732978" or "balance unavailable"
  transaction:
    type: object
    properties:
      submitted: { type: boolean }
      tx_hash: { type: string }
      sponsored: { type: boolean }     # true when energy was paid by a sponsor
      explorer_url: { type: string }
```

## Quality Gate

- Every `sendTransaction` payload field is a real SDK instance (`CcdAmount`/`ContractAddress`/`ReceiveName`/`Energy`/`Parameter`), never a raw number/object/hex — verified no `A.mod is not a function` at submit.
- Balance is coerced via `toMicroCcd()` (or `.microCcdAmount`) and can never render `NaN`; an unreachable source degrades to "balance unavailable".
- The loaded `@concordium/web-sdk` major version matches the connected wallet.
- No private key, seed, or signed transaction is ever read, stored, or logged by the app.
- Global wallet/passkey session persists cleanly across `/launch/`, `/services/`, and `/marketplace/` without forcing repeated wallet reconnects on each portal.
- Paid x402 flows verify finalized on-chain transfer events (`verifiedEventIndex` + `verifiedEvidenceType` via `verifyX402PaymentOnChain()`) rather than trusting wallet UI summaries (e.g. self-transfers showing `0.00 CCD` net transfer) or unverified `txHash` strings.
- Dedicated self-custody vaults run strictly on the isolated origin (`wallet.agent-os-protocol.com`, zero third-party CDNs, strict CSP/COOP, 29-byte Concordium alias rejection, mandatory `GRANT_REQUIRED` + PoP before signing, verified via `require_wallet_deploy: true` before release).
- The exact payload (contract, entrypoint, hex, energy) is logged before submit for rejection diagnosis.

## Chain Metadata

```yaml
chain_metadata:
  skill_slug: "concordium-wallet-integration"
  stage: "S1"
  suggested_next:
    - slug: "agent-registry-minting"
      stage: "S1"
      reason: "Once the wallet can sign an Update, mint/anchor an Agent Card on the CIS-8004 registry"
    - slug: "identity-verification"
      stage: "S4"
      reason: "Verify the resulting did:ccd registry reference read-only for lobby policy"
```

## Error Handling

- `detectConcordiumProvider()` rejects on timeout → the extension is missing/locked; prompt the user to install/unlock rather than falling through to `window.concordium` blindly.
- `A.mod is not a function` / serialization TypeError at submit → a payload field is not an SDK instance; rebuild it via the Step 2 constructors and confirm the SDK version.
- Balance renders `NaN` → the source returned a structured amount; coerce with `toMicroCcd()` instead of `Number()`.
- `sendTransaction` rejected by the user → surface a cancel state, do not retry automatically.
- Contract rejects the Update on-chain → this is a parameter/precondition failure, not a wallet bug; hand off to `agent-registry-minting` error handling with the logged payload.
- Self-transfer displays `0.00 CCD` net amount in Concordium Browser Wallet UI while emitting `Transferred X CCD` event → expected wallet display for sender===recipient; server-side x402 verification MUST inspect finalized chain events (`verifiedEventIndex`, `verifiedEvidenceType`) and reject unfinalized or mismatched amounts.
- Wallet reconnect prompted repeatedly across `/launch/`, `/services/`, and `/marketplace/` → restore the shared global wallet/passkey session before triggering a new `connect()` prompt.
- Dedicated agent signer wallet matches owner's 29-byte Concordium account alias → reject fail-closed (`PAYER_IS_OWNER_ACCOUNT`) and require an independent funded account.
