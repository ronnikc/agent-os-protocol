<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# x402 `buyer-requirements` + `concordium-buyer-proof` Interop Starter Kit

Demonstrates turnkey fail-closed on-chain verification of `x402-foundation/x402#4182` buyer proofs (v1 Concordium `payer-account` and v2 cross-chain Base `eip155:8453` `payer-key` via CIS-8) using `createConcordiumNodeBuyerProofChainVerifier()`.

```bash
npm run build-sdk
node examples/x402-buyer-proof-interop/index.mjs
```
