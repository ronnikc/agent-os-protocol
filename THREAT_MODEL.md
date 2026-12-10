<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Protocol — Threat Model (`THREAT_MODEL.md`)

This document is the canonical security boundary reference consumed by the Security Specialist (`agent-os/sub-agents/agents/security.md`) and the deterministic multi-pass code audit harness (`agent-os audit code`).

---

## 1. Protected Assets

1. **Non-Custodial Signing Keys:** Operator Ed25519/Passkey/Concordium private keys (OS Keychain / AES-256-GCM + scrypt encrypted local vault). Must NEVER leave the local device, enter LLM context, appear in logs/audit bundles, or be minted by an Org Admin on behalf of an employee (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`).
2. **Human Governance Authority (`DecisionReceipt` & M-of-N Quorums):** Canonical `terms_digest`-bound cryptographic receipts gating destructive mutations, skill promotion, steering, and financial spend. Must NEVER be bypassed by voice-only input (`VOICE_CANNOT_SIGN`), bare SSO (`CRYPTOGRAPHIC_RECEIPT_REQUIRED`), or workload tokens (`WAG_CANNOT_REPLACE_HUMAN_RECEIPT`).
3. **Autonomous Commerce Funds & Settlement Integrity:** Concordium CCD/PLT payments, x402 facilitator routing, EU Reg 2024/886 Verification of Payee (`VoP`), Pay-Once idempotency (`PAYABLE_ALREADY_PAID`), and Proof-of-Delivery Merkle escrow release.
4. **Tamper-Evident Audit & Compliance Archives:** Hash-chained `.agent-os-audit.json`, EU AI Act / ISO 27001 / SOC 2 Compliance Packs, optional Hybrid PQ co-signatures (`ML-DSA-65` FIPS-204), and zero-PII/zero-secret E2EE Sync (`SYNC_SCOPE_FORBIDDEN`).
5. **Host Workstation & Sandbox Isolation:** OS-native read-only/egress-denied process sandboxes, loopback-only Panel/CDP/Local Model services (`LOCAL_MODEL_LOOPBACK_ONLY`), and Marketplace signed `agent-os-package/v1` packs (`PACK_SIGNATURE_INVALID`).

---

## 2. Trust Boundaries & Mandatory Invariants

| Boundary | Threat / Attacker Profile | Non-Negotiable Sink Invariant |
| :--- | :--- | :--- |
| **External HTTP / Webhook / JWKS / VoP / Facilitator URLs** | SSRF against `169.254.169.254`, `127.0.0.1`, RFC1918, or credentialed URLs | Every outbound URL MUST pass `validateFacilitatorUrl()` or `validateWagEndpointUrl()` at the sink before `fetch()`. |
| **MCP / ACP / Governance Bridge & WAG Auth** | Forged JWT (`alg: "none"`, wrong `typ`), untrusted `iss`, `jti` replay, unapproved mutating tool call | Enforce `typ === "oauth-wag+jwt"`, allowlist `ES256`/`EdDSA`, explicit `trustedIssuers[]`, atomic `jti` replay cache, and Stage 3 human `DecisionReceipt` on all mutations. |
| **Subprocess & Local Tool Execution** | OS command injection, path traversal, env secret leakage | Never spawn with `shell: true` on untrusted args; scrub secrets via `buildSanitizedToolEnv()`; confine inside OS sandbox. |
| **Untrusted External Text (Web, GitHub, MCP Outputs)** | Indirect prompt injection hijacking tool calls or exfiltrating secrets | Pass untrusted outputs through `InboundPromptFirewall` (`scanAndSanitizeUntrustedInput`) and secret redaction (`redactSensitiveText`). |
| **Commerce / VoP / `payable_registry_v3`** | Impostor payee, cooling-off bypass, double-pay on timeout retry, TOCTOU amount/payee swap | Enforce `evaluatePayeeVerificationGate()` (`payable === true` on `MATCH`, human `DecisionReceipt` on `CLOSE_MATCH`, hard block `NO_MATCH`/`UNVERIFIED`) + `PayOnceIdempotencyLedger` before signing. |
| **Logs, Telemetry, `/metrics`, Audit Bundles & E2EE Sync** | Accidental leakage of API keys, private keys, session tokens, or raw PII | Strip/redact secrets at every sink; reject raw secret material fail-closed (`SECRET_MATERIAL_FORBIDDEN`, `SYNC_SCOPE_FORBIDDEN`). |
| **Eval Ablation & Security Patches** | Removing governance checks or weakening auth to pass tests | Immutable governance gates carry `removable: false` (`GOVERNANCE_ABLATION_FORBIDDEN`, `PATCH_WEAKENS_SECURITY_GATE`). |

---

## 3. Out-of-Scope / Explicit Assumptions

* Compromised local OS kernel or root physical access on the operator’s own workstation is outside software sandbox guarantees (mitigated via hardware Passkeys / Concordium Browser Wallet external signing).
* Third-party smart contract correctness (`payable_registry_v3`) is verified on-chain by Concordium validators and pre-checked by Agent OS fail-closed gates (`-5`, `-28..-36`), while Agent OS itself authors zero custom Rust/WASM smart contracts.
