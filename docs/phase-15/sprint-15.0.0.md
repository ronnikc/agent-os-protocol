<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 15.0.0 — Federated Cross-Org A2A Discovery & Verifiable Handoffs (`AO-15A`)

## Goal
Enable independent Agent OS Lobbies (Org A ↔ Org B) to discover verified external specialist agents via signed CIS-8004 `did:ccd:` Agent Cards, negotiate commercial (`x402`) and privacy (`IEEE 7012 / ePD 5(3)`) terms, and execute verifiable cross-org handoffs with zero internal secret exposure.

## Deliverables
1. **Federation Discovery & Handshake Protocol (`packages/protocol-core/src/federation.ts`, `packages/lobby-server/src/federation-routes.ts`):**
   - Publish opt-in `GET /.well-known/agent-os-federation.json` exposing signed external Agent Cards, pricing quotes, and required consent disclosures.
   - Implement `FederatedHandoffOffer` / `FederatedHandoffResult` over SSRF-guarded HTTPS (`redirect: 'error'`, private/metadata IP blocklist).
   - Verify remote Agent Card signature + live revocation status fail-closed before dispatching any cross-org work.
2. **Pre-Task Commercial & Privacy Negotiation:**
   - Bind `computeCommerceQuoteTermsDigest()` (`x402`) + `ConsentNegotiationResult` (`IEEE 7012 / ePD 5(3)`) + buyer `DecisionReceipt` (single or M-of-N quorum) into every cross-org task contract.
   - Require a mutually agreed `TaskVerifierContract` hash (`verifierContractSha256`) so both organizations agree on objective completion proof upfront.
3. **Verification (`agent-os/scripts/verify-federated-a2a.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves two isolated Lobby instances (Org A and Org B) discovering cards, negotiating x402 + consent terms, attaching signed `DecisionReceipt`, completing verified handoff, and failing closed on SSRF hosts, forged Agent Cards, or secret leakage.
