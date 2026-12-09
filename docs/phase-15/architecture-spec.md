<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 15 Architecture Specification (`v2.3.0`)

## 1. Federated Cross-Org A2A Protocol (`@agent-os-protocol/protocol-core`, `@agent-os/lobby-server`)

Independent Agent OS Lobbies (Org A and Org B) collaborate across organizational boundaries without sharing credentials, databases, or internal rooms:

1. **Discovery (`GET /.well-known/agent-os-federation.json` + CIS-8004 Registry):**
   - Publishes opted-in external specialist Agent Cards anchored to verified `did:ccd:` identities, supported A2A/MCP capabilities, `x402` pricing tables, and required `IEEE 7012 / ePD 5(3)` consent disclosures.
2. **Pre-Task Negotiation Envelope (`FederatedHandoffOffer`):**
   - Buyer Lobby (Org A) verifies Seller Agent Card signature + revocation status fail-closed, verifies consent terms (`ConsentNegotiationResult`), locks commercial quote digest (`computeCommerceQuoteTermsDigest`), and attaches Buyer's signed `DecisionReceipt` (or M-of-N quorum).
3. **Verifiable Cross-Org Execution:**
   - Seller Lobby (Org B) runs the agreed task inside its own isolated workspace/sandbox and returns ONLY the declared output artifact + signed `VerificationVerdict` (zero internal org chat/memory/secret leakage).
   - Strict SSRF & outbound allowlist enforcement: federation endpoints require HTTPS (loopback allowed strictly in dev/test), `redirect: 'error'`, and block private/metadata IP ranges.

---

## 2. Cryptographically Signed Marketplace (`agent-os-package/v1`)

Any Skill Pack, Agent Template, Verifier Pack, or `.agent-os-setup.json` Blueprint can be published to a static JSON/Git/HTTP registry as a signed manifest:

```ts
export interface SignedMarketplaceManifest {
  schema: 'agent-os-package/v1';
  packageId: string;
  kind: 'skill' | 'agent' | 'verifier' | 'blueprint';
  version: string;
  publisherDid: string;          // verified did:ccd: or Passkey thumbprint
  artifactSha256: string;        // exact archive/JSON digest
  safetyScore: number;           // deterministic static lint score (0-100)
  x402Price?: { asset: string; amount: string; recipient: string };
  signature: {
    scheme: 'concordium-account' | 'es256' | 'ed25519';
    value: unknown;
    signedAt: string;
  };
}
```

- **Fail-Closed Verification Before Install:** Installing any Marketplace package verifies (1) `artifactSha256` match, (2) publisher cryptographic signature, (3) `validateSkillRecord()` static lint (zero secrets, zero unsafe shell pipes), and (4) explicit human confirmation modal showing requested permissions/verifiers.

---

## 3. Verifier-Gated x402 Escrow State Machine (`@agent-os-protocol/concordium-commerce`)

Extends Phase 2–10 x402 payment receipts with deterministic, verifier-gated escrow:

```
draft -> locked (DecisionReceipt + on-chain memo hash)
      -> verifying (artifact delivered; mutually agreed TaskVerifierContract executes)
      -> released (VerificationVerdict.passed === true -> automated CCD/PLT settlement)
      -> disputed (VerificationVerdict.passed === false or timeout -> M-of-N human arbitration with .agent-os-audit.json)
      -> refunded (arbitrator quorum DecisionReceipt returns locked funds to buyer)
```

- No LLM can trigger `released` unilaterally; release requires either an automated `VerificationVerdict (passed: true)` matching the pre-committed `verifierContractSha256`, or a signed M-of-N arbitrator `DecisionReceipt`.

---

## 4. Enterprise Compliance Packs & Policy-as-Code / SIEM

### 4.1 Regulatory Evidence Pack Exporter (`exportComplianceEvidencePack`)
Compiles existing tamper-evident `.agent-os-audit.json` artifacts into structured, auditor-ready control matrices:
- **EU AI Act:** Art. 9 (risk/mandate controls & `CapabilityRefusalRecord`s), Art. 12 (tamper-evident hash-chained logging), Art. 14 (human oversight via cryptographic `DecisionReceipt`s & M-of-N quorums).
- **ISO 27001 / SOC 2:** Access control (Org RBAC & EUDI/Concordium verification), change management (`VerificationVerdict`s + Sandbox diffs), privacy (`AesirX CMP` & `ePD 5(3)` consent receipts, zero raw PII).
- Includes an offline `agent-os compliance verify <pack.json>` CLI command returning exit `0` only if every referenced receipt, chain hash, and secret-free check passes.

### 4.2 Policy-as-Code & SIEM Streaming
- Declarative `PolicyRuleSet` (`policy-rules.json` + optional external OPA/Rego HTTP evaluator behind loopback/HTTPS SSRF guards) runs as a pre-commit hook alongside `MandatePolicyHook`.
- Secret-redacted real-time event streaming over OTLP / signed HTTPS webhooks into enterprise SIEMs (Splunk HEC, Datadog Logs, Microsoft Sentinel).

---

## 5. Rootless Cross-Platform OS Process Sandbox Tier

Adds an opt-in `os-native` isolation tier inside `@agent-os/adapters` / Desktop runtime alongside `LocalSnapshotSandbox` and Docker/Podman — strictly **rootless** (zero privileged system daemon required):

| Platform | Rootless Mechanism | Enforced Boundaries |
| :--- | :--- | :--- |
| **macOS** | Seatbelt (`sandbox-exec -f <private-profile>`) | Explicit workspace read/write root, denied `~/.ssh`, `~/.aws`, OS Keychain, and Vault dirs, optional no-network flag |
| **Windows** | Win32 Job Objects + Restricted Token / AppContainer wrapper | Memory/CPU/process-tree limits, stripped elevated privileges, sanitized env, kill-on-close guarantee |
| **Linux** | Rootless `bubblewrap` (`bwrap`) / user namespaces | Bind-mounted workspace root only, isolated `/tmp`, `--unshare-net` when offline, read-only system libs |

When `sandboxTier: 'os-native-strict'` is requested on a host lacking the native primitive, execution **fails closed** with clear install diagnostics (never silently downgrading to unconfined shell).
