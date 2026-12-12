<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 29 Risk & Gaps Register (`R29-01`–`R29-10`)

| ID | Risk / Gap | Severity | Mitigation |
|---|---|---|---|
| `R29-01` | Breaking removal of deprecated unpinned Go/Rust verifiers surprises `v3.x` integrators | High | Publish explicit [v3 → v4 Migration Guide](migration-v3-to-v4.md) with 1-line drop-in replacements (pinned key or `concordium.NewMainnetVerifier()` / `ConcordiumOnChainVerifier::mainnet()`) and clear compiler guidance. |
| `R29-02` | WebAuthn/FIDO2 receipt verification bypassed via RP-ID spoofing, missing `UV` flag, or cloned authenticator replay | Critical | Strictly verify `sha256(expectedRpId) === authenticatorData.rpIdHash`, enforce `UP=1` and `UV=1` for hardware/biometric tiers, verify `clientDataJSON.challenge === base64url(sha256(payload_digest))`, and enforce monotonic `signCount`. |
| `R29-03` | Air-gapped QR multi-frame injection or frame truncation | High | Every QR frame carries deterministic index/total + CRC32 checksum, and reassembly verifies whole-payload SHA-256 digest before handing off to signature verification (`QR_FRAME_CORRUPTED`, `QR_PAYLOAD_DIGEST_MISMATCH`). |
| `R29-04` | `AgentPassport` track-record inflation or Sybil reputation farming | High | Passport `trackRecord` binds a Merkle root of cryptographically signed `ExecutionAttestation`s and Concordium CIS-8004 / human root anchor; revocations fail closed immediately (`PASSPORT_REVOKED`). |
| `R29-05` | Sealed-bid RFQ quote front-running or unverified seller substitution | High | Quotes use commit-reveal hashes prior to award, verify `AgentPassport` + seller badge + PayOnce EU VoP before lock, and bind final `AutonomousTradeReceipt` to immutable `verifierContractSha256`. |
| `R29-06` | Natural-Language-to-Policy compiler tricked by adversarial prompt into weakening governance | Critical | Deterministic rule grammar (no unguarded LLM eval) piped through `PolicySimulator` enforcing `POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`, `POLICY_CANNOT_DOWNGRADE_PQ`, and `NL_POLICY_AMBIGUOUS_REJECTED`; human signed receipt required to activate compiled policy. |
| `R29-07` | Live Red-Team Arena executes destructive mutations against user's real workspace | Critical | Red-Team probes run exclusively against an ephemeral in-memory / isolated sandbox clone of the workspace policy—never mutating real files, live wallets, or production endpoints. |
| `R29-08` | `Open Protocol v2.0` breaks verification of archived `v1.0`–`v1.2` enterprise audit bundles | Critical | All 4 SDKs and Browser `/verify` auto-detect schema version and maintain 100% backward-compatible `v1.0`, `v1.1`, and `v1.2` verification alongside `v2.0` (verified in CI conformance suite). |
| `R29-09` | Expanding roster from `100 → 112` degrades `SmartDispatch` accuracy or creates overlapping agent definitions | Medium | Gate `AO-29G` on `agent-os roster audit` (0 dangling/orphan skills, bounded Jaccard overlap) and `verify-smart-dispatch-112` (`>= 98%` top-1/top-3 accuracy, `< 3 ms` p95). |
| `R29-10` | Browser `/try/#mission-control`, `/try/#passport`, or `/verify` introduces external CDN or secret leakage | High | Enforce strict CSP (`default-src 'self'`, zero external CDNs), zero raw PII persistence, and automated regression checks in `verify-ui` and `verify-phase29-e2e`. |
