<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 13.0.0 — Live Concordium gRPC-Web, Wallet-Proxy & Gasless Sponsor Transport (`AO-13A`)

## Goal
Connect `@agent-os-protocol/local-wallet` and Local Panel `/api/wallet/*` routes to live Concordium Mainnet & Testnet gRPC-web nodes, `wallet-proxy`, Testnet faucet, and CIS-8004 gasless sponsor endpoints behind a clean, testable `ConcordiumNetworkTransport` abstraction.

## Deliverables
1. **Live Concordium Network Client (`packages/local-wallet/src/network-client.ts`):**
   - `createConcordiumNetworkTransport()` supporting Mainnet (`grpc.mainnet.concordium.software:20000`, `wallet-proxy.mainnet.concordium.software`) and Testnet (`grpc.testnet.concordium.com:20000`, `wallet-proxy.testnet.concordium.com`), overridable via `AGENT_OS_CONCORDIUM_GRPC_URL` / `AGENT_OS_CONCORDIUM_WALLET_PROXY_URL`.
   - `getGlobalContext(network)` (`/v1/global`), `submitCredentialDeployment(network, payload)`, `getAccountBalanceAndStatus(network, address)` (CCD + PLT balances), `pollTransactionStatus(network, txHash)`, and Testnet-only `requestTestnetFaucetDrop(address)` (hard fails closed on Mainnet).
   - Live HTTP client `createSponsoredAgentMintTransport()` wiring `AGENT_OS_AGENT_REGISTRY_MCP_URL` + `AGENT_OS_REGISTRY_SPONSOR_URL` with strict SSRF validation (HTTPS or loopback dev only).
2. **Local Panel Wallet Route Wiring (`agent-os/scripts/panel-routes/wallet-vault-routes.ts`, `agent-os-panel-server.ts`):**
   - Wire default `ConcordiumNetworkTransport` into `/api/wallet/identity/start` (auto-fetching `globalContext`), `/api/wallet/account/deploy`, `/api/wallet/recover`, and `/api/wallet/agents/mint-batch`.
   - Add `GET /api/wallet/balances` (live CCD & PLT balances + finality state) and `POST /api/wallet/faucet` (Testnet-only 1-click sandbox funding).
3. **Identity & Wallet Drawer Live Balance & Faucet UX (`agent-os-panel/tabs/identity-wallet.js`):**
   - Display live CCD & PLT balances with refresh button and show a 1-click **"Get Free Testnet CCD"** button strictly when switched to Testnet.
4. **Verification (`agent-os/scripts/verify-live-wallet-transport.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Tests Mainnet/Testnet endpoint selection, `/v1/global` fetch, credential deployment submission, CCD/PLT balance parsing, Mainnet faucet fail-closed rejection, SSRF rejection on sponsor URLs, and `/api/wallet/balances` + `/api/wallet/faucet` HTTP routes.
