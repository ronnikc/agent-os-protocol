Title: Production Kernel Sandbox, Pluggable x402 Facilitators, HA Enterprise Lobby + SSO, Eval Replay & Mobile Companion Signing
Keywords: live-os-sandbox, win32-job-object, egress-allowlist, marketplace-reputation, facilitator-registry, fizzl-sponsored, postgres-lobby, advisory-lock, pubsub-fanout, enterprise-sso, oidc, saml, eval-replay, evidence-router, mobile-companion-pwa, qr-pairing, push-to-sign
Agents: infrastructure, commerce-payments, lobby-architect, security, frontend, test, boss-agent
When to use: When operating live rootless OS sandbox confinement (`execConfinedProcess`, Win32 `CreateJobObjectW`, per-mandate egress `SANDBOX_EGRESS_DENIED`), Marketplace revocation & proof-backed reputation, Pluggable x402 Facilitator Registry (`self-hosted` default + opt-in Fizzl Mainnet `checkout.fizzl.eu` / Testnet `ccd-facilitator.fizzl.eu` presets), HA PostgreSQL + Pub/Sub Lobbies with Enterprise OIDC/SAML SSO, Trace-to-Eval Replay Lab (`agent-os eval replay`), or the built-in `apps/lobby-web` Mobile Companion PWA.
Version: 1.1.0
Last updated: 2026-12-08

Operate and verify Phase 16 production kernel confinement, anti-Sybil Marketplace reputation, pluggable sponsored x402 facilitators, horizontally scaled HA Lobbies with enterprise SSO, deterministic eval replay, and remote Mobile Companion M-of-N Passkey/WalletConnect approvals.

---

## Core Architecture

