Title: Federated Cross-Org A2A Economy, Signed Marketplace, Verifier-Gated Escrow, Enterprise Compliance Packs & Rootless OS Sandbox
Keywords: federated-a2a, cis-8004, signed-marketplace, agent-os-package, verifier-escrow, x402-escrow, m-of-n-arbitration, compliance-packs, eu-ai-act, iso-27001, soc2, policy-as-code, opa, siem-streaming, os-sandbox, seatbelt, bubblewrap, windows-job-object
Agents: commerce-payments, lobby-architect, security, identity, privacy-engineer, infrastructure, boss-agent
When to use: When connecting independent Agent OS Lobbies (Org A <-> Org B) over signed CIS-8004 Agent Cards, publishing or installing cryptographically signed Marketplace packages (`agent-os-package/v1`), configuring verifier-gated CCD/PLT escrow and M-of-N dispute arbitration, exporting EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs or Policy-as-Code / SIEM sinks, or hardening local execution with rootless OS process sandboxing (`os-native` / `os-native-strict`).
Version: 1.1.0
Last updated: 2026-12-08

Operate and verify Phase 15 inter-organizational A2A commerce, signed community distribution, verifier-gated settlement, enterprise regulatory evidence exports, and rootless OS-level process confinement.

---

## Core Architecture

1. **Federated Cross-Org A2A Discovery & Handoffs (`packages/protocol-core/src/federation.ts`, `packages/lobby-server/src/federation-routes.ts`)**
   - Publishes and verifies signed CIS-8004 `did:ccd:` Agent Cards (`GET /api/v1/agent-lobby/federation/discover`) over SSRF-guarded HTTPS (`validateFederationEndpointUrl` blocks plain HTTP, RFC1918 private IPs, cloud metadata endpoints, and unopted loopback).
   - Negotiates commercial (`x402`) and privacy (`IEEE 7012 / ePD 5(3)`) terms prior to execution, attaches buyer `DecisionReceipt`s + `TaskVerifierContract` SHA-256 digest (`POST /api/v1/agent-lobby/federation/handoff`), and rejects internal secret fields (`SECRET_MATERIAL_FORBIDDEN`).

2. **Signed Skill, Agent, Verifier & Blueprint Marketplace (`packages/protocol-core/src/marketplace-manifest.ts`, `agent-os/scripts/marketplace-cli.ts`, `agent-os/scripts/panel-routes/marketplace-routes.ts`)**
   - Uses canonical `agent-os-package/v1` manifests signed with publisher Ed25519 / ES256 (`did:ccd:` / Passkey) keys and verified offline (`verifyMarketplacePackage`) alongside static safety analysis (`analyzeMarketplaceArtifactSafety`).
   - CLI `agent-os marketplace sign|verify` and Panel **Marketplace** browser (`marketplace-browser.js`) block unsigned, tampered, or unsafe packages fail-closed (`403`) before installation.

3. **Verifier-Gated x402 Escrow & M-of-N Dispute Settlement (`packages/concordium-commerce/src/verifier-escrow.ts`)**
   - `VerifierGatedEscrowEngine` enforces `draft -> locked -> verifying -> released | disputed -> refunded | settled_by_arbitration`.
   - Locks CCD/PLT funds with buyer `DecisionReceipt`(s) bound to an immutable `verifierContractSha256`; automatically releases only on independent `TaskVerifierContract` pass (`passed: true`), rejects swapped contracts (`VERIFIER_CONTRACT_MISMATCH`) or forged verdicts (`FORGED_VERDICT`), and routes disputes to M-of-N arbitrator co-signatures backed by `.agent-os-audit.json` evidence.

4. **Enterprise Compliance Packs, Policy-as-Code & Secret-Redacted SIEM (`packages/protocol-core/src/compliance-packs.ts`, `packages/lobby-server/src/policy-as-code.ts`, `packages/lobby-server/src/siem-sink.ts`)**
   - `exportComplianceEvidencePack()` & `verifyComplianceEvidencePack()` (`agent-os compliance export|verify`) map cryptographic receipts, verdicts, refusals, EUDI attestations, and consent receipts to **EU AI Act (Art. 9/12/14)**, **ISO/IEC 27001**, and **SOC 2** controls with a mandatory `TECHNICAL EVIDENCE ARTIFACT ONLY` disclaimer (never automated legal certification) and fail-closed PII/secret rejection.
   - `evaluateLocalPolicyRuleSet()` / SSRF-guarded `evaluateExternalOpaPolicy()` enforce declarative policy hooks; `EnterpriseSiemDispatcher` streams secret-redacted events to Splunk HEC, Datadog Logs, OTLP HTTP, and HMAC-signed webhooks with retry.

