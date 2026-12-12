<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Persona KYC → Concordium Identity & ZKP Partner Integration Kit

**Prepared by Agent OS Protocol (R Digital)** · Version `v3.9.0` (`AO-28C`)

## Executive Summary

AI agents transacting over HTTP (`x402`) and operating inside regulated European and global enterprises must prove facts about the **real human behind the agent** (adult, EU resident, non-embargoed jurisdiction) without exposing raw identity documents on-chain or to third-party APIs.

**Agent OS Protocol** bridges **Persona KYC** directly into **Concordium** across two clean deployment stages:

| Stage | Capability | Live Availability | On-Chain PII |
|---|---|---|---|
| **Stage 1 (Permissionless)** | Verified Persona Inquiry → Concordium **CIS-4 Web3 ID** credential + `AtomicStatementV2` age/country ZKPs & `x402 concordium-buyer-proof` | **Live Today** (zero Concordium L1 consensus changes) | **Zero** (`ONCHAIN_PII_REJECTED`) |
| **Stage 2 (Formal Native IdP Partnership)** | Verified Persona Inquiry → Single-use Ed25519 (+ optional FIPS-204 `ML-DSA-65`) `ccd-ext-id-handoff+jwt` → Concordium `identity-provider-service` minting a **Native Concordium Base ID** + **L1 Accountability Anchor** | Ready for formal Persona × Concordium IdP onboarding | **Zero** (hash-committed only) |

## Architecture & Zero-PII Boundary

1. **Persona Verification:** The bridge (`services/concordium-identity-bridge/`) validates `Persona-Signature` (constant-time HMAC-SHA256 with 300s skew guard) or fetches `https://withpersona.com/api/v1/inquiries/{id}` via pinned HTTPS origin.
2. **Immediate PII Stripping (`R28-04`):** Raw names, dates of birth, and document numbers are stripped immediately after attribute normalization and never persisted in hosted logs or written to chain (`assertNoOnChainPii`).
3. **Stage 1 Output:** Emits a CIS-4 Web3 ID credential commitment (`evidenceRefHash`) + Concordium Browser Wallet / ID App `Web3IdProofRequest` covering all 5 `x402 buyer-requirements` facts (`adult`, `eu-residence`, `eu-nationality`, `id-document-valid`, `outside-embargo`).
4. **Stage 2 Output:** Issues a single-use `ccd-ext-id-handoff+jwt` consumed atomically via `POST /api/verify` compatible with Concordium's `identity-provider-service`, with optional Open Protocol `v1.2` `ML-DSA-65` post-quantum co-signing.

## Interactive Partner Demo & Container Quickstart

- **Zero-install browser walkthrough:** `https://agent-os-protocol.com/demo/persona-concordium/`
- **Public GHCR container (1-command `Concordium/concordium-local-stack` overlay):**
  ```bash
  docker pull ghcr.io/ronnikc/agent-os-concordium-identity-bridge:latest
  ```
- **Automated Verification Gate:**
  ```bash
  npm run verify-persona-sandbox-demo
  ```
