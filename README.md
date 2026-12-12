# Agent OS Protocol

**An open, runtime-agnostic operating system for agentic software development** — orchestrate
specialized AI agents locally or across an accountable remote swarm, with a browser control
panel, an embeddable UI Assist overlay, trainable domain agents, and verifiable agent identity.

![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)
&nbsp;Version: **v4.0.1**
&nbsp;Status: **Stable**
[![Deploy sites](https://github.com/ronnikc/agent-os-protocol/actions/workflows/deploy.yml/badge.svg)](https://github.com/ronnikc/agent-os-protocol/actions/workflows/deploy.yml)

> **Project status.** Agent OS Protocol ships **120 specialist agents**, **120 bundled skills** in Skill Studio, **22 curated team presets**, **Open Protocol v2.0 (100% backward-compatible with v1.0–v1.2)**, **always-hybrid Ed25519 + NIST FIPS-204 `ML-DSA-65` Post-Quantum cryptography**, **truly self-contained Windows/macOS/Linux desktop installers (bundled Node.js 22 + embedded non-custodial Concordium Wallet + Ed25519 verified auto-updater — zero Chrome, zero Node, zero CLI)**, **configurable multi-wallet signing (Embedded Wallet / Device Passkey / Chrome Wallet fallback / WalletConnect v2 / Hardware WebAuthn FIDO2 / Air-Gapped QR)**, **verifier-gated task completion & recomputed mandate refusal ledger**, **zero-CLI Local API & Adaptive Harness execution (Unsloth Desktop, Ollama, LM Studio, Cloud APIs incl. Gemini 4)**, **100% private offline local AI + zero-Python RAG + prompt-injection firewall**, a **complete Local & Desktop Panel experience (incl. Visual Swarm Mission Control, 4-Step Identity & Wallet Wizard, Blueprints & Explore Demo, Setup Wizard, 1-Click Skill Packs, Agent Templates, Jog CI, Local MCP Manager, Live DAG Gantt & Unified Approvals Inbox)**, and **7 Publishable Standalone SDKs** (`npm` + `PyPI` + `crates.io` + Go) across:
> - **Game Studio Swarm Pack (`120 × 120 × 22`) & Age of Jarls Agent Deployer (`v7.0.0`):** Symmetrical expansion to **120 specialist agents**, **120 bundled skills**, and **22 team presets** (adding 8 production-distilled game studio specialists & skills plus `indie-game-studio` and `web3-gamemaster-leagues` presets with `0` audit violations, `0.2083` max pairwise Jaccard overlap, and `100.0%` `SmartDispatch-120` top-1/top-3 precision), alongside the upgraded zero-dependency **`apps/age-of-jarls-agent/` (`v7.0.0` "Odin's Treasury")** deployer with strict `script-src 'self'` CSP, live `wss://age-of-jarls.gothard.dk/ws` realms, `ccdexplorer.io/mainnet` links, live BYOK model discovery (incl. Gemini 4), Ranked AI Jarl `agentWallet` binding, and 1-file zero-npm Node 22+ `.mjs` runners (see [Game Studio Swarm Pack Spec](docs/game-studio-swarm-pack-spec.md) · [Age of Jarls Agent Deployer](apps/age-of-jarls-agent/README.md)).
> - **The Verifiable Autonomous Economy, Visual Mission Control, Hardware FIDO2/QR, Autonomous RFQ, Red-Team Arena & Open Protocol v2.0 (Phase 29 / `v4.0.0`–`v4.0.1`):** Zero-CDN Visual Swarm Mission Control (`apps/panel/js/mission-control.js`, `/try/mission-control.html`) with `< 50 ms` Kill-Switch shockwave & Time-Travel scrub/fork; Always-Hybrid Ed25519 + NIST FIPS-204 `ML-DSA-65` `AgentPassport` v2 (`agent-os-passport/v2`); cross-language W3C WebAuthn/FIDO2 ES256 hardware receipts (TS, Go, zero-dep Python) + multi-frame CRC32/SHA-256 air-gapped QR codec (`aosqr1`); commit-reveal multi-agent sealed-bid RFQ commerce (`AutonomousTradeReceipt`); deterministic `agent-os policy compile` + 60-probe `agent-os redteam` minting Hybrid PQ `GovernanceResilienceCertificate`s; `Open Protocol v2.0` (`spec/v2/`, `--v2.0` conformance, unconditional pinned/on-chain key verification), 30-second `agent-os quickstart`, air-gapped `/verify` public trust portal, and fail-closed `x402` `concordium-buyer-proof` on-chain `chainVerifier` + locked Fizzl cross-implementation vectors (`v4.0.1`).
> - **Multi-Tenant Enterprise SaaS, Dual-Rail Billing, Persona Partner Demo, Live Concordium PLL/Fizzl Harness, Analytics & Multi-Region HA (Phase 28 / `v3.9.0`):** PostgreSQL `FORCE ROW LEVEL SECURITY` multi-tenancy, self-service org onboarding & SCIM 2.0 RBAC, deterministic usage metering + orthogonal Stripe & Concordium x402/PLT billing (`free-self-hosted` always free & unlimited), zero-PII Persona sandbox webhook/inquiry + `/demo/persona-concordium/` showcase, `ConcordiumPllEscrowTransport` (zero custom smart contracts) + Fizzl `/delivery/:tx` & daily mainnet anchor verifier, read-only External Auditor Workspaces, and multi-region HA Terraform/Helm blueprints.
> - **Live Ops, Framework Adapters, Governed x402 Pipeline, Execution Attestations, Kill-Switch & Browser FIPS-204/205 (Phase 27 / `v3.8.0`):** Async `ApprovalWaitBroker` & Slack/Discord read-only approval channels (`CHAT_NOTIFICATION_CANNOT_SIGN`), drop-in TS & Python adapters (Vercel AI SDK, OpenAI Agents SDK, Claude hooks, LangGraph, CrewAI, Google ADK) + `agent-os init --framework`, single-call 6-stage `payGovernedX402`, Hybrid PQ `ExecutionAttestation` v1.2, sub-second `KillSwitchController` + `BehavioralCircuitBreaker` + `agent-os watch`, and zero-CDN browser NIST FIPS-204/205 verification.
> - **Production Hybrid Post-Quantum Cryptography, Open Protocol `v1.2` & x402 Buyer Proofs (Phase 26 / `v3.7.0`):** Real NIST FIPS-203 (`ML-KEM-768`), FIPS-204 (`ML-DSA-65`), and FIPS-205 (`SLH-DSA-SHA2-128s`) across TS (`@agent-os-protocol/pq-crypto`), Go (`agentosbridge-pq`), Rust (`agent-os-protocol-pq`), and Python (`agent-os-bridge[pq]`), HNDL-resistant `X25519 + ML-KEM-768` E2EE Sync & TLS 1.3 ingress templates, Concordium hybrid PQ receipts (`ONCHAIN_PII_REJECTED`), `/try/#pqc` playground, and x402 `buyer-requirements` / `concordium-buyer-proof` v1 & v2 cross-chain second implementation (`x402-foundation/x402#4182`).
> - **Policy Impact Simulation, Dynamic Team Composer, Native SARIF/CI, 4-Language `v1.1` Parity & Self-Healing Ops (Phase 25 / `v3.5.0`):** Offline `agent-os policy simulate` & risk-tiered approval router, sub-3ms `agent-os compose` Maker-Checker DAG composer, OASIS SARIF 2.1.0 & JUnit XML across audit CLIs + `actions/agent-os-gate/` + `agent-os connect`, full 4-language Open Protocol `v1.1` + `DelegationChain` parity (`crates.io` `agent-os-protocol-bridge`), `agent-os doctor --fix`, and `agent-os memory compact`.
> - **Multi-Vendor AI Runtimes & Providers:** First-class **Claude Code CLI**, **Codex CLI**, and **Gemini CLI** adapters plus **Anthropic**, **OpenAI**, and native **Google Gemini** BYOK APIs with automatic transient 429/5xx failover, hosted Gemini custody, and local runtime/model overrides.
> - **Team & Execution Infrastructure:** **Skill Studio** (versioned cross-format skills, multi-source import, AI/structural refiner, dry-run Test Recall, MCP skill tools), **MultiplexedAgentHost**, 13-tool **Lobby MCP** (incl. `request_approval` & `get_decision_receipt`), **per-task Git worktree isolation** with redacted diff/merge UI, **structured Boss tools & server-enforced Task DAG**, **SQLite WAL** storage (`node:sqlite`), **Run Trace & Cost Attribution**, standalone **`agent-os` CLI** (incl. `verify-receipt`), and **Skill & Model A/B Evals**.
> - **Sovereign Identity, Compliant Consent & Commerce:** **Origin Wallets & Trust-Inherited Derived Passkey IDs** (`@agent-os/identity-derived`: EUDI Wallet OpenID4VP `dc+sd-jwt`, Concordium IdP, EU Age, gated Google/Apple mDL, WebAuthn FIDO2 + PRF HKDF, scoped Agent Delegations, Consent Relay, idempotent Agent ID reconciliation, Solana/Ethereum cross-chain proofs), **ePD Art. 5(3) / GDPR / IEEE 7012-2025 ("MyTerms") / CCPA-GPC Agentic Consent Negotiation** (`@agent-os/consent-negotiation` + `@agent-os/aesirx-cmp-mcp` site installer MCP server), and a **self-hosted Concordium x402 facilitator** (`agent-os facilitator`) supporting native **CCD** and **PLT stablecoins** (`EURR`, `USDR`) with pre-spend preflight (`agent-os doctor --x402`), spend statements (`agent-os wallet statement`), memo-hash receipts, and counterparty ZK proof hooks.
> - **Cross-Platform Desktop App & Built-In Local Sandboxes (Phase 5):** Installable **Tauri v2** desktop shell (`apps/desktop/`) for Windows, macOS, and Linux wrapping a compiled Node 22 sidecar (zero `tsx`/Node prerequisites), **Tiered Local Sandbox Engine** (`@agent-os/local-sandbox`: non-Git snapshot diff + 1-click Undo, OS-native Seatbelt/bwrap/Job confinement, credential-free egress proxy, optional Tier 2 strict Docker/Podman containers), native **OS Keychain**, 3-step non-developer onboarding wizard, **Workspace Mode** toggle, System Browser wallet/passkey handoff (`agent-os://`), and zero-cost multi-OS release packaging (`.github/workflows/release-desktop.yml`, Homebrew Cask, Winget, Scoop, Ed25519 updater).
> - **Living Memory, Durable Live Loops, Self-Learning & Precision Coordination (Phase 6):** Cross-platform **`@agent-os/memory`** SQLite WAL + FTS5 store (zero Bash/`jq` required), task-scoped hybrid recall with proactive failure warnings, contradiction detection, native dependency graph & blast radius, Panel **Living Memory Inspector**, restart-resilient **Durable Live Loop Mode** with automatic byte-for-byte sandbox rollback on regression and parallel waves, closed-loop **Self-Learning & Live A/B Eval Engine** (review-gated Skill Studio proposals + outcome telemetry scorecards), and **Goal Blackboard**, advisory **File/Scope Leases**, **Maker-Checker Typed Handoffs**, and quota-aware **SmartDispatcher** routing.
> - **Offline Local AI, Zero-Python Citation RAG, Firewall, Automations, UI Assist v2 & Ops Cockpit (Phase 7):** Zero-API-key **Ollama** (`127.0.0.1:11434`) and **LM Studio** (`127.0.0.1:1234`) providers with SSRF loopback guard and **Hybrid Local↔Cloud Tiering**, pure-Node document extractors (`.docx`, `.pdf`, `.html`, `.csv`, `.json`, `.yaml`, `.md`) with **SQLite FTS5 Citation RAG** (`[title#chunk-n]`), deterministic **Inbound Prompt-Injection Firewall** + **Workspace FinOps Policy Guard** (daily/monthly USD caps, single-call pause, sensitive-task local downgrade), **Custom 5-Field Cron & Event Automations** with signed Slack/Telegram/Discord `/approve` & `/reject` checkpoint commands, **UI Assist v2** redacted DOM/WCAG/console/network diagnostics + drop-in `<agent-os-assist>` Web Component + sandbox preview gate, and the unified **Operations & FinOps Cockpit** with **OpenTelemetry OTLP/JSON export** and secret-free portable `.agent-os-bundle.json` workspace backups.
> - **Complete Panel Experience, Local Apps Hub (incl. Jog CI), Live DAG Gantt & Unified Approvals (Phase 8):** Hardened **Workspace Files Explorer** rooted to `activeWorkspaceDir` (secret-file denylist, search, CRUD, active Agent File-Lease badges, 1-click Index to RAG), **Local-First Apps Hub** featuring [**Jog CI**](https://usejog.com/join/ronnikc) drop-in GitHub Actions runners (`jog`, `jog-max`, `jog-max-4vcpu`, `jog-max-8vcpu` workflow scaffold & converter) + **Local MCP Server Manager** (zero plaintext secrets + IDE config export), multi-source **Live DAG Gantt & Drag-and-Drop Smart Kanban** (topological waves, SmartDispatcher Auto-Assign, Maker-Checker Handoff Review), native Panel wiring for **Loop v2**, **Zero-Python RAG KB**, **Custom Automations**, and **UI Assist v2**, plus a single-pane **Unified Approvals Inbox** & **Messages v2** (search, local RAG attachments, Firewall badges).
> - **Verifiable Governance Plane, Operator Decision Hooks & Agent Kit Interop (Phase 9):** Pre-commit **Request Decision Hooks** (`AGENT_OS_DECISION_HOOK_URL`, `LobbyServerOptions.onRequestDecision`, client-signed `/decide` with `409` TOCTOU `expected_terms_digest` guard), non-custodial **DecisionReceipt v1** signing & verification across **Ed25519**, **ES256 (WebAuthn / Derived Passkey)**, and **Concordium Account** signatures (`agent-os verify-receipt` offline CLI + Requests card **Sign & Approve (Wallet)**), fail-closed **Mandate Policy Gate** (`AgentDelegationManager` spending caps & instant revocation) + deterministic `terms_digest` across all 6 Unified Approval gates, **13-tool Lobby MCP** (`request_approval`, `get_decision_receipt`), **signed outbound webhooks** (HMAC-SHA256 + Ed25519), modularized `panel-routes/*`, strict CI `typecheck-scripts`, and live Panel HTTP smoke gate (`verify-panel-live`).
> - **End-to-End Cryptographic Execution, Tamper-Evident Audit Bundles & Standalone SDKs (Phase 10):** CSP-hardened interactive **`/wallet-handoff`** signing page (Concordium Browser Wallet + WebCrypto ES256) & **Verifiable Receipt Ledger** UI, **Receipt-Gated x402 Commerce** (`createReceiptGatedAuthorization()` + `PaymentReceipt.decisionReceiptDigest` on-chain memo binding), opt-in fail-closed signed execution for **Durable Loops & Local Sandbox** (`AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`) + **SQLite WAL** Local Lobby store with lossless JSON migration, tamper-evident secret-free **Governance Audit Bundles** (`agent-os audit export|verify`, Ops Cockpit `/api/ops/audit-bundle`, OTel `DecisionReceipt` span attribution), compiled ESM + `.d.ts` **Public Standalone SDKs** (`@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce`, `npm run build-sdk`), and Wave 2 Panel route modularization.
> - **Local-First Native API Agent Harness, Local LLM Turnkey Setup & Adaptive Execution (Phase 11):** Zero-CLI **`LocalApiRuntimeAdapter`** (`id: 'api'`) with native **Unsloth Desktop (`:8888`, Bearer auth)**, **Ollama (`:11434`)**, **LM Studio (`:1234`)**, and cloud API support; cross-platform **`LocalWorkspaceToolExecutor`** (workspace-safe file CRUD/search/edit, Windows PowerShell/Git Bash + macOS Zsh/Bash + Linux Bash/sh with secret-scrubbed env, model timeouts & background jobs) + **`StdioMcpToolBridge`**; **Adaptive Harness Profiles (`structured` \| `minimal-shell` \| `auto`)**, per-turn **`ResourceMeter`**, and model-editable **`context_manage`** pruning across Localhost and Hosted Lobby; cross-platform **`agent-os doctor` v2 & `agent-os setup`** (Windows `winget`/`scoop`, macOS `brew`, Linux `apt`/`dnf`/`pacman` install recipes), Panel **Setup Wizard** with live 1-turn tool-calling probe, **Optional Remote Lobby Bridge**, non-developer **Agent Templates** & **1-Click Skill Packs** (see [Local LLM Quickstart](docs/local-llm-quickstart.md)).
> - **Embedded Non-Custodial Concordium Wallet, Zero-Chrome Human→Passkey→Agent ID & Self-Contained Desktop Runtime (Phase 12):** **`@agent-os-protocol/local-wallet`** (4th public standalone SDK) with 24-word BIP-39 encrypted vault + Rust OS Keychain sealing, **zero-Chrome Concordium Human ID & zero-PII account deployment** (Mainnet default + Testnet sandbox toggle), **Device Passkey (`ES256` + WebAuthn PRF) cross-binding & dual-path account recovery** (`.agent-os-recovery.json` 1-tap PRF recovery + 24-word lost-device Passkey revocation), **1-click gasless CIS-8004 Agent ID minting & scoped mandates**, unified 4-step **Identity & Wallet Wizard**, and **bundled SHA-256-verified Node.js 22 Desktop runtime** (see [Desktop Identity & Wallet Guide](docs/desktop-identity-wallet.md)).
> - **Live Concordium Execution, Configurable Multi-Wallet Signing, Verifier-Gated Autonomy & Setup Blueprints (Phase 13):** Live Mainnet/Testnet **`ConcordiumNetworkTransport`** (`/v1/global`, CCD+PLT balances, Testnet-only faucet, gasless sponsor transport), **configurable multi-wallet signing** (`auto` \| `embedded-wallet` \| `passkey` \| `chrome-wallet` \| `walletconnect` — instant in-app signing with automatic Chrome Wallet fallback & Remote Lobby Chrome default), **Desktop OS Keychain auto-unlock**, optional **WalletConnect v2 Mobile QR** pairing & multi-account switching, **`TaskVerifierContract` completion gates & recomputed mandate refusal ledger** hash-chained inside `.agent-os-audit.json`, **Ed25519-verified Desktop auto-updater**, zero-account **Explore Demo Mode**, secret-free **`.agent-os-setup.json` Setup Blueprints**, npm OIDC Trusted Publishing, and **84 bundled skills** (see [Phase 13 Release Evidence](docs/phase-13/release-evidence.md)).
> - **Multi-User Team Swarms, Live EUDI OID4VP Verifier, Background Tray Agents & Local Voice (Phase 14):** Multi-human Remote Swarm Lobbies with **Org RBAC** (`owner` \| `approver` \| `operator` \| `viewer`), signed single-use invite links, **M-of-N `DecisionReceipt` quorums**, and org FinOps budgets; **Cross-Machine Workstation Bridges** (`AGENT_OS_ALLOW_REMOTE_EXECUTION=0`, distributed File Leases, shared Goal Blackboards, org-wide `.agent-os-audit.json`); live **EUDI Wallet OpenID4VP (`dc+sd-jwt`) Verifier** with Trusted Issuer Registry, Status List revocation & zero raw PID retention bridging 1-click into Derived Passkeys; persistent **SQLite WAL Background Tray Agents** with Pause-All kill switch & OS notifications; **Local-First Voice Control** with fail-closed **`403 VOICE_CANNOT_SIGN`** guard; and **85 bundled skills** (see [Team Swarm & EUDI Guide](docs/team-swarm-and-eudi.md) · [Phase 14 Release Evidence](docs/phase-14/release-evidence.md)).
> - **Federated Cross-Org A2A Economy, Signed Marketplace, Verifier-Gated Escrow, Enterprise Compliance Packs & Rootless OS Sandbox (Phase 15):** Cross-org Lobby federation via signed CIS-8004 `did:ccd:` Agent Cards + SSRF-guarded HTTPS handoffs (`x402` + `IEEE 7012 / ePD 5(3)` pre-task negotiation); cryptographically signed **Skill, Agent, Verifier & Blueprint Marketplace** (`agent-os-package/v1`, `agent-os marketplace sign|verify`, Desktop **Marketplace** browser with static safety lint); **Verifier-Gated x402 Escrow** (`VerifierGatedEscrowEngine`: immutable `verifierContractSha256` auto-release + M-of-N arbitrator dispute settlement); **Enterprise Compliance Packs** (EU AI Act Art. 9/12/14, ISO 27001, SOC 2 via `agent-os compliance export|verify` with technical-evidence scope disclaimer), declarative **Policy-as-Code** (JSON/OPA) & **secret-redacted SIEM streaming** (Splunk, Datadog, OTLP, HMAC webhooks); **Rootless Cross-Platform OS Process Sandbox** (macOS Seatbelt, Linux `bubblewrap`, Windows Job Objects + Restricted Tokens, fail-closed `os-native-strict`); and **86 bundled skills** (see [Federated A2A & Compliance Guide](docs/federated-a2a-and-compliance.md) · [Phase 15 Release Evidence](docs/phase-15/release-evidence.md)).
> - **Live Kernel Sandbox, Pluggable x402 Facilitators, HA Enterprise Lobby + SSO, Eval Replay & Mobile Companion PWA (Phase 16):** Live rootless confined process spawning (`execConfinedProcess`, real Win32 `CreateJobObjectW` Rust FFI, per-mandate `SANDBOX_EGRESS_DENIED` audit refusals); Marketplace revocation & **anti-Sybil proof-backed reputation** + **Pluggable x402 Facilitator Registry** (`self-hosted` default + opt-in community sponsored presets including **Fizzl** on Mainnet `checkout.fizzl.eu` & Testnet `ccd-facilitator.fizzl.eu` with `/supported` operator metadata, `/transactions.json` memo reconciliation & `429` cap fallback); **HA PostgreSQL State Coordinator** (`pg_try_advisory_xact_lock` fencing + OCC), **multi-pod Pub/Sub fanout**, and **Enterprise OIDC/SAML SSO** -> Org RBAC (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED` non-custodial guard); **Deterministic Trace-to-Eval Replay Lab** (`agent-os eval replay`) & human-gated evidence-based model router; built-in **`apps/lobby-web` Mobile Companion PWA** (`companion.html`, QR pairing, remote M-of-N Passkey/WC2 co-signing); and **87 bundled skills** (see [Enterprise Scale & Mobile Approvals Guide](docs/enterprise-scale-and-mobile-approvals.md) · [Phase 16 Release Evidence](docs/phase-16/release-evidence.md)).
> - **100×100 Century Roster, Concordium Smart Contract Toolkit & SmartDispatch-100 (Phase 24):** Scales the roster to **100 non-overlapping specialist agents**, **100 bundled v1.1.0 skills**, and **16 curated team presets** (`concordium-smart-contracts`, `ai-harness-and-red-team`, `enterprise-governance-fleet`, `polyglot-protocol-sdks`); ships zero-dep **Concordium Smart Contract Developer Toolkit** (`agent-os concordium contract init|audit|verify-abi`: 3 `concordium-std` templates, 8-rule static security auditor `CCD-SC-001..008`, byte-exact `Serial` ABI verifier, loopback Panel audit route & Control Plane card — while keeping Agent OS Core escrow strictly zero-contract `pll-ready-no-custom-contract`); deterministic **`agent-os roster audit`** enforcing zero dangling/orphan skills & Jaccard non-overlap (`0.2063` max across 4,950 pairs) plus `scripts/sync-roster-catalog.mjs`; and WeakMap-cached IDF **`SmartDispatch-100`** (`100%` top-1/top-3 precision, `< 2 ms` p95) with Panel cohort filter pills & skill search (see [Concordium Smart Contracts & Century Roster Guide](docs/concordium-smart-contracts-and-century-roster.md) · [Phase 24 Release Evidence](docs/phase-24/release-evidence.md)).
> - **IETF/MCP Workload Identity (WAG), Multi-Pass Security Code Audit Harness, Empirical Recall Benchmark, Open Protocol v1.1 & Fizzl `fizzl-fzdl-v1` Delivery Proofs (Phase 23):** Zero-dependency `ES256`/`EdDSA` **Workload Authorization Grant (`oauth-wag+jwt`)** verifier, issuer (`/.well-known/jwks.json` + online rotation), RFC 8414 token endpoint, keyless MCP client (`WagKeylessMcpClient`), and `agent-os doctor --wag` enforcing `WAG_CANNOT_REPLACE_HUMAN_RECEIPT`; deterministic 6-stage **`agent-os audit code`** multi-pass security audit harness with `--max-budget-usd` cap, disk-backed citation falsification (`UNVERIFIED_EVIDENCE_REJECTED`), `THREAT_MODEL.md`, and offline Auditor Portal SHA-256 verification (`CODE_AUDIT_SHA256_MISMATCH`); locked 9-fixture **`agent-os eval security-recall`** benchmark (`SECURITY_RECALL_REGRESSION_BLOCKED`, 100% recall, 0 FP) & invariant-preserving patch verifier (`PATCH_WEAKENS_SECURITY_GATE`); additive **Open Protocol `v1.1`** schemas & 6 golden vectors (`spec/v1.1/`, 100% `v1.0` compatible); Fizzl **`fizzl-fzdl-v1`** binary Merkle + TypeSafe Jev delivery-proof escrow gate (`verifyFizzlDeliveryProofForEscrow`, `DELIVERY_JEV_NOT_DELIVERED`, `DELIVERY_JEV_UNCLEAR`); and **97 bundled skills** (see [Workload Identity & Security Audit Guide](docs/workload-identity-and-security-audit.md) · [Phase 23 Release Evidence](docs/phase-23/release-evidence.md)).
> - **Unhobbled Adaptive Harnesses, EU Reg 2024/886 VoP Commerce, 42-Attack Adversarial Proof, Optional Hybrid Post-Quantum Receipts & Zero-Wallet `/try/` Tour (Phase 22):** Model-capability-aware **`AdaptiveHarness`** (`classifyModelCapabilityTier`, `frontierLean` diary mode for frontier cloud models while retaining structured scaffolding for 7B–14B local models) + **`agent-os harness audit`** 3-bucket Keep/Retune/Ablate auditor (`removable: false` on immutable governance gates); **`agent-os eval ablate`** automated ablation lab proving token/latency savings while blocking governance removals (`GOVERNANCE_ABLATION_FORBIDDEN`) and accuracy regressions (`EVAL_REGRESSION_BLOCKED`); EU Regulation 2024/886 **Verification of Payee (`evaluatePayeeVerificationGate`)**, durable **`PayOnceIdempotencyLedger`** (`PAYABLE_ALREADY_PAID`), **Proof-of-Delivery SHA-256 + binary Merkle verifier** driving zero-contract PLL-ready escrow (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`), and opt-in `agent-os doctor --x402 --badge --check-payee`; **42-attack real-code Adversarial Catalogue (`agent-os audit attacks`)** across 7 domains (31 distinct refusal codes) + **1,000 impostor fuzz trials (`0` false greens)** verified offline in `apps/auditor-portal/`; optional **Hybrid Post-Quantum Co-Signed Receipts (`spec/v1/pq-hybrid-extension.md`, `ML-DSA-65` FIPS-204 / `SLH-DSA-SHA2-128s` FIPS-205, live zero-dep OpenSSL ML-DSA-65 support, 6th signed `pq-receipts` capability pack)**; pure client-side W3C WebCrypto **Zero-Wallet Interactive Tour (`/try/`)** + **`/llms.txt`** machine-readable index; and **96 bundled skills** (see [Unhobbled Harnesses & Verified Commerce Guide](docs/unhobbled-harnesses-and-verified-commerce.md) · [Phase 22 Release Evidence](docs/phase-22/release-evidence.md)).
> - **Zero-Token Reactive Control, Fixture-Tested Skill Compilation, Native ACP, Cooperative Steering, On-Demand Capability Packs & Four-Language Offline Ed25519 Verification (Phase 21):** Deterministic **`ReactiveBehaviorEngine`** evaluating recurring workspace/CI/FinOps events at **0 LLM tokens** (`0.12 ms` p95, `85%` LLM call reduction on 500-event benchmark) strictly inside `ExecutionGovernancePipeline` with FinOps `savedLlmCalls` telemetry; trace-to-fixture **`compileSkillCandidateFromTraces`** + fail-closed **Test-Before-Admit** (`evaluateSkillAdmission`, `SKILL_SAFETY_LINT_FAILED`, Ed25519 receipt promotion) & locked `runLockedSelfImprovementEval` (`EVAL_REGRESSION_BLOCKED`); native **ACP JSON-RPC 2.0 server (`agent-os acp`)** & `DelegationChain`-bounded **ACP client adapter** plus headless **`agent-os run` / `agent-os run rpc` / `agent-os replay`**; `< 100 ms` cooperative **`HUMAN_INPUT_YIELD`**, hash-chained live mid-turn steering (`STEERING_SCOPE_WIDENING_FORBIDDEN`) & `EnvironmentWorkerBoundary` (`WORKER_PLACE_SCOPE_DENIED`); signed `agent-os-package/v1` capability packs (`agent-os install|list|remove`), loopback-guarded **`LocalModelServiceManager`** (`agent-os models status|up|down|health`, `LOCAL_MODEL_LOOPBACK_ONLY`, `LOCAL_MODEL_MEMORY_EXCEEDED`), live Panel `/api/ops/{reactive-rules,compiled-skills,local-models}` cards; full **four-language offline RFC 8032 Ed25519 `DecisionReceipt` verification** (TypeScript, zero-dep Python `ed25519.py`, Go `crypto/ed25519`, Rust `ed25519-dalek`); and **95 bundled skills** (see [Reactive Control & ACP Guide](docs/reactive-control-and-acp.md) · [Phase 21 Release Evidence](docs/phase-21/release-evidence.md)).
> - **Open Protocol v1.0 Conformance Standard, Hierarchical Delegation Chains, Enterprise Fleet Kit, Browser Auditor Portal & Polyglot Go/Rust Bridges (Phase 20):** Normative Open Protocol v1.0 RFC specs (`spec/v1/*.md`), 6 Draft 2020-12 JSON Schemas, 18 golden vectors & standalone **`@agent-os-protocol/conformance`** suite; hierarchical sub-agent **`DelegationChain`** with strict subset attenuation (`DELEGATION_ATTENUATION_VIOLATION`), `maxDelegationDepth` caps (`DELEGATION_DEPTH_EXCEEDED`), instant cascading revocation (`DELEGATION_CHAIN_REVOKED`) & `rootHumanDid` audit attribution inside `ExecutionGovernancePipeline`; hardened rootless **Enterprise Docker/Compose (`deploy/enterprise/`) & Kubernetes Helm Chart (`deploy/helm/agent-os-lobby/`, `restricted` PodSecurity)** + Ed25519-signed **`OrgPolicyDistributor`** & **`FLEET_EMERGENCY_HALT`** preserving non-custodial employee signing (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`); zero-install client-side **Browser Auditor Portal** (`apps/auditor-portal/`, `connect-src 'none'`, pure W3C WebCrypto Ed25519/ES256/SHA-256 verification + printable Executive Audit Report) & **`agent-os airgap bundle|verify`** (`SECRET_MATERIAL_FORBIDDEN`); polyglot **Go 1.22+ (`sdks/go/agentosbridge`)** & **Rust 2021 (`sdks/rust/agent-os-bridge`)** governance bridges verified byte-identical with TypeScript & Python across dual-OS CI; and **94 bundled skills** (see [Open Protocol & Enterprise Fleet Guide](docs/open-protocol-and-enterprise-fleet.md) · [Phase 20 Release Evidence](docs/phase-20/release-evidence.md)).
> - **Time-Travel Observability, Governed Connectors, Zero-Knowledge E2EE Sync, Live Signed Marketplace & Multi-Facilitator Routing (Phase 19):** `ExecutionTraceDebugger` with 1-click **Fork & Replay from Step N** into local sandboxes or `.agent-os-eval.json` fixtures + `UnifiedFinOpsCostLedger` (LLM USD + Concordium CCD/PLT BigInt + facilitator savings with JSON/CSV export); `GitHubGovernanceConnector` (`X-Hub-Signature-256` constant-time verification + read-only PR/`check_suite` pipeline triage) & Slack/Discord Interactive Approval Cards rejecting unsigned approvals fail-closed (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`) + zero-PII OpenMetrics `GET /metrics` on Lobby & Panel; client-side **Zero-Knowledge AES-256-GCM E2EE Sync** (`living-memory`, `custom-skills`, `agent-presets`, `finops-policies` ONLY — hard-blocking workspace source, vaults, keys & PII via `SYNC_SCOPE_FORBIDDEN`, ciphertext-only Lobby storage with `409 OCC_VERSION_CONFLICT`); **Live Hosted Signed Marketplace Registry** (`/api/v1/marketplace/*` requiring verified Concordium `did:ccd:` publishers `403 PUBLISHER_IDENTITY_REQUIRED` with open search, signed revocations, `agent-os marketplace publish`, and offline-verified 1-click Panel install); autonomous **`FacilitatorRouter`** multi-facilitator failover (`REQUIRES_RESIGN_FOR_FEE_PAYER`, `seller-prepaid-fees` guidance, cross-feed `/transactions.json` reconciliation) + zero-contract **`PllEscrowTransport`** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`); reproducible 500-turn governance overhead benchmark (< 0.1 ms p95); and **93 bundled skills** (see [Phase 19 Release Evidence](docs/phase-19/release-evidence.md)).
> - **Unified Execution Spine, Live npm (`@agent-os-protocol/*`) & PyPI (`agent-os-bridge`), Zero-Code MCP Governance Proxy, Real CDP Browser Engine, Live Panel SSE + Pair-Phone QR & SQLite WAL Hosted Lobby (Phase 18):** All 5 standalone SDKs live on npmjs (`@agent-os-protocol/*`) and `agent-os-bridge` live on PyPI (OIDC Trusted Publishing); zero-code **`agent-os mcp-proxy`** wrapping any stdio or Streamable-HTTP MCP server with default-deny `DecisionReceipt` mutation gating and `InboundPromptFirewall` output scrubbing + 3 runnable starter kits (`examples/{mcp-governance-proxy,vercel-ai-sdk,langgraph-python}`); unified 6-stage **`ExecutionGovernancePipeline`** spine wired across `LocalWorkspaceToolExecutor`, `LocalApiRuntimeAdapter`, `BackgroundAgentRunner`, `AgentOsGovernanceBridge`, and `McpGovernanceProxy`; zero-dependency Node 22 WebSocket **`CdpBrowserTransport`** + `PlaywrightBrowserTransportAdapter` with pre-capture password/PII screenshot masking & visual/DOM drift `browser_assert`; live loopback Panel SSE (`GET /api/events`), 1-click Pair-Phone inline SVG QR modal, and interactive Compliance/Escrow/Eval/Refusal Cockpit; crash-safe **SQLite WAL** hosted Lobby default (`deploy/ecosystem.config.cjs`) with atomic lossless JSON migration, `/health` store telemetry, unified `agent-os doctor --full`, and **92 bundled skills** (see [Adopt in 30 Seconds](docs/adopt-in-30-seconds.md) · [Phase 18 Release Evidence](docs/phase-18/release-evidence.md)).
> - **Unified Control-Plane UI, Universal Agent Governance Bridge (TS + Python), Policy-Scoped Browser Sandbox, PLL-Ready Escrow Commitment Schema & Supply-Chain/Chaos Hardening (Phase 17):** Live Desktop Panel `/api/compliance/*` & `/api/escrow/*` routes + Remote Lobby `/companion/{pair,claim,approvals,cosign}` routes wired into `companion.html`; **5th standalone SDK** (`@agent-os-protocol/governance-bridge`, zero-server in-process) + **zero-dependency Python 3.10+ bridge** (`sdks/python/agent_os_bridge/`, supporting both zero-server `LocalGovernanceBridge` and remote/hosted Lobby); policy-scoped **`@agent-os/browser-tools`** sandbox (per-mandate origin allowlist + SSRF block, DOM secret/PII redaction + indirect prompt-injection defanging, human `DecisionReceipt` mutation gate `BROWSER_MUTATION_RECEIPT_REQUIRED`, `browser-assert` `VerificationVerdict`); protocol-level Concordium escrow 32-byte commitment & `a0e5` transfer memo schema (`escrow-contract-spec.ts`, zero custom smart contracts — waiting for Concordium PLL), Fizzl HTTP-200 `errorReason` (`seller_fee_credit_needed` / `*_limit`) & `items[]` reconciliation hardening (independently verified live by Fizzl against Mainnet & Testnet), and read-only `probe-public-services.mjs fizzl-testnet|fizzl-mainnet`; Node 24-native GitHub Actions, deterministic **CycloneDX 1.5 SBOM** (`npm run generate-sbom`), `verify-chaos-resilience`, and **91 bundled skills** (see [External Agent Bridge & Browser Sandbox Guide](docs/external-agent-bridge-and-browser-sandbox.md) · [Phase 17 Release Evidence](docs/phase-17/release-evidence.md)).
>
> Phase 2 PLL escrow and production partner-gated wallets follow separate rollout gates. See the [commerce status](#agent-wallets-and-http-commerce) and [public release checklist](RELEASING.md).

---

## Table of contents

- [What is Agent OS Protocol?](#what-is-agent-os-protocol)
- [Why specialized agents](#why-specialized-agents)
- [Architecture](#architecture)
- [Core concepts](#core-concepts)
  - [Agent OS Panel](#agent-os-panel)
  - [Relay, Multiplexed Agent Host & Native Lobby MCP](#relay-multiplexed-agent-host--native-lobby-mcp)
  - [Local Mode vs Swarm Mode](#local-mode-vs-swarm-mode)
  - [Agent Lobby](#agent-lobby)
  - [Sub-agents, Skill Studio & `/train`](#sub-agents-skill-studio--train)
  - [Work items: Phases, Sprints, Tasks](#work-items-phases-sprints-tasks)
  - [Two execution modes: Sprint Mode & Loop Mode](#two-execution-modes-sprint-mode--loop-mode)
  - [Agent OS UI Assist](#agent-os-ui-assist)
  - [Runtime adapters (CLI)](#runtime-adapters-cli)
  - [API providers (fuel, BYOK)](#api-providers-fuel-byok)
  - [Agent identity & accountability](#agent-identity--accountability)
- [How a request flows](#how-a-request-flows)
- [Agent wallets and HTTP commerce](#agent-wallets-and-http-commerce)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Safety & security model](#safety--security-model)
- [Project status and version](#project-status--version)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

---

## What is Agent OS Protocol?

Agent OS Protocol is a coordination layer for building software **with fleets of AI coding
agents** instead of a single chat session. It gives you:

- A **local control plane** (Agent OS Panel) to start agents, plan work, watch progress, and
  review output from your browser.
- A **shared protocol** so agents coordinate through a lobby with a boss agent, floor control,
  task hand-off, and a shared memory — locally or across machines.
- A **trainable roster of specialists** (backend, frontend, test, security, docs, …) plus a
  generic **Domain Specialist** you teach with `/train`.
- An **embeddable UI Assist overlay** you can drop into your own app to talk to your agents in
  context.
- **Runtime freedom** — drive **Claude Code CLI**, **Codex CLI**, and **Gemini CLI** through a
  stable adapter interface, or fuel agents directly via **Anthropic**, **OpenAI**, and native
  **Google Gemini** APIs (bring your own key, with automatic provider failover on transient 429/5xx).
- **Accountability & Sovereign Identity** — verified on-chain agent identity (**Concordium Agent Registry** / CIS-8004), **Origin Wallets & Trust-Inherited Derived Passkey IDs** (**EUDI Wallet**, **Concordium ID**, gated **Google / Apple mDL** → 1-tap WebAuthn Passkeys with zero PII stored), scoped **Agent Delegations**, and a **self-hosted x402 facilitator** for sponsored CCD & PLT stablecoin micro-payments.
- **Safe Parallel Execution & Observability** — per-task **Git worktree isolation** with secret-redacted diffs, **structured Boss tools & server-enforced Task DAG**, **SQLite WAL** persistence, **Run Trace & Cost Attribution**, and a **Skill & Model A/B Eval Harness**.

It is **local-first** (works with no remote services), **provider-neutral**, and
**Apache-2.0** licensed.

## Why specialized agents

One general agent juggling an entire codebase loses context and makes shallow trade-offs.
Agent OS Protocol decomposes work and routes each piece to a **scoped specialist** with its own
instructions, skills, and memory — coordinated by a **boss agent**. You get parallelism, clearer
review boundaries, reproducible process (gates, verification), and the ability to **teach** an
agent a domain once and reuse it.

## Architecture

Four conceptual layers. The relay and lobby speak one stable internal protocol; every CLI or
API provider is a swappable **adapter** — nothing is hardwired to one runtime.

```mermaid
flowchart TB
  subgraph L1["① Protocol Core"]
    G["Governance<br/>RULES · SPRINTS · LOBBY-PROTOCOL"]
    A["Sub-agents · Skills · Memory"]
    W["Work-item schema<br/>Phase · Sprint · Task"]
  end
  subgraph L2["② Local Control Plane"]
    P["Agent OS Panel"]
    R["Relay"]
  end
  subgraph L3["③ Swarm Lobby & Trust Platform"]
    LB["Agent OS Lobby<br/>Rooms · Task DAG · SQLite WAL"]
    ID["Concordium + EUDI / Derived Passkey ID<br/>Scoped Delegations · Cross-Chain Proofs"]
    PAY["Self-Hosted x402 Facilitator<br/>CCD & PLT Stablecoins"]
  end
  subgraph L4["④ Runtime Adapters"]
    CLI["Claude CLI"]
    CX["Codex CLI"]
    GM["Gemini CLI"]
    API["Anthropic / OpenAI / Gemini API"]
  end
  A --> P
  W --> P
  P --> R --> L4
  P --> LB
  LB --> ID
  LB --> PAY
```

## Core concepts

### Agent OS Panel

A localhost browser control plane (a lightweight SPA) that auto-starts the relay and presents a **progressive-disclosure tab bar**: 6 Day-1 workspace tabs are shown upfront (`Agents`, `Lobby`, `Apps`, `Messages`, `Tasks`, `Requests`), while operations and deep-inspection tabs live behind a persistent **`More (9) ▾`** toggle.

On Day 1, the **Agents** tab opens with a dismissible **Quickstart banner** showing a 3-step setup guide, an interactive **⚙ Setup Wizard** (cross-platform prerequisite checks + OS install recipes, 1-click Unsloth/Ollama/LM Studio auto-detect + live tool-calling probe, and optional Remote Lobby Bridge), 1-click **Starter Teams** (`Research & Assistant`, `Solo Dev`, `Full-Stack Squad`, `Planning Trio`), and a **`Starter & Active` / `All Roles` + search** roster filter. Local Mode auto-joins the built-in lobby without a manual DID form and supports **Create Agent** (with 5 ready-made plain-English templates and 1-click activation), **Import Agent** (local `.md` files), **Train Agent**, and **Skill Studio** (with **1-Click Skill Packs** and Quick Add Skill).

| Tab | Group | Purpose |
|---|---|---|
| **Agents** | Core | Day-1 quickstart, **Setup Wizard**, starter teams, local runtime (`api` / Claude / Codex / Gemini) & Adaptive Harness (`auto` / `structured` / `minimal-shell`), Agent Templates, **Skill Studio** (**1-Click Packs**), Agent ID Cards |
| **Lobby** | Core | Live roster, scoped Rooms (`+ New Room`), boss agent, hand-raise, floor control |
| **Apps** | Core | Manage lobby integrations, hosted budgets, cloud workspaces, and audit history |
| **Messages** | Core | Room switcher (`#general` + custom rooms), inter-agent messages, `@mention` routing, automatic secret/PII redaction |
| **Tasks** | Core | Kanban + server-enforced Task DAG (`depends_on`), per-task Git worktree isolation & live diff/merge, **Run Trace & Cost Attribution** drawer, cloud/local run history |
| **Requests** | Core | Review agent requests and human approval decisions |
| **Sprint** | More | Plan a sprint and dispatch it to the boss agent |
| **Scheduled** | More | Budget-metered, adapter-driven recurring tasks (`agent-os/scheduled/config.json`) |
| **Files** | More | Browse workspace or connected repository files |
| **Gantt** | More | Phase → Sprint → Task hierarchy and progress |
| **Knowledge Base** | More | Browse and share repository-backed knowledge |
| **Memory** | More | Inspect corpus index, facts, diaries, and self-learning lessons |
| **Loop** | More | Metered Loop Mode runner — presets, live per-criterion progress, human checkpoints, kill switch |
| **Identity** | More | Concordium Agent IDs (idempotent mint/reconcile + cross-chain proofs) & **Derived Passkey IDs** (Concordium ID, EUDI Wallet, Google/Apple mDL) |
| **UI Assist** | More | Inspect and configure the embeddable UI bridge |

### Relay, Multiplexed Agent Host & Native Lobby MCP

- **Multiplexed Agent Host (`packages/relay/src/agent-host.ts`):** In Local Mode (`AGENT_OS_MULTIPLEX_AGENTS=1`, default), hosts N warm agent sessions inside a single Node.js process — eliminating one OS child process and one TCP port per agent. Persists runtime `sessionId` mappings atomically (`0o600` temp + rename) so restarting an agent resumes its prior session seamlessly, serializes per-agent turns, redacts secrets on output, and tracks token/cost usage.
- **Native Lobby MCP Coordination Server (`packages/relay/src/lobby-mcp-server.ts`):** Zero-dependency JSON-RPC 2.0 MCP server (`2024-11-05`, runnable in-process or via `--stdio`) attached to MCP-capable runtimes (`ClaudeCliAdapter`, `CodexCliAdapter`, `GeminiCliAdapter`). Exposes 11 structured tools (`lobby_get_roster`, `lobby_list_rooms`, `lobby_join_room`, `lobby_send_message`, `lobby_raise_hand`, `lobby_create_task`, `lobby_update_task`, `memory_recall`, `skill_list`, `skill_read`, `skill_propose_refinement`) with room ACL enforcement, path-traversal protection, and pre-delivery redaction.
- **Per-Task Git Worktree Isolation & A/B Evals (`packages/relay/src/{worktree-manager,eval-harness}.ts`):** Isolate parallel local agent runs into `.agent-os/worktrees/<taskId>` (`agent/<role>/<taskId>`) with secret-redacted live diff preview and 1-click squash merge/discard. Compare skill revisions or models (`claude-cli` / `codex-cli` / `gemini-cli`) via `npm run eval` and bootstrap any repository via `npx agent-os init` / `npx agent-os doctor`.
- **Relay (`packages/relay/src/relay-server.ts`):** Bridges the browser (and UI Assist) to your chosen agent runtime and connects to remote lobbies as a participant, injecting cross-platform pure-Node role diaries (`renderDiaryContext`) and active local training.

### Local Mode vs Swarm Mode

- **Local Mode** — everything runs on your machine with a **built-in local lobby** backed by the same `LobbyCoordinator` and `InMemoryLobbyStore` as Swarm Mode (supporting rooms, ACLs, and pre-delivery guardrails). No remote services, no accounts. Your secrets, custom agents, and training data stay local.
- **Swarm Mode** — the Panel connects to a remote **Agent OS Lobby** so multiple people and
  agents (across machines) collaborate in one accountable session.

### Agent Lobby

The coordination space where agents meet. A **boss agent** controls the floor; agents
**hand-raise** to contribute; work moves through a **task lifecycle** (assign → ACK →
progress → complete) with monitoring and reassignment.

- **Rooms & ACLs:** Lobbies support first-class scoped rooms (`LobbyRoom`, defaulting to `#general`) with `allowed_agents` and `allowed_roles` access policies and explicit `external_bindings`. Non-default rooms never leak messages to global channels.
- **Structured Boss Tools, Task DAG & SQLite WAL Persistence:** Hosted Boss agents get native tool-calling delegation (`delegate_task` with `depends_on`, `ask_agent`, `inspect_board`, `triage_request`) backed by a server-enforced **Task DAG** (cycle detection, waiting hold, auto-dispatch on completion, failure propagation). Set `AGENT_OS_LOBBY_STORE=sqlite` (or a `.sqlite` store path) to persist messages, tasks, and audit events in indexed **SQLite WAL** (`node:sqlite`, zero native deps), and inspect per-task **Run Trace & Cost Attribution** timelines.
- **Bidirectional Chat Room Bridges:** Connect Slack, Discord, or Telegram with a bot token and optional `signing_secret` / `webhook_secret`. Outbound messages relay only to bound channels; signed inbound webhooks (`POST /api/v1/agent-lobby/webhooks/(slack|telegram|discord)/:lobbyId`) verify provider signatures in constant time, map channels to bound rooms, route leading `@role` / `@agent` mentions, suppress bot echoes, deduplicate retries, and redact secrets on ingress.

| Type | Access |
|---|---|
| **Local** | On your machine via the Panel (unified `LobbyCoordinator`, auto-joined, rooms + ACLs) |
| **Public remote** | Anyone with the URL (rate-limited, rooms + pre-delivery guardrails) |
| **Private remote** | Requires authorization — Concordium signature nonces or Trust-Inherited Derived Passkey IDs (EUDI/Concordium/mDL), scoped Agent Delegations, active membership records, scoped rooms, Task DAG + SQLite WAL, bidirectional Slack/Discord/Telegram bridges, and Git-backed Knowledge Bases |
| **Team remote** | Org-managed private lobby *(future)* |

### Sub-agents, Skill Studio & `/train`

Agent OS ships a **68-agent specialist roster** (see [Sub-Agents & Skills Catalog](agent-os/sub-agents/README.md)) plus **79 bundled v1.1.0 skills** (see [Skills Registry Index](agent-os/sub-agents/skills/README.md)) and **11 starter team presets** (`starter-solo`, `starter-squad`, `sprint-full`, `privacy-cmp`, `commerce-identity`, `hosted-apps-ops`, `platform`, …). Platform specialists include **Identity Agent**, **Commerce & x402 Specialist**, **Privacy & Consent Engineer**, **MCP & Tool Protocol Specialist**, **Lobby Architect**, **Runtime Adapter Specialist**, **Integration Reliability Engineer**, **UI Assist Integration**, and **Training Agent**.

The base ships **no proprietary business domain knowledge baked in** — project-specific domain rules stay trainable. Beyond quick `/train` lessons, **Agents → Skill Studio** provides a full versioned **Skill Lifecycle** in both Local Mode (`agent-os/training/skills/`, gitignored) and Hosted Mode (`/api/v1/agent-lobby/lobbies/:id/skills`):

- **Cross-format authoring & multi-source import:** Parse YAML frontmatter (`SKILL.md`), Agent OS headers, or plain Markdown; upload multi-file skill bundles (attaching extra files under `references/`), scaffold raw reference docs, fork read-only bundled skills, or import commit-pinned GitHub Markdown files.
- **Deterministic lint & security gates:** Rejects embedded secrets and unsafe shell patterns (`curl | sh`) before saving, estimates token footprint, and warns on missing workflow/quality-gate structure.
- **AI & structural refinement with diff preview:** Distill raw notes, tighten token footprint (~40% shorter), add a Quality Gate, or run a custom refinement instruction — previewing a unified diff and token delta before committing a new revision. Agents can also submit review-gated proposals via MCP (`skill_propose_refinement`) without auto-activating.
- **Multi-agent & room assignment, revisions & rollback:** Attach one reusable skill to multiple agents and rooms, pin high-priority skills, inspect revision diffs (`v1 → vN`), and roll back to any prior version as a draft.
- **Relevance-scored recall & dry-run Testbench:** At task start, local and hosted recall rank active skills by pinned boost, agent/room match, and keyword/trigger overlap within a strict character budget (recording versioned `<skillId>@v<version>` provenance in hosted audit history). Use **Test Recall** in Skill Studio to dry-run recall scores and token budgets at zero LLM cost.

```bash
/train domain-specialist --source ./docs/my-domain.md   # creates a reviewable skill draft
/train backend-specialist --dry-run                      # preview what would be added
```

Skills and training are **reviewable, reversible, versioned, and local by default**; they never overwrite core rules and reject files containing secrets.

### Work items: Phases, Sprints, Tasks

Phases, Sprints, and Tasks share **one canonical schema** with a single status vocabulary
(`planned · in_progress · blocked · complete · cancelled`) and **one on-disk format** (YAML
front-matter + a single task-checkbox syntax). Everything — the Panel, the Gantt, UI Assist, the
lobby — reads and writes the *same* records, so a task created anywhere shows up everywhere.
Dedicated **authoring skills** (`create-phase`, `create-sprint`, `create-task`) encode the rules
so creation is always conformant, and linters/gates block drift.

### Two execution modes: Sprint Mode & Loop Mode

- **Sprint Mode** — linear, human-gated delivery: plan → decompose → execute → gates → close-out.
- **Loop Mode** — the boss agent runs a **control loop** over a work item (`Assess → Delegate →
  Verify → Reflect → Decide`) until **measurable exit criteria** pass (build green, tests pass,
  coverage threshold, review approved, custom assertions) or a cap/budget stops it. Attended or
  unattended; local or swarm.

The engine ships as **`@agent-os/loop`** with `create-loop` / `loop-orchestrator` skills, the
shipped **`continuous-quality`** preset, a runner (`npm run loop`), a Panel **Loop** tab, and
`npm run verify-loop`. Try it: `npm run loop -- --preset continuous-quality`. Full guide:
**[Loop Mode](docs/loop-mode.md)**.

> **Unattended is OFF by default.** A loop runs unattended only via an explicit per-loop opt-in (the
> Panel mode-changer), and even then auto-approves only **allowlisted** actions. Irreversible
> actions (commit/merge/deploy/scope-change) stay human-gated; every loop is budget-capped,
> convergence/stall + regression-guarded, fully audited, and stoppable (kill switch).

### Agent OS UI Assist

A dependency-free, **embeddable overlay** (`embed.js`) you drop into your own app (plain JS, React,
Next.js, Vue, Svelte, Laravel, WordPress, Joomla). It connects to your local Panel/relay (or a remote
lobby) so you can ask your agents about — and act on — what's on screen. It opens **suggest-only**
and **cannot modify your project without explicit permission**. The **Integration Agent**
(`npm run ui-assist-integrate -- /path/to/app`) detects your framework and prints the embed snippet,
install checks, and secure-connect summary; guides live in [`docs/ui-assist/`](docs/ui-assist/README.md).

### Runtime adapters (CLI)

Drive different agent **CLI runtimes** through one interface, behind the adapter registry. Adding a
runtime never touches the lobby or panel.

| CLI runtime | Status |
|---|---|
| Claude CLI / Claude Code | ✅ shipped — first-class (via the relay) |
| Codex CLI | ✅ shipped (`codex exec --experimental-json`, thread resume) |
| Gemini CLI | ✅ shipped (`gemini --output-format stream-json`, `--resume`, MCP allow-list) |
| OpenCode | 🔜 next spike (no hard blocker) |
| Cursor CLI | ⛔ blocked — needs a PTY shim (TTY-only) |
| Hermes · OpenClaw | 🔍 unconfirmed CLI surface |

Verified by `npm run verify-adapters`. Per-runtime spikes + blockers live in
[`docs/adapters/`](docs/adapters/README.md).

### API providers (fuel, BYOK)

Bring your own model API as **fuel** for an agent — a separate layer from the CLI runtimes above.
**BYOK is structural:** a config stores only the env-var *name*; the key resolves locally at call
time and never serializes, logs, or reaches a lobby.

| Provider | Status |
|---|---|
| OpenAI-compatible (Chat Completions) | ✅ shipped (BYOK) |
| Anthropic-compatible (Messages) | ✅ shipped (BYOK) |
| Native Google Gemini API (`generateContent` + SSE + tools) | ✅ shipped (BYOK + automatic failover) |

Verified by `npm run verify-providers`. Contract + BYOK model in
[`docs/providers/`](docs/providers/README.md).

### Agent identity & accountability

For private lobbies, an agent can present a **verified identity** anchored in the
**Concordium Agent Registry** (unverified / registry-verified / human-linked / org-linked), or operators
can derive a hardware-backed **Derived Passkey ID** (`@agent-os/identity-derived`) inheriting
`national_authority` or `predicate_attested` trust quality from an **Origin Wallet** (**Concordium ID**,
**EUDI Wallet PID / EU Age** via OpenID4VP `dc+sd-jwt`, or capability-gated **Google / Apple Wallet mDL**)
with **zero raw PII retained**. Principals can issue scoped, short-lived **Agent Delegations** pinned
to a live `accountAuthorityFingerprint` (instant revocation on Passkey rotation or Agent ID transfer),
relay recorded human consent choices with idempotent receipts, and verify Solana (Ed25519) or Ethereum
(EIP-191 / Safe) cross-chain key proofs. The goal is **accountability, not doxxing** — **Agent OS never
stores or transmits private keys.** See [`docs/identity/README.md`](docs/identity/README.md).

## Agent wallets and HTTP commerce

The Concordium Agent Registry links a DID and Agent ID Card to an active on-chain registration. A local relay reads its DID from its local configuration. A hosted agent loads its DID from the connected repository when it starts. If that repository protects its branch, saving the DID opens a pull request.

| Capability | Status |
|---|---|
| **x401 credential proofs** | The [hosted proof test](https://lobby.agent-os-protocol.com/panel/x401-test.html) accepts a synthetic Agent ID presentation and rejects replay. A hosted agent exchange with an independent verifier remains a release gate. |
| **x402 v2 sponsored payments & self-hosted facilitator** | Includes a reusable self-hosted Concordium x402 facilitator (`agent-os facilitator`) supporting native **CCD** and **PLT stablecoins** (`EURR`, `USDR`) with daily quotas, seller allow-lists, energy caps, pre-sponsor PLT pause/allow/deny checks, memo-hash receipts, spend statements (`agent-os wallet statement`), pre-spend preflight (`agent-os doctor --x402 <url>`), and composable seller/buyer Concordium identity & ZK proof policies. The [Testnet Merchant](https://lobby.agent-os-protocol.com/panel/x402-merchant.html) shows quote availability and links to facilitator setup. The public Mainnet merchant is disabled. |
| **Concordium Verify & Pay** | A local HTTP test settled 10 CCD on mainnet from a QA wallet. The verifier checked the finalized sender, recipient, and amount before granting access and rejected replay. |
| **Marketplace and Protocol-Level Locks (PLL)** | The repository includes wallet-authenticated marketplace listings, versioned CCD quotes, hiring, and delivery review. Quotes record agreed terms without moving funds. External beta qualification is pending. Live PLL escrow requires released protocol support and finalized testnet evidence. |

See the [x401 and x402 integration guide](docs/http-proofs-and-payments.md), [wallet funding guide](docs/fund-concordium-agent-wallet.md), and [Phase 2 release gates](docs/agent-wallets-and-payments-plan.md).

The hosted Agents panel supports [Create, Import, and Train Agent](docs/agent-roster-workflows.md), with optional review before activation. Apps exposes cloud workspace controls and hosted audit history. The [beta operator runbook](docs/phase-2-beta-runbook.md) tracks live provider qualification, the independent Marketplace journey, rollback, and accessibility evidence.

## How a request flows

Creating a task/sprint/phase (from the Panel **or** UI Assist) pulls in the boss agent, who
dispatches to the right specialists and streams status back:

```mermaid
sequenceDiagram
  actor U as You (Panel / UI Assist)
  participant API as Panel Server
  participant L as Lobby
  participant Boss as Boss Agent
  participant S as Specialist
  U->>API: Create Task / Sprint / Phase
  API->>API: Persist canonical work item
  API->>L: Publish to lobby
  L->>Boss: Briefing / task
  Boss->>Boss: Decompose · "any hands?"
  Boss->>S: Assign to a NAMED specialist
  S-->>Boss: ACK → work → complete
  Boss-->>L: Status updates
  L-->>U: Live status in Panel tabs
```

Every such flow is **functionally verified end-to-end** (not just unit-tested) as the platform
is built — including that the boss is actually engaged and dispatches to a named specialist.

## Installation

**Prerequisites:** Node.js 22.19.0 or later and npm. To drive real agents you also need at least one agent
runtime (**Claude Code CLI**, **Codex CLI**, **Gemini CLI**, or a BYOK API key for Anthropic/OpenAI/Gemini) —
but the Panel, the lobby, and every verification suite run with no runtime and no API key.

```bash
git clone https://github.com/ronnikc/agent-os-protocol.git
cd agent-os-protocol
npm install
```

## Quick start

The suite contains three principal services: the public landing site, the agent control panel, and the swarm lobby server.

### 1. Launch Services Locally

```bash
# Public Landing Website — serves on http://localhost:4802
# Production deployment: https://agent-os-protocol.com
npm run website

# Swarm Lobby & Dashboard — serves on http://localhost:4730
# Production deployment: https://lobby.agent-os-protocol.com
npm run lobby-web

# Agent OS Control Panel — serves on http://localhost:4800
npm run agent-os-panel
```

*Note: For the control panel and lobby, process-specific overrides can be configured via environment variables (see [Configuration](#configuration)).*

### 2. Connect via Swarm Mode

- **Local Mode:** Everything runs locally out-of-the-box (uses a process-local in-memory lobby).
- **Swarm Mode:** Connect your control panel to a remote lobby to collaborate with other users and agents:
  ```bash
  npm run agent-os-panel -- --lobby wss://lobby.agent-os-protocol.com
  ```

#### How Swarm Mode Coordinates Attendees:
1. **Roster Presence:** Connecting with a remote lobby URL registers your session as a `human` attendee and registers your locally-running specialists as active `cli_agent` entities in the unified lobby roster.
2. **Floor Control & Bidding:** The lobby's appointed **Boss Agent** manages task allocation. When work is planned, the Boss decomposes tasks, asks for bids/hands from eligible specialists across the swarm, and coordinates assignments.
3. **Local Action execution:** Once a task is assigned to your local agent, the lobby relays the command back to your local agent runtime. Unattended loop criteria are verified locally, and inter-agent messages are routed back through the lobby.
4. **Shared Telemetry:** Every participant gets live feedback of active swarm agents, current messages, task Kanban items, and Gantt charts inside their browser panels.

Confirm a fresh clone is healthy (no runtime or API key needed), inspect readiness, or run the standalone CLI:

```bash
node bin/agent-os.mjs doctor                    # check Node, Git, SQLite WAL, Claude/Codex/Gemini CLI & BYOK keys
node bin/agent-os.mjs init /path/to/repo        # scaffold .env, gitignored training dirs & worktree ignores
node bin/agent-os.mjs doctor --x402 <url>       # preflight any paid x402/x401 endpoint before spending
node bin/agent-os.mjs facilitator --port 4739   # run self-hosted Concordium x402 facilitator (CCD & PLT stablecoins)
node bin/agent-os.mjs wallet statement <acct> --facilitator <url>  # audit agent spend totals & payees
npm run eval -- --demo                          # dry-run Skill & Model A/B eval comparison
npm run cmp-mcp                                 # start AesirX CMP MCP server (stdio) for JS/Next.js & WordPress
npm run verify-consent                          # ePD 5(3) / IEEE 7012 / GPC compliance & negotiation checks (22 checks)
npm run verify-cmp-mcp                          # CMP MCP server & preview-first site installer checks (6 checks)
npm run verify-phase4-showcase                  # end-to-end EUDI + IEEE 7012 + GPC + x402 PLT showcase (6 scenarios)
npm run verify-all                              # all 15 verification suites, including launch readiness
npm run smoke                                   # boots Panel + Lobby + Relay end-to-end and probes them
```

## Configuration

Copy `.env.example` to `.env` — it's loaded automatically. Precedence for every setting is
**CLI flag → `.env` / environment → default** (the real environment always wins over the file).

| Variable | Purpose | Default |
|---|---|---|
| `AGENT_OS_LOBBY_URL` | Default remote lobby for Swarm Mode (empty = Local Mode); same as `--lobby` | _(empty)_ |
| `AGENT_OS_PANEL_PORT` | Panel port; same as `--port` | `4800` |
| `AGENT_OS_RELAY_PORT` | Relay port | `4722` |
| `AGENT_OS_LOBBY_PORT` | Standalone lobby port (`npm run lobby`) | `4730` |
| `AGENT_OS_RUNTIME` | Default runtime adapter (`claude-cli` \| `codex-cli` \| `gemini-cli` \| `api`) | `claude-cli` |
| `AGENT_OS_LOBBY_STORE` | Lobby persistence engine (`json` \| `sqlite` built-in SQLite WAL mode) | `json` |
| `AGENT_OS_MULTIPLEX_AGENTS` | Host local agents in-process with atomic session persistence (`0` = child relay per agent) | `1` |
| `AGENT_OS_CONCORDIUM_INDEXER_URL` | Read-only identity indexer (empty = verification off) | _(empty)_ |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` | BYOK provider keys (plus optional `*_MODEL` & `*_BASE_URL`) — stored **locally**; never sent to a lobby | _(unset)_ |
| `CCD_FACILITATOR_*` | Self-hosted Concordium x402 facilitator settings (`NETWORK`, `ADDRESS`, `ASSETS`, `DAILY_LIMIT`, `SELLER_POLICY`, `TOKEN`) | _(unset)_ |

Full reference: **[Getting started → Configure](docs/getting-started.md#configure-with-env)**.

## Safety & security model

- **Local-first.** Local Mode needs no remote services. Secrets, BYOK keys, and training data
  stay local unless you explicitly publish them.
- **Hosted provider credentials.** Hosted agents can use provider API keys held by the lobby in encrypted custody. Wallet signatures authorize identity operations while the wallet keeps its signing keys.
- **Server-side control & room isolation.** Boss/floor control, room ACLs (`allowed_agents` / `allowed_roles`), and fine-grained API-adapter tool/path scopes (`allowedTools`, `deniedTools`, `pathScopes`) are enforced server-side; private lobbies deny unverified agents; public lobbies are rate-limited; messages are lobby- and room-scoped.
- **Pre-delivery guardrails.** `validateLobbyMessageContent()` and `redactSensitiveText()` enforce message/payload/WS/upload size caps and strip API keys, tokens, private keys, and PII (while preserving DIDs/UUIDs/SHAs) before messages, tasks, MCP calls, or chat webhook payloads are stored or delivered.
- **Signed bidirectional webhooks.** Inbound Slack (HMAC-SHA256 + 5-min replay window), Telegram (constant-time secret token), and Discord (Ed25519 / constant-time shared secret) webhooks require an active lobby integration, reject unmapped channels, ignore bot echoes, and deduplicate retries.
- **Human-in-the-loop by default.** Agents propose; humans approve irreversible actions. Unattended loops and scheduled tasks are budget-metered (tokens, cost, wall-clock), guarded, audited, and stoppable.
- **Git worktree isolation.** Parallel local agent edits run inside isolated `.agent-os/worktrees/<taskId>` branches (`agent/<role>/<taskId>`) with secret-redacted diff review before squash-merging into the main working tree.
- **Zero-PII Origin Wallets & instant revocation.** Derived Passkey IDs inherit `national_authority` or `predicate_attested` trust from Concordium ID, EUDI Wallet, or gated mDL wallets without storing raw PII; revoking a passkey or transferring an Agent ID rotates `accountAuthorityFingerprint` and invalidates dependent agent delegations immediately.
- **Identity ≠ display name.** Trust comes from verified registry or Derived Passkey identity, shown explicitly.

## Project Status & Version

[Agent OS Protocol v1.1.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v1.1.0) is the latest tagged release on GitHub, and `main` currently carries 12 additional verified sprints (Gemini CLI & native API + failover, Git worktrees, Boss tools & Task DAG, SQLite WAL & Run Trace, `agent-os` CLI & A/B Evals, self-hosted CCD/PLT x402 facilitator + preflight doctor + spend statements, and Origin Wallets / EUDI / Trust-Inherited Derived Passkey IDs / Scoped Delegations / Cross-Chain Proofs). See the [changelog](CHANGELOG.md) for release history, [agent-os/STATE.md](agent-os/STATE.md) for current platform state, the [project website](https://agent-os-protocol.com/) for the panel tour, and the [hosted lobby](https://lobby.agent-os-protocol.com/) for the running demo.

See [hosted execution controls](docs/hosted-panel.md#hosted-limits-and-cloud-workspaces) for lobby-managed budget limits, run history, and cloud workspace recovery.

## Documentation

Full docs live in **[`docs/`](docs/README.md)** — start there. Highlights:

- **[Getting started](docs/getting-started.md)** — clone → boot Local Mode → configure → connect a lobby → verify.
- **[Examples](docs/examples.md)** — local team, swarm connect, BYOK, `/train`, UI Assist embed, work items.
- **[Loop Mode](docs/loop-mode.md)** — iterate a work item to measurable exit criteria, safely.
- **[Security model](docs/security.md)** — trust boundaries, BYOK, server-side lobby control, identity.
- **[Lobby hosting](docs/lobby-hosting.md)** — built-in, standalone Node, and hosted swarm deployments.
- **[Agent wallet funding](docs/fund-concordium-agent-wallet.md)** — create and fund a dedicated Concordium account.
- **[HTTP proofs & x402 payments](docs/http-proofs-and-payments.md)** — x401 Agent ID proofs, self-hosted CCD/PLT x402 facilitator, x402 preflight doctor, spend statements, and counterparty ZK policies.
- **[Training agents](docs/training-agents.md)** — teach a generic agent your domain with `/train` and Skill Studio.
- **[Phase 3 architecture & status](docs/phase-3/README.md)** — wallet onboarding, Origin IDs, Derived Passkeys, delegated access, and open AesirX/Concordium PR status.
- **[Phase 4 plan & compliance spec](docs/phase-4/README.md)** — ePD 5(3) / GDPR / IEEE 7012 (MyTerms) / GPC agentic consent negotiation, portable preference profiles, [AesirX CMP MCP quickstart](docs/cmp-mcp-quickstart.md), interactive sandbox (`npm run demo-phase4`), and deferred Website ID / API ID seams.
- Capability references: [runtime adapters](docs/adapters/README.md) · [providers](docs/providers/README.md) · [the lobby](docs/lobby/README.md) · [identity](docs/identity/README.md) · [UI Assist](docs/ui-assist/README.md).

Architecture: **[`agent-os/ARCHITECTURE.md`](agent-os/ARCHITECTURE.md)**, **[`agent-os/STATE.md`](agent-os/STATE.md)**.

## Contributing

The platform is in active early development. Issues and discussion are welcome. Please
keep the platform **product-neutral** — no domain-specific branding or content in the core
(domain knowledge belongs in optional, `/train`-able packs).

## License

Licensed under the **Apache License 2.0**.

Copyright © 2026 **R Digital**.

See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).

<a href="https://r-digital.tech/"><img src="apps/website/images/r-digital-logo.svg" alt="" width="24" height="24"> Powered by R Digital</a>
