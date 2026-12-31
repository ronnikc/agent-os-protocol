# Agent OS Protocol — Project Context (CLAUDE.md)

> **Purpose:** How to work in this repository — structure, run commands, governance map, conventions.
> **Status:** v8.1.0 (`main` active development). See [`agent-os/STATE.md`](agent-os/STATE.md) for current state.
> **License:** Apache-2.0 · © 2026 R Digital.

## What this is

Agent OS Protocol is an open, runtime-agnostic platform for coordinating fleets of AI coding
agents — locally or across an accountable remote swarm. It is **local-first**, **provider-neutral**,
and ships **no domain knowledge** by default (agents are taught via `/train`). See
[`README.md`](README.md) for the product overview and [`agent-os/ARCHITECTURE.md`](agent-os/ARCHITECTURE.md)
for the four-layer architecture.

The latest release is `v8.1.0` (Phase 56, Live Agent Process Flow Canvas). See [`docs/release-history.md`](docs/release-history.md) for past phases and [`docs/roadmap-v8.1-to-v9.0.md`](docs/roadmap-v8.1-to-v9.0.md) for what comes next.

## Repository structure

```
agent-os-protocol/
  README.md  CLAUDE.md  DESIGN.md  THREAT_MODEL.md  planning.md  CHANGELOG.md  RELEASING.md  prompt.txt
  LICENSE  NOTICE  .env.example  package.json
  agent-os/                       # Layer 1 — Protocol Core
    RULES.md SPRINTS.md SUB-AGENTS.md ARCHITECTURE.md MEMORY.md
    LOBBY-PROTOCOL.md UI-ASSIST.md UI-ASSIST-GUIDE.md ETHICS.md SOUL.md
    HOUSEKEEPING.md sprints-reference.md whisper-rules.md STATE.md
    scripts/                      # panel server, panel-local-skills.ts, panel-local-training.ts, tray, verify-* suites
    sub-agents/                   # generic agent roster (142 bundled roles + 142 bundled skills + 31 team presets)
    scheduled/                    # recurring-task engine (budget-metered)
    observations/ shared-memory/ logs/ training/   # runtime state (regenerated; training/skills/ & training/agents/ gitignored)
  apps/workbench-ui/              # Layer 2 — local control-plane UI (React Workbench, 11 workspaces; built to dist/workbench-ui/)
  apps/desktop/                   # Tauri v2 desktop shell around the Workbench, plus wallet-only mode
  packages/                       # Layers 3 & 4
    protocol-core/src/            # canonical shared types (runtime-adapter + gemini-cli + mcpServers, model-provider + gemini-compatible + tiering, skills.ts, work-items, lobby + rooms/ACLs + Task DAG, guardrails, agent-identity) + .env loader
    adapters/src/                 # runtime adapters + registry (claude-cli, codex-cli, gemini-cli, api-runtime with tool/path scopes, Boss tools & automatic provider failover)
    providers/src/                # model providers (API fuel): openai-, anthropic-, and native gemini-compatible, BYOK
    lobby-server/src/             # independent lobby (JSON + SQLite WAL store, coordinator + Task DAG, rooms/ACLs, hosted/{skills,task-dag,run-trace}.ts, routes/*, HTTP/WS, chatRelay & signed chatWebhook) — npm run lobby
    lobby-client/src/             # typed WS lobby client (discover, register, heartbeat)
    identity-concordium/src/      # read-only agent-identity verification + Agent Card authoring (no keys)
    identity-derived/src/         # Origin Wallet OpenID4VP/EUDI SD-JWT VC verifier, Trust-Inherited Derived Passkey IDs, scoped Agent Delegations, Consent Relay & Agent ID reconciliation / cross-chain proofs
    concordium-commerce/src/      # x401/x402 client, SpendingLedger, self-hosted facilitator (CCD & PLT), x402 preflight, spend statements, memo-hash receipts & counterparty proof hooks
    ui-assist-core/src/           # neutral UI Assist engine: event contract, transport seam, session, permission gate, integration
    ui-assist-embed/              # repo-local embeddable overlay <script> (embed.js) + demo page
    loop/src/                     # Loop Mode engine (LoopOrchestrator + presets) — npm run loop
    browser-tools/ local-sandbox/ # policy-scoped browser sandbox; snapshot sandbox + OS-native confinement
    forge/ memory/ knowledge-engine/  # local training; SQLite WAL living memory; knowledge base engine
    governance-bridge/ pq-crypto/ local-wallet/  # govern() + receipts bridge; hybrid post-quantum crypto; local HD wallet
    consent-negotiation/ aesirx-cmp-mcp/ registry-identity/ slack-relay/  # consent engine, CMP MCP server, registry identity, Slack relay
    relay/src/                    # relay-server.ts, agent-host.ts (MultiplexedAgentHost), lobby-mcp-server.ts (14-tool JSON-RPC 2.0 MCP incl. request_approval, get_decision_receipt & watercooler_recall), worktree-manager.ts, eval-harness.ts, skill-refiner.ts, spawn-prompt-context.ts, local-task-runs.ts, local-training.ts
  bin/agent-os.mjs                # standalone CLI entrypoint (init, doctor [--x402|--full], setup, panel, lobby, relay, eval [replay|ablate], harness [audit], facilitator, wallet, audit [export|verify|attacks], marketplace, compliance, mcp-proxy, airgap, acp, run, replay, install, list, remove, models, verify-receipt)
  spec/v1/                        # Open Protocol v1.0 normative RFC specs, 6 Draft 2020-12 JSON Schemas & 18 golden conformance vectors
  packages/conformance/           # standalone @agent-os-protocol/conformance suite & CLI
  sdks/                           # polyglot governance bridges: Python (agent-os-bridge), Go 1.22+ (agentosbridge), Rust 2021 (agent-os-bridge)
  deploy/enterprise/              # hardened rootless Dockerfiles + Compose (Lobby + Postgres 16 + Redis 7 + OTel)
  deploy/helm/agent-os-lobby/     # production Kubernetes Helm Chart (restricted PodSecurity, HPA, PDB, NetworkPolicy)
  apps/auditor-portal/            # zero-install offline W3C WebCrypto Browser Auditor Portal (connect-src 'none')
  apps/lobby-web/                 # hosted lobby dashboard + role-aware Hosted Panel (panel/)
  apps/wallet-signer/             # isolated web Agent Wallet signer
  apps/agent-wallet-relay/        # MCP relay between agents in the cloud and the Concordium Agent Wallet
  apps/website/                   # Layer 2 cont. — public landing site (vanilla HTML/CSS)
  docs/                           # launch guides: getting-started, examples, security, lobby-hosting, training-agents (+ index)
    adapters/ providers/ lobby/ identity/ ui-assist/  # capability references: contracts, spikes, matrices
  scripts/                        # repo-level scripts (smoke.sh — fresh-clone boot smoke)
  examples/  actions/  services/  # starter kits, GitHub Actions, Concordium identity bridge
```

