<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Federated Cross-Org A2A Economy, Signed Marketplace, Verifier-Gated Escrow & Enterprise Compliance Packs (`v2.3.0`)

Phase 15 (`v2.3.0`) extends Agent OS Protocol from a single organization's multi-user swarm into an **inter-organizational, cryptographically accountable Agent Economy & Enterprise Ecosystem** — while preserving strictly non-custodial key ownership, zero-PII privacy, and zero-CLI Desktop ergonomics.

---

## 1. Federated Cross-Org A2A Discovery & Verifiable Handoffs (`AO-15A`)

Independent Lobbies (Org A ↔ Org B) discover and hire external specialist agents over standard A2A/MCP envelopes without sharing internal vaults or secrets:

- **Signed CIS-8004 Agent Cards (`packages/protocol-core/src/federation.ts`):** Every external agent advertises its `did:ccd:` identity, capabilities, `x402` pricing, and `IEEE 7012 / ePD 5(3)` privacy disclosure signed with Ed25519 or ES256 and verified offline via `verifyFederatedAgentCard()`.
- **SSRF-Guarded HTTPS Transport (`packages/lobby-server/src/federation-routes.ts`):** `validateFederationEndpointUrl()` enforces `https://` in production and blocks RFC1918 private IPs, cloud metadata endpoints (`169.254.169.254`), `.local` hostnames, and unopted loopback addresses.
- **Zero-Secret Boundary:** Cross-org handoff offers carry `DecisionReceipt`s, `x402TermsDigest`, `consentReceiptDigest`, and an immutable `verifierContractSha256` — any secret-bearing field or credential pattern is rejected fail-closed (`SECRET_MATERIAL_FORBIDDEN`).

---

## 2. Signed Skill, Agent, Verifier & Blueprint Marketplace (`AO-15B`)

Authors sign and publish reusable Skills, Agent Templates, Verifier Packs, and `.agent-os-setup.json` Blueprints using canonical `agent-os-package/v1` manifests (`packages/protocol-core/src/marketplace-manifest.ts`):

- **Offline Signature + Static Safety Verification:** `verifyMarketplacePackage()` checks the publisher's Ed25519/ES256 signature (`did:ccd:` / Passkey key), SHA-256 artifact digest, and static safety rules (`analyzeMarketplaceArtifactSafety()` — rejecting prompt-injection / exfiltration patterns and dangerous shell primitives).
- **CLI & Desktop Panel Browser:**
  ```bash
  agent-os marketplace sign --kind skill --id my-skill --file SKILL.md --key publisher.pem --out manifest.json
  agent-os marketplace verify --manifest manifest.json --file SKILL.md
  ```
  The Desktop & Local Panel **Marketplace** tab (`agent-os-panel/tabs/marketplace-browser.js`, `/api/marketplace/*`) verifies every package offline before installation and fails closed (`403`) on unsigned, tampered, or unsafe artifacts.

---

## 3. Verifier-Gated x402 Escrow & M-of-N Dispute Settlement (`AO-15C`)

`@agent-os-protocol/concordium-commerce` (`packages/concordium-commerce/src/verifier-escrow.ts`) binds commercial settlement directly to independent verification:

- **Immutable State Machine:** `draft` → `locked` → `verifying` → `released` | `disputed` → `refunded` | `settled_by_arbitration`.
- **No Self-Claimed Payouts:** Locking escrow binds buyer `DecisionReceipt`(s) and `onChainMemoHash` to an immutable `verifierContractSha256`. Swapping the verifier contract (`VERIFIER_CONTRACT_MISMATCH`) or submitting a forged verdict (`FORGED_VERDICT`) fails closed.
- **Automated Release & M-of-N Arbitration:** Passing the independent `TaskVerifierContract` (`VerificationVerdict.passed === true`) releases settlement automatically; disputed deliveries route to M-of-N distinct human arbitrators co-signing canonical `computeDisputeTermsDigest()` backed by tamper-evident `.agent-os-audit.json` evidence.

---

## 4. Enterprise Compliance Packs, Policy-as-Code & Secret-Redacted SIEM (`AO-15D`)

> **Important Scope Notice:** Compliance Evidence Packs are **technical evidence artifacts only** that organize cryptographic receipts, verifier verdicts, refusal logs, and consent records to support formal audits. They do **not** constitute automated legal certification or replace accredited third-party auditors or legal counsel.

- **Regulatory Evidence Packs (`packages/protocol-core/src/compliance-packs.ts`):**
  ```bash
  agent-os compliance export --profile all --org org-enterprise --out compliance-pack.json
  agent-os compliance verify compliance-pack.json
  ```
  Maps cryptographic evidence onto **EU AI Act** (Art. 9 Risk Management, Art. 12 Record-Keeping, Art. 14 Human Oversight), **ISO/IEC 27001** (A.5.15, A.8.15), and **SOC 2** (CC6.1, CC7.2, CC8.1) controls with fail-closed SHA-256 tamper verification and secret/raw-PII blocking.
- **Policy-as-Code (`packages/lobby-server/src/policy-as-code.ts`):** Evaluates built-in declarative `PolicyRuleSet`s with structured `policy_refusal` records and supports SSRF-guarded external OPA/Rego HTTP policies (`evaluateExternalOpaPolicy()`).
- **Secret-Redacted SIEM Streaming (`packages/lobby-server/src/siem-sink.ts`):** `EnterpriseSiemDispatcher` delivers redacted telemetry to `splunk-hec`, `datadog-logs`, `otlp-http`, and HMAC-SHA256 `signed-webhook` sinks with retry.

---

## 5. Rootless Cross-Platform OS Process Sandbox Tier (`AO-15E`)

Workspace tool execution supports an opt-in physical OS confinement tier (`AGENT_OS_SANDBOX_TIER=snapshot|os-native|os-native-strict|container`) with zero root daemon required (`packages/adapters/src/os-process-sandbox.ts`, `apps/desktop/src-tauri/src/os_sandbox.rs`):

| OS | Rootless Backend | Confinement Guarantees |
| :--- | :--- | :--- |
| **macOS** | Seatbelt (`sandbox-exec`) | `(deny default)`, RW strictly inside workspace + temp dir, explicit deny on `~/.ssh`, `~/.aws`, `Library/Keychains`, `.ccd-wallet`, `local-wallet.vault.json`, mandate-toggled `(deny network*)` |
| **Linux** | `bubblewrap` (`bwrap`) | `--unshare-pid`, `--die-with-parent`, `--ro-bind` system libs, `--tmpfs /tmp`, `--bind` workspace root only, `--unshare-net` when network denied |
| **Windows** | Win32 Job Object + Restricted Token | `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, clamped memory/process bounds, `restrictedToken: true`, secret-stripping environment sanitizer |

- **Fail-Closed Strict Mode:** `os-native-strict` returns `OS_SANDBOX_BACKEND_UNAVAILABLE` with actionable OS install guidance whenever the native backend is missing — never silently downgrading to unconfined execution.
- **Diagnostics:** Inspect live isolation tier via `agent-os doctor [--json]` or Local Panel `GET /api/ops/sandbox-status`.

---

## Verification Suite

```bash
npm run build-sdk
npm run typecheck-scripts
npm run verify-federated-a2a
npm run verify-signed-marketplace
npm run verify-escrow-settlement
npm run verify-compliance-packs
npm run verify-os-sandbox
npm run verify-phase15-e2e
```
