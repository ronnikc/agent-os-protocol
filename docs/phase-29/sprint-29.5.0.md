<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 29.5.0 (`AO-29F`) — `Open Protocol v2.0`, 30-Second `npx create-agent-os` & Public `/verify` Trust Badge

## Objective
Publish the unified `Open Protocol v2.0` normative specification across all 4 languages, execute the planned `v4.0.0` fail-closed breaking cleanup, deliver 30-second framework onboarding, and launch the public zero-CDN `/verify` cryptographic trust portal & embeddable badge.

## Deliverables
- **Normative `Open Protocol v2.0` Specification (`spec/v2/`):**
  - Unified RFCs, Draft 2020-12 JSON Schemas, and golden cryptographic vectors covering `DecisionReceipt` v2 (Ed25519 + Hybrid FIPS-204/205 + WebAuthn/FIDO2), `DelegationChain` v2, `ExecutionAttestation` v2, `AgentPassport` v2, and `GovernanceResilienceCertificate` v2—retaining 100% backward-compatible `v1.0`/`v1.1`/`v1.2` verification (`R29-08`).
  - `@agent-os-protocol/conformance --v2.0` CLI runner across TS, Go, Rust, and Python.
- **Planned `v4.0.0` Breaking Security Hardening:**
  - Remove deprecated unpinned `VerifyDecisionReceiptEd25519` (Go `sdks/go/agentosbridge`) and `verify_decision_receipt_ed25519` (Rust `sdks/rust/agent-os-bridge`); enforce pinned trusted keys or Concordium on-chain root of trust everywhere.
  - Elevate Hybrid Ed25519 + `ML-DSA-65` co-signing to default for new generated receipts/attestations (explicit `{ allowClassicalOnly: true }` opt-out for legacy peers).
- **30-Second Onboarding (`npx create-agent-os` / `agent-os quickstart`):**
  - Auto-detects repository framework (Vercel AI, OpenAI Agents, Claude, LangGraph, CrewAI, Google ADK, MCP), scaffolds 1-line governance middleware, runs an instant blocked-attack verification check, and prints Mission Control URL.
- **Public `/verify` Portal & Embeddable Trust Badge (`apps/website/verify/index.html`):**
  - Zero-CDN client-side verifier supporting every `v1.x` & `v2.0` artifact (Ed25519 + WebAuthn P-256 + NIST FIPS-204 `ML-DSA-65` / FIPS-205 `SLH-DSA-SHA2-128s`) plus copy-paste SVG/Markdown **"Verified by Agent OS Protocol"** badges.
- Verification gate: `agent-os/scripts/verify-protocol-v2-and-onboarding.ts` (`npm run verify-protocol-v2-and-onboarding`).