## Run commands

```bash
npm install                                      # install deps (Node >= 22.19.0)
npm run build-sdk                                # compile workspace packages (required once per clone, and after packages/ changes)

# Local Mode — Panel + relay + built-in local lobby
npm run agent-os-panel                            # http://localhost:4800

# Panel only (no relay; no Claude auth needed)
npm run agent-os-panel -- --no-relay

# Options
npm run agent-os-panel -- --port 5000             # custom panel port
npm run agent-os-panel -- --lobby <url>           # Swarm Mode: connect to a remote lobby
npm run agent-os-panel-tray                       # system-tray launcher

# Relay only — bridges the browser/UI Assist to your agent runtime (default: Claude Code)
npm run relay                                     # ws://localhost:4722
npm run relay -- --port 5001 --cwd /path/to/repo

# UI Assist — embed the overlay into your own app (Integration Agent)
npm run ui-assist-integrate -- /path/to/app       # detect framework + print the embed plan
npm run ui-assist-integrate -- /path/to/app --json --lobby wss://lobby.example.com

# Lobby server — standalone Swarm Mode lobby the Panel/relay connect to (--lobby <url>)
npm run lobby                                     # ws://localhost:4730
npm run lobby -- --port 5000

# Loop Mode — run a preset loop through the engine (simulated / dry-run driver)
npm run loop -- --list
npm run loop -- --preset continuous-quality [--unattended]

# Standalone CLI, Self-Hosted x402 Facilitator & A/B Evals
node bin/agent-os.mjs doctor                      # check Node, Git, SQLite, Claude/Codex/Gemini/Antigravity CLI & BYOK env readiness
node bin/agent-os.mjs doctor --x402 <url>         # preflight a paid x402/x401 endpoint (quotes, PLT, seller identity)
node bin/agent-os.mjs init /path/to/repo          # bootstrap .env, training dirs & .gitignore in any repo
node bin/agent-os.mjs facilitator --port 4739     # run self-hosted Concordium x402 facilitator (CCD & PLT)
node bin/agent-os.mjs wallet statement <acct> --facilitator <url>  # audit agent spend statement by asset & payee
node bin/agent-os.mjs verify-receipt <receipt.json> --terms <terms.json>  # verify a signed DecisionReceipt offline
npm run eval -- --demo                            # dry-run Skill & Model A/B eval comparison table

# Public Landing Website — static preview server
npm run website                                   # http://localhost:4802

# Verify the layers (no runtime/key/service needed — injected seams)
npm run verify-adapters
npm run verify-providers
npm run verify-lobby
npm run verify-identity    # Concordium Agent Card/policy ladder + EUDI SD-JWT VC, Derived Passkey IDs, delegations & cross-chain proofs (34 checks)
npm run verify-ui-assist
npm run verify-loop       # Loop Mode engine: caps, convergence/stall, regression, checkpoints, reflect
npm run verify-ui         # UI layout, token systems, and website static validation
npm run verify-launch     # launch-readiness invariants (docs, scripts, gates, references, license)
npm run verify-memory     # self-learning system wiring: memory write path, graph, hooks, PR review, local custom agents, skills & recall simulator
npm run verify-hosted     # hosted execution controls, workspace adapters, roster drafts & recall
npm run verify-commerce   # x401 credential proof & x402 payment rails
npm run verify-decision-hooks  # pre-commit decision hooks, Ed25519/ES256/Concordium receipts & verify-receipt CLI
npm run verify-mandate-gates   # mandate policy gate & deterministic terms_digest across all 6 Unified Approval gates
npm run verify-interop         # 14-tool Lobby MCP approval tools, signed outbound webhooks & replay kit
npm run verify-panel-live      # live Local Panel HTTP smoke gate across all Phase 6-9 routes
npm run build-sdk              # compile all workspace & standalone SDK packages (tsc -b)
npm run typecheck-scripts      # strict TypeScript check on panel-routes/* and Phase 9-10 scripts
npm run verify-receipt-commerce # receipt-gated x402 commerce & on-chain decisionReceiptDigest memo binding
npm run verify-signed-execution # fail-closed signed Loop/Sandbox gates + SQLite WAL Local Lobby & JSON migration
npm run verify-audit-bundle    # tamper-evident Governance Audit Bundles, audit CLI & OTel receipt attribution
npm run verify-sdk-packages    # standalone compiled ESM + .d.ts SDK package verification in plain Node.js
npm run verify-phase9-e2e      # full Phase 9 verifiable governance & external agent kit interop E2E gate
npm run verify-phase10-e2e     # full Phase 10 cryptographic execution chain, audit bundles & SDK E2E gate
npm run verify-local-api-providers # Phase 11.0 Unsloth Desktop Bearer auth, local offline tool_calls & api runtime
npm run verify-local-agent-tools   # Phase 11.1 cross-platform local tools, scrubbed shell, sandbox & MCP bridge
npm run verify-adaptive-harness    # Phase 11.2 structured/minimal-shell/auto profiles, ResourceMeter & context_manage
npm run verify-onboarding-setup    # Phase 11.3 cross-platform doctor v2, live tool probe, bridge & non-dev UX
npm run verify-phase11-e2e         # full Phase 11 local-API, adaptive harness & onboarding E2E gate
npm run verify-local-wallet        # Phase 12.0 encrypted local Concordium HD vault, OS keychain & DecisionReceipt signing
npm run verify-identity-ceremony   # Phase 12.1 zero-Chrome Concordium Human ID, zero-PII account & 24-word recovery
npm run verify-passkey-ceremony    # Phase 12.2 Device Passkey binding, WebAuthn PRF recovery & lost-device revocation
npm run verify-agent-id-flow       # Phase 12.3 1-click gasless Agent ID minting & 4-step Identity & Wallet Wizard
npm run verify-phase12-e2e         # full Phase 12 zero-Chrome sovereign identity, wallet, Passkey & audit E2E gate
npm run verify-live-wallet-transport # Phase 13.0 live Concordium transport, CCD/PLT balances, Testnet faucet & sponsor SSRF
npm run verify-in-app-signing      # Phase 13.1 configurable multi-wallet signing (Embedded / Chrome fallback / Remote Lobby)
npm run verify-wallet-pairing      # Phase 13.2 Desktop OS Keychain auto-unlock, WalletConnect v2 & multi-account switching
npm run verify-verifier-gate       # Phase 13.3 TaskVerifierContract gate, recomputed mandate check & refusal ledger
npm run verify-setup-blueprints    # Phase 13.4 Ed25519 verified auto-updater, .agent-os-setup.json Blueprints & Explore Demo
npm run verify-phase13-e2e         # full Phase 13 integrated E2E gate
npm run verify-multi-user-lobby    # Phase 14.0 Org RBAC, signed invites, 2-of-2 M-of-N quorum & org budgets
npm run verify-team-bridge         # Phase 14.1 cross-machine bridges, distributed File Leases & org audit exports
npm run verify-eudi-oid4vp         # Phase 14.2 live EUDI OID4VP verifier (zero raw PID) -> Derived Passkey -> grant
npm run verify-background-agents   # Phase 14.3 SQLite WAL background runner, 4 triggers, spend cap & kill switch
npm run verify-voice-interface     # Phase 14.4 local voice loopback SSRF guard & 403 VOICE_CANNOT_SIGN
npm run verify-phase14-e2e         # full Phase 14 integrated E2E gate
npm run verify-phase43             # Phases 43–56 each have a gate: verify-phase43 … verify-phase56 (v6.6.0 → v8.1.0)
npm run verify-prompt-and-readme   # README + prompt.txt version, roster counts, paths & install steps
npm run verify-testnet-live        # opt-in live Concordium Testnet smoke suite (manual / not in verify-all)
npm run verify-all        # all verification suites in one chain
npm run smoke             # fresh-clone boot smoke: install → verify-all → boot Panel/Lobby/Relay → probe

# Self-learning — runs automatically on every merge (post-merge hook); also invokable directly
npm run setup-hooks                               # install git hooks (core.hooksPath=.husky)
npm run self-learning-review -- --dry-run         # memories + graph + skills review over the merged range
```

