<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Changelog

All notable changes to **Agent OS Protocol** are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.5.1] — 2026-12-09

Packaging release: the 5 public standalone SDKs move to the `@agent-os-protocol` npm scope and the Python bridge gains a PyPI publish job. No runtime or API changes.

### Changed

- **Public SDK npm scope renamed `@agent-os/*` → `@agent-os-protocol/*`:** `@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce`, `@agent-os-protocol/local-wallet`, and `@agent-os-protocol/governance-bridge` (package manifests, cross-SDK dependency ranges, imports, and docs). The `@agent-os` npm org belongs to another party. Private workspace packages keep their `@agent-os/*` names and are not published.
- **`publish-sdk.yml` npm step is re-runnable:** versions already on the registry are skipped, so a rerun after a partial failure completes the remaining packages.

### Added

- **PyPI publishing for `agent-os-bridge`:** new `publish-python` job in `.github/workflows/publish-sdk.yml` builds the wheel + sdist from `sdks/python/agent_os_bridge/` and publishes via PyPI OIDC Trusted Publishing (no API token).

### Migration

- Replace `@agent-os/<sdk>` with `@agent-os-protocol/<sdk>` in `package.json` dependencies and import specifiers for the 5 SDKs above. Nothing was ever published under the old names.

## [2.5.0] — 2026-12-08

Major release shipping **Phase 17 — Unified Control-Plane UI Wiring, Universal External Agent Governance Bridge (5th Public SDK `@agent-os/governance-bridge` + Zero-Dependency Python 3.10+ Client), Policy-Scoped Agent Browser Sandbox (`@agent-os/browser-tools`), Concordium Escrow Smart-Contract Spec + Live Fizzl Rehearsal & HTTP-200 `errorReason` Hardening, Node 24 GitHub Actions, CycloneDX 1.5 SBOM & Chaos Resilience Suite** across Windows, macOS (Apple Silicon & Intel), Linux, Remote Lobby, Python, and all 5 public standalone SDKs.

### Added

