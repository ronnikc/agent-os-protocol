<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 29 — Agent OS Protocol `v4.0.0`: The Verifiable Autonomous Economy, Visual Mission Control, Open Protocol `v2.0` & `112 × 112` Ecosystem Mastery Roster

**Status** — **Planned (Spec Suite Ready for Review & Execution)** · Targets flagship major release **`v4.0.0`**.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [v3 → v4 Migration Guide](migration-v3-to-v4.md) · [Phase 28 plan](../phase-28/README.md) · [Phase 27 plan](../phase-27/README.md)

---

## Release Objective & Why `v4.0.0` Earns a SemVer Major Bump

Across `v1.0.0` through `v3.9.0`, Agent OS Protocol established the complete cryptographic governance, post-quantum hybrid, Concordium identity/commerce, polyglot SDK, and multi-tenant enterprise control-plane foundation. **Phase 29 (`v4.0.0`)** unites those primitives into a flagship major release with unmistakable visual, developer, and cryptographic impact:

### SemVer Major Breaking Improvements (`v3.x → v4.0.0`)
1. **Unified `Open Protocol v2.0` (`spec/v2/`):** Consolidates `v1.0` (`DecisionReceipt`, `DelegationChain`, `AuditBundle`), `v1.1` (WAG & Code Audits), `v1.2` (Hybrid NIST FIPS-203/204/205 PQC & `ExecutionAttestation`), `AgentPassport` v2, and WebAuthn/FIDO2 hardware signing under one normative wire specification across TypeScript, Go, Rust, and Python—while retaining **100% backward-compatible verification** for archived `v1.0`/`v1.1`/`v1.2` artifacts.
2. **Fail-Closed Security-by-Default Cleanup:** Removes the deprecated unpinned low-level receipt verifier aliases (`VerifyDecisionReceiptEd25519` in Go and `verify_decision_receipt_ed25519` in Rust, deprecated in `v3.6.0`) so pinned trusted signers or Concordium on-chain root-of-trust is the *only* verification path. Elevates Hybrid `ML-DSA-65` (FIPS-204) co-signing to recommended default for new receipts and attestations (explicit opt-out required for legacy classical-only peers).
3. **Node 22+ LTS & Native WebCrypto Baseline:** Standardizes all workspace packages and standalone SDKs on Node 22+ LTS native ESM + W3C WebCrypto with zero external runtime bloat.

---

## The 7 Pillars of Phase 29 (`AO-29A`–`AO-29G`)

1. **Visual Live Swarm Mission Control & Time-Travel Canvas (`AO-29A`):** Interactive real-time Swarm Governance Topology in Panel, Desktop, and zero-install `/try/#mission-control`—showing `DelegationChain` scope attenuation from root human `did:ccd:` to sub-agents, live `x402` ZKP/VoP payment shields, sub-50 ms red **Kill-Switch shockwave** animations, and step-by-step **Time-Travel Scrubbing & Forking**.
2. **Cryptographic `AgentPassport` (`agent-os-passport/v2`) & Visual Passport Card (`AO-29B`):** Portable, verifiable "digital passport + driving license" for autonomous AI agents—binding Concordium CIS-8004 Agent ID, root human accountability/CIS-4 ZKP anchor, Hybrid `ML-DSA-65` key, active `DelegationChain` ceiling, Merkle-verified `ExecutionAttestation` track record, and revocation pointer into an inspectable Visual Passport Card with QR + live browser FIPS-204 verification (`/try/#passport`).
3. **Hardware FIDO2 / Biometric Passkey Signing & Air-Gapped QR Co-Signing Ceremony (`AO-29C`):** End-to-end cryptographic WebAuthn/FIDO2 (`YubiKey`, Touch ID, Face ID) `DecisionReceipt` verification (`scheme: 'webauthn-fido2-es256'`) across TypeScript, Go, Rust, Python, and Browser Auditor Portal, plus an **Air-Gapped Animated Multi-Frame QR Co-Signing Ceremony** between Desktop/Panel and Mobile Companion PWA for zero-network offline approval signing.
4. **Autonomous Multi-Agent Sealed-Bid RFQ & Governed Escrow Trade (`AO-29D`):** Live Agent-to-Agent commerce where a buyer agent broadcasts a governed RFQ to verified `AgentPassport` sellers, evaluates signed quotes + `x402 buyer-requirements` + PayOnce EU VoP + seller badges, locks funds via `ConcordiumPllEscrowTransport`, verifies delivery (`fizzl-fzdl-v1` + TypeSafe Jev), and emits a single verifiable **Autonomous Trade Receipt**—complete with a live *"Watch Two Agents Negotiate & Settle"* simulator.
5. **Natural-Language-to-Verifiable-Policy Compiler & Live Red-Team Adversarial Arena (`AO-29E`):**
   - `agent-os policy compile`: Deterministically compiles plain-English governance rules into a strict `PolicyRuleSet`, runs `PolicySimulator` blast-radius diff, and proves zero security weakening (`POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`, `POLICY_CANNOT_DOWNGRADE_PQ`) before human sign-off.
   - `agent-os redteam` + Panel **Red-Team Arena**: Runs 60+ live adversarial attack probes (prompt injection, delegation escalation, impostor payee, PQ downgrade, cross-tenant isolation, secret exfiltration) against your live workspace/policy and mints a signed **Governance Resilience Certificate** verifiable in-browser.