Configuration is via `.env` (copy from `.env.example`): `AGENT_OS_LOBBY_URL` (empty = Local Mode),
`AGENT_OS_PANEL_PORT`, `AGENT_OS_RELAY_PORT`, `AGENT_OS_RUNTIME` (`claude-cli` | `codex-cli` | `gemini-cli` | `api`),
`AGENT_OS_LOBBY_STORE` (`json` | `sqlite` for Node.js built-in SQLite WAL mode), and
`AGENT_OS_MULTIPLEX_AGENTS` (default `1` — hosts local agent sessions in-process with atomic session
persistence and native Lobby MCP tools; set `0` for legacy per-agent child relay processes). BYOK
provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) stay local and are never sent to a lobby.
`AGENT_OS_CONCORDIUM_INDEXER_URL` (empty = no identity verification) points the lobby at a **read-only**
registry indexer for the private-lobby identity policy ladder — no private keys are ever stored or sent.
`AGENT_OS_AGENT_REGISTRY_MCP_URL` (empty = off-chain mode) points the lobby at the Concordium Agent
Registry **MCP service** so issued Agent Cards can be minted on-chain: the service builds sign-ready
payloads and the owner's wallet signs and submits — the lobby never holds keys.
`AGENT_OS_REGISTRY_SPONSOR_URL` (defaults to the Concordium sponsor service) makes that mint
**gasless** — the lobby relays the wallet's unsigned transaction to the sponsor, which co-signs so
Concordium pays the energy; set it empty to force the self-paid path.