5. **Rootless Cross-Platform OS Process Sandbox Tier (`packages/adapters/src/os-process-sandbox.ts`, `apps/desktop/src-tauri/src/os_sandbox.rs`)**
   - Opt-in rootless confinement (`snapshot` | `os-native` | `os-native-strict` | `container`): macOS Seatbelt (`sandbox-exec` denying `~/.ssh`, `~/.aws`, Keychains, and Concordium vaults), Linux rootless `bubblewrap` (`bwrap --unshare-pid --die-with-parent --unshare-net`), and Windows Job Objects (`KILL_ON_JOB_CLOSE`, memory/process bounds, Restricted Token, sanitized env).
   - `os-native-strict` fails closed (`OS_SANDBOX_BACKEND_UNAVAILABLE`) with OS install recipes rather than silently downgrading; surfaced in `agent-os doctor` and `GET /api/ops/sandbox-status`.

---

## Workflow

1. **Discover & verify external partner** — fetch partner federation descriptor over HTTPS, verify CIS-8004 Agent Card signature, and negotiate x402 quote + IEEE 7012 consent terms.
2. **Verify Marketplace artifacts offline** — run `agent-os marketplace verify` (or Panel `/api/marketplace/install`) to confirm Ed25519/ES256 publisher signature, SHA-256 hash, and static safety before enabling any skill, agent, verifier, or blueprint.
3. **Lock & settle verifier-gated escrow** — bind buyer `DecisionReceipt`(s) to `verifierContractSha256`; release strictly on independent verifier pass or resolve disputes via M-of-N arbitrator quorum.
4. **Confine execution & emit compliance evidence** — run untrusted/cross-org tasks with `AGENT_OS_SANDBOX_TIER=os-native-strict`, evaluate Policy-as-Code rules, stream redacted SIEM events, and export/verify regulatory evidence packs via `agent-os compliance export|verify`.

---

## Input Schema

```yaml
remote_lobby_url: "https://partner-lobby.example (HTTPS required; loopback test-only)"
marketplace_package: "agent-os-package/v1 manifest + artifact"
escrow_verifier_contract: "TaskVerifierContract (immutable verifierContractSha256)"
compliance_framework: "eu-ai-act | iso-27001 | soc2 | all"
sandbox_tier: "snapshot | os-native | os-native-strict | container"
```

## Output Schema

```yaml
status: "verified | blocked"
federation_card_verified: true
marketplace_signature_valid: true
escrow_state: "locked | released | disputed | refunded | settled_by_arbitration"
compliance_pack_valid: true
sandbox_rootless: true
verification_commands:
  - "npm run build-sdk"
  - "npm run verify-federated-a2a"
  - "npm run verify-signed-marketplace"
  - "npm run verify-escrow-settlement"
  - "npm run verify-compliance-packs"
  - "npm run verify-os-sandbox"
  - "npm run verify-phase15-e2e"
```

## Quality Gate

- [ ] Cross-org discovery and handoff block plain HTTP, private RFC1918/metadata IPs, and secret-bearing payloads.
- [ ] Unsigned, tampered, or unsafe Marketplace packages fail closed (`403`) offline and in the Panel browser.
- [ ] Verifier-gated escrow blocks swapped `verifierContractSha256` (`VERIFIER_CONTRACT_MISMATCH`) and forged verdicts (`FORGED_VERDICT`), and requires M-of-N distinct arbitrators for dispute settlement.
- [ ] Compliance Evidence Packs include the mandatory `TECHNICAL EVIDENCE ARTIFACT ONLY` disclaimer, pass offline SHA-256 verification, and reject leaked secrets/raw PII.
- [ ] `os-native-strict` fails closed (`OS_SANDBOX_BACKEND_UNAVAILABLE`) when native OS confinement is unavailable and strips host secrets from child environments.

## Chain Metadata

```yaml
skill_slug: federated-a2a-escrow-and-compliance-packs
stage: S4
suggested_next:
  - multi-user-swarm-eudi-and-background-agents
  - live-wallet-and-verifier-gated-execution
  - audit-trail-verification
  - security-and-hardening
```

## Error Handling

- **`SSRF_BLOCKED`:** Ensure partner federation URLs and external OPA endpoints use public `https://` hosts (never RFC1918, link-local, or cloud metadata IPs).
- **`VERIFIER_CONTRACT_MISMATCH` / `FORGED_VERDICT`:** Deliveries must match the exact `verifierContractSha256` locked at escrow creation and pass independent `TaskVerifierContract` evaluation.
- **`COMPLIANCE_SECRET_LEAK`:** Strip raw API keys, seeds, and raw national ID PII before exporting evidence packs or emitting SIEM events.
- **`OS_SANDBOX_BACKEND_UNAVAILABLE`:** Install the missing rootless OS backend (e.g., `sudo apt-get install -y bubblewrap` on Linux) or explicitly switch `AGENT_OS_SANDBOX_TIER` to `snapshot` / `container`.
