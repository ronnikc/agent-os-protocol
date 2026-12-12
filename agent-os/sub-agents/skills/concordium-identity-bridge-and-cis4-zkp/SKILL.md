Title: Concordium Identity Bridge & CIS-4 ZKPs
Keywords: identity-evidence-bridge, persona-signature-hmac, eudi-sd-jwt-vc, google-apple-mdl, cis4-credential-status, web3id-proof-request, ccd-ext-id-handoff-jwt
Agents: concordium-identity-bridge-architect, identity, privacy-engineer, wallet-security-architect
When to use: Bridge Persona KYC, EUDI PID, and Google or Apple mDL credentials into zero-PII Concordium CIS-4 Web3 ID ZKPs and Stage 2 Native Concordium IdP handoffs.
Version: 1.1.0
Last updated: 2026-12-12

# Concordium Identity Bridge & CIS-4 ZKPs

## Overview

Bridge Persona KYC, EUDI PID, and Google or Apple mDL credentials into zero-PII Concordium CIS-4 Web3 ID ZKPs and Stage 2 Native Concordium IdP handoffs.

## Workflow

1. **Validate Security & Protocol Preconditions:** Confirm pinned trusted signers or Concordium on-chain root of trust, zero-PII guards, and non-custodial key boundaries.
2. **Implement Against Normative Schemas:** Use canonical JSON serialization, domain-separated digests, and strict fail-closed error codes.
3. **Verify End-to-End Offline & Cross-Language:** Run deterministic positive and negative vectors across all targeted runtimes and SDKs.

## Quality Gate

- `npm run verify-identity-bridge && npm run verify-persona-sandbox-demo` passes 100% cleanly
- Zero secret material or raw PII persisted in bundles, logs, or on-chain commitments
- Zero dependency security advisories across npm, Cargo, Go, and Python

## Chain Metadata

```yaml
slug: concordium-identity-bridge-and-cis4-zkp
stage: S4
suggested_next:
  - verification-gate
```