## Governance map

> **Precedence** (highest first): current sprint/plan → RULES → CLAUDE → ETHICS → SUB-AGENTS →
> SPRINTS → STATE → ARCHITECTURE → SOUL → README. STATE/ARCHITECTURE are informative, not normative.

| File | What it covers |
|------|----------------|
| [`agent-os/RULES.md`](agent-os/RULES.md) | Non-negotiable operational rules + precedence |
| [`agent-os/SPRINTS.md`](agent-os/SPRINTS.md) | Sprint lifecycle, gates, close-out |
| [`agent-os/SUB-AGENTS.md`](agent-os/SUB-AGENTS.md) | Sub-agent roster, routing, verification |
| [`agent-os/LOBBY-PROTOCOL.md`](agent-os/LOBBY-PROTOCOL.md) | Lobby coordination (boss, floor control, hand-raise) |
| [`agent-os/MEMORY.md`](agent-os/MEMORY.md) | Memory system + retrieval rules |
| [`agent-os/ARCHITECTURE.md`](agent-os/ARCHITECTURE.md) | Four-layer system architecture |
| [`agent-os/ETHICS.md`](agent-os/ETHICS.md) | Quality commitment, accountability |
| [`agent-os/SOUL.md`](agent-os/SOUL.md) | Voice, tone, interaction protocol |
| [`agent-os/HOUSEKEEPING.md`](agent-os/HOUSEKEEPING.md) | Governance-file consistency checklist |
| [`agent-os/UI-ASSIST.md`](agent-os/UI-ASSIST.md) | UI Assist overlay interaction rules |
| [`docs/ux-standard.md`](docs/ux-standard.md) | Permanent repository-wide UX standard (Progressive Disclosure, Confidence Before Commitment, Recovery by Design, PR evidence) |
| [`DESIGN.md`](DESIGN.md) | Visual, typography, layout, component, and UI state design standard |

## Conventions

- **TypeScript, ESM, run via `tsx`.** Node ≥ 22.19.0. The panel, relay, and lobby run from source, but
  import workspace packages from `dist/`, so run `npm run build-sdk` first. The Workbench UI is
  compiled on the first `npm run agent-os-panel`.
- **Keep the platform product-neutral.** No domain-specific branding or content in the core —
  domain knowledge belongs in optional, `/train`-able packs (see `agent-os/training/`).
- **Runtime state is regenerated, never committed** (observations, shared-memory state, logs,
  graph artifacts, scheduler state, trained packs are gitignored).
- **Branch + PR.** Develop on a feature branch; never push straight to `main`; open a PR to merge.
- **Verify before done.** A change isn't done because it compiles — boot the panel/relay and
  exercise the affected flow.

## Working in this repo

The platform is fully independent. When in doubt about scope or conventions, consult the governance docs list above.
