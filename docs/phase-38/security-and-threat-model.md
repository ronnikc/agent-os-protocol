<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 38 | Security & Threat Model

[Phase overview](README.md) · [Architecture](architecture.md) · [Acceptance & Testing](acceptance-and-testing.md)

## 1. Three Distinct Credentials Model

Phase 38 enforces strict separation between three credentials. **No single credential authorizes a fund transfer by itself.**

| Credential | Purpose | What It Cannot Do Alone |
|---|---|---|
| **Main Owner Wallet** | Proves agent ownership, authorizes pairing and policy changes | Cannot unlock a local encrypted payer vault or sign autonomously as the payer |
| **Vault Passphrase** | Decrypts the local `.aos-vault.json` / IndexedDB encrypted copy | Cannot bypass owner pairing, Spend Control limits, or per-operation confirmation |
| **OS Device Auth** (Windows Hello / Touch ID / OS Keychain) | Releases locked local access on an enrolled device | Cannot export raw keys, approve from a notification, or authorize unreviewed spend |

## 2. Threat Matrix & Required Controls

| Threat / Risk | Affected Sprints | Required Control |
|---|---|---|
| **Origin spoofing / popup hijacking** | `38.0.1`, `38.0.4` | Allowlist exact Launch origins; validate `event.origin`, `window.opener` identity, single-use `nonce`, and short expiry; keep `frame-ancestors 'none'` and `X-Frame-Options: DENY`. |
| **Tampered vault `publicMetadata`** | `38.0.2`, `38.0.3` | Enforce `__authenticatedMeta` inside AES-256-GCM ciphertext (`wallet-core.js`); reject mismatches in `network`, `ownerAccountAddress`, or `dedicatedAccountAddress`. |
| **Weakened legacy backup verification** | `38.0.2` | Never edit `backupVerified: false` inside a legacy `.aos-vault.json`. Store local verification records keyed by exact SHA-256 content hash, verifying full network/owner/account/key/recovery-type/on-chain authority match. |
| **Silent destructive wallet replacement** | `38.0.3` | Keep named wallets separated in IndexedDB v2. Reject address-only matching. Stage switches showing both accounts; aborting or failing restore leaves active wallet and grants unchanged. Revoke cross-tab grants only after atomic commit (`tx.oncomplete`). |
| **Double payment or uncertain-outcome resend** | `38.0.6`, `38.0.7`, `38.0.10` | Validate and unlock *both* buyer and sponsor before either signs. Persist opaque order reference and pre-broadcast `txHash` atomically in a single persistent journal. Hold uncertain attempts (`submitted_uncertain`); reconcile via read-only finality queries; never auto-resubmit. |
| **Unauthorized artifact recovery** | `38.0.7` | Require authenticated buyer proof for `GET /x402/artifacts/:id` (`0 CCD` additional cost, no provider re-run). Deny sponsor or unrelated callers with `404`. Return `202` hold for missing post-finality artifacts. |
| **Double-tap / stale mobile checkout** | `38.0.6` | Disable confirm buttons during flight, bind idempotency keys to immutable quote terms, re-check quote expiry and fee cap before signing, and preserve drafts cleanly across mobile app switches. |
| **Key exposure to AI agents or webview** | `38.0.8`, `38.0.9` | Keep signing keys strictly inside native Rust/keychain boundary (desktop) or isolated wallet origin RAM (web). Never pass keys, passphrases, or operator secrets into agent environments, logs, prompts, or webview storage. |
| **Notification clickjacking / background signing** | `38.0.9` | OS notifications are alerts only — **never approve from a notification**. Deep links open the private approval window in review-only mode. Require explicit per-operation approval, immediate re-lock after one signature, and re-lock on device lock, sleep, idle timeout, and restart. |
| **External x402 gateway hijack / term drift** | `38.0.10` | Strict endpoint and HTTP method allowlist; reject redirects; bind request body digest, network, recipient, sponsor, quote expiry, and exact CCD debit; hold uncertain dual-leg settlements without retry. |
| **Malicious or prompt-injected `SKILL.md`** | `38.0.10` | Treat external skills (including forthcoming partner `SKILL.md` files) as untrusted tool-selection text. Skills cannot approve spend, expand allowlists, disable quotes, or bypass Spend Control. |
| **CAIP-2 network confusion** | `38.0.2`, `38.0.7`, `38.0.10` | Always map vault `ccd:mainnet` / `ccd:testnet` identifiers through `toSpecCaip2Network()` and verify the pinned Concordium genesis hash before signing. |

## 3. Separate Operational Security Workstream

A separate, private zero-downtime key-rotation runbook covering external operational verification services is maintained **outside this public repository** under owner-only access controls. It contains no changes to the public Agent OS Protocol codebase or release pipeline, and no production rotation or credential modification may be executed without separate explicit owner authorization.
