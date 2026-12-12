Title: Hardware FIDO2 Signing & Air-Gapped QR Ceremonies
Keywords: webauthn-fido2-es256, biometric-uv-flag, monotonic-signcount, airgap-multi-frame-qr, aosqr1-crc32, offline-companion-signing, hardware-security-key
Agents: hardware-signing-and-passkey-engineer, wallet-security-architect, security
When to use: Verify hardware WebAuthn/FIDO2 biometric DecisionReceipts across TS, Go, Rust, Python, and browsers, and run animated multi-frame air-gapped QR signing ceremonies.
Version: 1.1.0
Last updated: 2026-12-12

# Hardware FIDO2 Signing & Air-Gapped QR Ceremonies

## Overview

Verify hardware WebAuthn/FIDO2 biometric DecisionReceipts across TS, Go, Rust, Python, and browsers, and run animated multi-frame air-gapped QR signing ceremonies.

## Workflow

1. **Validate Security & Protocol Preconditions:** Confirm pinned trusted signers or Concordium on-chain root of trust, zero-PII guards, and non-custodial key boundaries.
2. **Implement Against Normative Schemas:** Use canonical JSON serialization, domain-separated digests, and strict fail-closed error codes.
3. **Verify End-to-End Offline & Cross-Language:** Run deterministic positive and negative vectors across all targeted runtimes and SDKs.

## Quality Gate

- `npm run verify-hardware-and-qr-signing` passes 100% cleanly
- Zero secret material or raw PII persisted in bundles, logs, or on-chain commitments
- Zero dependency security advisories across npm, Cargo, Go, and Python

## Chain Metadata

```yaml
slug: hardware-fido2-and-airgapped-qr-signing
stage: S4
suggested_next:
  - verification-gate
```
