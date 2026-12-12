<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 29 Release Evidence (`AO-29A`–`AO-29G`, targeting `v4.0.0`)

| Sprint | Ticket | Deliverable | Verification Command |
|---|---|---|---|
| 29.0.0 | `AO-29A` | Visual Live Swarm Mission Control Canvas, `< 50 ms` Kill-Switch Shockwave, Time-Travel Scrubbing & `/try/mission-control.html` | `npm run verify-mission-control` |
| 29.1.0 | `AO-29B` | Cryptographic `AgentPassport` (`agent-os-passport/v2`) Always-Hybrid Ed25519 + NIST FIPS-204 `ML-DSA-65` | `npm run verify-agent-passport` |
| 29.2.0 | `AO-29C` | Hardware WebAuthn/FIDO2 ES256 Receipts (TS, Go, Python) & Air-Gapped Animated Multi-Frame QR Codec (`aosqr1`) | `npm run verify-hardware-and-qr-signing` |
| 29.3.0 | `AO-29D` | Autonomous Multi-Agent Commit-Reveal Sealed-Bid RFQ & Governed Concordium PLL Escrow Trade (`AutonomousTradeReceipt`) | `npm run verify-autonomous-rfq` |
| 29.4.0 | `AO-29E` | Deterministic NL-to-Policy Compiler (`agent-os policy compile`) & 60-Probe Isolated Red-Team Arena (`agent-os redteam`) | `npm run verify-policy-compiler-and-redteam` |
| 29.5.0 | `AO-29F` | `Open Protocol v2.0` (`spec/v2/`, `--v2.0` Conformance), v4.0 Deprecated Unpinned Verifier Removal, `agent-os quickstart` & Public `/verify` Portal | `npm run verify-protocol-v2-and-onboarding` |
| 29.6.0 | `AO-29G` | `112 × 112` Ecosystem Mastery Roster, 12 Concordium/Polyglot/v4 Skills, 4 New Team Presets, Core Agent Refresh & SmartDispatch-112 | `npm run verify-phase29-e2e` |