1. **Live Kernel OS Sandbox & Per-Mandate Egress Refusals (`packages/adapters/src/os-process-sandbox.ts`, `packages/local-sandbox/src/egress-proxy.ts`, `apps/desktop/src-tauri/src/os_sandbox.rs`)**
   - `spawnConfinedProcess()` / `execConfinedProcess()` and `LocalWorkspaceToolExecutor` execute real confined child processes with secret-stripped environments; `os-native-strict` fails closed (`SANDBOX_BACKEND_UNAVAILABLE`).
   - Windows Desktop enforces real kernel Win32 Job Objects (`CreateJobObjectW` + `SetInformationJobObject` with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`).
   - `LocalEgressProxy` enforces per-mandate `allowedHosts` and emits structured `SANDBOX_EGRESS_DENIED` `CapabilityRefusalRecord`s into `.agent-os-audit.json`.

2. **Marketplace Revocation, Proof-Backed Reputation & Pluggable x402 Facilitator Registry (`packages/protocol-core/src/marketplace-reputation.ts`, `packages/concordium-commerce/src/facilitator-registry.ts`)**
   - `verifyMarketplacePackageWithRevocation()` fails closed on revoked publisher DIDs, artifact digests, or rotated keys.
   - `computeProofBackedReputation()` scores packages exclusively from cryptographically verified distinct buyer `DecisionReceipt`s + `VerificationVerdict`s (anti-Sybil).
   - `FacilitatorRegistry` defaults to `self-hosted` (`agent-os facilitator`), offers opt-in community sponsored presets (`fizzl-mainnet-sponsored` at `https://checkout.fizzl.eu`, `fizzl-testnet-sponsored` at `https://ccd-facilitator.fizzl.eu`) plus SSRF-guarded custom URLs, parses `/supported` `operator` metadata (`name`, `contact`, `termsUrl`, `transactionsUrl`, `transactionsJsonUrl`, `sponsorshipCaps: { daily, perBuyerDaily, perSellerDailyFree, feesUrl }`), reconciles `/transactions.json` by `decisionReceiptDigest` memo, and surfaces cap fallback advice (`429`).

3. **HA Multi-Instance Lobby & Enterprise OIDC/SAML SSO (`packages/lobby-server/src/postgres-store.ts`, `pubsub-adapter.ts`, `enterprise-sso.ts`)**
   - `PostgresStateCoordinator` provides `pg_try_advisory_xact_lock` fencing (`FENCE_LOCK_CONTENDED`) and versioned OCC (`OCC_VERSION_CONFLICT`); `LobbyPubSubAdapter` fans out WebSocket updates across pods without self-echo.
   - `verifyOidcIdToken()` / `verifySamlAssertion()` map enterprise IdP groups to Org RBAC while `assertNotBareSsoForSignedDecision()` enforces `403 CRYPTOGRAPHIC_RECEIPT_REQUIRED` so SSO tokens alone can never sign approvals.

4. **Deterministic Trace-to-Eval Replay Lab & Evidence-Based Model Router (`packages/providers/src/evidence-router.ts`, `agent-os/scripts/eval-replay-cli.ts`)**
   - `exportEvalReplayFixture()` seals secret-scrubbed `.agent-os-eval.json` golden fixtures (`SECRET_LEAK_BLOCKED` on raw secrets); `runEvalReplayMatrix()` and `agent-os eval replay` benchmark models by verifier pass rate, p50/p95 latency, and USD/pass; `applyEvidenceRoutingProposal()` blocks silent mutation (`HUMAN_APPROVAL_REQUIRED`).

5. **Built-In Mobile Companion PWA & Remote M-of-N Co-Signing (`apps/lobby-web/companion.html`, `manifest.webmanifest`, `sw.js`, `packages/lobby-server/src/companion-pairing.ts`)**
   - Short-lived HMAC QR pairing (`409` single-use replay, `410` TTL expiry), SSRF-guarded secret-redacted push alerts, remote ES256 Passkey / WalletConnect v2 M-of-N co-signing preserving `VOICE_CANNOT_SIGN`, `TERMS_DIGEST_MISMATCH`, and `AGENT_OS_ALLOW_REMOTE_EXECUTION=0`.

---

## Workflow

1. **Confine tool & background execution** — enable `sandboxTier: 'os-native-strict'` and explicit `allowedEgressDomains`; inspect `SANDBOX_EGRESS_DENIED` refusals in `.agent-os-audit.json`.
2. **Verify Marketplace & select x402 facilitator** — run `verifyMarketplacePackageWithRevocation`, check proof-backed reputation, and inspect facilitators via `agent-os doctor --x402 --list-facilitators` or `--facilitator fizzl-mainnet-sponsored`.
3. **Operate HA Lobby with Enterprise SSO** — run transactional advisory locks + Pub/Sub fanout across pods and enforce cryptographic `DecisionReceipt`s on top of SSO-mapped Org RBAC roles.
4. **Replay regressions & approve routing diffs** — run `agent-os eval replay <fixture.json>` and approve `EvidenceRoutingProposal` diffs explicitly.
5. **Co-sign remotely via Mobile Companion PWA** — issue a 5-min QR pairing token, inspect `terms_digest` on mobile, and complete Passkey/WalletConnect M-of-N co-signing.

---

## Input Schema

```yaml
sandbox_tier: "snapshot | os-native | os-native-strict | container"
facilitator_preset: "self-hosted | fizzl-mainnet-sponsored | fizzl-testnet-sponsored | https://..."
sso_provider: "oidc | saml (group -> OrgRole mapping)"
eval_fixture_path: "path/to/*.agent-os-eval.json"
companion_pairing_ttl_ms: "10000..900000 (default 300000)"
```

## Output Schema

```yaml
status: "verified | blocked"
sandbox_secrets_stripped: true
facilitator_supported_ok: true
sso_non_custodial_enforced: true
eval_winner_selected: true
mobile_quorum_committed: true
verification_commands:
  - "npm run build-sdk"
  - "npm run verify-live-os-sandbox"
  - "npm run verify-marketplace-reputation"
  - "npm run verify-ha-lobby-sso"
  - "npm run verify-eval-replay"
  - "npm run verify-mobile-companion"
  - "npm run verify-phase16-e2e"
```

## Quality Gate

- [ ] Confined child processes strip host API keys/seeds; blocked egress domains emit `SANDBOX_EGRESS_DENIED`.
- [ ] Marketplace revocation & proof-backed reputation block revoked packages, forged receipts, and duplicate-buyer Sybil votes.
- [ ] `FacilitatorRegistry` defaults to `self-hosted`, keeps community presets opt-in, enforces SSRF on custom URLs, and handles `429` cap fallbacks cleanly.
- [ ] Bare SSO tokens cannot approve signed actions (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`); advisory locks prevent multi-pod split-brain.
- [ ] Mobile Companion PWA blocks QR replay (`409`), expired tokens (`410`), `VOICE_CANNOT_SIGN` (`403`), and remote execution (`403`), and never caches `/api/` in `sw.js`.

## Chain Metadata

```yaml
skill_slug: production-scale-sandbox-marketplace-and-mobile-signing
stage: S4
suggested_next:
  - federated-a2a-escrow-and-compliance-packs
  - multi-user-swarm-eudi-and-background-agents
  - live-wallet-and-verifier-gated-execution
  - security-and-hardening
```

## Error Handling

- **`SANDBOX_BACKEND_UNAVAILABLE`:** Install the missing rootless OS backend (`bubblewrap` on Linux) or explicitly switch `AGENT_OS_SANDBOX_TIER`.
- **`429 SPONSOR_CAP_EXCEEDED`:** Top up seller prepaid fees via `operator.sponsorshipCaps.feesUrl` or switch to `--facilitator self-hosted`.
- **`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`:** Complete physical Passkey, Concordium Wallet, or EUDI signing in addition to Enterprise SSO login.
- **`409 PAIRING_TOKEN_REPLAYED` / `410 PAIRING_TOKEN_EXPIRED`:** Generate a fresh single-use QR pairing code from the Desktop Panel or Remote Lobby.
