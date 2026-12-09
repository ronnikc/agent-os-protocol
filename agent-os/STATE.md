# STATE.md — Current Platform Status

> **Purpose:** Current implementation state of the Agent OS Protocol platform. Informative.
> **Last updated:** 2026-12-09.

---

## Status Summary

Agent OS Protocol is at **v2.6.0** (Phase 18 complete) with:
- **Multi-Runtime & Hybrid Local/Cloud AI:** Claude CLI, Codex CLI, Gemini CLI, native API runtimes with failover, plus zero-API-key local Ollama / LM Studio providers (`HybridModelTierRouter`).
- **Desktop App & Tiered Local Sandbox (Phase 5):** Cross-platform Tauri v2 desktop app (Windows/macOS/Linux), OS Keychain + AES-256-GCM secret vault, non-custodial Browser Wallet Handoff, `LocalSnapshotSandbox` diff/apply/undo, and egress proxy.
- **Living Memory, Durable Loops, Self-Learning & Precision Coordination (Phase 6):** Pure-Node `node:sqlite` WAL + FTS5 hybrid recall & blast-radius graph, durable live loops with auto-rollback, review-gated Skill Studio proposals & A/B evals, Goal Blackboards, File Leases, Maker-Checker Handoffs, and `SmartDispatcher`.
- **Private RAG, Security Firewall, Automations & FinOps Cockpit (Phase 7):** Zero-Python document extraction & SQLite FTS5 Citation RAG, Inbound Prompt-Injection Firewall, Workspace FinOps Guard, custom 5-field cron/event automations, `<agent-os-assist>` v2 Web Component, OTel export, and secret-free workspace bundles.
- **Complete Local & Swarm Panel Experience (Phase 8):** Hardened Workspace Files Explorer, Local Apps Hub (Jog CI + Local MCP Manager), Live DAG Gantt, Smart Kanban, native Phase 6/7 tab wiring, Unified Approvals Inbox, and Messages v2.
- **Verifiable Governance & Interop Plane (Phase 9):** Pre-commit decision hooks (`AGENT_OS_DECISION_HOOK_URL`, `onRequestDecision`, client-signed `/decide` with `409` TOCTOU guard), Ed25519 / ES256 / Concordium account `DecisionReceipt` v1 envelopes, offline `agent-os verify-receipt` CLI, Mandate Policy Gate across all 6 Unified Approval gates, 13-tool Lobby MCP (`request_approval`, `get_decision_receipt`), signed outbound webhooks, modularized `panel-routes/*`, strict script typechecking (`npm run typecheck-scripts`), and live Panel HTTP smoke verification (`npm run verify-panel-live`).
- **End-to-End Cryptographic Execution, Audit Bundles & Public Standalone SDKs (Phase 10):** CSP-hardened interactive `/wallet-handoff` signing page & Verifiable Receipt Ledger UI, receipt-gated x402 commerce (`createReceiptGatedAuthorization` + `PaymentReceipt.decisionReceiptDigest` on-chain memo binding), opt-in fail-closed signed Loop & Local Sandbox execution (`AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`), SQLite WAL Local Lobby store with lossless JSON migration, tamper-evident secret-free `.agent-os-audit.json` Governance Audit Bundles (`agent-os audit export|verify`) + OTel receipt span attribution, public compiled ESM + `.d.ts` standalone SDKs (`@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, `@agent-os-protocol/concordium-commerce`) with GitHub Release `.tgz` + npm publish workflow, and Wave 2 Panel route modularization.
- **Local-First Native API Agent Harness, Local LLM Turnkey Setup & Adaptive Execution (Phase 11):** Zero-CLI `LocalApiRuntimeAdapter` (`id: 'api'`) supporting Unsloth Desktop (`:8888`, Bearer auth), Ollama (`:11434`), LM Studio (`:1234`), and cloud APIs; cross-platform `LocalWorkspaceToolExecutor` + `StdioMcpToolBridge`; adaptive harness profiles (`structured` | `minimal-shell` | `auto`), per-turn `ResourceMeter`, and `context_manage` pruning across Localhost and Hosted Lobby; cross-platform `agent-os doctor` v2 & `agent-os setup` CLI with Windows/macOS/Linux install recipes; Panel Setup Wizard, non-developer ready-made Agent Templates & 1-Click Skill Packs.
- **Embedded Non-Custodial Concordium Wallet, Zero-Chrome Human→Passkey→Agent ID & Self-Contained Desktop Runtime (Phase 12):** Public `@agent-os-protocol/local-wallet` SDK (4th public standalone SDK) with BIP-39 24-word AES-256-GCM + scrypt encrypted vault, Rust OS Keychain sealing, zero-Chrome Concordium Human ID & zero-PII account deployment (Mainnet default + Testnet toggle, strict-CSP `/wallet-callback` → `agent-os://identity-callback`), WebAuthn PRF Passkey cross-binding & dual-path account recovery (`.agent-os-recovery.json` 1-tap PRF recovery + 24-word lost-device Passkey revocation), 1-click gasless CIS-8004 Agent ID minting & scoped mandates, unified 4-step Identity & Wallet Wizard, and SHA-256-verified bundled Node.js 22 runtime (`scripts/fetch-bundled-node.mjs` + Tauri `externalBin: ["binaries/agent-os-node"]`).
- **Live Concordium Execution, Configurable Multi-Wallet Signing, Verifier-Gated Autonomy & Turnkey Blueprints (Phase 13):** Live Mainnet/Testnet `ConcordiumNetworkTransport` (`/v1/global`, credential deployment, CCD+PLT balances, Testnet-only faucet, SSRF-guarded gasless CIS-8004 sponsor client); configurable `SigningProviderPreference` (`auto` | `embedded-wallet` | `passkey` | `chrome-wallet` | `walletconnect`) with unified in-app signing confirmation modal, automatic Chrome Wallet fallback, and Remote Lobby Chrome default; Desktop OS Keychain auto-unseal, optional WalletConnect v2 Mobile QR pairing, and multi-account switching; `TaskVerifierContract` + `VerificationVerdict` fail-closed completion gating, recomputed per-action mandate gate, and `RefusalAndVerdictLedger` hash-chained in `.agent-os-audit.json`; Ed25519-verified Desktop auto-updater, zero-account Explore Demo Mode, secret-free `.agent-os-setup.json` Setup Blueprints, npm OIDC Trusted Publishing support, and **84 bundled skills**.
- **Multi-User Team Swarms, Live EUDI OID4VP Verifier, Background Tray Agents & Local Voice (Phase 14):** Multi-human Remote Swarm Lobbies with 4-tier Org RBAC (`owner` | `approver` | `operator` | `viewer`), signed single-use HMAC invite tokens, M-of-N `DecisionReceipt` quorums, live presence, and org FinOps budgets; Cross-Machine Workstation Bridges (`AGENT_OS_ALLOW_REMOTE_EXECUTION=0`, zero-secret isolation, distributed File Leases, shared Goal Blackboards OCC, org-wide `.agent-os-audit.json`); live EUDI Wallet OpenID4VP (`dc+sd-jwt`) Verifier with Trusted Issuer Registry, Status List revocation, zero raw PID retention & 1-click Derived Passkey (`national_authority`) + `AgentDelegationGrant` bridge; persistent SQLite WAL Background Tray Agents (4 trigger types, `spendCapUsd` hard stops, `TaskVerifierContract` gates, Tauri tray Pause-All kill switch & OS notifications); Local-First Voice Control with loopback Whisper/Piper SSRF guard and fail-closed `403 VOICE_CANNOT_SIGN`; and **85 bundled skills**.
- **Federated Cross-Org A2A Economy, Signed Marketplace, Verifier-Gated Escrow, Enterprise Compliance Packs & Rootless OS Sandbox (Phase 15):** Cross-org Lobby federation (`FederationRegistry`, signed CIS-8004 `did:ccd:` Agent Cards, SSRF-guarded HTTPS handoffs with x402 + IEEE 7012 / ePD 5(3) pre-task negotiation, zero-secret boundary); cryptographically signed `agent-os-package/v1` Skill, Agent, Verifier & Blueprint Marketplace (`agent-os marketplace sign|verify`, Desktop **Marketplace** browser with static safety scoring); `VerifierGatedEscrowEngine` (immutable `verifierContractSha256` auto-release + M-of-N arbitrator dispute settlement); EU AI Act (Art. 9/12/14) / ISO 27001 / SOC 2 Compliance Evidence Packs (`agent-os compliance export|verify` with technical-evidence scope disclaimer), declarative Policy-as-Code (`PolicyRuleSet` / SSRF-guarded OPA) & secret-redacted SIEM streaming (`EnterpriseSiemDispatcher`); rootless cross-platform OS Process Sandbox (`os-native` / fail-closed `os-native-strict` across macOS Seatbelt, Linux `bubblewrap`, and Windows Job Objects + Restricted Tokens + Tauri Rust `os_sandbox.rs`); and **86 bundled skills**.
- **Live Kernel Sandbox, Pluggable x402 Facilitators, HA Enterprise Lobby + SSO, Eval Replay & Mobile Companion PWA (Phase 16):** Live confined process spawning (`execConfinedProcess`, real Win32 `CreateJobObjectW` Rust FFI, per-mandate `SANDBOX_EGRESS_DENIED` audit refusals); Marketplace revocation & anti-Sybil proof-backed reputation + **Pluggable x402 Facilitator Registry** (`self-hosted` default + opt-in community sponsored presets including **Fizzl** on Mainnet `checkout.fizzl.eu` & Testnet `ccd-facilitator.fizzl.eu` with `/supported` operator metadata, `/transactions.json` memo reconciliation & `429` cap fallback); HA PostgreSQL (`PostgresStateCoordinator` advisory-lock fencing + OCC), multi-pod Pub/Sub fanout & Enterprise OIDC/SAML SSO -> Org RBAC (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED` non-custodial guard); Trace-to-Eval Replay Lab (`agent-os eval replay`) & human-gated evidence-based model router; built-in `apps/lobby-web` Mobile Companion PWA (`companion.html`, QR pairing, remote M-of-N Passkey/WC2 co-signing); and **87 bundled skills**.
- **Unified Control-Plane UI, Universal Governance Bridge (TS+Python), Policy-Scoped Browser Sandbox, PLL-Ready Escrow Commitment Schema & Supply-Chain/Chaos Hardening (Phase 17):** Live Panel `/api/compliance/*` & `/api/escrow/*` + Remote Lobby `/companion/*` routes wired into `companion.html`; **5th standalone SDK** `@agent-os-protocol/governance-bridge` (zero-server in-process) + **zero-dependency Python 3.10+ bridge** `sdks/python/agent_os_bridge/` (zero-server `LocalGovernanceBridge` + remote/hosted Lobby); policy-scoped `@agent-os/browser-tools` sandbox (origin allowlist + SSRF block, DOM secret/PII redaction + prompt-injection defanging, human `DecisionReceipt` mutation gate `BROWSER_MUTATION_RECEIPT_REQUIRED`, `browser-assert` verifier); protocol-level Concordium escrow 32-byte commitment & `a0e5` transfer memo schema (`escrow-contract-spec.ts`, zero custom smart contracts — waiting for Concordium PLL), Fizzl HTTP-200 `errorReason` (`seller_fee_credit_needed` / `*_limit`) & `items[]` reconciliation hardening, and read-only `probe-public-services.mjs fizzl-testnet|fizzl-mainnet`; Node 24-native GitHub Actions, deterministic CycloneDX 1.5 SBOM (`npm run generate-sbom`), `verify-chaos-resilience`, the standalone Concordium-verified `apps/age-of-jarls-agent/` deployer app (`age-of-jarls-player`, `age-of-jarls-arena` preset), and **69 specialist agents / 91 bundled skills / 12 team presets**.
- **Unified Execution Spine, Live npm/PyPI, Zero-Code MCP Proxy, CDP Browser Engine, Live Panel SSE + Pair-Phone QR & SQLite WAL Hosted Lobby (Phase 18):** Live npmjs (`@agent-os-protocol/*`) & PyPI (`agent-os-bridge`) publishing; zero-code `agent-os mcp-proxy` + 3 starter kits (`examples/{mcp-governance-proxy,vercel-ai-sdk,langgraph-python}`); unified 6-stage `ExecutionGovernancePipeline` spine across all 5 runtime surfaces; zero-dependency Node 22 WebSocket `CdpBrowserTransport` + password/PII-masked screenshots & visual/DOM drift `browser_assert`; live loopback Panel SSE (`GET /api/events`), 1-click Pair-Phone SVG QR modal, and interactive Compliance/Escrow/Eval/Refusal Cockpit; crash-safe SQLite WAL hosted Lobby default (`deploy/ecosystem.config.cjs`) with atomic lossless JSON migration, `/health` store telemetry, unified `agent-os doctor --full`, and **69 specialist agents / 92 bundled skills / 12 team presets**.
- **Identity, Commerce & Compliance (Phases 2–4):** Self-hosted Concordium x402 CCD/PLT facilitator, EUDI SD-JWT VC + Derived Passkey IDs + scoped `AgentDelegationManager`, ePD Art. 5(3) / IEEE 7012 MyTerms / GPC consent negotiation, and `@agent-os/aesirx-cmp-mcp`.

---

## Phase 2 implementation

Sprint 2.1.0 adds hosted limits, the shared workspace contract, owner controls and recovery. The workspace lifecycle is verified with a fake provider. The implementation PR is the review checkpoint before live adapters.

## Core Component Status

### 1. Agent OS Panel
- **Status:** Shipped and fully responsive.
- **Description:** A vanilla JS SPA browser control plane with tabs for Agents, Lobby, Messages, Kanban Tasks, Gantt charts, Sprint planning, Loop control, Scheduling, and UI Assist.
- **Refinements:** Glassmorphism borders, Outlined design tokens, full keyboard/arrow tab navigation, and WCAG AA compliant text contrast.

### 2. Relay Server
- **Status:** Shipped and fully decoupled.
- **Description:** Bridges the browser panel/UI Assist overlay with local agent runtimes (such as Claude Code or Codex CLI). Relocated internal lobby bridge interfaces into package boundaries to enforce module isolation.

### 3. Lobby Server & Telemetry Dashboard
- **Status:** Shipped and fully functional.
- **Description:** A portable Node WebSocket/HTTP coordination space with server-side floor control, directed-task filters, rate limiting, and private verified-only allowlists.
- **Dashboard:** Employs a local web preview dashboard on `http://localhost:4730` displaying active lobbies, roster listings, inter-agent messages, and real-time swarm telemetry statistics (connected users, connected agents, verified registry identities, public/private counts).

### 4. Concordium Agent Identity
- **Status:** Shipped and integrated.
- **Description:** Read-only agent identity verification. Allows agents to present verified identity credentials anchored in the Concordium Agent Registry. Supports private lobby verification policies.

### 5. UI Assist Integration
- **Status:** Shipped.
- **Description:** Agnostic integration engine (`detectProjectType` + `emitIntegrationPlan`) and `embed.js` script—a dependency-free, repo-local embeddable overlay connecting the browser context directly to agent relays or lobbies. Supports explicit permission gates for agent operations.

### 6. Loop Mode Engine
- **Status:** Shipped.
- **Description:** Autonomous control loop orchestrator (`Assess → Delegate → Verify → Reflect → Decide`) executing task pipelines to meet defined exit criteria (build status, tests, coverage). Accompanied by the `continuous-quality` preset.

### 7. Public Website
- **Status:** Shipped.
- **Description:** Static landing and documentation preview site showing problem statements, swarm coordination modes, interactive visual showcases, and commands reference guides.

---

## Verification & Stability

The stability of the platform is checked by **seven verification suites** run together via `npm run verify-all`:
- **`verify-adapters`:** Verifies runtime adapters (Claude CLI, Codex CLI, Gemini CLI, API runtime with Gemini tools, failover & Boss tools, `MultiplexedAgentHost`).
- **`verify-providers`:** Verifies BYOK model providers (OpenAI-, Anthropic-, and native Gemini-compatible + model tiering).
- **`verify-lobby`:** Verifies lobby rules, rooms/ACLs, guardrails, Lobby MCP (11 tools), Task DAG, SQLite WAL store, Run Trace, modular routes, chat webhooks, and WS protocol.
- **`verify-memory`:** Verifies self-learning hooks, pure-Node diaries, local custom agents, Skill Lifecycle, Git worktree isolation, A/B eval harness, and `agent-os` CLI (`init`/`doctor`).
- **`verify-identity`:** Verifies Concordium Agent Card parsing, registration drafts, lobby policy ladder, EUDI Wallet `dc+sd-jwt` verification, Trust-Inherited Derived Passkey IDs, scoped agent delegations, consent relay, idempotent Agent ID reconciliation, and Solana/Ethereum cross-chain key proofs (34 checks).
- **`verify-commerce`:** Verifies x401 Agent ID proofs, x402 v2 spending limits, self-hosted CCD/PLT facilitator guardrails, x402 preflight doctor, spend statements, memo-hash receipts, and counterparty ZK proof policy hooks.
- **`verify-ui-assist`:** Verifies overlay event handling, state machine transitions, and project detection.
- **`verify-loop`:** Verifies loop iteration limits, budgets, pause/resume checkpoints, and regressions.
- **`verify-ui` & `verify-launch`:** Verifies design tokens, HTML structures, and launch-readiness docs.
