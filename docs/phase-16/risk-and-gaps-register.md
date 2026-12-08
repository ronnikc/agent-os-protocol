<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 16 Risk & Gaps Register (`v2.4.0`)

| ID | Risk / Gap | Severity | Mitigation in Phase 16 |
| :--- | :--- | :---: | :--- |
| **R16-01** | **Silent downgrade when kernel sandbox binary is missing** (`bwrap` missing on Linux, user namespaces disabled) | High | `os-native-strict` fails closed (`OS_SANDBOX_BACKEND_UNAVAILABLE`) with exact OS install recipes; live sandbox tests assert hard failure rather than unconfined fallback. |
| **R16-02** | **Sybil / fake reviews poisoning Marketplace reputation** | High | Reputation scores accept **only** cryptographically verified `VerificationVerdict` + settled escrow receipts signed by distinct verified buyer DIDs; unverified star ratings are rejected. |
| **R16-03** | **Third-party x402 facilitator availability, sponsorship cap exhaustion, or payload tampering** | Medium | Community presets (e.g. Fizzl `checkout.fizzl.eu` / `ccd-facilitator.fizzl.eu`) are strictly **opt-in** alongside `self-hosted` default. `@x402/concordium` + `DecisionReceipt` bind `payTo`, `amount`, `asset`, `network`, and `feePayer` non-custodially; daily caps (`25/day`, `3/seller/day` Mainnet; `50/day` Testnet) trigger explicit UI/CLI fallback to self-hosted or user-paid fees; SSRF guard validates all external URLs. |
| **R16-04** | **SSO token confusion bypassing cryptographic signing** | High | Enterprise OIDC/SAML SSO grants lobby membership and Org RBAC roles ONLY; M-of-N and signed execution gates still require verified cryptographic `DecisionReceipt`s (Passkey / Concordium / EUDI). |
| **R16-05** | **Split-brain state across multi-instance hosted Lobby pods** | High | `PostgresLobbyStore` uses transactional writes + PostgreSQL advisory locks (`pg_try_advisory_xact_lock`) for worker fencing; budget reservations and quorum co-signatures remain atomic under concurrent writes. |
| **R16-06** | **Secret leakage in Trace-to-Eval golden fixtures** | High | `exportEvalReplayFixture()` runs the shared secret/PII denylist scrubber before writing `.agent-os-eval.json` and fails closed if any raw key, token, or seed pattern is detected. |
| **R16-07** | **Mobile Companion QR session hijacking or remote command injection** | High | Pairing QR tokens are single-use, short-lived (5 min TTL), bound to lobby origin, and grant approval inspection + cryptographic co-signing ONLY — `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` and `403 VOICE_CANNOT_SIGN` remain strictly enforced. |
| **R16-08** | **Parked Concordium Website ID specification** | Low (Parked) | Kept cleanly in its parked identity slot until Concordium publishes the official Website ID specification; no ad-hoc trust roots invented. |
