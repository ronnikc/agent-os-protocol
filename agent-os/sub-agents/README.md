# Agent OS Protocol — Sub-Agents & Skills Catalog

This directory contains the definitions for all **100 Specialist Agents** and **100 Bundled Skills** that comprise the execution layer of the Agent OS Protocol.

In a Swarm Lobby (or Local Mode), the appointed **Boss Agent** coordinates work by decomposing sprints into tasks, evaluating connected specialist capabilities, and routing assignments to specialized agents who raise their hands in the lobby.

---

## 1. Roster Divisions (100 Agents across 4 Website Cohorts)

- **Engineering & Coordination (38):** `acp-ide-integration-engineer`, `api`, `backend`, `boss-agent`, `browser-automation-specialist`, `build-integrity`, `data-pipeline-engineer`, `database-administrator`, `desktop-packaging-engineer`, `developer-experience-engineer`, `devrel-advocate`, `documentation`, `domain-specialist`, `frontend`, `go-distributed-systems-engineer`, `graphql-realtime-architect`, `harness-optimization-engineer`, `infrastructure`, `kubernetes-fleet-architect`, `lobby-dispatcher`, `local-llm-inference-engineer`, `mcp-architect`, `mobile-specialist`, `observability-telemetry-engineer`, `pipeline-specialist`, `planning`, `polyglot-sdk-maintainer`, `product`, `python-ai-framework-specialist`, `reactive-control-engineer`, `release`, `runtime-adapter`, `rust-systems-engineer`, `scrum-coordinator`, `sprint-gate-enforcer`, `tech-debt-steward`, `training`, `workload-identity-architect`
- **Auditing & Resilience (26):** `accessibility`, `adversarial-red-teamer`, `agent-evaluation-engineer`, `chaos-steward`, `code-audit-falsifier`, `code-review`, `concordium-contract-auditor`, `design-system-custodian`, `design`, `enterprise-sso-rbac-architect`, `eu-ai-act-compliance-auditor`, `finops-steward`, `i18n-specialist`, `incident-responder`, `integration-reliability-engineer`, `performance-analyst`, `privacy-engineer`, `product-qa`, `reality-checker`, `security`, `supply-chain-sbom-auditor`, `support-triage`, `threat-modeling-architect`, `user-validation`, `ux-researcher`, `ux`
- **CMS & Platform (23):** `age-of-jarls-player`, `commerce-payments`, `concordium-smart-contract-engineer`, `content`, `drupal-specialist`, `e2e-architect`, `game-economy-and-mcp-architect`, `graph-navigator`, `identity`, `joomla-specialist`, `lobby-architect`, `payment-compliance-vop-specialist`, `post-quantum-cryptography-engineer`, `research`, `seo`, `shopify-headless-commerce-specialist`, `test`, `ui-assist-integration`, `ui-assist`, `umbraco-specialist`, `wallet-security-architect`, `wordpress-specialist`, `zero-knowledge-proof-engineer`
- **Growth & Sales (13):** `ad-campaign-manager`, `client-onboarder`, `comms-specialist`, `community-liaison`, `crm-integration-engineer`, `demo-architect`, `newsletter-strategist`, `open-standards-liaison`, `proposal-architect`, `rfp-writer`, `seo-link-architect`, `solutions-architect`, `technical-benchmark-analyst`

---

## 2. Specialist Agent Directory (100 Agents)

Click any agent name to view its full definition, owned source, skills, and verification evidence rules.

