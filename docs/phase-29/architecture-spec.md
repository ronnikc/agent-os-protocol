<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 29 Architecture Specification (`AO-29A`–`AO-29G` · `v4.0.0`)

## 1. Visual Live Swarm Mission Control & Time-Travel Canvas (`AO-29A`)

```mermaid
flowchart LR
    SSE["Panel / Lobby SSE Stream\n(/api/events · zero-PII)"] --> GRAPH["Swarm Topology Engine\n(DAG + DelegationChain Edges)"]
    TRACE["ExecutionTraceDebugger\n(Step Snapshots)"] --> SCRUB["Time-Travel Scrubber\n(Rewind & Fork Step N)"]
    KS["KillSwitchController\n(< 50 ms Broadcast)"] --> WAVE["Red Shockwave Overlay\n(Halted Sub-Branch Highlight)"]
    GRAPH --> CANVAS["Zero-CDN HTML5 Canvas / SVG\nPanel · Desktop · /try/#mission-control"]
    SCRUB --> CANVAS
    WAVE --> CANVAS
```

- **Zero external UI/graph libraries:** Pure HTML5 Canvas / SVG renderer with `connect-src 'self'` (or `'none'` in `/try/#mission-control`), deterministic layout engine, WCAG AA contrast, and keyboard node traversal.
- **Visual primitives:** Root human `did:ccd:` anchor node → attenuated `DelegationChain` edges (spend ceiling + TTL pills) → specialist agent nodes → live `x402` ZKP/VoP/badge shield badges → instant red Kill-Switch shockwave on `KILL_SWITCH_ACTIVE`.

---

## 2. Cryptographic `AgentPassport` (`agent-os-passport/v2`) (`AO-29B`)

- **Canonical Envelope:**
  - `schema: "agent-os-passport/v2"`
  - `agentDid`: Concordium CIS-8004 `did:ccd:` identifier
  - `rootHumanAnchor`: Concordium account or CIS-4 ZKP eligibility commitment (zero raw PII)
  - `classicalPublicKey`: Ed25519 SPKI / JWK
  - `pqPublicKey`: NIST FIPS-204 `ML-DSA-65` public key + SHA-256 fingerprint
  - `delegationCeiling`: max allowed actions, origins, daily spend cap, and expiry
  - `trackRecord`: Merkle root of verified `ExecutionAttestation`s, verified task count, refusal count, zero-incident streak, and Fizzl/Jev delivery score
  - `revocationPointer`: status endpoint / CIS-4 on-chain status contract reference
  - `signatures`: Always-Hybrid (`ed25519` **AND** `ML-DSA-65` under domain prefix `agent-os-passport-v2:`)
- **Fail-closed verification (`verifyAgentPassport`):** Rejects expired passports (`PASSPORT_EXPIRED`), revoked passports (`PASSPORT_REVOKED`), untrusted root anchors (`PASSPORT_UNTRUSTED_ISSUER`), classical or PQ signature tampering (`PASSPORT_SIGNATURE_INVALID`), and raw PII (`ONCHAIN_PII_REJECTED`).

---

## 3. Hardware FIDO2 / Passkey Signing & Air-Gapped QR Ceremony (`AO-29C`)

```mermaid
sequenceDiagram
    participant Desk as Desktop / Panel (Online)
    participant QR as Animated Multi-Frame QR (Air Gap)
    participant Phone as Offline Mobile Companion / FIDO2 Key

    Desk->>QR: Encode compact CBOR/JSON Signing Challenge + terms_digest (CRC32 + SHA256 frames)
    QR-->>Phone: Camera scans frames (zero network packets)
    Phone->>Phone: Verify human presence (WebAuthn FIDO2 UV=1 / Biometric Passkey)
    Phone->>QR: Display signed DecisionReceipt (webauthn-fido2-es256 + optional ML-DSA-65)
    QR-->>Desk: Camera scans signed receipt frames
    Desk->>Desk: Verify authenticatorData (UP+UV flags), clientDataJSON challenge == terms_digest, RP-ID & ES256 sig
```

- **WebAuthn/FIDO2 Receipt Profile (`scheme: 'webauthn-fido2-es256'`):**
  - Verifies `authenticatorData` (`RP ID hash`, `UP=1` User Present, `UV=1` User Verified, monotonic `signCount` anti-cloning), `clientDataJSON.type === "webauthn.get"`, `clientDataJSON.challenge === base64url(sha256(payload_digest))`, and P-256 ECDSA signature (`SHA256(authenticatorData || SHA256(clientDataJSON))`).
  - Implemented across **TypeScript, Go, Rust, Python, and Browser Auditor Portal** with shared golden vectors in `spec/v2/vectors/`.
- **Air-Gapped Multi-Frame QR Codec:** Deterministic frame splitter/reassembler (`aosqr1:<index>/<total>:<crc32>:<chunk>`) with SHA-256 whole-payload integrity verification (`QR_FRAME_CORRUPTED`, `QR_PAYLOAD_DIGEST_MISMATCH`).

