<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 29.2.0 (`AO-29C`) — Hardware FIDO2 / Biometric Passkey Receipts & Air-Gapped QR Ceremony

## Objective
Bring physical human-presence cryptographic proof (`YubiKey` / Touch ID / Face ID) and zero-network offline QR signing to high-stakes autonomous agent approvals across all 4 governance SDKs and the Browser Auditor Portal.

## Deliverables
- Normative WebAuthn/FIDO2 receipt verification (`scheme: 'webauthn-fido2-es256'`) across **TypeScript, Go, Rust, Python, and Browser Auditor Portal**:
  - Verifies `authenticatorData` (`rpIdHash === sha256(expectedRpId)`, `UP=1`, `UV=1` for hardware/biometric tiers, monotonic `signCount` anti-cloning), `clientDataJSON.type === "webauthn.get"`, `clientDataJSON.challenge === base64url(sha256(payload_digest))`, and P-256 ES256 signature over `authenticatorData || sha256(clientDataJSON)`.
  - Shared positive & negative golden vectors (`spec/v2/vectors/webauthn-fido2-vectors.json`) enforcing `WEBAUTHN_RP_ID_MISMATCH`, `WEBAUTHN_UV_REQUIRED`, `WEBAUTHN_CHALLENGE_MISMATCH`, `WEBAUTHN_SIGN_COUNT_ROLLBACK`, and `WEBAUTHN_SIGNATURE_INVALID`.
- **Air-Gapped Animated Multi-Frame QR Co-Signing Codec** (`packages/protocol-core/src/airgap-qr-ceremony.ts`):
  - Deterministic `encodeAirGapQrFrames` / `decodeAirGapQrFrames` (`aosqr1:<idx>/<total>:<crc32>:<chunk>`) with whole-payload SHA-256 verification (`QR_FRAME_CORRUPTED`, `QR_PAYLOAD_DIGEST_MISMATCH`) wired into Desktop/Panel and Mobile Companion PWA (`apps/lobby-web/companion.html`).
- Verification gate: `agent-os/scripts/verify-hardware-and-qr-signing.ts` (`npm run verify-hardware-and-qr-signing`).