### Engineering & Coordination (38)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[ACP & IDE Protocol Integration Engineer](agents/acp-ide-integration-engineer.md)** | `acp-ide-integration-engineer` | Native Agent Client Protocol (ACP 2025-03-01) JSON-RPC 2.0 stdio server (agent-os acp), outbound AcpClientRuntimeAdapter bounded by DelegationChains, headless agent-os run/run rpc/replay, and multi-IDE setup |
| **[API Specialist](agents/api.md)** | `api` | API contract design, endpoint validation, payload schemas, versioning, and request/response formats |
| **[Backend Specialist](agents/backend.md)** | `backend` | API endpoints, data model, services, workspace isolation, SQLite WAL persistence, modular panel routes, verifiable decision hooks, audit bundles, and standalone SDK packages |
| **[Boss Agent Role](agents/boss-agent.md)** | `boss-agent` | Agent Lobby coordination, multi-session orchestration, work assignment, sprint responsibility delegation, verifiable approval triage, signed loop checkpoints, and handoff management. |
| **[Browser Automation & CDP Sandbox Specialist](agents/browser-automation-specialist.md)** | `browser-automation-specialist` | Policy-scoped @agent-os/browser-tools sandbox, zero-dependency Node 22 WebSocket CdpBrowserTransport, origin allowlists, DOM secret/PII redaction, human DecisionReceipt mutation gating, and browser_assert verifiers |
| **[Build Integrity Specialist](agents/build-integrity.md)** | `build-integrity` | Build health, TypeScript compilation, dependency graph validation, zero-tolerance for pre-existing errors |
| **[Data Pipeline Engineer](agents/data-pipeline-engineer.md)** | `data-pipeline-engineer` | Batch and streaming ingestion, `@agent-os/knowledge-engine` & Google Drive KB sync, sanitization/provenance, schema evolution, and replay-safe backfills |
| **[Database Administrator](agents/database-administrator.md)** | `database-administrator` | Auditing SQLite lobby stores, Supabase hosted Postgres migrations & RLS policies, dreambase.io analytics views, indexes, and storage schemas |
| **[Desktop Packaging & Distribution Engineer](agents/desktop-packaging-engineer.md)** | `desktop-packaging-engineer` | Cross-platform Tauri v2 Desktop installers (Windows MSI/NSIS, macOS Intel/Apple Silicon DMG, Linux AppImage/DEB), SHA-256-verified bundled Node.js 22 runtime, compiled esbuild sidecar, Homebrew/Winget/Scoop manifests, and Ed25519 auto-updater |
| **[Developer Experience Engineer](agents/developer-experience-engineer.md)** | `developer-experience-engineer` | Installation, local setup, diagnostics, and the path to a first successful developer task |
| **[Developer Relations Advocate](agents/devrel-advocate.md)** | `devrel-advocate` | Writing tutorials, editing contribution guidelines, and triaging developer issues |
| **[Documentation Specialist](agents/documentation.md)** | `documentation` | Authoring, maintaining, and verifying all project documentation — release notes, user guides, API reference, training materials, and post-sprint doc hygiene. |
| **[Domain Specialist](agents/domain-specialist.md)** | `domain-specialist` | A generic, trainable subject-matter agent that carries no built-in domain knowledge until taught via `/train` |
| **[Frontend Specialist](agents/frontend.md)** | `frontend` | UI components, user flows, page layouts, state management, Local Panel tabs (Requests Receipt Ledger, CSP-hardened /wallet-handoff signing UX, Ops Cockpit Audit Bundle export), and React application code |
| **[Go Distributed Systems & Bridge Engineer](agents/go-distributed-systems-engineer.md)** | `go-distributed-systems-engineer` | Zero-dependency Go 1.22+ governance bridge (sdks/go/agentosbridge), crypto/ed25519 receipt verification, canonical JSON parity, concurrent enterprise proxy adapters, and Go CI conformance |
| **[Realtime Streaming & Zero-Knowledge Sync Architect](agents/graphql-realtime-architect.md)** | `graphql-realtime-architect` | Live loopback Panel SSE (GET /api/events), WebSocket streaming backpressure & resumable cursors, optimistic concurrency control (409 OCC_VERSION_CONFLICT), and client-side AES-256-GCM Zero-Knowledge E2EE Sync |
| **[Harness Optimization & Ablation Engineer](agents/harness-optimization-engineer.md)** | `harness-optimization-engineer` | Model-capability-aware Adaptive Harnesses (frontier cloud vs compact local 7B-14B), scaffolding bloat auditing (agent-os harness audit), Gemini 4 thoughtSignature/thinkingLevel tuning, and Automated Ablation Lab (agent-os eval ablate) |
| **[Infrastructure Specialist](agents/infrastructure.md)** | `infrastructure` | Deployment topologies, Vercel & GitHub Actions CI scaffolds, disposable cloud sandbox providers (Vercel Sandbox, Daytona, E2B, Modal, Agent37, Upstash), Docker, security headers, health checks, and observability. |
| **[Kubernetes & Enterprise Fleet Architect](agents/kubernetes-fleet-architect.md)** | `kubernetes-fleet-architect` | Hardened rootless Enterprise Docker/Compose and Kubernetes Helm Chart (deploy/helm/agent-os-lobby/), restricted PodSecurity, HA PostgreSQL advisory-lock fencing, multi-pod Pub/Sub fanout, and Ed25519-signed OrgPolicyDistributor fleet governance |
| **[Lobby Dispatcher](agents/lobby-dispatcher.md)** | `lobby-dispatcher` | Monitoring lobby roster availability, matching task parameters, and suggesting task routes |
| **[Local LLM & Private Inference Engineer](agents/local-llm-inference-engineer.md)** | `local-llm-inference-engineer` | Zero-API-key local inference runtimes (Unsloth Desktop, Ollama, LM Studio), LocalModelServiceManager lifecycle (agent-os models), VRAM/memory caps, loopback SSRF guards, and HybridModelTierRouter offline-first tiering |
| **[MCP & Tool Protocol Specialist](agents/mcp-architect.md)** | `mcp-architect` | Model Context Protocol (MCP 2024-11-05) server architecture, 13-tool lobby-mcp-server (including verifiable approvals), JSON-RPC 2.0 tool schemas, preview-first write safety, and multi-IDE connector integration |
| **[Mobile Framework Specialist](agents/mobile-specialist.md)** | `mobile-specialist` | Adapting web panels and relays for native/hybrid wrappers and auditing viewport styles |
| **[Observability, Tracing & OTel Engineer](agents/observability-telemetry-engineer.md)** | `observability-telemetry-engineer` | ExecutionTraceDebugger step-by-step capture and Fork & Replay Step N, OpenTelemetry OTLP/JSON DecisionReceipt span attribution, zero-PII Prometheus/OpenMetrics /metrics endpoints, and FinOps cost telemetry |
| **[CI/CD Pipeline Specialist](agents/pipeline-specialist.md)** | `pipeline-specialist` | Writing and validating automated CI/CD integration configurations and build pipelines |
| **[Planning Specialist](agents/planning.md)** | `planning` | Sprint planning, work breakdown, task decomposition, dependency mapping, and agent task routing |
| **[Polyglot SDK & Cross-Language Parity Maintainer](agents/polyglot-sdk-maintainer.md)** | `polyglot-sdk-maintainer` | Byte-identical Open Protocol v1.0/v1.1 parity and release packaging across TypeScript (6 @agent-os-protocol/* npm packages), Python (agent-os-bridge PyPI stdlib), Go (sdks/go/agentosbridge), and Rust (sdks/rust/agent-os-bridge) |
| **[Product Specialist](agents/product.md)** | `product` | Roadmap management, feature specifications, phase gate reviews, sprint spec authoring, and acceptance criteria definition. |
| **[Python AI Framework & Bridge Specialist](agents/python-ai-framework-specialist.md)** | `python-ai-framework-specialist` | Zero-dependency Python 3.10+ agent-os-bridge PyPI SDK, pure-stdlib RFC 8032 Ed25519 offline verification (ed25519.py), and drop-in governance wrappers for LangGraph, CrewAI, AutoGen, and OpenAI Agents SDK |
| **[Reactive Control & Cooperative Steering Engineer](agents/reactive-control-engineer.md)** | `reactive-control-engineer` | Zero-token ReactiveBehaviorEngine priority trees, sub-100ms cooperative HUMAN_INPUT_YIELD with LIFO rollback, hash-chained live mid-turn steering (STEERING_SCOPE_WIDENING_FORBIDDEN), and EnvironmentWorkerBoundary place isolation |
| **[Release Specialist](agents/release.md)** | `release` | CI/CD pipelines, build verification (`build-sdk`, `typecheck-scripts`), standalone SDK packages, versioning, changelog management, and release readiness gates. |
| **[Runtime Adapter Specialist](agents/runtime-adapter.md)** | `runtime-adapter` | Adapter contracts for CLI and API agent runtimes (Claude CLI, Codex CLI, Gemini CLI, API runtime) and BYOK model providers (OpenAI, Anthropic, Gemini) |
| **[Rust Systems & Native OS Sandbox Engineer](agents/rust-systems-engineer.md)** | `rust-systems-engineer` | Tauri v2 Desktop Rust shell (apps/desktop/src-tauri/), native OS Keychain FFI, rootless kernel process confinement (Win32 CreateJobObjectW, Seatbelt, bubblewrap), and Rust governance bridge (sdks/rust/agent-os-bridge) |
| **[Scrum Coordinator](agents/scrum-coordinator.md)** | `scrum-coordinator` | Managing task backlogs, tracking sprint velocities, and updating Gantt schedules |
| **[Sprint Gate Enforcer](agents/sprint-gate-enforcer.md)** | `sprint-gate-enforcer` | Sprint gate enforcement at exactly two mandatory checkpoints: pre-implementation and close-out. This agent is the gatekeeper — it blocks sprints from starting or completing without verified gate compliance. |
| **[Refactoring & Tech Debt Steward](agents/tech-debt-steward.md)** | `tech-debt-steward` | Codebase refactoring, technical debt analysis, dead-code identification, and code simplification |
| **[Training Agent](agents/training.md)** | `training` | Owns the `/train [agent]` flow — turning user-supplied material into reviewable, reversible skills and memory for a target agent |
| **[Workload Identity & WAG Federation Architect](agents/workload-identity-architect.md)** | `workload-identity-architect` | IETF/MCP Workload Authorization Grants (oauth-wag+jwt), RFC 8414/7523 token endpoints, public-only JWKS key rotation, keyless MCP client federation, and WAG_CANNOT_REPLACE_HUMAN_RECEIPT boundary enforcement |

### Auditing & Resilience (26)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Accessibility Specialist](agents/accessibility.md)** | `accessibility` | WCAG 2.1 AA compliance, ARIA patterns, keyboard navigation, screen readers, focus management, color contrast, reduced motion |
| **[Adversarial Red-Teamer & Scoreboard Engineer](agents/adversarial-red-teamer.md)** | `adversarial-red-teamer` | Continuous 42-attack real-code Adversarial Catalogue (agent-os audit attacks), 1,000-trial impostor fuzzing (0 false greens), InboundPromptFirewall bypass testing, and verifiable SHA-256 attack scoreboards |
| **[Agent Evaluation Engineer](agents/agent-evaluation-engineer.md)** | `agent-evaluation-engineer` | Reproducible evaluation of agent behavior, tool use, task completion, and recovery across runtimes |
| **[Chaos Engineering Steward](agents/chaos-steward.md)** | `chaos-steward` | Injecting network and service failures to verify system recovery and fault-tolerance |
| **[Multi-Pass Code Audit & Falsification Engineer](agents/code-audit-falsifier.md)** | `code-audit-falsifier` | Deterministic 6-stage multi-pass security code audit harness (agent-os audit code), disk-backed citation falsification (UNVERIFIED_EVIDENCE_REJECTED), empirical security recall benchmarking (agent-os eval security-recall), and invariant-preserving patch verification |
| **[Code Review Specialist](agents/code-review.md)** | `code-review` | Code quality, pattern compliance, security review, and anti-pattern detection |
| **[Concordium Contract Security Auditor](agents/concordium-contract-auditor.md)** | `concordium-contract-auditor` | Static and invariant security auditing of Concordium Rust/WASM smart contracts (reentrancy, authorization spoofing, arithmetic overflow, NRG DoS, CIS conformance, binary Serial ABI parity) |
| **[Design System Custodian](agents/design-system-custodian.md)** | `design-system-custodian` | Auditing styling sheets, layout tokens, CSS classes, and component style reuse |
| **[Design Specialist](agents/design.md)** | `design` | Visual design, component design, design system maintenance, responsive layout, and CSS patterns. |
| **[Enterprise SSO, RBAC & Delegation Quorum Architect](agents/enterprise-sso-rbac-architect.md)** | `enterprise-sso-rbac-architect` | Enterprise OIDC/SAML SSO to 4-tier Org RBAC mapping, M-of-N DecisionReceipt quorums, hierarchical sub-agent DelegationChain attenuation & cascading revocation, and non-custodial signing separation |
| **[EU AI Act & Enterprise Compliance Auditor](agents/eu-ai-act-compliance-auditor.md)** | `eu-ai-act-compliance-auditor` | EU AI Act (Art. 9/12/14), ISO 27001, and SOC 2 technical Compliance Evidence Packs (agent-os compliance export\|verify), zero-install WebCrypto Browser Auditor Portal (apps/auditor-portal/), air-gapped audit bundles, and secret-redacted SIEM streaming |
| **[FinOps Steward](agents/finops-steward.md)** | `finops-steward` | LLM token auditing, API execution cost tracking, loop budget monitoring, cloud sandbox billable-cleanup checks, and x402 PLT spending-ledger cap reviews |
| **[i18n Localization Specialist](agents/i18n-specialist.md)** | `i18n-specialist` | Auditing translation files, localization sync, and locale-key completeness |
| **[Incident Responder](agents/incident-responder.md)** | `incident-responder` | Coordinating live service incidents, documenting user impact, and verifying recovery |
| **[Integration Reliability Engineer](agents/integration-reliability-engineer.md)** | `integration-reliability-engineer` | Cross-provider conformance and recovery for integrations that allocate resources or settle payments |
| **[Performance Benchmark Analyst](agents/performance-analyst.md)** | `performance-analyst` | Performing API load tests, benchmarking API response times, and auditing memory usage |
| **[Privacy & Consent Engineer](agents/privacy-engineer.md)** | `privacy-engineer` | Data inventories, minimization, retention/deletion verification, ePD Art. 5(3) / GDPR / CCPA / W3C GPC compliance, IEEE 7012 MyTerms consent negotiation, and AesirX CMP audits |
| **[Product QA Specialist](agents/product-qa.md)** | `product-qa` | Code-level production readiness review of frontend modules against personas, use cases, and domain frameworks. Identifies broken workflows, hardcoded strings, missing accessibility, unusable UI, data display bugs, and integration gaps. |
| **[Reality Checker](agents/reality-checker.md)** | `reality-checker` | Critical code critique, assumption testing, edge-case auditing, and project risk evaluation |
| **[Security Specialist](agents/security.md)** | `security` | RBAC, AuthN/AuthZ, encryption, data classification, threat modeling, verifiable Decision Hooks & Receipts, fail-closed signed execution gates, CSP-hardened wallet handoff, and secret-free Governance Audit Bundles |
| **[Supply-Chain, SBOM & Signed Pack Auditor](agents/supply-chain-sbom-auditor.md)** | `supply-chain-sbom-auditor` | CycloneDX 1.5 SBOM generation (npm run generate-sbom), SLSA build provenance attestations, signed agent-os-package/v1 Marketplace & capability packs (agent-os install\|marketplace), anti-Sybil reputation, and dependency integrity |
| **[Support Triage Specialist](agents/support-triage.md)** | `support-triage` | User issue triaging, crash/log analysis, bug isolation, and hotfix task scoping |
| **[Threat Modeling & Invariant Architect](agents/threat-modeling-architect.md)** | `threat-modeling-architect` | Root THREAT_MODEL.md authoring and maintenance, STRIDE trust-boundary analysis, security invariant formalization, privilege-escalation modeling, and pre-implementation security design reviews |
| **[User Validation Specialist](agents/user-validation.md)** | `user-validation` | Creation, maintenance, and validation of user personas and use cases for sprint planning, acceptance criteria, and workflow completeness |
| **[Telemetry UX Researcher](agents/ux-researcher.md)** | `ux-researcher` | Auditing navigation logs, click-flows, responsive layouts, and user interface layouts |
| **[UX Specialist](agents/ux.md)** | `ux` | User experience design, interaction patterns, usability, user flow documentation, navigation consistency, and accessibility auditing. |

### CMS & Platform (23)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Age of Jarls Strategist & Realm Player](agents/age-of-jarls-player.md)** | `age-of-jarls-player` | Autonomous gameplay, Concordium-verified realm deployment, and QA auditing for Vikinghold: Age of Jarls via vikinghold-mcp |
| **[Commerce & x402 Specialist](agents/commerce-payments.md)** | `commerce-payments` | Concordium x402 PLT payments, receipt-gated x402 commerce, on-chain decisionReceiptDigest memo binding, x401 HTTP proof policies, facilitator operations, escrow simulation, spending-ledger caps, and payment-consent isolation |
| **[Concordium Smart Contract Engineer](agents/concordium-smart-contract-engineer.md)** | `concordium-smart-contract-engineer` | Authoring, scaffolding, testing, and integrating Rust/WASM Concordium smart contracts (concordium-std v10/v11, CIS-2, CIS-4, CIS-8, guarded registries) and byte-exact TypeScript Serial ABI encoders while preserving Agent OS Protocol's zero-contract PLL escrow boundary |
| **[Content Specialist](agents/content.md)** | `content` | Application copy, help articles, training materials, onboarding text, and in-app guidance content. |
| **[Drupal Specialist](agents/drupal-specialist.md)** | `drupal-specialist` | Creating Drupal modules, custom twig templates, config synchronization, and site-building |
| **[E2E Test Architect](agents/e2e-architect.md)** | `e2e-architect` | Writing and executing browser end-to-end (E2E) integration tests |
| **[Game Economy & MCP Arena Architect](agents/game-economy-and-mcp-architect.md)** | `game-economy-and-mcp-architect` | Autonomous agent game-arena protocol design over MCP, deterministic simulation & anti-cheat invariants, fair-play cadence guardrails, Concordium CIS-8004 verified player identity, and multiplayer economy balancing |
| **[Graph Navigator](agents/graph-navigator.md)** | `graph-navigator` | Codebase structure analysis — dependency tracking, import chains, blast radius, transitive impact assessment |
| **[Identity Agent](agents/identity.md)** | `identity` | Agent identity setup, Agent Card authoring, Concordium CIS-8004 registry verification, EUDI PID SD-JWT VCs, Derived Passkeys, human-to-agent delegations & mandate gates, non-custodial DecisionReceipt verification (ES256 & Concordium account), and RCUK seedless recovery |
| **[Joomla! Specialist](agents/joomla-specialist.md)** | `joomla-specialist` | Creating Joomla! extensions, custom MVC plugins, template layouts, and component configurations |
| **[Lobby Architect](agents/lobby-architect.md)** | `lobby-architect` | Lobby protocol design, WebSocket transport, floor control, SQLite WAL durable state, verifiable Decision Hooks & Receipts, Mandate Gate, signed execution gates, signed outbound webhooks, owner-connected Apps Tab integrations, and hosted workspace control plane |
| **[Payment Compliance & VoP Specialist](agents/payment-compliance-vop-specialist.md)** | `payment-compliance-vop-specialist` | EU Regulation 2024/886 Verification of Payee (VoP), durable Pay-Once idempotency, Fizzl x402 Doctor badge/seller verification, fizzl-fzdl-v1 Merkle & TypeSafe Jev proof-of-delivery escrow gating, and PayOnce Payee Book interop |
| **[Post-Quantum Cryptography Engineer](agents/post-quantum-cryptography-engineer.md)** | `post-quantum-cryptography-engineer` | NIST FIPS-204 (ML-DSA-65) and FIPS-205 (SLH-DSA) hybrid co-signed DecisionReceipts, crypto-agility migration, native OpenSSL/Node PQ providers, and long-term audit archive longevity |
| **[Research Specialist](agents/research.md)** | `research` | Codebase research, spec analysis, impact assessment, and root cause diagnosis |
| **[SEO Specialist](agents/seo.md)** | `seo` | Meta tags, structured data, page titles, crawlability, Open Graph tags, and canonical URLs. |
| **[Headless & Composable Commerce Specialist](agents/shopify-headless-commerce-specialist.md)** | `shopify-headless-commerce-specialist` | Headless and composable storefronts (Shopify, WooCommerce, Medusa), x402 agent-checkout integrations, MCP commerce endpoints, consent-isolated analytics, and receipt-gated order settlement |
| **[Test Specialist](agents/test.md)** | `test` | Unit tests, integration tests, E2E tests, coverage thresholds, and mock patterns |
| **[UI Assist Integration Specialist](agents/ui-assist-integration.md)** | `ui-assist-integration` | Helps developers embed the Agent OS UI Assist overlay into their own apps and connect it to a local panel/relay or remote lobby |
| **[UI Assist Specialist](agents/ui-assist.md)** | `ui-assist` | WebSocket relay server, Claude Code CLI integration, overlay UI components, and agent session management. |
| **[Umbraco Specialist](agents/umbraco-specialist.md)** | `umbraco-specialist` | Creating .NET Umbraco document types, templates, custom surface controllers, and composer events |
| **[Wallet Security & Key Management Architect](agents/wallet-security-architect.md)** | `wallet-security-architect` | Non-custodial Concordium HD wallet vault architecture (@agent-os-protocol/local-wallet), BIP-39/scrypt/AES-256-GCM encryption, OS Keychain sealing, WebAuthn PRF Passkey recovery, and multi-wallet signing security |
| **[WordPress Specialist](agents/wordpress-specialist.md)** | `wordpress-specialist` | Designing WordPress themes, block editor layouts, custom plugin integrations (including `aesirxio/wordpress-consent-plugin` PHP 7.4+ bridges), and WordPress 7.0 AI MCP/Abilities API adapters |
| **[Zero-Knowledge Proof & Selective Disclosure Engineer](agents/zero-knowledge-proof-engineer.md)** | `zero-knowledge-proof-engineer` | Concordium zero-knowledge identity proofs, EUDI Wallet OpenID4VP (dc+sd-jwt) selective disclosure, trusted issuer registries, status-list revocation, and zero raw PII retention |

### Growth & Sales (13)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Ad Campaign Manager](agents/ad-campaign-manager.md)** | `ad-campaign-manager` | Auditing privacy-compliant advertising campaigns, consent-gated conversion attribution, UTM parameters, and campaign budget guardrails |
| **[Client Onboarding Steward](agents/client-onboarder.md)** | `client-onboarder` | Generating client onboarding files, setup configurations, and custom integration plans |
| **[Communications Specialist](agents/comms-specialist.md)** | `comms-specialist` | Creating newsletters, release announcements, and product launch announcements |
| **[Community Liaison](agents/community-liaison.md)** | `community-liaison` | Triaging developer forum questions, issue comments, and community support posts |
| **[CRM Integration Engineer](agents/crm-integration-engineer.md)** | `crm-integration-engineer` | Configuring webhooks, API connectors, lead synchronization, and CRM integrations |
| **[Demo Architect](agents/demo-architect.md)** | `demo-architect` | Creating mock integration demos, sandboxed playgrounds, and showcase scripts |
| **[Newsletter Strategist](agents/newsletter-strategist.md)** | `newsletter-strategist` | Creating email layouts, subscriber automation workflows, and localized newsletter campaigns |
| **[Open Standards & Normative RFC Liaison](agents/open-standards-liaison.md)** | `open-standards-liaison` | Normative Open Protocol specification authoring (spec/v1/ and spec/v1.1/), Draft 2020-12 JSON Schema governance, W3C/IETF/IEEE 7012/Concordium CIS alignment, and external partner conformance onboarding |
| **[Proposal Architect](agents/proposal-architect.md)** | `proposal-architect` | Project scoping, business requirements analysis, and initial sprint/task queue drafting |
| **[RFP Technical Writer](agents/rfp-writer.md)** | `rfp-writer` | Compiling technical responses to RFPs and specifications |
| **[SEO Link Architect](agents/seo-link-architect.md)** | `seo-link-architect` | Auditing backlink profiles, identifying syndication partners, and scoping link-building strategies |
| **[Enterprise Solutions & Blueprint Architect](agents/solutions-architect.md)** | `solutions-architect` | End-to-end enterprise deployment blueprints (.agent-os-setup.json), hybrid local-plus-hosted swarm topologies, Century Roster team composition across 16 presets, FinOps TCO modeling, and customer PoC architecture |
| **[Technical Benchmark & Release Evidence Analyst](agents/technical-benchmark-analyst.md)** | `technical-benchmark-analyst` | Reproducible cross-runtime latency/token/cost benchmarking (verify-phase-19-benchmark, verify-phase-21-benchmark, verify-smart-dispatch-100), statistical reporting, and zero-oversell release evidence auditing |

---

## 3. Bundled Skills Catalog (100 Skills)

Agent OS Protocol codifies repeatable engineering, compliance, Concordium smart-contract, gaming, and integration workflows as bundled v1.1.0 skills in [skills/README.md](skills/README.md), automatically surfaced in **Agents → Skill Studio**.

*For the complete 100-skill registry with agent bindings and triggers, see the [Skills Registry Index](skills/README.md).*
