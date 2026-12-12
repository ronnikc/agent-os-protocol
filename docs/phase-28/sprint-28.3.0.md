<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 28.3.0 (`AO-28D`) — Live Concordium PLL Escrow & Fizzl Live `/delivery/:tx` Harness

## Objective
Wire live on-chain Concordium Protocol-Level Escrow (PLL, launching Jan 27, 2027) and live Fizzl `/delivery/:tx` + Jev verdict verification (launching Dec 16, 2026) end-to-end into `@agent-os-protocol/concordium-commerce`.

## Deliverables
- `ConcordiumPllEscrowTransport` implementing `PllEscrowTransport` against live Concordium Testnet/Mainnet PLL primitives (lock, verifier-gated release, M-of-N dispute arbitration).
- Live Fizzl `/delivery/:tx` + daily mainnet `{"FZDL":1,...}` anchor memo smoke-test harness (`agent-os/scripts/verify-live-pll-and-fizzl.ts`) verifying real settled x402 transactions alongside PayOnce VoP and `x402 buyer-requirements` (`concordium-buyer-proof` v1 & v2).
- Automated CI offline replay fixtures captured from real live testnet transactions so CI remains 100% deterministic without flakiness.
