<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 29.6.0 (`AO-29G`) — `112 × 112` Ecosystem Mastery Roster, Concordium/Polyglot Skills, Core Agent Refresh & Phase 29 E2E Gate

## Objective
Expand and refresh the bundled agent roster, skill catalog, and curated team presets so developers building with Agent OS Protocol, Concordium, Polyglot SDKs (TS/Go/Rust/Python), Hybrid PQC, Enterprise SaaS, and `v4.0.0` features have dedicated, up-to-date specialist agents and skills—and lock the complete Phase 29 E2E verification gate into CI.

## Deliverables

### 1. 12 New Specialized Agents (`100 → 112`)
1. `concordium-identity-bridge-architect` — EUDI PID, mDL & Persona KYC → Stage 1 CIS-4 Web3 ID ZKPs & Stage 2 Native Concordium IdP Handoff
2. `concordium-pll-and-x402-engineer` — Zero-contract Concordium PLL escrow, `x402 buyer-requirements` / `concordium-buyer-proof` (v1 & v2 cross-chain), PayOnce EU VoP & Fizzl `fizzl-fzdl-v1` Merkle/Jev settlement
3. `concordium-rust-sdk-specialist` — `concordium-rust-sdk`, `agent-os-protocol-bridge`, `agent-os-protocol-concordium`, and `agent-os-protocol-pq` (`fips203`/`fips204`/`fips205`)
4. `concordium-go-sdk-specialist` — `concordium-go-sdk`, `agentosbridge`, `agentosbridge-concordium`, and `agentosbridge-pq` (`cloudflare/circl` + stdlib `crypto/mlkem`)
5. `agent-os-framework-integrator` — Drop-in TS & zero-dep Python framework adapters (Vercel AI, OpenAI Agents, Claude, LangGraph, CrewAI, Google ADK), `agent-os init --framework`, and Async Approval Channels
6. `open-protocol-v2-standards-architect` — Open Protocol `v1.0`–`v2.0` RFCs, Draft 2020-12 schemas, golden vectors, `AgentPassport` v2, `ExecutionAttestation`, and conformance suites
7. `hardware-signing-and-passkey-engineer` — WebAuthn/FIDO2 hardware keys (YubiKey / Touch ID / Face ID), Air-Gapped QR Co-Signing Ceremonies, and non-custodial wallet handoff
8. `fleet-safety-and-killswitch-operator` — Sub-second `KillSwitchController`, `BehavioralCircuitBreaker`, `agent-os watch`, Policy Impact Simulation, NL-to-Policy compilation, and `doctor --fix`
9. `enterprise-saas-multitenancy-architect` — PostgreSQL `FORCE ROW LEVEL SECURITY`, SCIM 2.0 RBAC, Dual-Rail Billing (Stripe + Concordium x402/PLT), External Auditor Workspaces, and Multi-Region HA (`X25519MLKEM768` TLS)
10. `adversarial-redteam-engineer` — Live Red-Team Adversarial Arena (`agent-os redteam`), 60+ live attack probes, and verifiable Governance Resilience Certificates
11. `autonomous-rfq-commerce-architect` — Multi-agent sealed-bid RFQ negotiation, `AgentPassport` trust scoring, SLA `TaskVerifierContract`s, and Autonomous Trade Receipts
12. `visual-mission-control-engineer` — Live Swarm Governance Topology Canvas, SSE visualizations, Time-Travel scrubbing, and zero-CDN WebCrypto + FIPS-204/205 browser apps

### 2. 12 New Bundled Skills (`100 → 112`)
1. `hybrid-post-quantum-open-protocol`
2. `polyglot-concordium-and-pq-sdks`
3. `concordium-identity-bridge-and-cis4-zkp`
4. `x402-cross-chain-buyer-proofs-and-vop`
5. `concordium-pll-escrow-and-fizzl-delivery`
6. `drop-in-framework-adapters-and-approval-channels`
7. `policy-simulation-team-composer-and-sarif-gates`
8. `execution-attestation-killswitch-and-circuit-breakers`
9. `enterprise-saas-rls-dual-rail-billing-and-auditors`
10. `agent-passport-and-open-protocol-v2`
11. `hardware-fido2-and-airgapped-qr-signing`
12. `autonomous-rfq-commerce-nl-policy-and-redteam-arena`

### 3. Core Agent Refresh, 4 New Team Presets (`16 → 20`) & Automated Catalog Sync
- Refresh existing core specialists (`concordium-smart-contract-engineer`, `concordium-contract-auditor`, `polyglot-sdk-maintainer`, `post-quantum-cryptography-engineer`, `go-distributed-systems-engineer`, `rust-systems-engineer`, `python-ai-framework-specialist`, `wallet-security-architect`, `identity`, `commerce-payments`, `security`, `eu-ai-act-compliance-auditor`) with updated `v3.5`–`v4.0` skill bindings and fail-closed SDK recipes.
- Add 4 curated Team Presets (`16 → 20`): `concordium-full-stack-builder`, `polyglot-pqc-protocol-team`, `enterprise-saas-and-redteam`, and `autonomous-agent-economy-team`.
- Run `agent-os roster audit` (0 dangling refs, 0 orphan skills, bounded Jaccard overlap), re-verify `SmartDispatch` across all 112 agents (`>= 98%` top-1/top-3, `< 3 ms` p95), and run `scripts/sync-roster-catalog.mjs` so Panel & website display all 112 agents, 112 skills, and 20 presets with uniform plain-text descriptions (zero internal phase references).
- Integrated end-to-end gate: `agent-os/scripts/verify-phase29-e2e.ts` (`npm run verify-phase29-e2e`) + `docs/phase-29/release-evidence.md` wired into `verify-all`.