#### Phase 17 — Live Control-Plane UI, Universal Governance Bridge (TS+Python), Browser Sandbox, Concordium Escrow Spec & Supply-Chain/Chaos Hardening (Sprints 17.0.0–17.5.0, PRs #443–#450)
- **Live Panel & Remote Lobby Wiring for Phase 15–16 Controls (`agent-os/scripts/panel-routes/{compliance,escrow}-routes.ts`, `packages/lobby-server/src/routes/companion-routes.ts`, `apps/lobby-web/companion.html`, `AO-17A`, #444):** Exposed live `/api/compliance/{export,verify,policy/evaluate}` and `/api/escrow/{facilitators,list,create,lock,verify-release}` Panel routes, added `VerifierGatedEscrowEngine.listEscrows()`, wired `/api/v1/agent-lobby/:id/companion/{pair,claim,approvals,cosign}` Lobby routes directly into `apps/lobby-web/companion.html` (`npm run verify-phase17-ui-wiring`, 4/4; `verify-panel-live`, 15/15; `verify-ui`, 24/24).
- **Universal External Agent Governance Bridge — 5th Public SDK + Zero-Dep Python Client (`packages/governance-bridge/`, `sdks/python/agent_os_bridge/`, `AO-17B`, #445):** Shipped **5th public standalone npm SDK** `@agent-os/governance-bridge` (`AgentOsGovernanceBridge`, `wrapGovernedTool`) and **zero-dependency pure Python 3.10+ stdlib client** (`sdks/python/agent_os_bridge/`, `dependencies = []`, `AgentOsGovernanceClient`, `canonical_json`) so LangGraph, CrewAI, AutoGen, Claude Agent SDK, OpenAI Agents SDK, and Vercel AI SDK agents inherit Agent OS approvals, x402 payments (`FacilitatorRegistry`), and offline-verifiable audit/compliance exports (`npm run verify-governance-bridge`, 4/4 incl. live Python runtime; `verify-sdk-packages`, 3/3 across all 5 SDKs; wired into `.github/workflows/publish-sdk.yml`).
- **Policy-Scoped Agent Browser Sandbox & Visual Verifier (`packages/browser-tools/`, `packages/protocol-core/src/task-verifiers.ts`, `AO-17C`, #446):** Added `@agent-os/browser-tools` (`PolicyScopedBrowserSession`, `sanitizeBrowserDomSnapshot`, `computeBrowserMutationTermsDigest`, `runBrowserAssertVerifier`) enforcing per-mandate `allowedOrigins`, SSRF/scheme blocking (`file://`/`javascript:`/`data:`/RFC1918/`169.254.169.254`), `maxActionsPerRun`, automatic password/PAN/SSN/Bearer redaction & `InboundPromptFirewall` defanging, mandatory human `DecisionReceipt` mutation gating (`BROWSER_MUTATION_RECEIPT_REQUIRED`), and `browser-assert` `VerificationVerdict`s (`npm run verify-browser-sandbox`, 4/4).
- **Concordium Escrow Smart-Contract Spec, Live Fizzl Rehearsal & x402 HTTP-200 `errorReason` Hardening (`packages/concordium-commerce/src/{escrow-contract-spec,facilitator-registry}.ts`, `scripts/probe-public-services.mjs`, `AO-17D`, #447):** Added canonical Concordium CIS-2/PLT + CCD escrow encoders (`encodeEscrowLockParams`, `encodeEscrowReleaseParams`, `encodeEscrowOpenDisputeParams`, `encodeEscrowArbitrationParams`) and deterministic 32-byte `computeEscrowOnChainCommitment()` (`a0e5` 34-byte memo hex); folded live Fizzl feedback into `evaluateFacilitatorCapFallback()` (structured HTTP `200` `errorReason` matching: `seller_fee_credit_needed` -> `seller-prepaid-fees`, `*_limit` -> `self-hosted`) and `reconcileFacilitatorTransactions()` (`transactions[]` + `items[]` `tx`/`to`/`time` aliases); added `fizzl-testnet` & `fizzl-mainnet` probe targets (`scripts/probe-public-services.mjs`) supporting live CAIP-2 Concordium genesis network IDs plus opt-in `npm run verify-testnet-escrow-live` (`npm run verify-escrow-contract-spec`, 4/4; verified live against `ccd-facilitator.fizzl.eu` & `checkout.fizzl.eu`).
- **Supply-Chain Hygiene, Node 24 Actions, CycloneDX 1.5 SBOM & Chaos Resilience Suite (`scripts/generate-sbom.mjs`, `.github/workflows/*.yml`, `AO-17E`, #448):** Remediated critical (`cross-spawn`), low (`minimatch`), and direct `ws` (`^8.23.1`) findings via clean `npm audit fix`; upgraded all 5 GitHub Actions workflows to native Node 24 (`actions/checkout@v7`, `actions/setup-node@v7`, `actions/upload-artifact@v7`, `actions/download-artifact@v8`, `actions/attest-build-provenance@v4`) eliminating all Node 20 deprecation warnings; added deterministic zero-dependency CycloneDX 1.5 SBOM generator (`npm run generate-sbom`, attached to GitHub Releases in `release-desktop.yml`); and added `npm run verify-chaos-resilience` (5/5: SQLite WAL crash recovery, Postgres advisory-lock contention recovery, SIEM double-503 outage recovery with zero secret leaks, facilitator failover, runaway confined child timeout kill & SBOM validation).
- **Phase 17 E2E Gate, 88th Bundled Skill & Docs/Website Sync (`AO-17F`, #450):** Added `npm run verify-phase17-e2e` (4/4, in `verify-all`), added `universal-governance-bridge-browser-sandbox-and-live-cockpit` v1.1.0 skill, upgraded 7 specialist agents (`api`, `commerce-payments`, `frontend`, `security`, `infrastructure`, `test`, `boss-agent`), published `docs/external-agent-bridge-and-browser-sandbox.md` & `docs/phase-17/release-evidence.md`, and synced all docs & website (`npm run verify-launch`, 58/58).
- **Vikinghold: Age of Jarls Specialist Agent, 3 v1.1.0 Skills & Deployer App (`apps/age-of-jarls-agent/`, #449):** Added `age-of-jarls-player` specialist role (**69 specialist agents** total), `age-of-jarls-arena` team preset (**12 presets**), 3 v1.1.0 bundled skills (`age-of-jarls-gameplay`, `age-of-jarls-realm-deployment`, `age-of-jarls-qa-audit` — **91 bundled skills** total), and CSP-hardened standalone Concordium CIS-8004 + Passkey + BYOK deployer web app (`apps/age-of-jarls-agent/`).

## [2.4.0] — 2026-12-08

Major release shipping **Phase 16 — Live Kernel OS Sandbox Confinement, Marketplace Proof-Backed Reputation & Pluggable x402 Facilitator Registry (incl. Opt-In Fizzl Mainnet/Testnet Sponsored Presets), HA Multi-Instance Postgres Lobby + Enterprise OIDC/SAML SSO, Trace-to-Eval Replay Lab & Built-In Mobile Companion PWA** across Windows, macOS (Apple Silicon & Intel), Linux, Remote Lobby, and all 4 public standalone SDKs.

### Added

#### Phase 16 — Live Kernel Sandbox, Pluggable x402 Facilitators, HA Enterprise Lobby + SSO, Eval Replay & Mobile Companion PWA (Sprints 16.0.0–16.5.0, PRs #435–#441)
- **Live Kernel OS Sandbox Execution & Per-Mandate Egress Allowlist (`@agent-os/adapters`, `@agent-os/local-sandbox`, Tauri Desktop Rust, `AO-16A`, #436):** Added `spawnConfinedProcess()` & `execConfinedProcess()`, wired `sandboxTier` / `allowNetwork` / `onRefusal` into `LocalWorkspaceToolExecutor` & `BackgroundAgentRunner`, added real zero-dependency Win32 kernel Job Object FFI (`CreateJobObjectW` + `SetInformationJobObject` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` in `apps/desktop/src-tauri/src/os_sandbox.rs` verified on `windows-latest`), and emitted structured `SANDBOX_EGRESS_DENIED` `CapabilityRefusalRecord`s from `LocalEgressProxy` into `.agent-os-audit.json` (`npm run verify-live-os-sandbox`, 4/4; dual-OS `rust-check` green).
- **Marketplace Revocation, Proof-Backed Reputation & Pluggable x402 Facilitator Registry (`@agent-os/protocol-core`, `@agent-os/concordium-commerce`, CLI, Panel, `AO-16B`, #437):** Added `verifyMarketplacePackageWithRevocation()` and anti-Sybil `computeProofBackedReputation()` (scoring strictly from distinct verified buyer `DecisionReceipt`s + `VerificationVerdict`s); added `FacilitatorRegistry` keeping `self-hosted` default while supporting opt-in community sponsored presets (**Fizzl** Mainnet `https://checkout.fizzl.eu` & Testnet `https://ccd-facilitator.fizzl.eu`) and SSRF-guarded custom URLs, parsing `/supported` `operator: { name, contact, termsUrl, transactionsUrl, transactionsJsonUrl, sponsorshipCaps: { daily, perBuyerDaily, perSellerDailyFree, feesUrl } }`, reconciling `/transactions.json` by `decisionReceiptDigest` memo, and surfacing `429` cap fallbacks (`agent-os doctor --x402 --list-facilitators`, `/api/marketplace/{facilitators,reputation}`, `npm run verify-marketplace-reputation`, 4/4).
- **HA Multi-Instance Postgres Lobby, Pub/Sub Fanout & Enterprise OIDC/SAML SSO (`@agent-os/lobby-server`, `AO-16C`, #438):** Added driver-agnostic `PostgresStateCoordinator` (`pg_try_advisory_xact_lock` worker fencing + versioned OCC), echo-free multi-pod `LobbyPubSubAdapter` (`InMemoryPubSubAdapter` + SSRF-guarded `UpstashRestPubSubPublisher`), and `verifyOidcIdToken()` / `verifySamlAssertion()` mapping enterprise IdP groups onto Org RBAC while enforcing non-custodial `assertNotBareSsoForSignedDecision()` (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`) (`npm run verify-ha-lobby-sso`, 4/4).
- **Deterministic Trace-to-Eval Replay Lab & Evidence-Based Model Router (`@agent-os/providers`, CLI, `AO-16D`, #439):** Added `exportEvalReplayFixture()`, `validateEvalReplayFixture()` (fail-closed `SECRET_LEAK_BLOCKED` & SHA-256 tamper rejection), `runEvalReplayMatrix()`, `proposeEvidenceRoutingUpdate()`, `applyEvidenceRoutingProposal()` (fail-closed `HUMAN_APPROVAL_REQUIRED`), and `agent-os eval replay` CLI (`npm run verify-eval-replay`, 4/4).
- **Built-In Mobile Companion PWA & Remote M-of-N Push-to-Sign Approvals (`@agent-os/lobby-server`, `apps/lobby-web`, `AO-16E`, #440):** Added zero-install PWA (`apps/lobby-web/{companion.html,manifest.webmanifest,sw.js}` with zero `/api/` caching), `CompanionPairingManager` (single-use 5-min HMAC QR pairing: `409` replay / `410` expiry), SSRF-guarded secret-redacted HMAC push alerts, and remote `ES256` Passkey / WalletConnect v2 M-of-N co-signing preserving `VOICE_CANNOT_SIGN`, `TERMS_DIGEST_MISMATCH`, and `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` (`npm run verify-mobile-companion`, 4/4).
- **Phase 16 E2E Gate, 87th Bundled Skill & Docs/Website Sync (`AO-16F`, #441):** Added `npm run verify-phase16-e2e` (5/5, in `verify-all`), added `production-scale-sandbox-marketplace-and-mobile-signing` v1.1.0 skill (**87 bundled skills** total), upgraded 7 specialist agents, published `docs/enterprise-scale-and-mobile-approvals.md` & `docs/phase-16/release-evidence.md`, and synced all docs & website (`npm run verify-launch`, 58/58).

## [2.3.0] — 2026-12-08

Major release shipping **Phase 15 — Federated Cross-Org A2A Economy, Signed Skill/Agent/Verifier/Blueprint Marketplace, Verifier-Gated x402 Escrow & M-of-N Dispute Settlement, Enterprise Compliance Evidence Packs (EU AI Act / ISO 27001 / SOC 2) + Policy-as-Code / Redacted SIEM & Rootless Cross-Platform OS Process Sandbox Tier** across Windows, macOS (Apple Silicon & Intel), Linux, Remote Lobby, and all 4 public standalone SDKs.

### Added

#### Phase 15 — Federated Cross-Org A2A Economy, Signed Marketplace, Verifier Escrow, Enterprise Compliance & Rootless OS Sandbox (Sprints 15.0.0–15.5.0, PRs #413, #428–#433)
- **Federated Cross-Org A2A Discovery & Verifiable Handoffs (`@agent-os/protocol-core`, `@agent-os/lobby-server`, `AO-15A`, #428):** Added `signFederatedAgentCard()`, `verifyFederatedAgentCard()`, SSRF-guarded `validateFederationEndpointUrl()`, `discoverRemoteFederation()`, `dispatchFederatedHandoff()`, and `FederationRegistry` (`/api/v1/agent-lobby/federation/{discover,handoff}`) enabling isolated Org A ↔ Org B A2A/MCP collaboration with signed CIS-8004 `did:ccd:` cards, pre-task x402 + IEEE 7012 / ePD 5(3) negotiation, buyer `DecisionReceipt`s, immutable `verifierContractSha256`, and zero-secret isolation (`npm run verify-federated-a2a`, 4/4).
- **Signed Skill, Agent, Verifier & Blueprint Marketplace (`@agent-os/protocol-core`, CLI, Panel, `AO-15B`, #429):** Added canonical `agent-os-package/v1` manifests (`signMarketplaceManifest()`, `verifyMarketplacePackage()`, `analyzeMarketplaceArtifactSafety()`), `agent-os marketplace sign|verify` CLI, `/api/marketplace/*` routes, and Desktop Panel **Marketplace** browser (`marketplace-browser.js`) enforcing offline Ed25519/ES256 verification and static safety scoring fail-closed before install (`npm run verify-signed-marketplace`, 4/4).
- **Verifier-Gated x402 Escrow & M-of-N Dispute Settlement (`@agent-os/concordium-commerce`, `AO-15C`, #430):** Added `VerifierGatedEscrowEngine` and `computeDisputeTermsDigest()` enforcing `draft -> locked -> verifying -> released | disputed -> refunded | settled_by_arbitration` with immutable `verifierContractSha256` locking (`VERIFIER_CONTRACT_MISMATCH`, `FORGED_VERDICT`), automated release on independent `TaskVerifierContract` pass, and M-of-N human arbitrator co-signatures backed by `.agent-os-audit.json` evidence (`npm run verify-escrow-settlement`, 3/3).
- **Enterprise Compliance Packs, Policy-as-Code & Secret-Redacted SIEM (`@agent-os/protocol-core`, `@agent-os/lobby-server`, CLI, `AO-15D`, #431):** Added `exportComplianceEvidencePack()`, `verifyComplianceEvidencePack()`, and `agent-os compliance export|verify` mapping cryptographic evidence onto EU AI Act (Art. 9/12/14), ISO/IEC 27001, and SOC 2 controls with mandatory `TECHNICAL EVIDENCE ARTIFACT ONLY` disclaimer and fail-closed secret/raw-PII rejection; added declarative `PolicyRuleSet` + SSRF-guarded external OPA/Rego hook (`evaluateExternalOpaPolicy()`) and secret-redacted `EnterpriseSiemDispatcher` (`splunk-hec`, `datadog-logs`, `otlp-http`, HMAC `signed-webhook` with retry) (`npm run verify-compliance-packs`, 4/4).
- **Rootless Cross-Platform OS Process Sandbox Tier (`@agent-os/adapters`, Tauri Desktop Rust, CLI, Panel, `AO-15E`, #432):** Added `packages/adapters/src/os-process-sandbox.ts` and `apps/desktop/src-tauri/src/os_sandbox.rs` (`get_os_sandbox_status` + Rust unit tests) providing rootless confinement via macOS Seatbelt (`sandbox-exec` denying `~/.ssh`, `~/.aws`, Keychains, Concordium vaults), Linux `bubblewrap` (`bwrap --unshare-pid --die-with-parent --unshare-net`), and Windows Job Objects (`KILL_ON_JOB_CLOSE`, memory/process bounds, Restricted Token, secret-stripping env sanitizer), with fail-closed `os-native-strict` (`OS_SANDBOX_BACKEND_UNAVAILABLE`) surfaced in `agent-os doctor` and `GET /api/ops/sandbox-status` (`npm run verify-os-sandbox`, 4/4; dual-OS `rust-check` green).
- **Phase 15 E2E Gate, 86th Bundled Skill & Docs/Website Sync (`AO-15F`, #433):** Added `npm run verify-phase15-e2e` (5/5, in `verify-all`), added `federated-a2a-escrow-and-compliance-packs` v1.1.0 skill (**86 bundled skills** total), upgraded 7 specialist agents, published `docs/federated-a2a-and-compliance.md` & `docs/phase-15/release-evidence.md`, and synced all docs & website (`npm run verify-launch`, 58/58).

## [2.2.0] — 2026-12-08

Major release shipping **Phase 14 — Multi-User Remote Swarm Lobby & M-of-N Signed Approvals, Cross-Machine Workstation Bridges & Org-Wide Audits, Live EUDI Wallet OpenID4VP (`dc+sd-jwt`) Verifier, Always-On SQLite WAL Background Tray Agents & Local-First Voice Control (`VOICE_CANNOT_SIGN`)** across Windows, macOS (Apple Silicon & Intel), Linux, Remote Lobby, and all 4 public standalone SDKs.

### Added

#### Phase 14 — Multi-User Team Swarms, Live EUDI OID4VP Verifier, Background Tray Agents & Local Voice (Sprints 14.0.0–14.5.0, PRs #412, #421–#426)
- **Multi-User Remote Swarm Lobby, Org RBAC & M-of-N Approvals (`@agent-os/protocol-core`, `@agent-os/lobby-server`, `apps/lobby-web`, `AO-14A`, #421):** Added 4-tier Org RBAC (`owner` | `approver` | `operator` | `viewer`), time-bounded single-use HMAC-SHA256 invite tokens (`POST .../invites`, `/join-invite`, `/revoke`), `QuorumApprovalPolicy` + `evaluateQuorumCoSignature()` requiring `M >= 2` distinct verified human `DecisionReceipt`s over the exact canonical `terms_digest` (rejecting duplicate signers `409`, stale digests `409`, and `viewer`/`operator` `403`), live member presence, org FinOps budget caps (`402 ORG_BUDGET_EXCEEDED`), and Remote Lobby Team Governance & M-of-N co-signing UI (`npm run verify-multi-user-lobby`, 4/4).
- **Shared Team Rooms, Cross-Machine Workstation Bridges & Org-Wide Audit Exports (`@agent-os/lobby-server`, `@agent-os/lobby-client`, `@agent-os/protocol-core`, `AO-14B`, #422):** Added `WorkstationBridgeManager` and `WorkstationBridgeClient` advertising only non-secret capabilities (`400 SECRET_MATERIAL_FORBIDDEN` on secret leaks), keeping `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` OFF by default (`403 REMOTE_EXECUTION_DISABLED`), requiring local workstation owner approval (`403 NOT_WORKSTATION_OWNER`) + `TaskVerifierContract` verdict (`409 VERIFICATION_REQUIRED`), distributed `FileScopeLease` conflict arbitration (`409 FILE_LEASE_CONFLICT`), shared `GoalBlackboard` OCC, and `exportOrgGovernanceAuditBundle()` (`GET .../org/audit-export`, `agent-os audit export --org <lobbyId>`) (`npm run verify-team-bridge`, 4/4).
- **Live EUDI Wallet OpenID4VP Verifier & Selective-Disclosure Credential Bridge (`@agent-os/identity-derived`, `@agent-os/lobby-server`, Panel, `AO-14C`, #423):** Added `EudiOid4vpVerifier` and `/api/eudi/oid4vp/{request,callback,status/:id,bridge-passkey,issuers}` enforcing strict minimal-disclosure predicates (`400 RAW_PII_REQUEST_FORBIDDEN`), single-use nonce anti-replay (`409 NONCE_REPLAYED`), Trusted Issuer Registry (`403 UNTRUSTED_ISSUER`), fail-closed Status List revocation (`403 CREDENTIAL_REVOKED`, `403 STATUS_LIST_UNAVAILABLE`), immediate raw `vp_token`/PII discard, and 1-click bridging into `national_authority` Derived Passkeys + scoped `AgentDelegationGrant`s (`npm run verify-eudi-oid4vp`, 4/4).
- **Always-On Background Agents, Event Triggers & Desktop Tray Daemon (`@agent-os/lobby-server`, Tauri Desktop, Panel, `AO-14D`, #424):** Added pure-Node `node:sqlite` WAL `BackgroundAgentRunner` (`background_jobs`, `background_runs`, `background_meta`) supporting `cron`, debounced `fs_watch`, HMAC-signed `webhook_event`, and `inbox_request` triggers, WAL crash-safe restart resume, mandatory `maxToolTurns` + `spendCapUsd` hard stops, `TaskVerifierContract` completion gates, `awaiting_signature` native notification deep links (`agent-os://open-approval?request_id=...`), Tauri tray daemon controls (**Background Agents: Active / Pause All**, **Pending Approvals (N)**, **Launch Minimized at Login** `--minimized`), and Panel kill-switch controls (`npm run verify-background-agents`, 4/4; dual-OS `rust-check` green).
- **Local-First Voice Interface & Physical-Only Signing Guard (`@agent-os/adapters`, Panel, Lobby Server, `AO-14E`, #425):** Added `VoiceProviderAdapter` supporting loopback-guarded `local-whisper-piper` (`127.0.0.1` only, `LOCAL_VOICE_LOOPBACK_ONLY`), `browser-web-speech`, opt-in `cloud-byok`, and graceful unconfigured fallback; added Panel Voice Control Bar (`#btn-voice-ptt` / `voice-bar.js`); enforced fail-closed **`403 VOICE_CANNOT_SIGN`** across Local Panel `/decide`, Unified Approvals, Embedded Wallet signing/minting/deploy/faucet/passkey routes, and Remote Lobby `/decide` (`npm run verify-voice-interface`, 4/4).
- **Phase 14 E2E Gate, 85th Bundled Skill & Docs/Website Sync (`AO-14F`, #426):** Added `npm run verify-phase14-e2e` (5/5, in `verify-all`), added `multi-user-swarm-eudi-and-background-agents` v1.1.0 skill (**85 bundled skills** total), upgraded 7 specialist agents, published `docs/team-swarm-and-eudi.md` & `docs/phase-14/release-evidence.md`, and synced all docs & website (`npm run verify-launch`, 58/58).

## [2.1.0] — 2026-12-08

Major release shipping **Phase 13 — Live Concordium Mainnet/Testnet Network Execution, Configurable Multi-Wallet Signing (Embedded / Passkey / Chrome Wallet Fallback / WalletConnect v2), OS Keychain Auto-Unlock, Verifier-Gated Task Completion, Recomputed Mandate Refusal Ledger, Ed25519-Verified Desktop Auto-Updater & Secret-Free Setup Blueprints** across Windows, macOS (Apple Silicon & Intel), Linux, Remote Lobby, and all 4 public standalone SDKs.

### Added

#### Phase 13 — Live Concordium Execution, Configurable Multi-Wallet Signing, Verifier-Gated Autonomy & Turnkey Blueprints (Sprints 13.0.0–13.5.0, PRs #411, #414–#419)
- **Live Concordium Mainnet/Testnet Network Transport (`@agent-os/local-wallet`, `AO-13A`, #414):** Added `createConcordiumNetworkTransport()` (`packages/local-wallet/src/network-client.ts`) wrapping `@concordium/web-sdk` `ConcordiumGRPCWebClient` and `wallet-proxy` (`/v1/global`, credential deployment, live CCD+PLT balances via exact BigInt `formatMicroCcdToCcd`, tx status polling, Testnet-only `requestTestnetFaucetDrop` failing closed `TESTNET_ONLY` on Mainnet), SSRF-validated `createSponsoredAgentMintTransport()`, `/api/wallet/balances` & `/api/wallet/faucet` routes, and live Drawer balance/faucet controls (`npm run verify-live-wallet-transport`, 4/4).
- **Configurable Multi-Wallet Signing Across Local, Desktop & Remote Lobby (`@agent-os/protocol-core`, Panel, Lobby Web, `AO-13B`, #415):** Added `SigningProviderPreference` (`auto` | `embedded-wallet` | `passkey` | `chrome-wallet` | `walletconnect`) and `resolveEffectiveSigningProvider()` (`packages/protocol-core/src/signing-providers.ts`): instant in-app signing when embedded wallet is configured, seamless automatic fallback to Chrome Browser Wallet (`/wallet-handoff`) when no local wallet is set up or when explicitly chosen, and native Chrome/Passkey/WalletConnect defaults on Remote Lobby (`apps/lobby-web/index.html` `#remote-signer-provider`); added unified `window.agentOsSignDecision()` confirmation modal (`npm run verify-in-app-signing`, 4/4).
- **Desktop OS Keychain Auto-Unlock, Optional WalletConnect v2 & Multi-Account Basics (`AO-13C`, #416):** Wired Rust OS Keychain seal/unseal (`/api/wallet/keychain/export-key`, `/api/wallet/unlock-with-key`) into `identity-wallet.js` while keeping mandatory single-use signing confirmations; added `WalletConnectPairingBridge` (dormant when `AGENT_OS_WALLETCONNECT_PROJECT_ID` is unset, `wc:<topic>@2` pairing for `ccd:mainnet`/`ccd:testnet` when configured); added Concordium HD `deriveAdditionalAccount()` and `setActiveAccount()` (`npm run verify-wallet-pairing`, 3/3).
- **Verifier-Gated Task Completion, Recomputed Mandate Gate & Typed Refusal Ledger (`@agent-os/protocol-core`, `AO-13D`, #417):** Added `TaskVerifierContract` (`command` | `file-exists` | `json-schema` | `skill-verifier`), `VerificationVerdict`, scrubbed-env `runTaskVerifier()`, fail-closed `enforceTaskCompletionGate()` (`409 VERIFICATION_REQUIRED`), review-gated Skill Studio `validateSkillVerifierDescriptor()`, `evaluateRecomputedActionGrant()` emitting typed `CapabilityRefusalRecord`s, `RefusalAndVerdictLedger`, and hash-chained `verification_verdict` + `capability_refused` entries inside `.agent-os-audit.json` (`npm run verify-verifier-gate`, 4/4; `verify-audit-bundle`, 5/5).
- **Ed25519-Verified Desktop Auto-Updater, Setup Blueprints & Explore Demo Mode (`@agent-os/protocol-core`, Panel, `AO-13E`, #418):** Added `exportSetupBlueprint()` & `validateAndParseSetupBlueprint()` (`.agent-os-setup.json` with deterministic SHA-256 and fail-closed secret & 24-word seed scanner), `checkForVerifiedDesktopUpdate()` verifying Ed25519 signatures over `latest.json` fail-closed, `EXPLORE_DEMO_WORKSPACE_SNAPSHOT`, `/api/setup/{blueprint/export,blueprint/import,update-check,demo-mode}` routes, and Panel **Blueprints & Demo** welcome modal (`npm run verify-setup-blueprints`, 3/3).
- **Phase 13 E2E Gate, Live Testnet Smoke Script, npm OIDC & 84th Bundled Skill (`AO-13F`, #419):** Added `npm run verify-phase13-e2e` (5/5, in `verify-all`), opt-in `npm run verify-testnet-live`, npm OIDC Trusted Publishing (`vars.NPM_TRUSTED_PUBLISHING == 'true'` + `NPM_TOKEN` fallback) in `.github/workflows/publish-sdk.yml`, added `live-wallet-and-verifier-gated-execution` v1.1.0 skill (**84 bundled skills**), upgraded 7 specialist agents, published `docs/phase-13/release-evidence.md`, and synced all docs & website (`npm run verify-launch`, 58/58).

## [2.0.0] — 2026-12-07

Major release shipping **Phase 12 — Embedded Non-Custodial Concordium Identity Wallet, Zero-Chrome Human ID → Passkey → Gasless Agent ID Onboarding, Dual-Path Passkey Account Recovery & Truly Self-Contained Multi-OS Desktop Installers (Bundled Node.js 22 Runtime)** across Windows, macOS (Apple Silicon & Intel), Linux, and 4 public standalone SDK packages.

### Added

#### Phase 12 — Embedded Concordium Wallet, Passkey Recovery & Self-Contained Desktop Runtime (Sprints 12.0.0–12.5.0, PRs #402–#408)
- **Embedded Non-Custodial Local Concordium Wallet Core (`@agent-os/local-wallet`, `AO-12A`, #403):** Created the 4th public standalone SDK (`@agent-os/local-wallet`) implementing standard BIP-39 24-word seed generation/validation (`@scure/bip39`), `ConcordiumHdWallet` derivation (`Mainnet` default + `Testnet` toggle), `AES-256-GCM` + `scrypt` (`N=32768`) encrypted vault (`agent-os-concordium-vault/v1`), portable `.ccd-wallet` encrypted export/import, Rust OS Keychain unlock-key sealing (`wallet_seal_unlock_key` / `wallet_unseal_unlock_key` / `wallet_clear_unlock_key`), single-use signing confirmation tokens, loopback `/api/wallet/*` routes, and offline-verifiable Concordium `DecisionReceipt` signing (`npm run verify-local-wallet`, 5/5).
- **Zero-Chrome Human ID Issuance, Zero-PII On-Chain Account Creation & 24-Word Recovery (`AO-12B`, #404):** Implemented protocol-level Concordium Human ID issuance (`listIdentityProviders`, `startIdentityIssuance`, `completeIdentityIssuance` keeping raw `identityObject` strictly encrypted), zero-PII account deployment (`deployConcordiumAccount` with default `revealedAttributes: []`), 24-word identity/account recovery (`recoverIdentitiesAndAccounts`), strict-CSP static fragment relay (`apps/website/wallet-callback.html` → `agent-os://identity-callback?code_uri=...`), and SSRF-guarded callback parsers in TypeScript & Rust (`npm run verify-identity-ceremony`, 4/4).
- **Device Passkey Cross-Binding, 1-Tap WebAuthn PRF Recovery & Lost-Device Passkey Revocation (`AO-12C`, #405):** Added `bindPasskeyToConcordiumAccount()` (RFC 7638 JWK thumbprint + Concordium-signed `agent-os-passkey-binding-v1` + HKDF-SHA256 WebAuthn PRF master-key wrapping), `.agent-os-recovery.json` export & 1-tap `recoverVaultWithPasskey()` (with seamless passphrase fallback on non-PRF authenticators), and `rotatePasskeyAfterSeedRecovery()` atomically revoking lost-device Passkeys in `DerivedPasskeyRegistry` (`npm run verify-passkey-ceremony`, 5/5).
- **1-Click Gasless Human → Agent ID Minting & Unified 4-Step Identity Wizard (`AO-12D`, #406):** Added `mintAgentIdsWithEmbeddedWallet()` and plain-English mandate presets (`read-only`, `workspace-builder`, `commerce-capped`), `/api/wallet/presets` & `/api/wallet/agents/mint-batch` routes, and the unified 4-step **Identity & Wallet Wizard** (`#btn-open-identity-wallet` / `agent-os-panel/tabs/identity-wallet.js`) wired to Tauri `identity-callback-return` deep-link events (`npm run verify-agent-id-flow`, 3/3; `verify-panel-live`, 15/15; `verify-ui`, 24/24).
- **Truly Self-Contained Desktop Installers with SHA-256-Verified Bundled Node.js 22 Runtime (`AO-12E`, #407):** Added `scripts/fetch-bundled-node.mjs` downloading pinned Node.js `v22.19.0` for `win-x64`, `darwin-arm64`, `darwin-x64`, and `linux-x64` with fail-closed `SHASUMS256.txt` verification into Tauri `externalBin: ["binaries/agent-os-node"]` (avoiding Linux `.deb` `/usr/bin/node` collisions); updated Rust `resolve_node_binary()` precedence (`AGENT_OS_NODE_BIN` → bundled executable dir → bundled resource dir → system `node`) with unit tests and CI/release pipeline wiring (`npm run verify-desktop-packaging`, 6/6; `verify-desktop-runtime`, 9/9; dual-OS `rust-check` green).
- **Phase 12 E2E Gate, 4th Public SDK Packaging, 83rd Bundled Skill & Docs/Website Sync (`AO-12F`, #408):** Added `npm run verify-phase12-e2e` (6/6, in `verify-all`), added `@agent-os/local-wallet` to `verify-sdk-packages` and `.github/workflows/publish-sdk.yml` (4 public standalone SDKs), added `embedded-concordium-wallet-and-passkeys` v1.1.0 skill (**83 bundled skills**), upgraded 6 specialist agents, published `docs/desktop-identity-wallet.md` & `docs/phase-12/release-evidence.md`, and synced all docs & website (`npm run verify-launch`, 58/58).

## [1.9.0] — 2026-12-07

Major release shipping **Phase 11 — Local-First Native API Agent Harness, Local LLM Turnkey Setup (Unsloth Desktop / Ollama / LM Studio), Adaptive Execution Profiles, Non-Developer Agent & Skill Deployment UX, and Public Standalone SDK Packaging** across Windows, macOS, Linux, and the Swarm Lobby.

### Added

#### Phase 11 — Local-First Native API Harness, Adaptive Profiles, Onboarding & Public SDKs (Sprints 11.0.0–11.4.0, PRs #395–#400)
- **Unsloth Desktop & First-Class Local API Providers (`@agent-os/providers`, `@agent-os/adapters`, `AO-11A`, #396):** Added `Authorization: Bearer` (`ANTHROPIC_AUTH_TOKEN` / `UNSLOTH_AUTH_TOKEN`), optional keyless loopback mode, and `cache_read_input_tokens` telemetry to `AnthropicCompatibleProvider`; added loopback-guarded `unslothLocalProvider` (`http://127.0.0.1:8888`) and Unsloth auto-discovery to `discoverLocalModels()`; added full OpenAI `tool_calls` formatting/parsing to `LocalOfflineProvider` (Ollama / LM Studio); and registered `LocalApiRuntimeAdapter` (`id: 'api'`) in `runtimeRegistry` so local teams run with zero external vendor CLI (`npm run verify-local-api-providers`, 5/5).
- **Cross-Platform Local Workspace Tool-Use Engine & MCP Bridge (`@agent-os/adapters`, `AO-11B`, #397):** Added `LocalWorkspaceToolExecutor` with workspace-safe `read_file`, `write_file`, `edit_file`, `list_files`, `search_files`, `git_status`, `git_diff`, `run_shell` (model-selected timeouts + `background: true`), and `poll_shell_job`; added cross-platform `resolveLocalShell()` (Windows `pwsh` → `powershell.exe` / `git-bash`, macOS `zsh` → `bash` → `sh`, Linux `bash` → `sh`), `buildSanitizedToolEnv()` secret scrubbing, `StdioMcpToolBridge` (JSON-RPC 2.0 MCP client), and `LocalSnapshotSandbox` integration (`npm run verify-local-agent-tools`, 4/4).
- **Adaptive Harness Profiles, Per-Turn Resource Meter & Model-Editable Context (`@agent-os/adapters`, `@agent-os/lobby-server`, `AO-11C`, #398):** Added `HarnessProfile` (`structured` | `minimal-shell` | `auto` — `auto` picks `structured` typed tools for local open-weights models and `minimal-shell` compact prompt + shell for frontier cloud models), configurable `maxToolTurns` (default 25), per-turn `ResourceMeter` (`$0.00 local` for offline models + FinOps `spendCapUsd` hard-stop for cloud models), `WorkingContextManager` (`context_manage`: `list_turns`, `prune_tool_output`, `compact_range`), and Hosted Lobby parity (`npm run verify-adaptive-harness`, 5/5).
- **Cross-Platform Fresh-Machine Onboarding, Remote Lobby Bridge & Non-Developer Agent/Skill Deployment UX (`@agent-os/protocol-core`, Panel, CLI, `AO-11D`, #399):** Added `inspectMachinePrerequisites()` with OS-specific install recipes for Windows (`winget`/`scoop` incl. PowerShell 7 `Microsoft.PowerShell`), macOS (`brew`), and Linux (`apt`/`dnf`/`pacman`); added `testProviderConnection()` (1-turn `ping_tool` probe) and `probeRemoteLobbyBridge()`; upgraded `agent-os doctor` v2 and added `agent-os setup` CLI; mounted `/api/setup/doctor`, `/api/setup/skill-packs`, `/api/providers/test-connection`, and `/api/setup/remote-lobby-bridge`; upgraded Panel UX with **Local / Cloud API (`api`)** runtime + **Adaptive Harness** selectors, interactive **⚙ Setup Wizard**, non-developer **Research & Assistant** starter squad, **5 Ready-Made Agent Templates** with 1-click deploy, **1-Click Skill Packs** & plain-English Quick Add Skill, and `docs/local-llm-quickstart.md` (`npm run verify-onboarding-setup`, 6/6; `npm run verify-panel-live`, 15/15; `npm run verify-ui`, 24/24).
- **Phase 11 E2E Gate, Public Standalone SDKs, 82nd Bundled Skill & Docs/Website Sync (`AO-11E`, #400):** Added `npm run verify-phase11-e2e` (5/5, in `verify-all`), promoted `@agent-os/protocol-core`, `@agent-os/lobby-client`, and `@agent-os/concordium-commerce` from `private: true` to public packages (`publishConfig.access = "public"`, pinned semver deps, `npm pack --dry-run` gate, and `.github/workflows/publish-sdk.yml` for GitHub Release `.tgz` uploads + npm provenance publish), marked internal-only packages private, added `local-api-and-adaptive-harness` v1.1.0 skill (**82 bundled skills**), updated 6 specialist agents, published `docs/phase-11/release-evidence.md`, and synced all docs & website (`npm run verify-launch`, 58/58).

## [1.8.0] — 2026-12-07

Major release shipping **Phase 10 — End-to-End Cryptographic Execution Chain, Receipt-Gated x402 Commerce, Fail-Closed Signed Loops & Sandbox, Tamper-Evident Governance Audit Bundles, Publishable Standalone SDKs & Phase 9–10 Capable Bundled Agents/Skills** across Windows, macOS, Linux, and the Swarm Lobby.

### Added

#### Phase 10 — End-to-End Cryptographic Execution Chain, Audit Bundles & Standalone SDKs (Sprints 10.0.0–10.5.0, PRs #387–#393)
- **Interactive CSP-Hardened `/wallet-handoff` Signing & Verifiable Receipt Ledger UI (`AO-10A`, #388):** Extracted `agent-os/scripts/panel-routes/wallet-handoff-routes.ts` serving a strict nonce-CSP, `X-Frame-Options: DENY`, XSS-safe DOM `textContent` signing page supporting **Concordium Browser Wallet** (`window.concordium`) and **Browser Passkey (WebCrypto ES256)** over `canonicalDecisionReceiptBytes`; enriched `POST /api/wallet-handoff/start` (`decision_sign`); and added a filterable **Verifiable Receipt Ledger** with 1-click JSON download to `agent-os-panel/tabs/requests.js` (`npm run verify-panel-live`, 15/15; `npm run verify-ui`, 24/24).
- **Receipt-Gated x402 Commerce & On-Chain Memo Binding (`@agent-os/concordium-commerce`, `AO-10B`, #389):** Added validated `decisionReceiptDigest?: string` to `PaymentReceipt` (`canonicalReceiptJson`, `hashPaymentReceipt`, `verifyPaymentReceiptOnChain`), plus `computeCommerceQuoteTermsDigest()` and `createReceiptGatedAuthorization()` failing closed (zero signer release) unless a verified Ed25519, ES256, or `concordium-account` `DecisionReceipt` matches the exact live x402 quote & commercial terms (`npm run verify-receipt-commerce`, 5/5).
- **Fail-Closed Signed Execution for Durable Loops & Local Sandbox + SQLite WAL Local Lobby (`@agent-os/lobby-server`, `AO-10C`, #390):** Added `verifySignedExecutionGate()`, `computeLoopCheckpointTermsDigest()`, and `computeSandboxApplyTermsDigest()` enforcing opt-in `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` (`403`/`409`/`400`) across Loop checkpoints and Local Sandbox diff applies; upgraded `SqliteLobbyStore` with indexed `lobby_requests` WAL persistence, `migrateJsonLobbyToSqlite()`, and `createResilientLocalLobbyStore()` wired into Local Panel (`npm run verify-signed-execution`, 4/4).
- **Tamper-Evident Governance Audit Bundles & OTel Receipt Attribution (`@agent-os/protocol-core`, `@agent-os/lobby-server`, `AO-10D`, #391):** Added secret-free, SHA-256 hash-chained `.agent-os-audit.json` `exportGovernanceAuditBundle()` / `verifyGovernanceAuditBundle()`, `agent-os audit export|verify` CLI (`agent-os/scripts/audit-cli.ts`, `bin/agent-os.mjs`), OTel `agent_os.decision_receipt` spans (`payload_digest`, `terms_digest`, `mandate_ref`), and `GET /api/ops/audit-bundle` + Ops Cockpit 1-click export button (`npm run verify-audit-bundle`, 5/5).
- **Publishable Standalone SDK Packages & Panel Modularization Wave 2 (`AO-10E`, #392):** Added compiled ESM + `.d.ts` `dist/` exports (`main`, `types`, `files`, `exports`) to `@agent-os/protocol-core`, `@agent-os/lobby-client`, and `@agent-os/concordium-commerce` + `npm run build-sdk` (`npm run verify-sdk-packages`, 2/2 plain Node.js ESM import outside repo); extracted `apps-routes.ts`, `ops-routes.ts`, and `files-routes.ts` under `npm run typecheck-scripts` (~459 lines removed from monolith), fixing pre-existing `FileScopeLease.scopes` & `GoalBlackboard` bugs.
- **Phase 10 E2E Gate, Bundled Agents/Skills Upgrade (81 Skills) & Docs/Website Sync (`AO-10F`, #393):** Added `npm run verify-phase10-e2e` (5/5, in `verify-all`), added `verifiable-decision-receipts` & `governance-audit-bundles` v1.1.0 skills (81 total), upgraded 5 core skills and 9 specialist agents with Phase 9 & 10 capabilities, published `docs/phase-10/release-evidence.md`, and synced `README.md`, `docs/`, `CLAUDE.md`, `agent-os/STATE.md`, and `apps/website/index.html`.

### Fixed
- **Production Deploy, Desktop Release & Fresh-Clone Smoke SDK Build:** Added `npm run build-sdk` after `npm ci` in `.github/workflows/deploy.yml`, `.github/workflows/release-desktop.yml`, and `scripts/smoke.sh` so compiled workspace SDK `dist/` exports are always present before booting `lobby-server`, website, or bundling desktop sidecars.

## [1.7.0] — 2026-12-07

Major release shipping **Phase 9 — Verifiable Governance Plane, Operator Decision Hooks, Mandate Policy Gates, External Agent Kit Interop & Panel Runtime Hardening** across Windows, macOS, Linux, and the Swarm Lobby.

### Added

#### Phase 9 — Verifiable Governance Plane, External Agent Kit Interop & Panel Hardening (Sprints 9.0.0–9.5.0, PRs #378–#384)
- **Pre-Commit Request Decision Hooks & Verifiable Operator Receipts (`@agent-os/protocol-core`, `@agent-os/lobby-server`, `AO-9A`, #378):** Added canonical `terms_digest` (`sha256("agent-os-decision-terms-v1:" + canonicalJson(...))`) and non-custodial `DecisionReceipt` v1 envelope (`decision-receipts.ts`), shared pre-commit hook runner (`decision-hooks.ts`: loopback/HTTPS SSRF-guarded `AGENT_OS_DECISION_HOOK_URL`, programmatic `LobbyServerOptions.onRequestDecision`, client-signed `/decide` with `409` TOCTOU `expected_terms_digest` guard, `GET .../requests/:id/receipt`, `request_decided` audit event), unified local panel decision pipeline, verbatim Requests card terms & Signed Receipt viewer, and `docs/lobby/decision-hooks.md` (`npm run verify-decision-hooks`, 6/6 → 10/10).
- **Native Wallet / Passkey Signing, Concordium Verifier & Offline Receipt CLI (`AO-9B`, #380):** Added `signDecisionReceiptEs256()` / `verifyDecisionReceiptEs256()` (WebAuthn / Derived Passkey), `verifyDecisionReceiptConcordium()` (`@agent-os/concordium-commerce` via `@concordium/web-sdk`), non-custodial `decision_sign` Wallet Handoff + Requests card **Sign & Approve (Wallet)** UX, and offline `agent-os verify-receipt` CLI (`npm run verify-decision-hooks`, 10/10).
- **Mandate-Aware Policy Gate & Signed Receipts Across All 6 Unified Approval Gates (`AO-9C`, #381):** Added deterministic `computeUnifiedApprovalTermsDigest()` across all 6 Unified Approvals Inbox sources (`lobby`, `loop`, `skill`, `handoff`, `sandbox`, `finops`), fail-closed `AgentDelegationManager.checkMandateGrant()` + `createMandatePolicyHook()` enforcing active status, expiry, live `accountAuthorityFingerprint` rotation, allowed actions, and numeric `spendingCap` + asset match, and durable `UnifiedDecisionReceiptStore` wired across all 6 gates + `/api/approvals/unified/receipts` (`npm run verify-mandate-gates`, 3/3).
- **External Agent Kit Interop — MCP Approval Tools, Signed Outbound Webhooks & Replay Kit (`AO-9D`, #382):** Added `request_approval` and `get_decision_receipt` tools to `LobbyMcpServer` (13 tools total), SSRF-guarded signed `OutboundWebhookDispatcher` (HMAC-SHA256 + Ed25519 with bounded retries) wired into `LobbyServer` and Local Panel (`AGENT_OS_OUTBOUND_WEBHOOK_URL`), and runnable `examples/verifiable-approvals/` reference kit (`npm run verify-interop`, 3/3).
- **Panel Server Modularization, Strict Script Typecheck & Live Panel Smoke Gate (`AO-9E`, #383):** Extracted Coordination, Unified Approvals, and Local Lobby Requests routes out of `agent-os-panel-server.ts` into strictly typed `agent-os/scripts/panel-routes/*` (~500 lines removed from monolith), fixed pre-existing `localCoordinator` / `SkillPatchProposal` / `HandoffContract` / `recordReview` mismatches, added `tsconfig.scripts.json` + CI `npm run typecheck-scripts`, added `npm run verify-panel-live` (14/14, in `verify-all`), and refreshed `agent-os/STATE.md` & `CHANGELOG.md`.
- **Phase 9 E2E Gate, SDK Export Checks & Docs/Website Sync (`AO-9F`, #384):** Added `npm run verify-phase9-e2e` (5/5, in `verify-all`), published `docs/phase-9/release-evidence.md`, and synchronized `README.md`, `docs/`, and `apps/website/index.html`.

## [1.6.0] — 2026-12-06

Major release shipping **Phase 8 — Complete Panel Experience, Hardened Workspace Files Explorer, Local-First Apps Hub (with Jog CI & Local MCP Manager), Live DAG Gantt, Smart Kanban, Native Phase 6/7 Tab Wiring & Unified Approvals Inbox** across Windows, macOS, Linux, and the Swarm Lobby.

### Added

#### Phase 8 — Complete Panel Experience & Workspace Parity (Sprints 8.0.0–8.5.0, PRs #370–#376)
- **Hardened Workspace Files Explorer (`@agent-os/protocol-core`, `AO-8A`, #371):** Re-rooted `/api/files*` to `activeWorkspaceDir` with strict `resolveWorkspaceSafePath()` boundary checks, fail-closed secret-file denylisting (`.env*`, `*.pem`, `*.key`, SSH keys, `secrets.vault.json`, `R8-01`), CSRF mutation guards, bounded workspace search (`GET /api/files/search`), file CRUD (`/api/files/{create,rename}` + `DELETE /api/files`), active Phase 6 Agent File-Lease badges (`🔒 <agent>`), and 1-click **Index to Knowledge RAG** (`npm run verify-workspace-files`, 3/3).
- **Local-First Apps Hub, MCP Server Manager & Jog CI (`@agent-os/protocol-core`, `AO-8B`, #372):** Replaced the Local/Desktop Apps empty placeholder with a full Local Apps Hub featuring first-class [**Jog CI**](https://usejog.com/join/ronnikc) drop-in GitHub Actions runner tiers (`jog`, `jog-max`, `jog-max-4vcpu`, `jog-max-8vcpu`), workflow scaffold & non-destructive `runs-on: ubuntu-*` converter (`R8-02`), a zero-plaintext-secret **Local MCP Server Manager** (`R8-03`) with 1-click Claude Desktop / Cursor / Windsurf JSON export, Local Offline AI discovery, and safe local CI/Vercel/Supabase scaffolds (`npm run verify-local-apps`, 4/4).
- **Live DAG Gantt, Drag-and-Drop Smart Kanban & Sprint Wave Preview (`@agent-os/protocol-core`, `AO-8C`, #373):** Added `discoverWorkspacePhases()` (auto-discovering `agent-os/planning.json`, `docs/phase-*`, legacy phases, and live tasks) and `computeTaskDagWaves()` (topological parallel waves, blocked indicators, cycle & file-scope conflict detection), upgraded `gantt.js` with filters & 1-click **Launch in Live Loop Mode**, upgraded `tasks.js` with HTML5 drag-and-drop columns, filters, DAG chips, **SmartDispatcher Auto-Assign**, and Task Detail **Maker-Checker Handoff Review**, and added **Pre-Flight Wave Preview** to `sprint.js` (`npm run verify-planning-ui`, 3/3).
- **Native Panel UI Wiring for Phase 6 & Phase 7 Engines (`AO-8D`, #374):** Wired `loop.js` directly to durable SQLite `/api/loop/v2/runs` (plus new `POST /api/loop/v2/runs` launcher), added **Citation RAG (Zero-Python)** multi-format upload & `[title#chunk-n]` search to `kb.js`, added the **Custom 5-Field Cron & Event Automations** builder to `scheduled.js`, and added the **`<agent-os-assist>` v2 Web Component** generator + Diagnostics Firewall tester to `uiassist.js` (`npm run verify-ui`, 23/23).
- **Unified Human-in-the-Loop Approvals Inbox & Messages v2 (`@agent-os/protocol-core`, `AO-8E`, #375):** Added `buildUnifiedApprovalsInbox()` and `/api/approvals/unified*` (same-origin guarded `R8-04`) consolidating Lobby requests, Durable Loop checkpoints, Self-Learning Skill proposals, Maker-Checker handoffs, Sandbox diffs, and FinOps alerts into `requests.js` with source filter pills & 1-click actions; upgraded `messages.js` with full-text search, Prompt-Injection Firewall badges, and Local Mode RAG file attachments (`npm run verify-approvals-inbox`, 2/2).
- **Phase 8 E2E Gate & Docs/Website Sync (`AO-8F`, #376):** Added `npm run verify-phase8-e2e` (5/5, wired into `verify-all`), `docs/phase-8/release-evidence.md`, and updated `README.md`, `docs/`, and `apps/website/index.html`.

## [1.5.0] — 2026-12-05

Major release shipping **Phase 7 — 100% Private Offline Local AI, Zero-Python Citation RAG, Inbound Prompt-Injection Firewall & FinOps Guard, Custom Cron/Event Automations & Remote Chat Approvals, UI Assist v2, and the Operations & FinOps Cockpit** across Windows, macOS, Linux, and the Swarm Lobby.

### Added

#### Phase 7 — Offline Local AI, Zero-Python RAG, Firewall, Automations, UI Assist v2 & Ops Cockpit (Sprints 7.0.0–7.5.0, PRs #362–#368)
- **Offline Local AI Providers & Hybrid Tiering (`@agent-os/providers`, `AO-7A`, #363):** Added zero-API-key `ollama-local` (`127.0.0.1:11434`) and `lmstudio-local` (`127.0.0.1:1234`) providers with strict SSRF loopback enforcement (`isSafeLocalBaseUrl`, `R7-01`), automatic local model discovery (`discoverLocalModels`), `HybridModelTierRouter` (privacy-sensitive & routine work routed locally; frontier cloud escalation on complexity/retries), local USD savings estimation, and `/api/providers/{local-models,tier-route}` Panel routes (`npm run verify-local-ai`, 4/4; `npm run verify-providers`, 14/14).
- **Zero-Python Document Extraction & SQLite FTS5 Citation RAG (`@agent-os/knowledge-engine`, `AO-7B`, #364):** Added pure-Node extractors for `.html`, `.csv`/`.tsv`, `.json`/`.yaml`, Deflate ZIP `.docx`/`.odt`, and FlateDecode `.pdf` with a 25 MB memory guard (`R7-02`, zero Python required by default; optional `AGENT_OS_USE_MARKITDOWN=1`), plus `KnowledgeRagStore` (SQLite WAL + FTS5 BM25, SHA-256 incremental skip, secret redaction, `[title#chunk-n]` citations) and `/api/kb/v2/*` Panel routes (`npm run verify-knowledge-rag`, 4/4).
- **Inbound Prompt-Injection Firewall & Workspace FinOps Policy Guard (`@agent-os/protocol-core`, `AO-7C`, #365):** Added deterministic `scanAndSanitizeUntrustedInput()` (zero-width/bidi stripping, instruction-override/exfiltration defanging, escape-proof `<untrusted_data>` provenance envelopes, `block` mode `R7-03`) wired automatically into `KnowledgeRagStore` and chat webhooks, plus `WorkspaceFinOpsGuard` (daily/monthly USD spend caps, single-call approval pause, tool denylist, `requireLocalForSensitive` local downgrade) and `/api/security/firewall-scan` + `/api/finops/policy` Panel routes (`npm run verify-security-firewall`, 4/4).
- **Custom Cron/Event Automations & Signed Remote Chat Checkpoint Approvals (`@agent-os/lobby-server`, `AO-7D`, #366):** Added `AutomationRuleEngine` (5-field UTC cron expressions + typed `loop_paused`, `sandbox_undo`, `pr_opened`, `budget_alert`, `task_failed` event rules with cooldown protection & execution history), signed Slack/Telegram/Discord `/approve` and `/reject` checkpoint commands with fail-closed `403` `approverIds` allowlist (`R7-04`), and `/api/automations/*` Panel routes (`npm run verify-automations`, 3/3).
- **UI Assist v2 Rich Diagnostics, Sandbox Preview Gate & `<agent-os-assist>` (`@agent-os/ui-assist-core`, `AO-7E`, #367):** Extended UI Assist with structured `UiAssistDiagnostics` (DOM selector, viewport, WCAG violations, console & network errors), `sanitizeUiAssistDiagnostics()` stripping URL query secrets/API keys/injections (`R7-05`), `UiAssistSandboxPreviewGate` (`suggest -> preview_diff -> applied -> undone`), and the drop-in `<agent-os-assist>` Web Component (`agent-os-panel/ui-assist-widget.js`; `npm run verify-ui-assist`, 34/34).
- **Operations & FinOps Cockpit, OpenTelemetry Export & Secret-Free Workspace Backup (`AO-7F`, #368):** Added `exportOpenTelemetryTraces()` emitting redacted OTLP/JSON `resourceSpans`, `exportWorkspaceBundle()` & `importWorkspaceBundle()` producing SHA-256-verified secret-free `.agent-os-bundle.json` workspace snapshots (failing closed on secret contamination `R7-06`), the Panel **Operations & FinOps Cockpit** (`agent-os-panel/tabs/ops-cockpit.js`) with `/api/ops/{otel,workspace-export,workspace-import}`, full `npm run verify-phase7-e2e` suite (7/7), `docs/phase-7/release-evidence.md`, and README/docs/website sync.

## [1.4.0] — 2026-12-05

Major release shipping **Phase 6 — Living Memory, Real Durable Autonomous Loops, Closed-Loop Self-Learning & Precision Multi-Agent Coordination** across Windows, macOS, Linux, and the Swarm Lobby.

### Added

#### Phase 6 — Living Memory, Live Loops, Self-Learning & Precision Swarms (Sprints 6.0.0–6.5.0, PRs #354–#360)
- **Cross-Platform Living Memory & Knowledge Graph (`@agent-os/memory`, `AO-6A`, #355):** Built a pure-Node `node:sqlite` WAL + FTS5 memory store (`MemoryStore`) with mandatory secret redaction, pin/forget controls, temporal fact contradiction detection & resolution, JSONL import/export, deduplicated episodic failure memory, and a pure-Node static dependency graph & 2-hop blast-radius analyzer (`build-graph-node.mjs`) eliminating all Bash/`jq` errors on Windows post-merge hooks (`npm run verify-memory-v3`, 6/6).
- **Task-Scoped Hybrid Recall & Panel Memory Inspector (`AO-6B`, #356):** Added `recallForTask()` combining FTS5 BM25 + sparse TF-IDF cosine + pinned boost + touched-file & blast-radius boost + recency decay + prioritized `## Warnings from Past Failures` injection, wired `renderTaskAwareMemoryContext()` in `packages/relay`, added `/api/memory/v3/*` Panel endpoints, and shipped the interactive **Living Memory & Graph Inspector** UI (`agent-os-panel/tabs/memory-inspector.js`; `verify-memory-v3` 8/8, `verify-ui` 18/18).
- **Live Durable Loop Mode & Sandbox Auto-Rollback (`AO-6C`, #357):** Added `LoopRunStore` (`node:sqlite` WAL persistence surviving restarts and async checkpoint approvals), `LiveSandboxLoopDriver` running real sandboxed commands with automatic byte-for-byte workspace rollback on `regression_blocked` and cross-agent independent review enforcement (`reviewer !== author`), adaptive stall recovery (`strategy_adapted`), parallel wave delegation (`partitionDisjointWaves`), and `/api/loop/v2/*` Panel endpoints (`npm run verify-loop-live`, 4/4).
- **Closed-Loop Self-Learning & Live A/B Eval Engine (`AO-6D`, #358):** Added `OutcomeTelemetryStore` rolling agent/skill/model scorecards, `SelfLearningEngine` turning retried failures and Sandbox Undos into review-gated Skill Studio `pending_review` patch proposals (never auto-mutating active skills) plus replayable regression `eval_cases`, dynamic 68-agent package ownership resolution, upgraded SQLite-backed `eval-runner.ts`, and `/api/learning/*` + `/api/eval/run` Panel routes (`npm run verify-self-learning`, 4/4).
- **Precision Multi-Agent Coordination (`AO-6E`, #359):** Added `GoalBlackboardStore` (optimistic concurrency `409` on stale revision + secret redaction), `FileScopeLeaseManager` + Merge Arbitrator (TTL expiry + automatic disconnect release), `HandoffRegistry` enforcing Maker-Checker independent review (`403` on self-approval), `SmartDispatcher` scoring by role/path/telemetry/load with automatic quota-exhaustion failover, and `/api/coordination/*` Panel routes (`npm run verify-coordination`, 5/5).
- **End-to-End Flywheel Suite, Release Filter Fix & Docs/Website Sync (`AO-6F`, #360):** Added `npm run verify-phase6-e2e` (7/7 steps proving all 4 Phase 6 pillars end-to-end), excluded cached `linuxdeploy*.AppImage` helpers from Linux release artifact collection in `release-desktop.yml`, and updated `README.md`, `docs/`, `docs/phase-6/release-evidence.md`, and `apps/website/index.html`.

## [1.3.0] — 2026-12-05

Major release shipping **Phase 5 — Cross-Platform Tauri v2 Desktop App, Tiered Local Sandbox Engine & Zero-Cost Multi-OS Installers (Windows, macOS, Linux)** alongside the expanded **68-Specialist Agent Roster & 79-Skill Bundled Catalog**.

### Added

#### 68-Specialist Agent Roster & 79-Skill Bundled Catalog (PRs #342–#344)
- **7 New Bundled v1.1.0 Skills & 3 Revised Skills (#342):** Added `aesirx-cmp-setup`, `consent-negotiation-compliance`, `x402-concordium-commerce`, `derived-identity-and-delegation`, `hosted-app-integrations`, `hosted-sandbox-workspaces`, and `knowledge-base-ingestion`; revised `identity-verification`, `mcp-server-config`, and `database-migration-audit` (**79 bundled skills**, all scoring 100/100).
- **2 New Platform Specialists & 10 Upgraded Agents (#343):** Added `commerce-payments` and `mcp-architect` (**68 specialist agents**, **11 Starter Presets**), upgraded 10 integration-aligned specialists, and removed legacy boilerplate across 7 core agents.
- **Interactive 79-Skill Website Catalog & Docs Sync (#344):** Added filterable `#skills-catalog` section on `apps/website/` with automated parity verification in `verify-launch`.

#### Phase 5 — Tauri v2 Desktop App, Tiered Local Sandbox & Zero-Cost Multi-OS Distribution (Sprints 5.0.0–5.5.0, PRs #345–#351)
- **Decoupled Portable Runtime & Compiled Sidecar (`AO-5A`, #346):** Added `resolveRuntimePaths`, `WorkspaceRegistry`, and `DesktopSecurityGuard` (256-bit session token + strict Origin/CSRF protection) in `@agent-os/protocol-core`, `--desktop` / `--watch-parent` / dynamic-port flags in `agent-os-panel-server.ts`, and `scripts/build-desktop-sidecar.mjs` producing self-contained `dist/sidecar/` bundles with Concordium WASM (`npm run verify-desktop-runtime`, 8/8).
- **Tiered Local Sandbox Engine (`@agent-os/local-sandbox`, `AO-5B`, #347):** Added non-Git `LocalSnapshotSandbox` (diff/apply/1-click undo + hardened `assertInsideRoot`), OS-native Tier 1 sandboxing (`buildSanitizedChildEnv`, macOS Seatbelt, Linux `bwrap`), credential-free `LocalEgressProxy` (401/403/SSRF/429 + host-only secret injection), strict rootless Tier 2 container args, and `/api/sandbox/*` Panel routes (`npm run verify-local-sandbox`, 9/9).
- **Tauri v2 Native Shell, OS Keychain Vault & Wallet Handoff (`AO-5C`, #348):** Added `apps/desktop/` Rust Tauri v2 shell (system tray, `agent-os://` deep links, native folder picker, `keyring` v3 OS Keychain bridge), AES-256-GCM `DesktopSecretVault`, single-use `WalletHandoffManager` (rejecting private-key payloads and nonce replays), and dual-OS Rust CI (`verify-desktop-rust.yml`, `npm run verify-desktop-shell`, 3/3).
- **Non-Developer Onboarding Wizard & Visual Diff/Undo UX (`AO-5D`, #349):** Added `agent-os-panel/tabs/desktop-ux.js` with a 3-step Day-1 onboarding wizard, Workspace Mode vs. Developer Mode toggle, visual Local Sandbox Diff & 1-Click Undo drawer, and drag-and-drop Knowledge import (`npm run verify-ui`, 17/17).
- **Zero-Cost Multi-OS Packaging & Signed Updater Pipeline (`AO-5E`, #350):** Added `.github/workflows/release-desktop.yml` building Windows (`.msi`/`.exe`), macOS Apple Silicon & Intel (`.dmg`, ad-hoc signed with drop-in `APPLE_*` upgrade hooks), and Linux (`.AppImage`/`.deb`) with SLSA provenance, plus `scripts/generate-desktop-release-manifests.mjs` emitting `SHA256SUMS.txt`, Homebrew Cask (`--no-quarantine`), Winget YAML, Scoop JSON, and Ed25519-signed `latest.json` (`npm run verify-desktop-packaging`, 4/4).
- **Security Red-Team Suite & OS-Aware Website Download Hub (`AO-5F`, #351):** Added `npm run verify-local-sandbox-security` (6 automated negative security tests), hardened `assertInsideRoot` against absolute/NUL paths, shipped the OS-detecting `#desktop-download` hub on `apps/website/` (`npm run verify-launch`, 58/58), and recorded release evidence in `docs/phase-5/release-evidence.md`.

## [1.2.0] — 2026-12-05

Major release adding **Gemini CLI & Gemini API (BYOK)** runtime/provider support, **Git worktree isolation**, **Task DAG & structured Boss tools**, **SQLite WAL persistence**, **Run Trace & Cost Attribution**, **standalone `agent-os` CLI & Eval Harness**, **self-hosted Concordium x402 CCD/PLT facilitator & preflight doctor**, **Origin Wallets (EUDI SD-JWT VC, Concordium IdP, gated Google/Apple mDL) & Trust-Inherited Derived Passkey IDs**, **ePrivacy Art. 5(3) / GDPR / IEEE 7012-2025 ("MyTerms") / CCPA-GPC compliant agentic consent negotiation**, the **`@agent-os/aesirx-cmp-mcp` site installer MCP server**, and an **interactive Phase 4 browser sandbox**.

### Added

#### Next-Level Multi-Agent Runtime, Storage & CLI (Sprints N1–N6, PRs #317–#323)
- **Gemini CLI & Gemini API Provider (#317):** Added `GeminiCliAdapter` (`gemini-cli`) and `GeminiCompatibleProvider` (`@agent-os/providers`, BYOK `GEMINI_API_KEY`) alongside Claude and Codex runtimes with live readiness pills and local model/runtime switching in the Panel.
- **Per-Task Git Worktree Isolation & Diff/Merge UI (#318):** Isolated concurrent local agent work items in dedicated `.agent-os/worktrees/` branches with redacted diff preview and safe merge/cleanup controls.
- **Structured Boss Tools & Server-Enforced Task DAG (#319):** Enforced acyclic task dependency graphs (`depends_on`), upstream completion gating, and structured coordination tools.
- **SQLite WAL Store & Run Trace / Cost Attribution (#320, #321):** Added zero-dependency `node:sqlite` WAL durable persistence (`SqliteLobbyStore`) and token/cost attribution per agent, task, and run.
- **Standalone `agent-os` CLI & Skill/Model A/B Eval Harness (#322, #323):** Added `bin/agent-os.mjs` (`init`, `doctor`, `panel`, `lobby`, `relay`, `eval`) and `npm run eval` for deterministic A/B benchmarking.

#### Self-Hosted Concordium x402 Facilitator & PLT Stablecoins (Sprints P1–P2, PRs #324–#326)
- **Sovereign Concordium x402 Facilitator (`agent-os facilitator`, #324):** Added `@agent-os/concordium-commerce` self-hosted facilitator supporting native **CCD** and **Protocol-Level Token (PLT)** stablecoins (`EURR`, `USDR`) with daily sponsor quotas, energy caps, and pre-sponsor PLT allow/deny list eligibility checks.
- **x402 Preflight Doctor, Spend Statements, Memo-Hash Receipts & Counterparty ZK Policies (#325, #326):** Added `agent-os doctor --x402 <url>`, `agent-os wallet statement`, canonical SHA-256 memo-hash payment receipts (`validatePaymentReceipt` / `hashPaymentReceipt`), and composable Concordium counterparty identity & ZK proof policy hooks.

#### Origin Wallets, Trust-Inherited Derived Passkey IDs & Scoped Agent Delegations (Sprints E1–E4, PRs #327–#332)
- **Origin Wallet Verification & EUDI SD-JWT VC (#327):** Added `@agent-os/identity-derived` with RFC 9901 SD-JWT VC + holder KB-JWT (`c_nonce`, `aud`, `cnf.jwk`) verification, cached bitstring status lists, Concordium IdP, EU Age, and capability-gated Google/Apple mDL adapters, plus genesis-bound CAIP-2 network validation.
- **Trust-Inherited Derived Passkey IDs (#328):** Added `DerivedPasskeyRegistry` with WebAuthn FIDO2 verification, signCount clone detection, RFC 5869 HKDF PRF pairwise key derivation, and `accountAuthorityFingerprint` rotation invalidation.
- **Scoped Agent Delegations & Consent Relay (#329):** Added `AgentDelegationManager` binding holder keys, allowed actions, spending caps, policy versions, and instant revocation.
- **Idempotent Agent ID Reconciliation & Cross-Chain Key Proofs (#330–#332):** Added `RegistryOperationTracker`, exact Agent Card byte-hash verification, canonical CIS-8004 coordinates, Solana Ed25519 / Ethereum cross-chain binding proofs, and comprehensive README & website synchronization.

#### Phase 4 — Compliant Agentic Consent Negotiation, CMP MCP Server & Interactive Sandbox (Sprints 4.0.0–4.3.0, PRs #333–#340)
- **Phase 4 Plan & Phase 3 Delivery Sync (#333):** Published `docs/phase-4/` (including `consent-negotiation-spec.md` assessing TDDDG §26 Consent Agents, IEEE 7012-2025 "MyTerms", ePD Art. 5(3), GDPR, and CCPA/GPC) and synced `docs/phase-3/` with open AesirX and Concordium partner PRs.
- **Compliance Contracts & Negotiation Engine (`@agent-os/consent-negotiation`, #334, #335):** Implemented strict ePrivacy Art. 5(3) Disclosure Manifest validation (rejecting vague recipient lists and missing storage/data items), IEEE 7012 standard agreement matching, hard W3C GPC (`Sec-GPC: 1`) / CCPA opt-out non-override precedence, bounded low-cardinality Portable Coarse Interest Profiles, 3-way deterministic negotiation (`auto-reject`, `auto-opt-out`, `bounded-auto-accept`, fail-closed `escalate-to-human`), Ed25519 bilateral receipts, `disclosureHash` drift invalidation, and idempotent revocation outbox dispatch (`npm run verify-consent`, 22/22 checks).
- **AesirX CMP MCP Server & Turnkey Quickstart (`@agent-os/aesirx-cmp-mcp`, #336, #340):** Shipped a 6-tool JSON-RPC 2.0 / MCP `2024-11-05` stdio server (`agent-os cmp-mcp` / `npm run cmp-mcp`) for Next.js/React and WordPress sites (`cmp_install`, `cmp_configure_consent`, `cmp_privacy_scan`, `cmp_enable_verify_and_access`, `cmp_enable_agent_negotiation`, `cmp_rollback`) with preview-first diffs, secret rejection, client setup guides (`docs/cmp-mcp-quickstart.md` for Antigravity, Cursor, Claude Code, Codex CLI, Gemini CLI), and an opt-in skill (`examples/skills/aesirx-cmp-setup/SKILL.md`; `npm run verify-cmp-mcp`, 7/7 checks).
- **Live End-to-End Showcase & Interactive Browser Sandbox (#337, #338, #339):** Added `examples/phase4-cmp-showcase/` (`agent-os demo-phase4` / `npm run demo-phase4` and `npm run verify-phase4-showcase`, 7/7 scenarios) uniting EUDI PID → Derived Passkey → IEEE 7012 MyTerms, US GPC/CCPA opt-out, undeclared third-party vendor escalation, x402 PLT (`EUDemo`) pay-for-access with strict consent isolation, and instant human withdrawal.

## [1.1.0] — 2026-12-04

Major feature release adding a full versioned **Skill Lifecycle & Skill Studio**, **multiplexed stateful local agent hosting**, a **native 11-tool Lobby MCP server**, **scoped rooms & pre-delivery guardrails**, **signed bidirectional chat webhooks**, **Day-1 progressive disclosure**, **durable task runs & revision-pinned independent PR reviews**, and the **Phase 2 cloud workspaces, Marketplace, and 66-role roster workflows** landed since `v1.0.0`.

### Added

#### Skill Lifecycle & Skill Studio (Sprints S1–S4, PRs #311–#315)
- **Canonical Skill Core & Versioned Storage (#311):** Added `SkillRecord` schema, cross-format Markdown parser (YAML frontmatter, Agent OS headers, and plain Markdown), deterministic linter (`validateSkillRecord` rejecting embedded secrets and unsafe `curl | sh` shell pipes), gitignored local skill store (`agent-os/training/skills/<slug>/`), manager-gated hosted `/api/v1/agent-lobby/lobbies/:id/skills` API, revision diffs & rollback, and bundled skill forking.
- **Multi-Source Import & AI/Structural Refiner (#312):** Added multi-file skill bundle and raw-reference-doc import (attaching extra files under `references/`), 40-char commit-pinned GitHub Markdown import preview, deterministic & model-backed skill refinement presets (`distill`, `tighten`, `add-quality-gate`, `custom`) with unified diff and token-delta preview, and review-gated `pendingRefinement` accept/dismiss.
- **Skill Studio Panel UI (#313):** Added interactive **Skill Studio** modal (`agent-os-panel/tabs/skills.js`) accessible from **Agents → Skill Studio** and per-agent **Skills** buttons, featuring library filters (`All/Active/Drafts/Bundled/Retired`), multi-source importer, structured Markdown editor, multi-agent & room chip pickers, refine diff preview, pending proposal banner, revision diff/rollback, and 1-click bundled fork.
- **Relevance-Scored Recall, Dry-Run Testbench & MCP Skill Tools (#314):** Upgraded local (`localTrainingContext`) and hosted (`recallRosterTraining`) recall to rank active skills by pinned boost, agent/room scope, and keyword/trigger overlap within a strict character budget (recording versioned `<skillId>@v<version>` IDs in `training_context_prepared` audit events). Added dry-run **Test Recall** simulator (`simulate-recall`, zero LLM cost) to local/hosted APIs and Skill Studio, plus 3 native MCP tools (`skill_list`, `skill_read` with `references/` path-traversal guards, and review-gated `skill_propose_refinement`).

#### Collaboration Architecture, Guardrails, Stateful Hosting & Onboarding (Sprints A–D, PRs #306–#310)
- **Pre-Delivery Guardrails & Cross-Platform Diary Context (#306):** Added `validateLobbyMessageContent()` and `redactSensitiveText()` enforcing message/HTTP/WebSocket/upload size limits and stripping API keys, tokens, private keys, and PII (preserving DIDs, UUIDs, and git SHAs) across lobby messages, tasks, MCP calls, and webhooks. Replaced Bash-coupled diary scripts with pure-Node `renderDiaryContext()` working identically on Windows, macOS, and Linux.
- **Scoped Rooms, Capability Grants, Unified Local Coordinator & Metered Schedules (#307):** Added first-class `LobbyRoom` channels (`#general` + custom rooms) with `allowed_agents`/`allowed_roles` ACLs and explicit `external_bindings`; enforced `allowedTools`, `deniedTools`, and workspace `pathScopes` in `ApiRuntimeAdapter`; unified Local Mode onto the same `LobbyCoordinator` + `InMemoryLobbyStore` as Swarm Mode; and upgraded scheduled tasks to adapter-driven, budget-metered execution (tokens, cost, wall-clock caps) with lobby failure alerts.
- **Day-1 Progressive Disclosure, Quickstart & Local Custom Agents (#308):** Redesigned the Panel tab bar with progressive disclosure (6 Day-1 core tabs upfront + persistent `More (9) ▾` toggle), live `/api/runtimes` and `/api/providers` readiness pills, 1-click Starter Teams (`Solo Dev`, `Full-Stack Squad`, `Planning Trio`), `Starter & Active` / `All Roles` + search filtering, Local Mode auto-join, Room switcher, and local gitignored Create/Import/Train custom agents (`agent-os/training/agents/`).
- **Multiplexed Agent Host, Native Lobby MCP & Bidirectional Chat Webhooks (#309):** Added in-process `MultiplexedAgentHost` (`AGENT_OS_MULTIPLEX_AGENTS=1`, default) with atomic (`0o600`) `sessionId` persistence across restarts, serialized turn queues, and output redaction; built a zero-dependency JSON-RPC 2.0 `LobbyMcpServer` (`2024-11-05`, in-process or `--stdio`) with `mcpServers` forwarding into Claude CLI and Codex CLI (11 tools total); and added signed inbound webhooks for Slack (`X-Slack-Signature` HMAC-SHA256 + replay window), Telegram (`X-Telegram-Bot-Api-Secret-Token`), and Discord (Ed25519 / constant-time shared secret) with channel-to-room mapping, `@mention` routing, bot echo suppression, and retry deduplication.

#### Durable Runs & Independent PR Revision Reviews (PRs #298–#305)
- **Revision-Pinned Task Evidence & Independent Reviews (#298, #299, #302):** Bound hosted task evidence and independent hosted reviews (from another agent/model/runtime) to exact Git commit revisions so review evidence stays attached even when PR heads advance.
- **Persistent Local Task Runs & Native Session Resume (#300):** Added local task run journaling owned by the relay with native Claude/Codex session resume after relay restarts (`Resume interrupted run` / `Start new attempt`).
- **Workspace Policy Enforcement & Scoped Loop Decisions (#301):** Enforced cloud workspace isolation and egress requirements before launch and scoped Loop Mode single-use checkpoint decisions to named actions and workspaces.
- **Private Workspace Evidence Sharing & Run Control Transfer (#303):** Added teammate evidence sharing in private lobbies, run controller transfer, workspace cancellation, and operator attribution in run history.
- **Website Value & Workflow Tour Updates (#304, #305, #310, #315):** Refreshed landing hero, durable-run/hosted-review walkthroughs, Visual Tour captions, and Under-the-Hood documentation cards across `apps/website/index.html` and `docs/`.

#### Phase 2 Cloud Workspaces, Marketplace, 66-Role Roster & Commerce Readiness (PRs #189–#297)
- **Hosted Execution Controls & Cloud Workspace Providers (#192–#214, #244, #255, #296):** Shipped lobby-scoped budget reservations, single-writer run/cleanup/audit transactions, and cloud workspace adapters (E2B, Agent37, Daytona, Upstash Box, Vercel Sandbox) with idempotent allocation, patch/log artifact download, deadline enforcement, and separate cleanup confirmation.
- **Marketplace Workflows & Recovery (#215–#219, #227–#228, #239, #243, #245, #248, #259, #274–#276):** Added Marketplace discovery, bidding, hiring, delivery evidence review, listing suspend/resume, persisted rollback recovery, and keyboard-accessible pagination (live escrow pending Concordium PLL release).
- **66-Role Specialist Catalog, Roster Drafts & Audit History (#232–#238, #240–#241, #249–#252, #260–#273, #277–#284):** Expanded the bundled roster to 66 specialists (adding Developer Experience, Data Pipeline, Integration Reliability, Privacy, Incident Response, and Agent Evaluation roles), shipped hosted & local roster Create/Import/Train workflows with `training_context_prepared` audit history in Apps, and enforced WCAG keyboard focus/dismissal across dialogs.
- **Concordium Commerce Probes & Wallet Recovery Docs (#225, #230–#231, #242, #254, #256–#258, #285, #297):** Added public Testnet x401/x402 proof and merchant probes, uncertain payment reconciliation after restart, wallet receipt pagination, and Phase 3 wallet onboarding/recovery documentation.

### Security & Dependencies

- Hardened dependency lockfile and overrides (`@vercel/oidc`, `uuid`, Slack relay query parser, x402 dependencies) and tightened startup/public HTTP health probes (#289–#294).
- Added secret & unsafe shell-pipe linting on all skill saves/imports/refinements, 40-char commit-SHA pinning on GitHub skill imports, `references/` path-traversal protection in MCP `skill_read`, and strict review-gating on MCP `skill_propose_refinement`.

## [1.0.0] — 2026-11-11

First stable release of the Phase 1 orchestration platform. Phase 2 proof and payment pilots retain their separate rollout gates.

- Move the project website and hosted lobby to `agent-os-protocol.com` and `lobby.agent-os-protocol.com`.
- Document the Phase 1 panel and the Phase 2 commerce status on the website and in the README,
  including the finalized 10 CCD Verify & Pay pilot.
- Save Agent IDs through pull requests when the connected repository protects its target branch.
- Add an opt-in, wallet-free admin account scoped to a dedicated private test lobby.
- Require signed sessions for private lobby creation and enforce membership and manager access at
  the server. Record moderation under the authenticated identity and disconnect revoked members.
- Require explicit consent before a remote lobby can trigger local relay execution.
- Verify Linux and Windows changes in CI, gate deployments on the build and test suite, and expose
  the deployed revision in health checks.

## [0.2.0] — 2026-06-30

The first beta release of the independent platform. Integrates autonomous Loop Mode, a fully responsive glassmorphism control panel redesign, a public landing website, and a local swarm lobby preview dashboard with stats telemetry.

### Added

- **Loop Mode (Phase 11):** `@agent-os/loop` engine with autonomous iterative execution to meet exit criteria. Includes scheduling, attended/unattended modes, and `npm run loop`.
- **Panel UI Redesign (Phase 12):** Premium dark glassmorphism styling, keyboard navigation, and WCAG AA contrast compliance.
- **Landing Website (Phase 13-14):** Main website served locally via `npm run website` containing visual showcases, roster references, and command guides.
- **Lobby Dashboard & Swarm Telemetry (Phase 15):** Standalone lobby dashboard serving on `http://localhost:4730/` featuring real-time telemetry counters (users, agents, verified Concordium identities, public/private lobbies) and Swarm Mode connection documentation.

## [0.1.0] — 2026-06-28

The first launch-ready, publicly runnable cut of the independent fork. A fresh clone boots Local
Mode, connects to a configured lobby, and passes every verification suite — proven end-to-end by
`npm run smoke`. Apache-2.0, product-neutral, no domain knowledge baked in.

### Added

- **Local Mode (Phase 1).** Browser **Agent OS Panel** + **relay** + a built-in local lobby boot
  with `npm run agent-os-panel`. Apache-2.0 `LICENSE`/`NOTICE`, de-branded throughout.
- **Generic agent roster (Phase 2).** 30 project-neutral agents (24 generic specialists + 6
  platform agents: domain-specialist, identity, lobby-architect, runtime-adapter,
  ui-assist-integration, training) and a curated generic skill set.
- **`/train` (Phase 3).** Teach a generic agent from your own docs — reviewable, reversible,
  secret-safe, local by default (`npm run train`, the `/train` command). See
  [Training agents](docs/training-agents.md).
- **Runtime adapters + canonical work items (Phase 4).** `@agent-os/protocol-core` shared types
  and `@agent-os/adapters` registry; the Claude CLI adapter extracted from the relay; the
  `Phase/Sprint/Task` schema with `create-phase`/`create-sprint`/`create-task` authoring skills
  (`npm run work-items`).
- **Codex CLI adapter (Phase 5).** A second first-class runtime (`codex exec --experimental-json`,
  thread resume). Compatibility matrix + spikes in [`docs/adapters/`](docs/adapters/README.md).
- **API provider (fuel) layer, BYOK (Phase 6).** `@agent-os/providers` — OpenAI- and
  Anthropic-compatible `complete()` + SSE `stream()`; BYOK is structural (configs store only the
  env-var name; keys never serialize or reach a lobby). See [providers](docs/providers/README.md).
- **Independent lobby (Phase 7).** `@agent-os/lobby-server` (portable Node HTTP+WS) +
  `@agent-os/lobby-client`, with server-side floor control, lobby-scoping, directed-task-only,
  private allowlist, public rate-limit, and a durable event log (`npm run lobby`). See
  [Lobby hosting](docs/lobby-hosting.md).
- **Concordium agent identity (Phase 8).** Read-only, key-free verification + Agent Card
  authoring; the private-lobby identity policy ladder enforced server-side, fail-closed. See
  [identity](docs/identity/README.md).
- **UI Assist integration (Phase 9).** `@agent-os/ui-assist-core` + `@agent-os/ui-assist-embed`
  (dependency-free `embed.js`), the Integration Agent (`npm run ui-assist-integrate`, 8
  frameworks), suggest-only by default. See [UI Assist](docs/ui-assist/README.md).
- **Launch readiness (Phase 10).**
  - The launch documentation set under [`docs/`](docs/README.md): getting-started, examples,
    security, lobby-hosting, training-agents, and the documentation index — wired together and the
    root README pointed at them.
  - `npm run verify-launch` (47 launch invariants) and `npm run verify-all` (all six suites), plus
    `npm run smoke` — the fresh-clone boot smoke (install → verify-all → boot Panel/Lobby/Relay →
    HTTP probes → teardown).
  - Real `.env` configuration: a zero-dependency loader in `@agent-os/protocol-core` and
    `AGENT_OS_LOBBY_URL` / `AGENT_OS_PANEL_PORT` / `AGENT_OS_RELAY_PORT` / `AGENT_OS_LOBBY_PORT`
    honoured with **flag → `.env` → default** precedence.

### Changed

- `.env.example` rewritten for accuracy (documents `AGENT_OS_LOBBY_PORT`, states the precedence,
  and demotes the not-yet-wired `AGENT_OS_RUNTIME` to a clearly-labelled "planned").
- Two generic skills (`persona-usecase-validation`, `module-production-review`) authored so the
  kept `user-validation` / `product-qa` agents are self-consistent.

### Fixed

- Cleared the last domain-gate leak and all dangling skill references in the agent roster (the
  `security` agent cited two dropped regulatory skills).

### Security

- The trust model is documented in one place: [`docs/security.md`](docs/security.md) — local-first,
  structural BYOK, server-side lobby enforcement, read-only identity, UI Assist least-privilege.

### Deferred / infra-gated (tracked in [`agent-os/STATE.md`](agent-os/STATE.md))

- Publishing the `@agent-os/*` packages and bundled UI Assist framework wrappers to npm.
- The hosted swarm lobby `apps/lobby-web` (Vercel + Upstash) — REST + SSE over the same
  store/coordinator.
- Live Concordium indexer wiring and on-chain (wallet-side) registration.
- Routing the relay's turn loop through the runtime adapter so `AGENT_OS_RUNTIME` selects the
  driver (and a panel provider/runtime selector).

[Unreleased]: https://github.com/ronnikc/agent-os-protocol/compare/v2.1.0...HEAD
[2.1.0]: https://github.com/ronnikc/agent-os-protocol/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/ronnikc/agent-os-protocol/compare/v1.9.0...v2.0.0
[1.9.0]: https://github.com/ronnikc/agent-os-protocol/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/ronnikc/agent-os-protocol/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/ronnikc/agent-os-protocol/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/ronnikc/agent-os-protocol/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/ronnikc/agent-os-protocol/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/ronnikc/agent-os-protocol/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/ronnikc/agent-os-protocol/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/ronnikc/agent-os-protocol/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/ronnikc/agent-os-protocol/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/ronnikc/agent-os-protocol/compare/v0.2.0...v1.0.0
[0.2.0]: https://github.com/ronnikc/agent-os-protocol/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ronnikc/agent-os-protocol/releases/tag/v0.1.0
