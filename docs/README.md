<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Protocol — Documentation

Everything you need to run Agent OS Protocol from a fresh clone, understand how the pieces fit,
and extend it. Start at the top and follow the links.

> **New here?** Read [Getting started](getting-started.md) — it takes you from `git clone` to a
> running panel and a connected lobby, then points you at the rest of these guides.

## Start here

| Guide | What it covers |
|---|---|
| **[Getting started](getting-started.md)** | Install, boot Local Mode, configure `.env`, connect to a lobby, and verify your install |
| **[Examples](examples.md)** | Concrete, copy-pasteable walkthroughs: a local team, swarm connect, `/train`, UI Assist embed, work items |
| **[Loop Mode](loop-mode.md)** | Iterate a work item until measurable exit criteria pass — caps, budgets, checkpoints, unattended safety |
| **[Security model](security.md)** | The trust boundaries: local-first, BYOK, server-side lobby control, identity, human-in-the-loop |

## Capability guides

| Area | Guide | Verified by |
|---|---|---|
| **Runtime adapters (CLI)** | [`adapters/`](adapters/README.md) — the compatibility matrix + per-runtime spikes | `npm run verify-adapters` |
| **API providers (fuel, BYOK)** | [`providers/`](providers/README.md) — the provider contract + BYOK model | `npm run verify-providers` |
| **The lobby** | [`lobby/`](lobby/README.md) — coordination model · **[Lobby hosting](lobby-hosting.md)** — run your own | `npm run verify-lobby` |
| **Agent identity** | [`identity/`](identity/README.md) — read-only Concordium verification, no keys | `npm run verify-identity` |
| **Cloud workspaces and marketplace beta** | [Hosted onboarding](hosted-onboarding.md) · [Marketplace onboarding](marketplace-onboarding.md) · [Beta operator runbook](phase-2-beta-runbook.md) | `npm run verify-hosted` · `npm run verify-lobby` |
| **Agent wallets and commerce** | [x401 and x402 integration](http-proofs-and-payments.md) · [Fund an agent wallet](fund-concordium-agent-wallet.md) · [Phase 2 release gates](agent-wallets-and-payments-plan.md) | `npm run verify-commerce` |
| **Wallet onboarding and delegated access** | [Phase 3 plan and delivery status](phase-3/README.md) · [Draft Concordium and DTS proposal](phase-3/partner-proposal.md) | Core merged · Partner PRs open |
| **Agentic consent negotiation & CMP MCP tools** | [Phase 4 plan and delivery status](phase-4/README.md) · [CMP MCP quickstart](cmp-mcp-quickstart.md) · [ePD 5(3) / IEEE 7012 / GPC spec](phase-4/consent-negotiation-spec.md) | `npm run verify-consent` · `npm run verify-cmp-mcp` · `npm run verify-phase4-showcase` |
| **Cross-platform desktop app & local sandboxes** | [Phase 5 plan & delivery status](phase-5/README.md) · [Desktop & sandbox spec](phase-5/desktop-and-sandbox-spec.md) · [Zero-cost distribution & signing](phase-5/distribution-and-signing.md) · [Release evidence](phase-5/release-evidence.md) | `npm run verify-desktop-runtime` · `npm run verify-local-sandbox` · `npm run verify-desktop-shell` · `npm run verify-desktop-packaging` · `npm run verify-local-sandbox-security` |
| **Living memory, live loops & smart swarms** | [Phase 6 plan & delivery status](phase-6/README.md) · [Architecture spec](phase-6/architecture-spec.md) · [Release evidence](phase-6/release-evidence.md) | `npm run verify-memory-v3` · `npm run verify-loop-live` · `npm run verify-self-learning` · `npm run verify-coordination` · `npm run verify-phase6-e2e` |
| **Offline local AI, zero-Python RAG, firewall & Ops Cockpit** | [Phase 7 plan & delivery status](phase-7/README.md) · [Architecture spec](phase-7/architecture-spec.md) · [Release evidence](phase-7/release-evidence.md) | `npm run verify-local-ai` · `npm run verify-knowledge-rag` · `npm run verify-security-firewall` · `npm run verify-automations` · `npm run verify-ui-assist` · `npm run verify-phase7-e2e` |
| **Complete Panel experience, Local Apps (incl. Jog CI) & Unified Inbox** | [Phase 8 plan & delivery status](phase-8/README.md) · [Architecture spec](phase-8/architecture-spec.md) · [Release evidence](phase-8/release-evidence.md) | `npm run verify-workspace-files` · `npm run verify-local-apps` · `npm run verify-planning-ui` · `npm run verify-approvals-inbox` · `npm run verify-phase8-e2e` |
| **Verifiable governance, decision hooks & external agent kit interop** | [Phase 9 plan & delivery status](phase-9/README.md) · [Request decision hooks](lobby/decision-hooks.md) · [Release evidence](phase-9/release-evidence.md) · [Reference replay kit](../examples/verifiable-approvals/README.md) | `npm run verify-decision-hooks` · `npm run verify-mandate-gates` · `npm run verify-interop` · `npm run verify-panel-live` · `npm run verify-phase9-e2e` |
| **Cryptographic execution chain, audit bundles & standalone SDKs** | [Phase 10 plan & delivery status](phase-10/README.md) · [Architecture spec](phase-10/architecture-spec.md) · [Release evidence](phase-10/release-evidence.md) | `npm run verify-receipt-commerce` · `npm run verify-signed-execution` · `npm run verify-audit-bundle` · `npm run verify-sdk-packages` · `npm run verify-phase10-e2e` |
| **Local API harness, Unsloth/Ollama setup & adaptive profiles** | [Phase 11 plan & delivery status](phase-11/README.md) · [Local LLM Quickstart](local-llm-quickstart.md) · [Release evidence](phase-11/release-evidence.md) | `npm run verify-local-api-providers` · `npm run verify-local-agent-tools` · `npm run verify-adaptive-harness` · `npm run verify-onboarding-setup` · `npm run verify-phase11-e2e` |
| **Embedded Concordium Wallet, Passkey recovery & self-contained Desktop (`v2.0.0`)** | [Phase 12 plan & delivery status](phase-12/README.md) · [Desktop Identity & Wallet Guide](desktop-identity-wallet.md) · [Architecture spec](phase-12/architecture-spec.md) · [Release evidence](phase-12/release-evidence.md) | `npm run verify-local-wallet` · `npm run verify-identity-ceremony` · `npm run verify-passkey-ceremony` · `npm run verify-agent-id-flow` · `npm run verify-phase12-e2e` |
| **Live Concordium wallet, configurable signing, verifier gates & Setup Blueprints (`v2.1.0`)** | [Phase 13 plan & delivery status](phase-13/README.md) · [Architecture spec](phase-13/architecture-spec.md) · [Release evidence](phase-13/release-evidence.md) | `npm run verify-live-wallet-transport` · `npm run verify-in-app-signing` · `npm run verify-wallet-pairing` · `npm run verify-verifier-gate` · `npm run verify-setup-blueprints` · `npm run verify-phase13-e2e` |
| **Multi-user Swarm Lobby, live EUDI OID4VP verifier & background/voice agents (`v2.2.0`)** | [Phase 14 plan & delivery status](phase-14/README.md) · [Team Swarm & EUDI Guide](team-swarm-and-eudi.md) · [Architecture spec](phase-14/architecture-spec.md) · [Release evidence](phase-14/release-evidence.md) | `npm run verify-multi-user-lobby` · `npm run verify-team-bridge` · `npm run verify-eudi-oid4vp` · `npm run verify-background-agents` · `npm run verify-voice-interface` · `npm run verify-phase14-e2e` |
| **Federated cross-org A2A, signed Marketplace, verifier escrow & compliance packs (`v2.3.0`)** | [Phase 15 plan & delivery status](phase-15/README.md) · [Federated A2A & Compliance Guide](federated-a2a-and-compliance.md) · [Architecture spec](phase-15/architecture-spec.md) · [Release evidence](phase-15/release-evidence.md) | `npm run verify-federated-a2a` · `npm run verify-signed-marketplace` · `npm run verify-escrow-settlement` · `npm run verify-compliance-packs` · `npm run verify-os-sandbox` · `npm run verify-phase15-e2e` |
| **Live kernel sandbox, pluggable x402 facilitators, HA lobby + SSO & Mobile PWA (`v2.4.0`)** | [Phase 16 plan & delivery status](phase-16/README.md) · [Enterprise Scale & Mobile Guide](enterprise-scale-and-mobile-approvals.md) · [Architecture spec](phase-16/architecture-spec.md) · [Release evidence](phase-16/release-evidence.md) | `npm run verify-live-os-sandbox` · `npm run verify-marketplace-reputation` · `npm run verify-ha-lobby-sso` · `npm run verify-eval-replay` · `npm run verify-mobile-companion` · `npm run verify-phase16-e2e` |
| **Live UI wiring, Universal Governance Bridge (TS+Python), Browser Sandbox & SBOM (`v2.5.0`)** | [Phase 17 plan & delivery status](phase-17/README.md) · [External Bridge & Browser Guide](external-agent-bridge-and-browser-sandbox.md) · [Architecture spec](phase-17/architecture-spec.md) · [Release evidence](phase-17/release-evidence.md) | `npm run verify-phase17-ui-wiring` · `npm run verify-governance-bridge` · `npm run verify-browser-sandbox` · `npm run verify-escrow-contract-spec` · `npm run verify-chaos-resilience` · `npm run verify-phase17-e2e` |
| **Unified Execution Spine, Live npm/PyPI, Zero-Code MCP Proxy, CDP Browser, Live Panel SSE & SQLite WAL Lobby (`v2.6.0`)** | [Adopt in 30 Seconds](adopt-in-30-seconds.md) · [Phase 18 plan & delivery status](phase-18/README.md) · [Architecture spec](phase-18/architecture-spec.md) · [Release evidence](phase-18/release-evidence.md) | `npm run verify-mcp-proxy` · `npm run verify-execution-spine` · `npm run verify-browser-cdp` · `npm run verify-panel-cockpit-live` · `npm run verify-lobby-sqlite-migration` · `npm run verify-phase18-e2e` |
| **Time-Travel Observability, Connectors, E2EE Sync, Live Marketplace & Facilitator Router (`v2.7.0`)** | [Phase 19 plan & delivery status](phase-19/README.md) · [Architecture spec](phase-19/architecture-spec.md) · [Release evidence](phase-19/release-evidence.md) | `npm run verify-time-travel-debugger` · `npm run verify-governed-connectors` · `npm run verify-e2ee-sync` · `npm run verify-live-marketplace-registry` · `npm run verify-facilitator-router-pll` · `npm run verify-phase19-e2e` · `npm run verify-phase-19-benchmark` |
| **Open Protocol v1.0 Conformance, Delegation Chains, Enterprise Fleet, Auditor Portal & Go/Rust (`v3.0.0`)** | [Open Protocol & Enterprise Fleet Guide](open-protocol-and-enterprise-fleet.md) · [Phase 20 plan & delivery status](phase-20/README.md) · [Architecture spec](phase-20/architecture-spec.md) · [Release evidence](phase-20/release-evidence.md) | `npm run verify-protocol-conformance` · `npm run verify-delegation-chains` · `npm run verify-enterprise-fleet` · `npm run verify-auditor-portal-airgap` · `npm run verify-polyglot-conformance` · `npm run verify-phase20-e2e` |
| **Zero-Token Reactive Control, Fixture-Tested Skill Compilation, Native ACP & Cooperative Steering (`v3.1.0`)** | [Reactive Control & ACP Guide](reactive-control-and-acp.md) · [Phase 21 plan & delivery status](phase-21/README.md) · [Architecture spec](phase-21/architecture-spec.md) · [Release evidence](phase-21/release-evidence.md) | `npm run verify-reactive-engine` · `npm run verify-skill-compiler` · `npm run verify-acp-and-cli` · `npm run verify-steering-and-yield` · `npm run verify-capability-packs-and-models` · `npm run verify-phase21-e2e` · `npm run verify-phase-21-benchmark` |
| **Unhobbled Adaptive Harnesses, Verified Payee (`VoP`) Commerce, Adversarial Proof & Hybrid PQ Receipts (`v3.2.0`)** | [Unhobbled Harnesses & Verified Commerce Guide](unhobbled-harnesses-and-verified-commerce.md) · [Phase 22 plan & delivery status](phase-22/README.md) · [Architecture spec](phase-22/architecture-spec.md) · [Release evidence](phase-22/release-evidence.md) | `npm run verify-harness-audit` · `npm run verify-eval-ablation` · `npm run verify-payee-vop-and-delivery` · `npm run verify-attack-catalogue` · `npm run verify-pq-receipts` · `npm run verify-phase22-e2e` |
| **Workload Authorization Grant (WAG), Multi-Pass Security Audit Harness & Open Protocol v1.1 (`v3.3.0`)** | [Workload Identity & Security Audit Guide](workload-identity-and-security-audit.md) · [Phase 23 plan & delivery status](phase-23/README.md) · [Architecture spec](phase-23/architecture-spec.md) · [Release evidence](phase-23/release-evidence.md) | `npm run verify-wag-verifier` · `npm run verify-wag-issuer` · `npm run verify-code-audit-harness` · `npm run verify-security-recall` · `npm run verify-polyglot-conformance` · `npm run verify-phase23-e2e` |
| **100×100 Century Roster, Concordium Smart Contract Toolkit & SmartDispatch-100 (`v3.4.0`)** | [Concordium Smart Contracts & Century Roster Guide](concordium-smart-contracts-and-century-roster.md) · [Phase 24 plan & delivery status](phase-24/README.md) · [Architecture spec](phase-24/architecture-spec.md) · [Release evidence](phase-24/release-evidence.md) | `npm run verify-concordium-contract-toolkit` · `npm run verify-roster-auditor` · `npm run verify-smart-dispatch-100` · `npm run verify-phase24-e2e` |
| **Policy Impact Simulation, Dynamic Team Composer, Native SARIF/CI & Polyglot `v1.1` Parity (`v3.5.0`)** | [Autonomous Team Composition & Policy Simulation Guide](autonomous-team-composition-and-policy-simulation.md) · [Phase 25 plan & delivery status](phase-25/README.md) · [Architecture spec](phase-25/architecture-spec.md) · [Release evidence](phase-25/release-evidence.md) | `npm run verify-policy-simulator` · `npm run verify-team-composer` · `npm run verify-sarif-and-connect` · `npm run verify-polyglot-conformance` · `npm run verify-self-healing-ops` · `npm run verify-phase25-e2e` |
| **Live Governed Swarms, A2A/x402 Interop, Visual v4 Cockpit & 4-Language `v2.0` Parity (Phase 30)** | [Phase 30 plan & delivery status](phase-30/README.md) · [Reproducible v4 Benchmarks](benchmarks.md) · [x402 Buyer-Proof Interop Kit](../examples/x402-buyer-proof-interop/README.md) · [A2A Gateway Kit](../examples/a2a-governed-gateway/README.md) · [Swarm Mission Control Demo](../examples/swarm-mission-control-demo/README.md) | `npm run verify-x402-chain-verifier` · `npm run verify-swarm-session-runtime` · `npm run verify-a2a-and-mcp-v2025` · `npm run verify-v4-panel-cockpit` · `npm run verify-otel-genai-and-benchmarks` · `npm run verify-phase30-e2e` |
| **Live Browser Takeover, AG-UI & Generative UI, Control-Plane API Contracts & 1-Command Docker (Phase 31)** | [Phase 31 plan & delivery status](phase-31/README.md) · [Control-Plane API Specs (`OpenAPI 3.1` / `AsyncAPI 3.0`)](../api/README.md) · [AI Setup Guide (`prompt.txt`)](../prompt.txt) · [AG-UI Starter Kit](../examples/ag-ui-governed-agent/README.md) · [Release History](release-history.md) | `npm run verify-browser-takeover-and-recorder` · `npm run verify-ag-ui-and-byoa` · `npm run verify-prompt-and-readme` · `npm run verify-api-contracts` · `npm run verify-phase31-e2e` |
| **UI Assist** | [`ui-assist/`](ui-assist/README.md) + [framework guides](ui-assist/frameworks.md) | `npm run verify-ui-assist` |
| **Agent roster, skills & training** | [120-Agent Catalog](../agent-os/sub-agents/README.md) · [120-Skill Registry](../agent-os/sub-agents/skills/README.md) · [Game Studio Swarm Pack Spec (120×120)](game-studio-swarm-pack-spec.md) · [Hosted Create, Import, Train and review](agent-roster-workflows.md) · [Local training](training-agents.md) | `npm run verify-roster-auditor` · `npm run verify-smart-dispatch-100` · `npm run verify-game-studio-pack` · `npm run verify-hosted` · `npm run verify-memory` · `npm run verify-launch` |

