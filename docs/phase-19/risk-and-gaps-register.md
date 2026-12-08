<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 19 Risk & Gaps Register (`v2.7.0`)

| ID | Risk / Gap | Severity | Mitigation in Phase 19 |
| :--- | :--- | :---: | :--- |
| **R19-01** | **Unsigned GitHub comments or Slack/Discord button clicks attempting to approve privileged actions** | Critical | All inbound connectors strictly enforce `403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`; chat cards and PR commands only generate deep-links to cryptographic signing surfaces (Desktop Panel / Mobile Companion PWA). |
| **R19-02** | **E2EE multi-device sync accidentally uploading workspace source code, `.env` secrets, or wallet vaults** | Critical | `e2ee-sync.ts` enforces a strict 4-namespace allowlist (`living-memory`, `custom-skills`, `agent-presets`, `finops-policies`) plus pre-encryption secret/path denylist scanning (`SYNC_SCOPE_FORBIDDEN`), and encrypts client-side with AES-256-GCM before any network egress. |
| **R19-03** | **Spam or malicious skill/agent uploads to the live hosted Marketplace registry** | High | `POST /api/v1/marketplace/publish` requires a verified Concordium `did:ccd:` publisher identity (`403 PUBLISHER_IDENTITY_REQUIRED`), enforces server-side Ed25519/ES256 signature & static safety verification, and Desktop Panel re-verifies signatures + revocation lists offline before every install. |
| **R19-04** | **Automatic facilitator failover replaying a signature bound to a different `feePayer`** | High | `FacilitatorRouter` never silently mutates signed payloads; switching from a capped sponsor to another facilitator or `self-hosted` emits a typed `REQUIRES_RESIGN_FOR_FEE_PAYER` transition requiring fresh non-custodial signing. |
| **R19-05** | **Time-Travel Trace Debugger or `/metrics` endpoint leaking API keys or user PII** | High | Every `ExecutionStepFrame` is scrubbed via `redactSensitiveText` before persistence; `/metrics` exposes only aggregate numeric counters/histograms with bounded low-cardinality labels (never prompts, arguments, or DIDs). |
| **R19-06** | **Concordium PLL timeline shifting** | Low | `PllEscrowTransport` isolates the future native PLL wire binding behind a clean interface with an offline simulator so Phase 19 ships zero custom smart contracts and zero external release dependency. |
| **R19-07** | **Parked Concordium Website ID specification** | Low (Parked) | Kept cleanly parked awaiting Concordium's official specification. |