6. **`Open Protocol v2.0`, 30-Second `npx create-agent-os` & Public `/verify` Trust Badge (`AO-29F`):** Normative `spec/v2/` RFCs, schemas, and golden vectors (`@agent-os-protocol/conformance --v2.0`), zero-friction 30-second `npx create-agent-os` interactive framework onboarding CLI, and public `agent-os-protocol.com/verify` + embeddable **"Verified by Agent OS Protocol"** cryptographic badge verifying passports, receipts, attestations, and Red-Team certificates client-side with real Ed25519 + NIST FIPS-204/205.
7. **`112 × 112` Ecosystem Mastery Roster, Concordium/Polyglot Builder Skills & Core Agent Refresh (`AO-29G`):** Expands the bundled roster from `100 → 112` specialist agents, `100 → 112` bundled skills, and `16 → 20` curated team presets so builders working with Agent OS Protocol, Concordium (CIS-4, Identity Bridge, PLL Escrow, x402 Buyer Proofs, Go/Rust/Python/TS SDKs), Hybrid PQC, Multi-Tenant SaaS, and `v4.0` features have dedicated experts—plus refreshes existing core agents, re-validates `agent-os roster audit` & `SmartDispatch`, syncs website/Panel catalogs cleanly, and locks `verify-phase29-e2e` into CI.

---

## Sprint Map

| Sprint | Ticket | Theme | Key Deliverables | Verification Gate |
|---|---|---|---|---|
| [29.0.0](sprint-29.0.0.md) | `AO-29A` | Visual Live Swarm Mission Control & Time-Travel Canvas | Live SSE governance topology canvas, Kill-Switch shockwave, Time-Travel scrub/fork, `/try/#mission-control` | `npm run verify-mission-control` |
| [29.1.0](sprint-29.1.0.md) | `AO-29B` | Cryptographic `AgentPassport` v2 & Visual Passport Card | `agent-os-passport/v2` schema, `issueAgentPassport`/`verifyAgentPassport`, `/try/#passport` visual card | `npm run verify-agent-passport` |
| [29.2.0](sprint-29.2.0.md) | `AO-29C` | Hardware FIDO2/Passkey Receipts & Air-Gapped QR Ceremony | WebAuthn/FIDO2 ES256 verifier (TS/Go/Rust/Py/Browser), animated multi-frame QR co-signing protocol | `npm run verify-hardware-and-qr-signing` |
| [29.3.0](sprint-29.3.0.md) | `AO-29D` | Autonomous Sealed-Bid RFQ & Governed Escrow Trade | Governed A2A RFQ engine, `AutonomousTradeReceipt`, PLL/Fizzl settlement & live negotiation showcase | `npm run verify-autonomous-rfq` |
| [29.4.0](sprint-29.4.0.md) | `AO-29E` | NL-to-Policy Compiler & Live Red-Team Adversarial Arena | `agent-os policy compile`, `agent-os redteam` (60+ probes), Panel Arena & signed Resilience Certificate | `npm run verify-policy-compiler-and-redteam` |
| [29.5.0](sprint-29.5.0.md) | `AO-29F` | `Open Protocol v2.0`, `npx create-agent-os` & Public `/verify` | `spec/v2/` RFCs/vectors, `--v2.0` conformance, deprecated unpinned verifier removal, `/verify` trust badge | `npm run verify-protocol-v2-and-onboarding` |
| [29.6.0](sprint-29.6.0.md) | `AO-29G` | `112 × 112` Ecosystem Mastery Roster & Phase 29 E2E Gate | 12 new agents, 12 new skills, 4 new presets, core agent refresh, catalog sync & full E2E gate | `npm run verify-phase29-e2e` |
