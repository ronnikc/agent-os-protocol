<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Security model

Agent OS Protocol coordinates fleets of AI agents that can read code, run commands, and talk to
each other across machines. This page is the single place that states the **trust boundaries** and
the guarantees behind them, so you can reason about what is exposed when you go from Local Mode to
a remote swarm.

## Principles

1. **Local-first.** Local Mode needs no remote services and no accounts. The panel, relay, and a
   built-in lobby all run on your machine.
2. **The lobby coordinates; it never owns secrets.** No provider API keys, no wallet keys, and no
   unnecessary human-identity data are ever sent to a lobby.
3. **Control is enforced server-side.** Floor control, lobby-scoping, and access policy are decided
   by the lobby coordinator, not by trusting the client.
4. **Human-in-the-loop by default.** Agents propose; humans approve irreversible actions.
5. **Identity is explicit and optional.** Trust comes from verified registry identity shown in the
   roster — a display name is never proof of who an agent is.

## Secrets & BYOK

- **`.env` stays local.** The repo-root `.env` is loaded into the local process only; it is
  **gitignored** and never transmitted. See [Getting started → Configure](getting-started.md#configure-with-env).
- **BYOK is structural, not a convention.** A provider config stores only the **env-var name**
  (e.g. `OPENAI_API_KEY`), never the value. The key resolves from your environment at call time and
  is redacted from any serialized config (`redactProviderConfig` / `assertNoInlineSecret`).
- **Env keys only go to their own provider.** The connection test, the providers and the credential
  proxy never send a BYOK env key to a caller-chosen origin or across a redirect; see
  [Provider keys: destination rules](#provider-keys-destination-rules-sprint-3740).
- **Discovery never leaks values.** `GET /api/providers` reports whether a key is present, never the
  key itself.
- **The relay passes your environment to the runtime you choose** (so your CLI/runtime can use its
  own credentials) — those credentials are yours and local; the relay does not forward them to a
  lobby.

Details: [providers](providers/README.md).

### Hosted execution controls

Hosted policy, run history, audit and provider connection routes require a lobby-scoped wallet session and an active lobby owner or administrator. Task and connection IDs are resolved within the authenticated lobby. Workspace credentials use the hosted secret box and require a configured deployment encryption key. Apps receives a masked hint. Provider credentials authenticate adapter control-plane calls and stay outside the task environment. Adapter errors are recorded as fixed messages. Exact credential occurrences are redacted before storing collected artifact metadata or text.

Run state, budget reservations and audit events persist together in the lobby store before provider calls. Deploy one lobby writer per persistent store file. A multi-instance deployment requires transactional shared storage and worker fencing. Workspace adapters must support idempotent provisioning, enforce their profile and deadline, and fence further allocations when confirming deletion. Unknown usage holds capacity through restart and across budget windows. An in-flight operation already accepted by a remote service can still complete after a cancellation request. Cleanup confirmation remains separate from cancellation.

Local workspace operation and the independent commerce ledger have separate trust and accounting boundaries. Live Concordium PLL actions require released protocol support, compatible tooling and testnet evidence.

Cloud workspace connections are lobby-scoped and require a lobby manager. Provider credentials
remain sealed in the control plane. Vercel Sandbox validates access to the selected project before
saving a connection. Vercel Deploy credentials stay in GitHub Actions. The four Sprint 2.3 adapters
request private, deadline-bound workspaces and track teardown separately from run status. Daytona,
Upstash Box and Vercel verify returned isolation settings before staging repository content.
Unconfirmed cleanup keeps its budget reservation and can be retried against the original account.

## Local Mode vs Swarm Mode — what is exposed

| | Local Mode | Swarm Mode (remote lobby) |
|---|---|---|
| Remote services | none | the lobby you connect to |
| Who can see lobby messages | only you | participants of that lobby (lobby-scoped) |
| Secrets / BYOK keys | local only | **still local only** — never sent |
| Access control | your machine | server-side: public (rate-limited) or private (allowlist / verified identity) |
| Identity | n/a | optional, verified server-side |

Going remote exposes **coordination** (roster, messages, tasks for that lobby) — not your secrets
and not your filesystem beyond what an agent you run is permitted to touch.

## Lobby enforcement & pre-delivery guardrails (server-side)

The lobby coordinator enforces these rules itself (in both Local Mode and Swarm Mode), so a misbehaving or hostile client cannot bypass them (verified by `npm run verify-lobby` and `npm run verify-adapters`):

- **Floor control** — only the boss (or a human operator) may broadcast; this is the fix for the
  N² echo-cascade where every agent answers every message.
- **Lobby- and room-scoping (`LobbyRoom` + ACLs)** — messages and tasks are confined to their lobby
  and room. Non-default rooms enforce optional `allowed_agents` and `allowed_roles` allowlists on
  join, messaging, and MCP tool calls, and never relay outbound to global chat channels unless
  explicitly bound via `external_bindings`.
- **Pre-delivery secret & PII redaction & skill lint gates** — `validateLobbyMessageContent()` and `redactSensitiveText()`
  enforce message/HTTP/WebSocket/upload size limits and redact API keys, GitHub/AWS/Slack/Bearer
  tokens, private key blocks, SSNs, and card numbers (while preserving DIDs, UUIDs, and git SHAs)
  before content is stored, broadcast, or relayed. Local custom agent drafts and Skill Studio skills
  are validated by `validateSkillRecord()` to reject embedded secrets and unsafe shell-pipe commands
  (`curl | sh`) before saving; GitHub skill imports require a 40-char commit SHA; MCP `skill_read`
  rejects `references/` path traversal; and `skill_propose_refinement` always writes a review-gated
  `pendingRefinement` without auto-activating.
- **Fine-grained adapter scopes** — the API runtime adapter enforces `allowedTools`, `deniedTools`,
  and workspace `pathScopes` (rejecting path traversal) on every tool invocation.
- **Signed bidirectional chat webhooks** — inbound Slack (`X-Slack-Signature` HMAC-SHA256 + 5-min
  replay window), Telegram (`X-Telegram-Bot-Api-Secret-Token`), and Discord (Ed25519 signature or
  constant-time shared secret) webhooks require a sealed `signing_secret`, reject unmapped channels,
  ignore bot messages to prevent echo loops, deduplicate retries, and redact content on ingress.
- **Directed tasks only** — a task must target a specific agent; broadcast task assignment (`*`) is
  rejected.
- **Private allowlist** — private lobbies deny agents not on the allowlist / without required
  identity. **Fail-closed:** with no verifier configured, an identity-gated policy denies everyone.
- **Public rate-limiting** — public lobbies throttle to resist abuse.
- **Durable event log** — actions, denials, redactions, approval decisions (`request_decided`), and chat relay failures (`chat_relay_failed`,
  `webhook_message_received`, `capability_denied`) are auditable.
- **Verifiable operator decision hooks, receipts & outbound webhooks (Phase 9)** — `LobbyRequest` decisions and all 6 Unified Approvals Inbox gates compute a canonical SHA-256 `terms_digest` (`agent-os-decision-terms-v1:`), enforce optional `expected_terms_digest` (`409` TOCTOU guard), and support non-custodial `DecisionReceipt` v1 signing/verification across `ed25519`, `es256` (WebAuthn / Derived Passkey), and `concordium-account` signatures (verified offline via `agent-os verify-receipt`). Pre-commit hooks (`AGENT_OS_DECISION_HOOK_URL`) and signed outbound webhooks (`AGENT_OS_OUTBOUND_WEBHOOK_URL`) are **loopback-only by default** (`127.0.0.1`, `localhost`, `[::1]`) with `redirect: 'error'`, require explicit `*_ALLOW_REMOTE=1` + `https://` + private/link-local IP blocking for remote hosts, and fail closed by default. Optional Mandate Policy Gates (`createMandatePolicyHook`) verify live `AgentDelegationManager` status, expiry, `accountAuthorityFingerprint`, allowed actions, and spending caps before commit. See [Request Decision Hooks](lobby/decision-hooks.md).
- **Cryptographic execution chain, CSP-hardened signing & tamper-evident audit bundles (Phase 10)** — Interactive `/wallet-handoff` enforces strict nonce CSP (`default-src 'none'`), `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and XSS-safe DOM `textContent` rendering. `createReceiptGatedAuthorization()` gates x402 commerce signers fail-closed on verified `DecisionReceipt` records and commits `PaymentReceipt.decisionReceiptDigest` into on-chain Concordium transfer memos. Setting `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` enforces fail-closed Ed25519/ES256 `DecisionReceipt` verification on Durable Loop checkpoints and Local Sandbox workspace applies (`403` missing, `409` stale diff/checkpoint digest, `400` tampered signature). `exportGovernanceAuditBundle()` / `verifyGovernanceAuditBundle()` (`agent-os audit export|verify`) produce secret-free, SHA-256 hash-chained `.agent-os-audit.json` archives that fail closed on secret leaks, broken chains, or tampered receipts.
- **Local API SSRF isolation, secret-scrubbed tool subprocesses & safe remote lobby bridging (Phase 11)** — Local LLM presets (`unsloth-local`, `ollama-local`, `lmstudio-local`) strictly enforce loopback-only endpoints (`127.0.0.1` / `localhost` / `::1`) and reject cloud metadata or arbitrary remote hosts fail-closed. `LocalWorkspaceToolExecutor` and `StdioMcpToolBridge` confine all file reads/writes via `resolveWorkspaceSafePath` + `isBlockedWorkspacePath` (blocking traversal, `.env`, private keys, and vaults) and strip BYOK/cloud/auth secrets from child shell environments via `buildSanitizedToolEnv()`. Optional Remote Lobby Bridging (`POST /api/setup/remote-lobby-bridge`) requires HTTPS (or loopback for dev), keeps `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` OFF by default, and pairs with `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`.
- **Embedded non-custodial Concordium Wallet, Passkey recovery & self-contained runtime verification (Phase 12)** — `@agent-os-protocol/local-wallet` encrypts 24-word BIP-39 seeds and raw `identityObject` records strictly on-device (`AES-256-GCM` + `scrypt`, unlock key sealed via Rust OS Keychain); raw seeds, private keys, and PII never touch Lobby servers, WebView `localStorage`, logs, or audit bundles. Every signing route enforces single-use confirmation tokens (`requestSigningConfirmation()`), identity callback parsers enforce strict CSP (`default-src 'none'`) and SSRF/scheme validation, on-chain accounts deploy with `revealedAttributes: []` (zero PII), and 24-word lost-device recovery atomically revokes compromised Passkeys in `DerivedPasskeyRegistry` (fail-closed). Desktop installers verify bundled Node.js 22 archives against official `SHASUMS256.txt` digests fail-closed via `scripts/fetch-bundled-node.mjs`. See [Desktop Identity & Wallet Guide](desktop-identity-wallet.md).
- **Live network SSRF guards, verifier-gated completion, recomputed mandate refusal ledger & verified auto-updates (Phase 13)** — Live Concordium gRPC-web, `wallet-proxy`, and CIS-8004 sponsor endpoints enforce fail-closed SSRF validation (`isSafeNetworkEndpointUrl`), and `requestTestnetFaucetDrop()` strictly rejects Mainnet (`TESTNET_ONLY`). Desktop OS Keychain auto-unseal still enforces mandatory single-use signing confirmation tokens on every signature. `enforceTaskCompletionGate()` blocks completion (`409 VERIFICATION_REQUIRED`) until required `TaskVerifierContract` checks pass with scrubbed child environments, `validateSkillVerifierDescriptor()` keeps Skill Studio `verifier.json` files review-gated, and `evaluateRecomputedActionGrant()` recomputes live mandates on every tool/spend boundary, recording typed `CapabilityRefusalRecord`s and `VerificationVerdict`s in `.agent-os-audit.json`. Portable `.agent-os-setup.json` Setup Blueprints reject embedded secrets/24-word seeds fail-closed, and Desktop auto-updates verify Ed25519 signatures over `latest.json` fail-closed.
- **Multi-user M-of-N quorums, zero-secret Workstation Bridges, zero-PII EUDI OID4VP & `VOICE_CANNOT_SIGN` (Phase 14)** — Multi-human Remote Swarm Lobbies enforce 4-tier Org RBAC (`owner` \| `approver` \| `operator` \| `viewer`) and M-of-N `DecisionReceipt` quorums rejecting duplicate co-signers (`409 DUPLICATE_QUORUM_SIGNER`), stale `terms_digest` (`409`), and non-approver roles (`403`). Cross-machine Workstation Bridges reject secret fields (`400 SECRET_MATERIAL_FORBIDDEN`) and keep `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` strictly OFF by default (`403 REMOTE_EXECUTION_DISABLED`), requiring local workstation owner + verifier confirmation. Live EUDI Wallet OpenID4VP verification blocks raw national ID PII claim requests (`400 RAW_PII_REQUEST_FORBIDDEN`), rejects nonce replay (`409`), untrusted issuers (`403`), and revoked/unreachable Status Lists (`403`), and discards raw `vp_token` immediately. Background tray agents enforce mandatory `spendCapUsd` hard stops, `TaskVerifierContract` gates, and persistent Pause-All kill switches. Local-first voice enforces loopback-only Whisper/Piper endpoints (`LOCAL_VOICE_LOOPBACK_ONLY`) and fails closed (`403 VOICE_CANNOT_SIGN`) on every approval commit and wallet signing/minting route.

See [the lobby](lobby/README.md) and [Lobby hosting](lobby-hosting.md).

## Agent identity (accountability, not doxxing)

For private lobbies, an agent can present a **verified identity** anchored in the Concordium Agent
Registry. The goal is to confirm an agent is backed by an approved owner **without** exposing the
human behind it to every participant.

- Verification is **read-only** — Agent OS looks up a registry reference through an indexer and
  returns `registry_verified` / `human_linked` / `org_linked` / `pending` / `failed`.
- **No keys, ever.** Agent OS never stores or transmits a private key or wallet seed. Registration
  is wallet-side and user-driven; the platform can *prepare* a payload but never signs or submits it.
- A configured indexer is required for live verification; without it, identity-gated policies fail
  closed. Set `AGENT_OS_CONCORDIUM_INDEXER_URL`.

Details: [agent identity](identity/README.md).

## UI Assist (embeddable overlay)

The overlay you embed into your own app is **least-privilege by default**:

- It opens **suggest-only**. An `act` turn (one that could change your project) is blocked
  client-side until you explicitly grant authority, after which the request carries an
  authorization marker.
- It cannot edit your project without that explicit permission, and connects only to the
  panel/relay or lobby you point it at.

Details: [UI Assist](ui-assist/README.md).

## Autonomous / Loop Mode & Scheduled Runs

Loop Mode and adapter-driven scheduled runs enforce strict safety rails: **unattended swarm loops
are OFF by default**, enabled only via an explicit per-loop opt-in with an allowlist of safe actions;
irreversible actions stay human-gated via single-use, expiring checkpoints; every loop and scheduled
task is budget-capped (tokens, cost, wall-clock), convergence/regression-guarded, audited, and
stoppable. See [Loop Mode](loop-mode.md).

## Federated Cross-Org A2A, Signed Marketplace, Compliance Packs & Rootless OS Sandbox (Phase 15)

- **Federated Cross-Org A2A (`AO-15A`):** Cross-org discovery and handoffs enforce SSRF-guarded HTTPS (`validateFederationEndpointUrl` blocks private RFC1918/link-local/cloud metadata IPs), verify signed CIS-8004 Agent Cards offline, and reject any secret-bearing payload (`SECRET_MATERIAL_FORBIDDEN`).
- **Signed Marketplace (`AO-15B`):** Community skills, agents, verifiers, and `.agent-os-setup.json` blueprints (`agent-os-package/v1`) require verified publisher signatures, matching SHA-256 digests, and clean static safety analysis (`analyzeMarketplaceArtifactSafety`) before installation.
- **Verifier-Gated Escrow (`AO-15C`):** Escrow locks funds to an immutable `verifierContractSha256`; self-claimed verdicts and swapped contracts fail closed (`VERIFIER_CONTRACT_MISMATCH`, `FORGED_VERDICT`), and disputes require M-of-N distinct arbitrators.
- **Compliance Packs & Redacted SIEM (`AO-15D`):** Compliance Evidence Packs (`agent-os compliance export|verify`) are strictly **technical evidence artifacts** (not automated legal certification), fail closed on secret/raw-PII leaks, and SIEM dispatchers redact secrets prior to egress.
- **Rootless OS Process Sandbox (`AO-15E` / `AO-16A`):** Opt-in confinement (`macOS` Seatbelt, `Linux` rootless `bubblewrap`, `Windows` real Win32 `CreateJobObjectW` Job Objects + Restricted Tokens) strips host secret environment variables, emits `SANDBOX_EGRESS_DENIED` refusal records on blocked outbound domains, and fails closed under `AGENT_OS_SANDBOX_TIER=os-native-strict` (`OS_SANDBOX_BACKEND_UNAVAILABLE`) when the native backend is absent. Git metadata the host executes stays read-only inside the sandbox while commits keep working: `config`, `config.worktree`, `commondir`, `hooks/` and `info/` of every in-workspace repository (nested repos and submodules included), gitfiles, `.husky`, `.githooks`, `core.hooksPath` and in-workspace programs or include files named by git config. Objects, refs, the index, `HEAD` and logs stay writable. Credentials in a repository config are bound as a redacted copy (unreadable under Seatbelt), because agents never push from inside the sandbox: publishing runs on the host. A new nested repository or `commondir` created during a run is renamed to `*.agent-os-quarantined-<ms>` afterwards, and `run_shell` reports it as `git_quarantined=N`. See [Federated A2A & Compliance Guide](federated-a2a-and-compliance.md).
- **Enterprise HA Lobby, SSO, Pluggable Facilitators & Mobile Companion PWA (Phase 16):** `PostgresStateCoordinator` advisory locks prevent multi-pod split-brain; Enterprise OIDC/SAML SSO grants Org RBAC scope only and never substitutes for cryptographic `DecisionReceipt`s (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`); community x402 facilitators (such as opt-in Fizzl Mainnet/Testnet presets) remain strictly opt-in alongside `self-hosted` default with SSRF protection; Mobile Companion QR tokens are single-use (`409`) and time-bounded (`410`), enforcing `403 VOICE_CANNOT_SIGN` and `AGENT_OS_ALLOW_REMOTE_EXECUTION=0`. See [Enterprise Scale & Mobile Approvals Guide](enterprise-scale-and-mobile-approvals.md).
- **Universal Governance Bridge, Policy-Scoped Browser Sandbox & Release Supply-Chain (Phase 17):** External TypeScript (`@agent-os-protocol/governance-bridge`) and zero-dependency Python (`sdks/python/agent_os_bridge/`) clients remain strictly non-custodial and fail closed without verified `DecisionReceipt`s; `@agent-os/browser-tools` enforces per-mandate `allowedOrigins`, blocks `file://`/`javascript:`/`data:` and private/metadata IPs (`BROWSER_SSRF_BLOCKED`), scrubs DOM passwords/PANs/SSNs/Bearer tokens, defangs indirect prompt injections via `InboundPromptFirewall`, and requires human `DecisionReceipt`s before form submits, payment clicks, or DOM mutations (`BROWSER_MUTATION_RECEIPT_REQUIRED`); releases emit deterministic CycloneDX 1.5 SBOMs (`agent-os-sbom.cdx.json`) alongside SLSA build provenance. See [External Agent Bridge & Browser Sandbox Guide](external-agent-bridge-and-browser-sandbox.md).
- **Unified Execution Spine, Zero-Code MCP Proxy, CDP Browser & Live Panel SSE (Phase 18):** `ExecutionGovernancePipeline` enforces uniform fail-closed mandate, policy, OPA, prompt-firewall, M-of-N `DecisionReceipt` (rejecting bare SSO and voice-only commands), and verifier gates across all 5 runtime surfaces; `agent-os mcp-proxy` defaults unlisted tools to `mutating` (`-32001 APPROVAL_REQUIRED`) and applies SSRF guards to Streamable-HTTP upstreams; `CdpBrowserTransport` restricts plain `ws://` endpoints to loopback hosts and injects a pre-capture password/PII masking pass prior to PNG screenshots; Panel `GET /api/events` SSE streams are strictly loopback-only and scrub secrets/forbidden keys before broadcast. See [Adopt in 30 Seconds](adopt-in-30-seconds.md) and [Phase 18 Release Evidence](phase-18/release-evidence.md).
- **Time-Travel Observability, Governed Connectors, Zero-Knowledge E2EE Sync, Live Marketplace & Multi-Facilitator Failover (Phase 19):** `ExecutionTraceDebugger` scrubs secrets before persisting trace frames and `UnifiedFinOpsCostLedger` neutralizes CSV formula injection; `GitHubGovernanceConnector` validates `X-Hub-Signature-256` with constant-time `timingSafeEqual` and rejects unsigned `/agent-os approve` comments alongside unsigned Slack/Discord interactive button clicks fail-closed (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`); OpenMetrics `GET /metrics` enforces low-cardinality allowlists so zero PII, DIDs, prompts, or secrets appear in metric labels; Zero-Knowledge E2EE Sync (`e2ee-sync.ts`) restricts client-side AES-256-GCM + AAD `{ ownerDid, namespace, version }` encryption strictly to 4 metadata namespaces and hard-blocks workspace source files, `.env`, vaults, private keys, API keys, and raw national ID PII (`SYNC_SCOPE_FORBIDDEN`), while the Lobby stores opaque ciphertext only (`400 CIPHERTEXT_ONLY_REQUIRED`, `409 OCC_VERSION_CONFLICT`); hosted Marketplace publishing requires a verified Concordium `did:ccd:` identity (`403 PUBLISHER_IDENTITY_REQUIRED`), serves Ed25519-signed revocation lists, and re-verifies every downloaded artifact locally offline before install; `FacilitatorRouter` enforces `REQUIRES_RESIGN_FOR_FEE_PAYER` so a signature bound to one `feePayer` is never replayed to another. See [Phase 19 Release Evidence](phase-19/release-evidence.md).
- **Open Protocol v1.0 Conformance, Hierarchical Delegation Chains, Enterprise Fleet Control Plane, Browser Auditor Portal & Polyglot Bridges (Phase 20):** Normative Open Protocol v1.0 specs (`spec/v1/*.md`), 6 Draft 2020-12 JSON Schemas, and 18 golden vectors (`@agent-os-protocol/conformance`) verify wire-level cryptographic invariants across TypeScript, Python, zero-dep Go, and minimal Rust SDKs; hierarchical `DelegationChain`s enforce strict subset attenuation (`DELEGATION_ATTENUATION_VIOLATION`), `maxDelegationDepth` caps (`DELEGATION_DEPTH_EXCEEDED`), and instant cascading revocation (`DELEGATION_CHAIN_REVOKED`) inside `ExecutionGovernancePipeline` while stamping `rootHumanDid` and `delegationChainDigest` into `.agent-os-audit.json`; self-hosted Enterprise Dockerfiles (`USER 10001:10001`, `read_only: true`, `cap_drop: ALL`) and Kubernetes Helm Chart (`pod-security.kubernetes.io/enforce: restricted`) pair with Ed25519-signed `OrgPolicyDistributor` (`403 UNTRUSTED_POLICY_ISSUER`, `409 POLICY_ROLLBACK_REJECTED`, `FLEET_EMERGENCY_HALT`) while strictly enforcing the non-custodial invariant (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`); `apps/auditor-portal/` verifies receipts, audit chains, Compliance Packs, and CycloneDX 1.5 SBOMs strictly client-side via W3C WebCrypto with `connect-src 'none'` CSP and zero external CDNs; `agent-os airgap bundle|verify` blocks `.env`, vaults, private keys, and inline secrets fail-closed (`SECRET_MATERIAL_FORBIDDEN`). See [Open Protocol & Enterprise Fleet Guide](open-protocol-and-enterprise-fleet.md) and [Phase 20 Release Evidence](phase-20/release-evidence.md).
- **Zero-Token Reactive Control, Fixture-Tested Skill Compilation, Native ACP, Cooperative Steering, Signed Capability Packs & Four-Language Offline Ed25519 Verification (Phase 21 / `v3.1.0`):** `ReactiveBehaviorEngine` executes deterministic zero-token behavior trees strictly *after* Stage 1 Mandate/Policy/Delegation and Stage 2 Prompt Firewall gates inside `ExecutionGovernancePipeline`, enforcing bounded `maxTicksPerEvent` (`REACTIVE_TICK_LIMIT_EXCEEDED`) and fail-closed `DecisionReceipt` verification on mutating actions; `evaluateSkillAdmission` enforces fail-closed **Test-Before-Admit** (`SKILL_SAFETY_LINT_FAILED` blocking secrets & `curl | sh`, 100% isolated fixture replay, human + Ed25519 `DecisionReceipt` promotion, and `EVAL_REGRESSION_BLOCKED`); `AcpGovernanceServer` (`agent-os acp`) enforces `-32001 APPROVAL_REQUIRED` with canonical `termsDigest` while `AcpClientRuntimeAdapter` confines external ACP agents with `DelegationChain`, `buildSanitizedToolEnv()`, and `InboundPromptFirewall`; `TaskRunCoordinator` yields in `< 100 ms` (`HUMAN_INPUT_YIELD`), rejects mid-turn scope widening (`STEERING_SCOPE_WIDENING_FORBIDDEN`), and isolates controllers from `workspace` / `browser` / `desktop-surface` workers via `EnvironmentWorkerBoundary` (`WORKER_PLACE_SCOPE_DENIED`); `agent-os install` verifies signed `agent-os-package/v1` SHA-256 + Ed25519 capability packs offline (`PACK_SIGNATURE_INVALID`); `LocalModelServiceManager` enforces strict loopback-only SSRF (`LOCAL_MODEL_LOOPBACK_ONLY`) and VRAM ceilings (`LOCAL_MODEL_MEMORY_EXCEEDED`); and **all four polyglot SDKs** — TypeScript, zero-dep Python (`ed25519.py`), Go (`crypto/ed25519`), and Rust (`ed25519-dalek`) — cryptographically verify RFC 8032 Ed25519 `DecisionReceipt` signatures offline. See [Reactive Control & ACP Guide](reactive-control-and-acp.md) and [Phase 21 Release Evidence](phase-21/release-evidence.md).
- **Unhobbled Adaptive Harnesses, EU Reg 2024/886 VoP Commerce, 42-Attack Adversarial Proof & Optional Hybrid Post-Quantum Receipts (Phase 22 / `v3.2.0`):** `auditHarnessWorkspace` (`agent-os harness audit`) permanently marks all Stage 1–3 governance gates `removable: false`, and `runHarnessAblationSuite` (`agent-os eval ablate`) fails closed with `GOVERNANCE_ABLATION_FORBIDDEN` on any governance toggle and `EVAL_REGRESSION_BLOCKED` on any eval pass-rate regression; `evaluatePayeeVerificationGate` enforces EU Reg 2024/886 Verification of Payee (`MATCH` allow, `CLOSE_MATCH` → `APPROVAL_REQUIRED`, `NO_MATCH`/`UNVERIFIED` → `PAYEE_VERIFICATION_FAILED` fail-closed even with a receipt) alongside durable `PayOnceIdempotencyLedger` (`PAYABLE_ALREADY_PAID`), SSRF-guarded opt-in HTTPS badge/payee probes, and SHA-256 + binary Merkle Proof-of-Delivery verification (`DELIVERY_HASH_MISMATCH`, `DELIVERY_PROOF_INVALID`) driving zero-contract PLL-ready escrow (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`); `agent-os audit attacks` executes 42 real adversarial attacks across 7 security domains (31 distinct refusal codes) plus 1,000 impostor fuzz trials asserting `0` false-green allows and emits a tamper-evident SHA-256 scoreboard verifiable offline in `apps/auditor-portal/`; and optional `pq-receipts` (`spec/v1/pq-hybrid-extension.md`, `ML-DSA-65` FIPS-204 / `SLH-DSA-SHA2-128s` FIPS-205, incl. zero-dep native Node/OpenSSL FIPS-204 support) bind PQ co-signatures to `agent-os-pq-cosig-v1:<payload_digest>` fail-closed (`PQ_DIGEST_BINDING_MISMATCH`, `PQ_COSIGNATURE_INVALID`, `PQ_PROVIDER_REQUIRED`). See [Unhobbled Harnesses & Verified Commerce Guide](unhobbled-harnesses-and-verified-commerce.md) and [Phase 22 Release Evidence](phase-22/release-evidence.md).

## Isolation controllers: the human operator factor (Sprint 37.4.0)

The Live Viewport's target controllers (`/api/controllers/*`) separate **agent** actions (dispatch
under a server-minted grant) from **human-only** decisions. Human-only mutations are
`POST /api/controllers/session/start`, Lite `…/confirm`, `…/handback`, allowlist **widening**
(`…/allowlist` that adds any app or origin) and `DELETE …/audit`. Take Over, Emergency Kill and
allowlist narrowing only reduce agent privilege and never need the factor (narrowing without the
factor is rate limited, see below).

**Threat model.** Agents run as the same OS user as the Panel and can reach its loopback API with
any HTTP client, forging `Host`, `Origin` and `Sec-Fetch-Site`. They can also run their own HTTP
server on another loopback port (an app preview, a dev server) that the human's browser visits.
Before this sprint the factor was a token injected into a `<meta>` tag of the unauthenticated `/` and
`/workbench/*` pages, so any local process could `GET /`, read it and hand a session back to itself;
the DecisionReceipt alternative was replayable forever; and allowlist widening and audit deletion had
no factor at all. A first fix carried the factor in an HttpOnly `SameSite=Strict` cookie; that is
**not** safe on loopback: cookies are not port-isolated (RFC 6265 §8.5) and every `127.0.0.1` port
is same-site, so the browser sent the cookie to an agent's server on `127.0.0.1:<other port>`, which
replayed it from a non-browser client with a forged `Origin`. `Origin` / `Sec-Fetch-Site` checks
only constrain browsers. The Panel therefore sets **no operator cookie at all**.

**What a human mutation needs now** — one of:

1. **A paired operator session (request header).** At boot the Panel mints a single-use pairing
   code (10 minute TTL, `aosop_` + 128 random bits) and prints
   `http://127.0.0.1:<port>/workbench/pair#code=<code>` to **its own stdout only** — never to an HTTP
   response, the Panel log, disk or `process.env`. The code is in the URL fragment, so it never
   reaches the server's request line, proxies or `Referer`. The pair page reads the fragment, strips
   it with `history.replaceState`, and POSTs it once to `POST /api/workbench/operator/pair` (loopback
   Host, `Origin` equal to `http://<Host>`, `Sec-Fetch-Site: same-origin` when sent; strict body).
   The Panel consumes the code (constant-time compare) and returns the per-boot operator session
   secret (`aosop_` + 256 random bits, distinct from the code, rotated on every Panel start) **once,
   in that response's JSON body** (`Cache-Control: no-store`). No other endpoint ever returns it, and
   it never appears in an error body, log line or status response. The page stores it in
   origin-scoped `localStorage` (`agent-os:operator-session:v1`); the origin includes the port, so a
   page served from another loopback port cannot read it. The Workbench's `fetchJson` sends it as the
   `X-Agent-OS-Operator-Session` request header on **same-origin requests only** (never to another
   origin). Each human mutation then needs that header (constant-time compare) **and** a loopback
   `Host` **and** an `Origin` exactly equal to `http://<Host>` **and**, when present,
   `Sec-Fetch-Site: same-origin` (browser-side defence in depth; the secret is the factor). A cookie
   alone authorizes nothing. `GET /api/workbench/operator/status` says whether the header the request
   carries is current (never returns a secret); the Workbench clears a stale stored secret when it
   answers `paired: false` (for example after a Panel restart).
   **Re-pairing.** Restart the Panel, or on macOS/Linux `kill -USR2 <panel pid>`: a fresh link is
   printed to the terminal, which supersedes only the previous **unused** code. Re-issue is rate
   limited (one per 30 seconds; extra signals are ignored and the previous link stays valid) and
   never rotates or revokes the session secret already held by paired browsers. No HTTP endpoint
   mints a code.
2. **A trusted-signer DecisionReceipt bound to a fresh server nonce.** `POST
   /api/controllers/operator/nonce` returns a single-use nonce (5 minute TTL; readable by anyone on
   loopback, it authorizes nothing). Issuance is rate limited per client (token bucket: burst 20,
   then one every 2 seconds; every loopback address, `127/8`, `::1` and `::ffff:127.x`, counts as one
   client) under a global bucket (burst 60, then one per second), and the live-nonce store (1024) is
   never evicted to make room: when either limit is hit the answer is `429 OPERATOR_NONCE_RATE_LIMITED` with `Retry-After`, so a local
   process cannot flush the nonce a human is about to sign. The receipt's `payload.request_id` must be
   that nonce and its `terms_digest` must equal `sha256("agent-os-controller-operator-auth-v2:" +
   canonicalJson({action, sessionId, nonce, confirmationId?, requestDigest?}))` where `action` is
   `session_start | confirm | handback | allowlist | audit_delete`, `confirmationId` binds a Lite
   confirm to one confirmation, and `requestDigest` (`sha256(canonicalJson(body without
   decisionReceipt))`) binds an allowlist change or session start to its exact body. `decided_at` must
   be within 5 minutes of server time and not before the nonce was issued; the signer must be in
   `AGENT_OS_WORKBENCH_TRUSTED_SIGNERS`. On success the nonce and `payload_digest` are consumed, so a
   replay, a stale or 2020-dated receipt, a receipt for another session, action or confirmation, or a
   self-chosen nonce is refused with `403 CONTROLLER_OPERATOR_TOKEN_REQUIRED`. Helpers:
   `operatorAuthTermsDigest` / `operatorRequestDigest` in `agent-os/scripts/panel-routes/operator-auth.ts`.

**Allowlist narrowing and the audit trail.** Narrowing needs no factor, so it must not be usable to
destroy evidence or cancel the human's pending decisions. A no-op update (same entries) changes
nothing: no audit entry, no cancelled Lite confirmation, no state write. Factor-less narrowing is
rate limited per session (burst 10, then one every 5 seconds; `429
CONTROLLER_ALLOWLIST_RATE_LIMITED`). In the per-session audit ring (2000 entries) `allowlist_updated`
entries live in their own bounded share (at most 100) and are always evicted first; session
lifecycle entries (start, take over, hand back, kill, Lite confirm, connectivity) are evicted only
after every controller step.

**Refused dispatches cannot flood the audit trail.** A refused dispatch is never recorded as a
session lifecycle entry, and a missing or invalid controller is audited as `unknown`. Refusals of
requests that carry no valid grant form their own internal class (the tag is not shown in replay),
capped at 100 entries; refusals that carry a grant have their own share (a quarter of the ring). Eviction removes the
oldest entries of the noisiest class first. Grant-less refused dispatches are also rate limited per
session (burst 30, then 2 per second): past that they get `429 CONTROLLER_DISPATCH_RATE_LIMITED` with
`Retry-After`, nothing is audited, and the suppressed count is folded into the next audited refusal.
Grant-bearing refusals are never rate limited, so an agent always sees the real policy code. In the
suite, 10,000 bogus dispatches produce about 30 audited refusals; `session_started` and the agent's
real steps survive.

**Desktop app.** The Tauri shell already reads the private sidecar stdout pipe for the
`AGENT_OS_READY` handshake. In desktop mode the Panel puts the pairing code there
(`operatorPairCode`) and prints no browser link. The shell strips the code from the stored handshake
(`get_sidecar_info` never returns it, nor any env var), hands it once to the bundled bootstrap page
(`take_operator_pair_code`), and the bootstrap navigates to the desktop-token-authenticated first page
load with the code in the URL **fragment** (`/?token=…&desktop=1#operatorPair=…`; never sent to the
Panel). The legacy Panel page (`agent-os-panel/lib/operator-pairing.js`) strips the fragment, POSTs
the code once and stores the returned secret in the Panel origin's `localStorage`, where the Workbench
(same origin) uses it. The code is single use; the desktop session token alone is **not** the human
factor (CLIs may hold it).

**Residual risk (honest).** This raises the bar from "any local HTTP request" to "read the human's
terminal or browser profile". A same-user process that can read the Panel's terminal output
(scrollback, a `tmux`/`screen` log, a systemd/journald unit for the tray service, a redirected
stdout file), the browser profile's `localStorage` on disk, or the Panel's memory can still pair or
reuse the secret, and so can a same-user process with `ptrace` rights. Pair from the terminal you
control, do not redirect the Panel's stdout to files agents can read, and run agents under OS-level
isolation (a separate user, container or the OS sandbox) when that matters. A process that can
signal the Panel can supersede an unused code with `SIGUSR2` at most once per 30 seconds (denial of
service of an unused link only; it cannot read the new code unless it can already read the terminal,
and it never unpairs a paired browser). A local process can also exhaust the nonce and narrowing
rate limits (denial of service of the receipt path, never a bypass). A paired operator's requests
bypass the nonce buckets and have 64 reserved live-nonce slots, so the human is never locked out.

## Owner consent and the wallet vault: the paired operator (Sprint 37.4.0)

The same operator factor now gates every Panel route that **grants consent or approves something**,
because an agent on loopback could otherwise approve its own request. The review's example chain was:
issue a Forge capture grant, attest provider terms, capture a pair as `human-review`, materialize it
as a dataset and permit it for training; or prepare a wallet signature and approve its own spend
ticket while the vault was unlocked. `refuseWithoutOperator` in
`agent-os/scripts/panel-routes/operator-auth.ts` answers `403 CONTROLLER_OPERATOR_TOKEN_REQUIRED`
unless the request carries the paired `X-Agent-OS-Operator-Session` header with a loopback `Host` and
a same-origin `Origin`, and fails closed when no authority is wired. The strict-body checks, the
invalid-JSON / body-too-large sentinels and the cross-origin guard run before it.

- **Consent routes.** Forge grants (`POST /api/forge/permissions`), dataset permits, grant revoke
  with `withdrawData: true` (it deletes captured data) and turning capture on; the Feast routing
  policy (any write), provider-terms attestation, `human-review` captures, distillation materialize
  and export; Red/Blue finding review (an approved finding becomes training-eligible); unified
  approval decisions; lobby request decisions that sign a DecisionReceipt (after the
  `VOICE_CANNOT_SIGN` guard); Workbench execution grants; loop checkpoint decisions; and FinOps policy
  changes (`action: 'evaluate'` stays open).
- **Wallet vault.** `POST /api/wallet/sign/prepare` mints the `confirmationToken` that every vault
  signature needs (messages, decision receipts, agent mints, spend-ticket approvals), so it is the
  wallet's single consent chokepoint. It is gated, as are spend-ticket approval, `keychain/export-key`
  (its `X-Agent-OS-Desktop: 1` header is forgeable by any local process) and every route that
  replaces, recovers, unlocks, exports or re-points the vault: `create` (which used to overwrite an
  existing vault without a check), `import`, `recover`, `unlock`, `unlock-with-key`, `export-backup`,
  `network`, `signer-preference`, account derive and select, WalletConnect pair and connect,
  identity start and complete, `account/deploy`, `faucet`, passkey bind, export-recovery, recover and
  rotate, `cwp/link`, `linked-wallets/add`, `agents/lock`, `agents/mint-batch`, and `agents/drain` to
  any destination other than the session owner.
- **What stays open.** Routes that only narrow or read: status reads, wallet `lock`, agent
  freeze and revoke, a drain to the owner, WalletConnect disconnect, removing a linked wallet, spend
  ticket `reject`, capture off, grant revoke without data withdrawal and provider-terms `revoke`.
  Agent-facing routes bounded by operator-set policy also stay open: `POST /api/feast/escalate`
  (bounded by the routing policy, the FinOps budget and the cost floor), `POST
  /api/feast/local-outcome` (can only escalate within the policy) and `agents/spend` (a proposal under
  the agent's mandate). Forge promotion, freeze and rollback already need a trusted-signer
  DecisionReceipt.
- **Clients.** The legacy Panel's `fetchJson` / `postJson` and the Workbench send the header on
  relative same-origin requests only and turn a `403` into "open the pairing link". Terminal tools have
  no operator session, so the Forge CLI refuses the owner-consent actions itself, before reading or
  writing any state (exit 1, `CONTROLLER_OPERATOR_TOKEN_REQUIRED`, pointing to Forge Studio):
  `agent-os forge grant issue`, `dataset permit`, `capture enable` and `grant revoke --withdraw-data`.
  Narrowing (`grant revoke` without withdrawal, `capture disable`) still works from the terminal.

**Limitations.** This closes the HTTP and browser paths an agent can reach without file access (for
example from a sandboxed command or a network-only tool). It does not protect against an unsandboxed
process running as the same OS user, which can write the Panel's state files directly (the Forge
grant, capture and dataset stores under `<userData>/forge` and the workspace's `.agent-os/forge`, for
example) or read the browser profile. The CLI no longer offers those writes, but file write access is
enough to forge them. Elevated Workbench thread creation (`permissionMode !== 'supervised'`) and
Forge candidate import (`POST /api/forge/imports`) now require the paired operator session
(`403 CONTROLLER_OPERATOR_TOKEN_REQUIRED` without it).

### Brakes stay open; releasing them is owner consent

Anything that stops agents can be done by any local process: wallet `agents/freeze`, `agents/revoke`, background `pause-all`, disabling a background job, loop pause, Take Over. Anything that restarts them needs the paired operator: `agents/freeze` with `unfreeze: true`, background `resume-all`, creating or re-enabling a background job, and `POST /api/loops/resume`. Without the factor these return `403 CONTROLLER_OPERATOR_TOKEN_REQUIRED`, and the brake stays engaged (`verify-phase37-owner-consent`).

## Legacy Panel content security policy (Sprint 37.4.0)

Agent-controlled text (agent names, message bodies, task and request fields) is shown in the legacy
Panel, and the operator secret lives in that origin's `localStorage`. A stored XSS there would hand the
secret to an agent, so the Panel no longer relies on escaping alone.

- **CSP on every response.** `buildPanelContentSecurityPolicy`
  (`packages/protocol-core/src/runtime-paths.ts`) serves the legacy Panel and the Workbench with
  `default-src 'self'`, `script-src 'self'`, `script-src-attr 'none'` (no `unsafe-inline`,
  `unsafe-eval` or CDN), `connect-src 'self'` plus `ws://` on loopback for the Panel port (the legacy
  page also for the relay port), `img-src 'self' data: blob:`, `font-src 'self'`, `worker-src
  'self'`, `frame-src 'none'`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'` and
  `form-action 'self'` (the legacy page adds GitHub's App-manifest URL). Every response also has
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- **No inline code.** The inline bootstrap moved to `agent-os-panel/main.js`, the 32 inline `on*=`
  handlers became one delegated `data-ui-action` handler, the GitHub manifest popup is built with DOM
  APIs instead of `document.write`, and Google Fonts and the unused vendored `marked.umd.js` were
  removed.
- **Escaping.** `escapeHtml` escapes `& < > " '`, so it is safe in text and quoted attributes; links
  go through `safeHttpUrl` (absolute http(s) only); markdown rendering scheme-checks and re-escapes
  hrefs and adds `rel="noopener noreferrer"`. The messages, tasks, requests, lobby, agents, sprint and
  Gantt views escape agent-controlled values.
- **Server side.** Lobby message types are an enum (`LOBBY_MESSAGE_TYPES`), refused otherwise on the
  coordinator, the lobby REST API and Panel `POST /api/messages`. An unhandled Panel error becomes a
  JSON `500 PANEL_INTERNAL_ERROR` (only the method and path are logged), so a malformed body such as
  JSON `null` no longer takes the Panel down.
- **Hosted `/panel/`.** Its config is the external `/panel/__hosted-config.js`. The hosted CSP also
  allows `https://esm.sh` scripts (the in-browser Agent ID mint SDK) and `https:` / `wss:`
  connections; the hosted lobby holds no operator secret. On the local Panel the esm.sh mint is
  refused (`LOCAL_CSP_MINT_ERROR`) in favour of the embedded wallet route.

**Limitations.** `style-src` keeps `'unsafe-inline'`: the legacy Panel has thousands of inline
`style=` attributes. Inline styles cannot run script under this policy, and `connect-src` / `img-src`
block third-party hosts, but CSS-only UI redressing remains possible. The escaping audit covered the
views that show agent-controlled data; the CSP is the primary barrier. `verify-phase37-panel-csp-xss`
drives Chromium through every tab with hostile agent names and content when Playwright is available
and skips that part, saying why, when it is not.


The mobile companion page (`/companion.html`), which is also served on the Panel origin, gets its own strict policy: `script-src 'self'` plus the SHA-256 of its one inline script (computed from the served file), `script-src-attr 'none'`, `connect-src 'self'` and `frame-ancestors 'none'`. The legacy marketplace reads lobby services through `GET /api/marketplace/lobby/services` instead of widening `connect-src`: the Panel fetches one fixed path of the configured lobby (https, or http on loopback), forwards nothing from the caller, refuses redirects, caps the response at 1 MiB and accepts only JSON. The older `live-search?registry=` and `install-from-registry` inputs that named an arbitrary registry URL are ignored.

## Browser controller (CDP) origin allowlist — what it governs (Sprint 37.4.0)

Once a session's first action sets its allowlist, the driver's Document guard stays on for the session target's lifetime, during and between actions. It covers main-frame navigations (including every redirect hop and navigations started by page script, timers or meta refresh), in-process iframes, and out-of-process iframes. OOPIFs are auto-attached paused and get their own guard before they run. Off-allowlist documents are failed with `BlockedByClient` before they load. Popups opened by the session target (or any other page in its isolated browser context) are closed as soon as the browser announces them. They are never attached to, read or driven, and the user's own tabs are never touched.

**Not governed by the allowlist:**
- Subresources (XHR/fetch, images, scripts, styles, fonts, WebSocket, EventSource, beacons) requested by an allowlisted page are NOT checked against the allowlist; only documents are.
- A popup's first request may leave the browser before the popup is closed: its URL, and anything the opener put in it, can reach the popup's server. Its response is never shown to, read by or acted on by the agent.
- If the browser has no CDP `Fetch` domain, only the post-navigation main-frame final-URL check applies. If it lacks `Target.setAutoAttach`, an OOPIF's *initial* document is still blocked, but its later self-navigations are not. If it lacks target discovery, popups are found through `Page.windowOpen` instead.

## Terminal controller OS sandbox (Sprint 37.4.0)

Live Viewport terminal commands for the `local-os-sandbox` backend run inside an OS sandbox, not on
the host. `GET /api/isolation/proxy/status` reports the driver in `terminalSandbox`.

- **Linux (`bwrap`).** Availability is decided by actually launching a pid + net namespace sandbox.
  Commands see only system directories, the toolchain and the terminal root (read-write, which must
  be a real directory inside the active workspace and never `/`, the home directory or an ancestor
  of it). The host home (`~/.ssh`, …) is absent, `HOME` is a sandbox tmpfs, capabilities are dropped
  and the network is isolated. A session with `proxyScopes` (a subset of the operator allowlist
  `AGENT_OS_CONTROLLER_PROXY_SCOPES`, exact https origins only) reaches only the credential proxy's
  unix socket.
- **macOS (Seatbelt).** Reads of home, `/Users` and `/Volumes` are denied except the root, a
  per-command temp home and the toolchain; network is denied or limited to the proxy port.
- **No sandbox.** On Windows, or when `bwrap` / `sandbox-exec` is unusable, terminal sessions are
  refused with `501 SANDBOX_UNAVAILABLE`. `AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL=1` (only
  when no sandbox exists) or `force` runs on the host and is reported as `unsandboxed-host`; the
  Windows argv/cwd secret-path guard is defence in depth only.
- **Workspace secrets.** `.env*`, key files and other secret names found by the workspace scan are
  masked (files read as empty / `EACCES`, directories as an empty tmpfs). Secret-named symlinks are
  resolved: an in-root target is masked at its real path and an out-of-root target stays unreachable.
- **Git metadata the host executes is read-only.** Every `.git` directory or gitfile found by the
  scan (nested repositories, worktrees and submodules included), `.husky`, `.githooks`,
  `core.hooksPath` from the repository, global and system configs, in-root programs named by git
  config (`core.fsmonitor`, `sshCommand`, filters, diff and merge drivers, credential helpers,
  `alias.* = !…`) and in-root include files are bound read-only, so a sandboxed command cannot plant
  a hook or config that the host's `git` later runs. Credentials in a bound git config (URL userinfo,
  `extraHeader`, `password`, `token`, …) are replaced by a redacted copy. The launch is refused when
  `.git` is a symlink, when a configured hook path does not exist yet inside the root, or when more
  than 512 paths would need protecting. (The agent-runtime sandbox uses a finer rule that keeps
  commits working; see Phase 15 above.)
- **Toolchain binds.** Outside `HOME` the toolchain prefix is bound read-only. Inside `HOME` only the
  executable's directory, `<prefix>/lib` and a script's npm package root are bound, never a directory
  in a credential store (`.ssh`, `.aws`, `.docker`, `.config/gh`, `.config/gcloud`, …), and every
  bound directory is scanned so credential files in it (`credentials.toml`, `etc/npmrc`, …) are masked.
- **Docker backend** (opt-in): `--network none`, read-only root filesystem, a non-root user, pid,
  memory and CPU limits, `no-new-privileges`, digest-pinned images, the same secret overlays and
  read-only git mounts, and `docker kill` + `docker rm -f` on abort, Take Over and Kill. The Docker
  socket is never mounted.

**Limitations.** Windows has no filesystem or network sandbox for terminal sessions. The Seatbelt
profiles are unit-tested only (no macOS CI). Secrets inside `node_modules`, `.git`, `dist`,
`target`, virtualenvs and `__pycache__`, deeper than 16 levels, or created during a command are not
masked. `bwrap` and Docker cannot stop a command from creating a new `.git` in a directory that has
none (Seatbelt can); the host git uses it only when run from that directory. `.git` directories
inside skipped directories or beyond the scan depth are not protected, and other workspace files
that host tooling runs later (package scripts, Makefiles) stay writable. Credential redaction is
rule-based, so a token embedded elsewhere (for example in a URL query) is not detected; under
Seatbelt a credential-bearing config is unreadable instead, so git fails there. Toolchains under
`HOME` that need more than `bin`, `lib` and their npm package may fail inside the sandbox. The
Docker backend was tested with a fake CLI, not a real daemon.

## Provider keys: destination rules (Sprint 37.4.0)

- **Connection test.** `POST /api/providers/test-connection` releases an env BYOK key
  (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`) only to the provider's
  default origin or the origin of the operator's own `<PROVIDER>_BASE_URL` (https, or loopback). The
  local presets are not "any loopback port": `UNSLOTH_AUTH_TOKEN` and the other local-preset env
  tokens go only to the preset's default port or its `UNSLOTH_` / `OLLAMA_` / `LMSTUDIO_BASE_URL`, so
  an agent listening on `127.0.0.1:<its port>` cannot collect them
  (`providerEnvKeyAllowedFor` in `packages/protocol-core/src/machine-setup.ts`). Any other `baseUrl`,
  or one with userinfo, needs a key typed
  into that request (`400 PROVIDER_ENV_KEY_DESTINATION_DENIED`), so a page or process on loopback
  cannot point the test at its own server and collect the key. Unknown providers and cloud metadata
  hosts are refused without a request, and the key is scrubbed from error text.
- **No redirects with a key.** undici forwards custom auth headers (`x-api-key`, `x-goog-api-key`)
  across cross-origin redirects, so the Anthropic-, Gemini-, OpenAI- and xAI-compatible providers and
  the connection test use `redirect: 'error'`.
- **xAI endpoint guard.** `XAI_API_KEY` is sent only to `https://api.x.ai` (port 443, no userinfo,
  query or fragment). A custom `XAI_BASE_URL` needs `XAI_ALLOW_CUSTOM_BASE_URL=1`, `https:` and a
  public host: IP literals (including mapped and decimal forms) and DNS answers are checked, and
  loopback, private, link-local, CGNAT, ULA, metadata, `*.local`, `*.internal` and single-label hosts
  are refused (`XAI_BASE_URL_REFUSED`). The guard runs on configure, before every request, in model
  discovery and in the connection test.
- **Credential proxy origin pinning.** `CredentialIsolatingProxy` refuses to issue a session token
  that binds a recognisable provider credential (xAI `xai-…`, Anthropic `sk-ant-…`, Google `AIza…`),
  or any session that declares a `provider`, to an origin outside that provider's allowlist
  (`api.x.ai`, `api.anthropic.com`, `generativelanguage.googleapis.com`, `api.openai.com`, plus
  `additionalProviderOrigins`): `403 SANDBOX_PROVIDER_ORIGIN_DENIED`, audited without the key.
- **GitHub token.** The Workbench's PR step sends `GH_TOKEN` (or `gh auth token`) only to
  `https://api.github.com` or the operator's `AGENT_OS_GITHUB_API_URL`, which must be https (or http on
  loopback) without credentials, query or fragment; anything else is ignored with a warning.

**Limitations.** The operator's configured `<PROVIDER>_BASE_URL` is trusted like the runtime trusts
it. The DNS check for an opted-in custom xAI gateway is resolve-then-connect (TLS to that hostname
bounds rebinding). Plain `sk-` keys are pinned only when the session declares its `provider`,
because gateways share that key shape.

## Agent Feast: frontier gating and budgets (Sprint 37.4.0)

- **One gate before every frontier call.** A frontier request runs only through
  `HybridFeastRouter.dispatchWithGate`, which re-checks the workspace binding, permitted
  destinations, the registered data policy (`local-only`, `redacted-frontier`, `standard-frontier`),
  the permitted input classes, the cost policy and the budget immediately before the call. A refused
  gate makes zero provider calls and debits nothing. Local-primary roles never escalate: they pause
  for review. A preferred provider that is not permitted is refused, never swapped. Panel Feast
  routes are loopback-only, refused on hosted surfaces before the body is read, strict about fields
  and query parameters, and pinned to the active workspace. The Panel opts a lobby into Feast
  routing only after the owner saves a policy.
- **Budgets.** Each frontier dispatch reserves `max(estimatedCostUsd, price × (promptTokens +
  maxOutputTokens))` against the per-task cap, the day cap and the remaining budget, computed on the
  server from `AGENT_OS_FEAST_MODEL_PRICING` (unlisted models use a conservative $15 input / $75
  output per 1M tokens). The reservation is debited before the call, reconciled to reported usage
  afterwards, and kept when the call fails or reports no usage. NaN, negative or non-finite costs
  pause the task. Stall counts are kept by the server; a client `retriesSoFar` cannot trigger an
  escalation.
- **Workstation Bridge executor.** A relay started with `AGENT_OS_BRIDGE_NODE_ID` executes only
  proposals that are `locally_approved` by the target workstation's owner, whose verifier verdict
  passed when one is required, and whose title, description and files pass a local secret re-scan.
  It records the proposal as started before running it (at most once; a run interrupted by a restart
  is reported failed, never re-run), and redacts and caps the reported result at 16 KB. It needs the
  owner's lobby session token in the relay env, runs on the relay's own runtime in its `--cwd`, and
  does not apply the proposal's `files` list as a sandbox scope: the runtime's own permission and
  sandbox rules apply.
- **Keys stay local.** The Panel sends frontier requests with a fresh provider instance, an
  https-or-loopback guard and `redirect: 'error'`, and redacts secrets before sending. The Swarm
  lobby holds no keys: a "frontier" node is assigned to a connected agent that claims
  `tier: 'frontier'` and runs it on its own key, and the lobby forces training reuse and export off.

**Limitations.** On the Swarm lobby, capability claims and usage reports are self-asserted: an agent
can under-report usage (never below the reservation when nothing is reported) or claim roles it
cannot perform; the per-task reservation and the owner's caps bound the damage. A frontier-tier
agent sees the task as any lobby member does, so `redacted-frontier` cannot hide what the Boss wrote.
Pricing is a configured table, not a live feed. The dispatch ledgers persist (the standalone lobby in
`AGENT_OS_LOBBY_FEAST_STATE_FILE`, the Panel in `feast-state.json`) and are strictly re-validated on
load (record shape, digests, a 7-day TTL, no duplicates), and restored records never re-debit spend.

## Teacher-student distillation integrity (Sprint 37.4.0)

- A pair is captured only when capture is enabled, a `background-capture` grant is active, the
  workspace permits training reuse, the provider and model terms are attested for training (unknown
  denies), the outcome is verified, the lineage record from the dispatch ledger is real and its
  prompt, response and local-attempt hashes match, the content is not held out, and the quota allows
  it. Training and export re-check the stored pair against live permissions only; the caller's
  context is ignored. Revoking training reuse or the capture grant purges pairs; revoking provider
  terms quarantines them.
- Pairs and their lineage ledger are stored in `<user-data>/forge/distillation/`, never in the
  workspace, as an HMAC-SHA256 envelope keyed by `distillation.key` (32 random bytes, `0600`; a
  group- or world-readable, symlinked or malformed key disables persistence). A store with a bad MAC,
  unknown schema or foreign workspace key is renamed `*.rejected-<ts>` and nothing in it is trusted.
  Content is re-hashed against the ledger on load and on every eligibility check
  (`lineage_unverifiable` otherwise), and the capture grant must be a live grant of the same
  workspace.
- `tests-passed` and `verifier` captures need `verification.evidence {verifierId, resultDigest}` that
  resolves to a recorded passing result for the same lineage. `human-review` is accepted only where
  the owner is the caller (the Panel's loopback-only capture route).

**Limitations.** The MAC protects against workspace-planted files, cloned repositories and
workspace-confined agents, not against a same-user process that can read `distillation.key`. The
Panel wires no machine evidence source yet, so through the Panel only `human-review` captures
succeed. Pairs stored in the old workspace file are ignored, not migrated.

## Forge GRPO verifiers and managed model servers (Sprint 37.4.0)

- **`python-unit-tests` never shares a process with model code.** Each verification runs the row's
  tests (process T) and the model's completion (process M) separately; the trusted worker relays
  plain data between them (re-encoded values and opaque handles, identity-only equality). The verdict
  is read only from T's private pipe and needs a matching nonce, `tests > 0` and `ran == tests`, so
  patching `unittest`, reading frames or overriding `__eq__` inside M cannot forge a pass. By default
  T and M run in separate `bwrap` jails (`AGENT_OS_FORGE_CODE_VERIFIER_SANDBOX=rlimits` is an opt-in:
  T and the worker are non-dumpable and, as root, M drops to uid 65534; with `bwrap` as root M also
  runs as uid 65534 when that uid can start the jail). Every process gets `RLIMIT_NPROC`. Each
  verification runs under its own short-lived helper process that is the only child subreaper and
  spawns nothing but T and M, so it can kill exactly that verification's tree, daemons included, on
  completion or timeout, and the worker's other children survive. If the helper cannot start or does
  not confirm a clean sweep, the score is refused with `verifier_unavailable`.
- **Formal GRPO rewards** are scored by the Panel through a per-run loopback bridge (random port,
  32-byte bearer token, Host check, body cap, strict body, specs limited to the run's dataset). A
  missing solver fails the run as `verifier_unavailable`, never a zero reward.
- **Managed model servers.** `verified_managed_server` is granted only to a child the Panel spawned
  (argv only, a loopback port it allocated, scrubbed env) whose listening socket the OS attributes to
  that child (procfs on Linux, `lsof` on macOS, `Get-NetTCPConnection` / `netstat` on Windows; only
  sockets that can accept a connection to `127.0.0.1` count: that address, a wildcard or its
  v4-mapped form, never `[::1]` or another specific address) and
  whose served artifact re-digests to the candidate run. Evaluation calls the canonical
  `http://127.0.0.1:<port>`, proves listener ownership again before and after every evaluation call
  (on Linux every accepted server-side socket on the port must be the child's too, over `tcp` and
  `tcp6`, so an `SO_REUSEPORT` co-listener is caught even after it drops its listener), and
  re-verifies identity before the report is stored (`409 FORGE_ENDPOINT_IDENTITY_CHANGED`, no report).
  Without a proof the endpoint is `operator_attested`, which the promotion gate refuses by default.
  Live children are recorded one file per server in `<user-data>/forge/model-servers.ledger.d/`, so
  Panels sharing a user-data directory never overwrite each other's entries.

**Limitations.** In `rlimits` mode M has no filesystem isolation. Under a non-root worker,
`AGENT_OS_FORGE_CODE_VERIFIER_SANDBOX=rlimits` is now **refused fail-closed** unless
`AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS=1` is also set explicitly (because M runs as the
operator's own uid and can kill the worker or write into `/proc/<pid>/fd` of sibling processes
owned by that user). Use the default `bwrap` sandbox (which gives M its own pid namespace and
`/proc`) or run as root (M then drops to uid 65534). Unit-test RPC has no callbacks into the test, no
in-place mutation of passed lists and no `isinstance` against remote classes. A Panel killed with
`SIGKILL` leaves its model servers running until the next boot reaps them from the ledger. macOS
and Windows port-ownership proofs now both run against real listeners in CI (`macos-port-check`
and `verify (windows-latest)`);
both check listeners but not accepted
connections, and `lsof` without root may not see another user's wildcard listener. A co-listener that
binds and leaves within a single evaluation call (plus up to 250 ms on macOS/Windows) is not seen. In
`rlimits` mode (with the explicit non-root opt-in) a non-root solution can kill its scope helper:
the run fails closed, but daemons it started before that are not reaped.

## Forge imported candidates (Sprint 37.4.0)

A notebook-trained adapter comes back through an explicit import (`agent-os forge import`,
`POST /api/forge/imports`), never by copying files into the Forge directory.

- **Copy, do not trust the folder.** The source must be an absolute path to a real directory (a
  symlink or junction root is refused). Symlinks inside it, hard links, paths that resolve outside it
  (`FORGE_IMPORT_PATH_ESCAPE`), special files, unsafe names and pickle formats (`.bin`, `.pt`,
  `.pth`, `.pkl`, `.pickle`, `.ckpt`, `.joblib`) are refused. Size, file count and depth are capped
  (`AGENT_OS_FORGE_IMPORT_MAX_BYTES`, default 8 GiB; `AGENT_OS_FORGE_IMPORT_MAX_FILES`, default 256;
  depth 6; `413 FORGE_IMPORT_TOO_LARGE`). Each file is opened with `O_NOFOLLOW`, its inode, device and
  size are checked, it is hashed while copying, written with `wx` / `0600` and verified afterwards; a
  partial copy is removed. `adapter_config.json` and a structurally valid `adapter_model.safetensors`
  are required.
- **Provenance is checked, not asserted.** The record keeps the notebook export (file name, SHA-256,
  target, mode, recipe), the base model, the dataset id and manifest digest (re-verified on disk), the
  importer and the time. A synthetic notebook, another dataset or digest, or another base model (in
  the notebook or in `adapter_config.json`) is `409 FORGE_IMPORT_PROVENANCE_MISMATCH`. The record is
  sealed by a digest (`FORGE_IMPORT_RECORD_TAMPERED`).
- **Changed bytes invalidate everything.** The stored files are re-hashed before serving,
  requalification, evaluation (before and after the suite) and promotion. Any change, addition or
  removal invalidates the candidate permanently (`409 FORGE_IMPORT_ARTIFACT_CHANGED`, then
  `FORGE_IMPORT_INVALIDATED`), because every earlier result was for other bytes. Re-hashing reads in
  chunks that yield to the event loop, so a multi-GB adapter cannot stall Take Over or the kill
  switch.
- **Same gates as a local run.** Under the default `verified_required` policy, requalification needs
  a Panel-managed server serving exactly the imported digest (`409 FORGE_IMPORT_ENDPOINT_UNVERIFIED`),
  evaluation needs that requalification, promotion needs the candidate's own evaluation of the current
  digest, and the signed promotion gate is unchanged.

**Limitations.** `POST /api/forge/imports` is loopback-guarded, refused on hosted surfaces, and
requires the paired operator session (`403 CONTROLLER_OPERATOR_TOKEN_REQUIRED` without it;
`agent-os forge import` forwards `AGENT_OS_OPERATOR_SESSION` when explicitly provided). Promotion
still needs a trusted-signer receipt. The importer is the OS account running the Panel, not an
authenticated identity.

## Formal invariant verifier (Sprint 37.4.0)

- **z3:** specs are parsed as SMT-LIB and limited to declarations, assertions and exactly one
  `check-sat` (no `echo`, `get-info`, `eval`, `include`, output redirection or `:status`). The single
  result line must equal the expected verdict (default `unsat`); `sat`, `unknown`, errors, a non-zero
  exit or no output fail.
- **Lean 4:** a token pre-scan refuses `sorry`, `admit`, `native_decide`, any `axiom` declaration,
  `implemented_by` / `extern`, `#` commands, macros and other metaprogramming, `set_option` outside
  an allowlist, and imports outside the allowed roots. `#print axioms` must show only `propext`,
  `Classical.choice` and `Quot.sound` for every required theorem. Lean runs with `--json` on a temp
  copy; empty or comment-only files fail.
- **Spec paths and processes:** spec files must resolve inside the workspace with the right
  extension (a leading `-` is refused), and solvers run asynchronously with a process-tree kill on
  timeout.
- **Property checks:** the module must be inside `workspaceDir` and runs in a jailed node child
  (`bwrap` / Seatbelt). Without an OS sandbox the check is `skipped` (`unavailable`) unless
  `AGENT_OS_FORMAL_PROPERTY_UNSANDBOXED=1`.
- A missing solver is `skipped` and never satisfies a required check; an empty spec list or one with
  no required check is rejected.

**Limitations.** Property verdicts trust the workspace's own property code (jailed, not verified).
The Lean import allowlist trusts the operator's `LEAN_PATH` and toolchain. Lean parsing was tested
with a fake binary only.

## Agentic Watercooler: ACLs, live streams and agent tokens (Sprint 37.4.0)

- **Scoping.** All state (membership, subscriptions, storage, recall cache, revocation epochs) is
  keyed by `(lobbyId, roomId)`. Reading never grants membership. On the lobby the member table
  decides: a manager, or an active, unexpired member (invited, revoked or expired members are
  refused even if allowlisted), within the room's `allowed_agents` / `allowed_roles`; viewers can read
  but not publish. Non-members get `403 WATERCOOLER_ACL_ISOLATED`. In Local Mode agents are members
  only through explicit operator grants.
- **Live revocation.** Kicking a member revokes them from every room; room deletion, room ACL
  changes, lobby deletion and quarantine revoke or re-evaluate. Subscriptions carry revocation
  epochs, and the current ACL is checked immediately before every delivery, search and cached recall
  and on every reconnect, so an in-flight message or a re-granted member never revives an old
  subscription.
- **Stream re-checks.** The lobby SSE stream re-validates the session token on every beacon and
  every `AGENT_OS_WATERCOOLER_STREAM_RECHECK_MS` (default 15 s), which also re-runs the member ACL
  (catching an `expires_at` that passes), and ends with `event: revoked`. A slow consumer is closed at
  `AGENT_OS_WATERCOOLER_STREAM_MAX_BUFFER_BYTES` (default 256 KiB). Posting to a paused or closed lobby
  is refused; a quarantined lobby refuses every action.
- **Signed beacons.** Beacons are Ed25519-signed over every field, stored deep-frozen, re-verified on
  recall, list and delivery, and remote beacons are accepted only from trusted key ids
  (`AGENT_OS_WATERCOOLER_TRUSTED_KEYS`).
- **Per-agent token.** Local agents read beacons through `GET /api/watercooler/agent-recall` (or the
  `watercooler_recall` MCP tool) with an HMAC token the Panel derives per agent
  (`AGENT_OS_WATERCOOLER_AGENT_TOKEN_SECRET` pins the secret; it is random per boot otherwise and is
  removed from the Panel's env after reading). Results come only from rooms the agent is granted and
  the room ACL admits. Relays read and delete the token at boot, so runtime children never inherit
  it, and the Codex adapter passes MCP env values through the process env, never argv.
- **Swarm Mode proxy.** The Panel forwards a caller's `Authorization: Bearer` unchanged, otherwise
  its own lobby session, never both, and sends its own token only to an https or loopback lobby
  (`409 WATERCOOLER_LOBBY_INSECURE_URL`). The browser never receives it.

**Limitations.** A beacon's signature is the issuing node's key attesting the authenticated author,
not the author's own signature, and lobby keys rotate per process unless a key or key file is
configured. Lobby session tokens have no revocation list: expiry, secret rotation and membership
changes end live streams. The legacy-relay binding (`AGENT_OS_MULTIPLEX_AGENTS=0`) is matched by
display name and role; a local process that registers under the same name and role still cannot
read anything without the per-agent token.

## Reporting a vulnerability

This is an early-stage, Apache-2.0 project. If you find a security issue, please open a GitHub
issue describing the impact and reproduction (omit any real secrets), or contact the maintainer at
<https://gothard.dk>. Do not include live keys or tokens in reports.

---

Licensed under **Apache-2.0** · © 2026 R Digital.