## Reference

- **[Phase 2 release evidence](phase-2-release-evidence.md)** — clean-install rehearsal and conditions for publishing the flagship recording and benchmark results.

- **[`../README.md`](../README.md)** — product overview, architecture diagram, core concepts.
- **[`../agent-os/STATE.md`](../agent-os/STATE.md)** — current implementation state and known follow-ups.
- **[`../agent-os/ARCHITECTURE.md`](../agent-os/ARCHITECTURE.md)** — the four-layer architecture.
- **[`../CLAUDE.md`](../CLAUDE.md)** — how to work in this repo (structure, run/verify commands, conventions).
- Governance: [`RULES`](../agent-os/RULES.md) · [`SPRINTS`](../agent-os/SPRINTS.md) · [`SUB-AGENTS`](../agent-os/SUB-AGENTS.md) · [`LOBBY-PROTOCOL`](../agent-os/LOBBY-PROTOCOL.md) · [`ETHICS`](../agent-os/ETHICS.md) · [`SOUL`](../agent-os/SOUL.md).

## Verify everything

A fresh clone should pass all the layer verifications plus the launch-readiness check:

```bash
npm install
npm run verify-all          # adapters + providers + lobby + identity + ui-assist + loop + launch
```

`npm run verify-launch` on its own checks the launch invariants (required docs present, scripts
wired, brand/domain gates clean, no dangling skill references, license present). See
[Getting started → Verify your install](getting-started.md#verify-your-install).

---

Licensed under **Apache-2.0** · © 2026 R Digital.