---

## 4. Autonomous Multi-Agent Sealed-Bid RFQ & Governed Escrow Trade (`AO-29D`)

1. **RFQ Broadcast (`createGovernedRfq`):** Buyer agent publishes a signed RFQ (`rfqId`, task spec digest, max budget, required `x402 buyer-requirements` & `AgentPassport` minimum trust floor, deadline, and immutable `TaskVerifierContract` SHA-256).
2. **Sealed Quotes (`submitSealedRfqQuote`):** Candidate seller agents submit quotes bound to their verified `AgentPassport` (`agent-os-passport/v2`), seller badge, PayOnce EU VoP payee record, and quote commitment hash (preventing bid-snipping/front-running before reveal).
3. **Deterministic Evaluation & Escrow Settlement (`awardAndSettleRfq`):** Buyer verifies quotes fail-closed (rejecting unverified passports `RFQ_PASSPORT_UNVERIFIED`, VoP `NO_MATCH`, or budget overflow `RFQ_BUDGET_EXCEEDED`), obtains Hybrid PQ `DecisionReceipt` approval when above auto-approve threshold, locks funds via `ConcordiumPllEscrowTransport`, verifies delivery (`fizzl-fzdl-v1` + Jev), and emits a single signed **`AutonomousTradeReceipt`** chaining every cryptographic proof from human mandate to final `ExecutionAttestation`.

---

## 5. NL-to-Policy Compiler & Live Red-Team Adversarial Arena (`AO-29E`)

- **Deterministic NL → `PolicyRuleSet` Compiler (`compileNaturalLanguagePolicy`):**
  - Parses structured natural-language governance intents (spend limits, currency/network restrictions, EU/country allowlists, quorum thresholds `M-of-N`, hardware Passkey requirement, Hybrid PQ requirement, blocked tools/origins) into a canonical `PolicyRuleSet` + human-readable diff + mandatory `PolicySimulator` safety proof.
  - Strictly enforces monotonic invariants: NL prompts can **NEVER** disable human approval receipts (`POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`), downgrade post-quantum enforcement (`POLICY_CANNOT_DOWNGRADE_PQ`), or widen beyond organization ceilings (`NL_POLICY_AMBIGUOUS_REJECTED` when an intent is under-specified or contradictory).
- **Live Red-Team Adversarial Arena (`runLiveRedTeamArena` / `agent-os redteam`):**
  - Executes 60+ live, sandboxed adversarial probes across 8 attack families (prompt injection, delegation escalation, unsigned chat approval, impostor payee VoP, PQ downgrade, cross-tenant RLS probe, billing-outage fail-open probe, secret exfiltration) against the user's real policy configuration.
  - Emits a signed **`GovernanceResilienceCertificate`** (`agent-os-resilience-cert/v2`) with letter grade (`A+`..`F`), refusal breakdown, and SHA-256 + Hybrid PQ signature verifiable offline at `/verify`.

---

## 6. `Open Protocol v2.0`, `npx create-agent-os` & Public `/verify` (`AO-29F`)

- **`spec/v2/` Normative Standard:** Unified RFC specs + Draft 2020-12 JSON Schemas + golden vectors covering `DecisionReceipt` v2 (Ed25519 + Hybrid FIPS-204/205 + WebAuthn/FIDO2), `DelegationChain` v2, `ExecutionAttestation` v2, `AgentPassport` v2, and `GovernanceResilienceCertificate` v2.
- **Breaking Security Hardening (`v4.0.0`):** Removes deprecated unpinned `VerifyDecisionReceiptEd25519` (Go) and `verify_decision_receipt_ed25519` (Rust); enforces pinned key or Concordium on-chain verifier universally.
- **Public `/verify` & Embeddable Badge:** Standalone zero-CDN `apps/website/verify/index.html` verifying every `v1.x` and `v2.0` artifact in-browser using W3C WebCrypto + pure-JS NIST FIPS-204/205 (`pq-browser-verifier.mjs`), plus SVG/Markdown badge generator for partner repositories.

---

## 7. `112 × 112` Ecosystem Mastery Roster (`AO-29G`)

- Adds **12 specialized agents (`100 → 112`)**, **12 bundled skills (`100 → 112`)**, and **4 curated team presets (`16 → 20`)** covering every Concordium, polyglot SDK (TS/Go/Rust/Python), Hybrid PQC, Identity Bridge, PLL/x402, Framework Adapter, Enterprise SaaS, and `v4.0` capability.
- Refreshes 12 existing core agents so their prompts and skill bindings reference current `v3.5`–`v4.0` APIs without bloat.
- Enforces `agent-os roster audit` (`0` dangling refs, `0` orphan skills, pairwise Jaccard overlap `<= 0.55`), `SmartDispatch` routing accuracy across all 112 agents, and automated Panel + Website catalog synchronization (`scripts/sync-roster-catalog.mjs`) with uniform plain-text descriptions and zero internal phase references.
