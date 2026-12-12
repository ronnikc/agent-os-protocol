<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 28.2.0 (`AO-28C`) — Persona KYC Live Sandbox Partnership Demo & Native IdP Showcase

## Objective
Ship a live Persona KYC sandbox integration and interactive partner pitch experience demonstrating both Stage 1 (permissionless CIS-4 ZKPs live today) and Stage 2 (Native Concordium Base ID + L1 Accountability Anchor partnership path).

## Deliverables
- Live Persona Inquiry Sandbox API + webhook receiver in `services/concordium-identity-bridge/` (strictly zero raw PII persistence + `ONCHAIN_PII_REJECTED`).
- Interactive `/demo/persona-concordium` partner showcase UI walking through Persona KYC → CIS-4 age/country ZKP → Stage 2 `ccd-ext-id-handoff+jwt` (with optional Open Protocol `v1.2` `ML-DSA-65` co-signature).
- Co-branded Partner Integration Kit documentation (`docs/partners/persona-concordium-idp-kit.md`) ready for Persona & Concordium leadership outreach.
- Verification gate: `agent-os/scripts/verify-persona-sandbox-demo.ts` (`npm run verify-persona-sandbox-demo`).
