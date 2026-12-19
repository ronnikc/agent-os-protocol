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
   then one every 2 seconds) and the live-nonce store (1024) is never evicted to make room: when
   either limit is hit the answer is `429 OPERATOR_NONCE_RATE_LIMITED` with `Retry-After`, so a local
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
rate limits (denial of service of the receipt path, never a bypass).

## Browser controller (CDP) origin allowlist — what it governs (Sprint 37.4.0)

Once a session's first action sets its allowlist, the driver's Document guard stays on for the session target's lifetime, during and between actions. It covers main-frame navigations (including every redirect hop and navigations started by page script, timers or meta refresh), in-process iframes, and out-of-process iframes. OOPIFs are auto-attached paused and get their own guard before they run. Off-allowlist documents are failed with `BlockedByClient` before they load. Popups opened by the session target (or any other page in its isolated browser context) are closed as soon as the browser announces them. They are never attached to, read or driven, and the user's own tabs are never touched.

**Not governed by the allowlist:**
- Subresources (XHR/fetch, images, scripts, styles, fonts, WebSocket, EventSource, beacons) requested by an allowlisted page are NOT checked against the allowlist; only documents are.
- A popup's first request may leave the browser before the popup is closed: its URL, and anything the opener put in it, can reach the popup's server. Its response is never shown to, read by or acted on by the agent.
- If the browser has no CDP `Fetch` domain, only the post-navigation main-frame final-URL check applies. If it lacks `Target.setAutoAttach`, an OOPIF's *initial* document is still blocked, but its later self-navigations are not. If it lacks target discovery, popups are found through `Page.windowOpen` instead.

## Reporting a vulnerability

This is an early-stage, Apache-2.0 project. If you find a security issue, please open a GitHub
issue describing the impact and reproduction (omit any real secrets), or contact the maintainer at
<https://gothard.dk>. Do not include live keys or tokens in reports.

---

Licensed under **Apache-2.0** · © 2026 R Digital.
