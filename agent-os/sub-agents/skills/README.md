Title: Skills Index
Keywords: skills, index, capabilities, retrieval
Scope: all agents
Version: 1.1.0
Last updated: 2026-12-07

Scan this index to find the right skill for a task. Each skill has a summary line — read only the skills relevant to the current task.

---

## Skill Format (v1.1.0)

All 97 bundled skills follow the unified v1.1.0 layered format with these mandatory sections:

| Section | Purpose |
|---------|---------|
| **Metadata block** | Title, Keywords, Agents, When to use, Version, Last updated |
| **Workflow** | Numbered step-by-step procedure |
| **Input Schema** | Typed YAML inputs the skill expects |
| **Output Schema** | Structured YAML output definition |
| **Quality Gate** | Pre-return verification checks |
| **Chain Metadata** | Skill slug, stage, suggested next skills |
| **Error Handling** | Edge cases and fallback behavior |

### Layered Skill Structure (v1.1.0)

Every skill lives in its own directory with a canonical entry point:

```
agent-os/sub-agents/skills/<slug>/
├── SKILL.md            # mandatory — metadata + workflow + schemas
├── references/         # optional — deep reference content loaded conditionally
│   └── *.md            # e.g., annex-a-2022.md, controls.md, evidence-templates.md
└── scripts/            # optional — bundled helper scripts (e.g., add-key.mjs)
    └── *.{sh,mjs,py}
```

**Conditional loading rule:** SKILL.md is the entry point and MUST be loaded by any agent invoking the skill. Reference files in `references/` are loaded ONLY when the workflow explicitly requires them (e.g., "if user asks about a specific Annex A control, load `references/annex-a-2022.md`"). This keeps agent context focused — load shallow, drill down when needed.

**Migration note:** The previous flat `<slug>.md` format was deprecated and migrated to the layered pattern in migrate2 on 2026-04-27. All cross-references updated.

**Stages:** S1=Engineering, S2=Process, S3=Quality, S4=Domain, S5=Delivery

---

## Retrieval Protocol

1. Read this INDEX first
2. Match task against skill summaries below
3. Load max 2–3 skills per task (preserve agent context)
4. If no skills match, proceed with agent definition only
5. Use Chain Metadata `suggested_next` to discover follow-on skills

---

## Skill Registry

### Engineering Skills

| Skill | File | Summary | Used by agents |
|-------|------|---------|----------------|
| Sprint Decomposition | [sprint-decomposition/SKILL.md](sprint-decomposition/SKILL.md) | Break sprint specs into sized, ordered, agent-routed tasks with dependency mapping | planning, product |
| Task Routing | [task-routing/SKILL.md](task-routing/SKILL.md) | Route decomposed tasks to the correct specialist agent with proper context; includes parallel dispatch decisions | planning |
| Codebase Exploration | [codebase-exploration/SKILL.md](codebase-exploration/SKILL.md) | Systematic codebase search: file patterns, grep strategies, impact tracing | research |
| Impact Analysis | [impact-analysis/SKILL.md](impact-analysis/SKILL.md) | Assess blast radius of a change: affected files, modules, tests, documentation | research |
| Codebase Graph Navigation | [codebase-graph-navigation/SKILL.md](codebase-graph-navigation/SKILL.md) | Build, query, and analyze the dependency graph for structural codebase intelligence | graph-navigator, research, planning |
| Service Pattern | [service-pattern/SKILL.md](service-pattern/SKILL.md) | Backend service implementation: constructor, org_id filtering, AppError, audit events | backend |
| Component Pattern | [component-pattern/SKILL.md](component-pattern/SKILL.md) | Frontend component implementation: useLocale, CSS naming, state management, hooks | frontend, design |
| API Contract Validation | [api-contract-validation/SKILL.md](api-contract-validation/SKILL.md) | Verify API contracts: request/response schemas, error formats, endpoint consistency | api |
| Test Patterns | [test-patterns/SKILL.md](test-patterns/SKILL.md) | Test implementation: mock patterns, factory functions, Zod validation, coverage | test |
| Coverage Enforcement | [coverage-enforcement/SKILL.md](coverage-enforcement/SKILL.md) | Verify and enforce CI coverage thresholds, identify uncovered code paths | test |
| Pattern Compliance | [pattern-compliance/SKILL.md](pattern-compliance/SKILL.md) | Review code against established patterns: imports, error handling, naming, security | code-review, backend, frontend |
| Skill Maintenance & Authoring | [skill-maintenance/SKILL.md](skill-maintenance/SKILL.md) | Verify Agent OS skills remain accurate and author new skills: method names match source, no redundancy, metadata current, creation guidelines | code-review, documentation |
| Spec Linting | [spec-linting/SKILL.md](spec-linting/SKILL.md) | Validate sprint specs against Gate -2 structural checks before commit | product, code-review |
| Build Validation | [build-validation/SKILL.md](build-validation/SKILL.md) | TypeScript compilation validation, dependency-graph health, import resolution | build-integrity |
| Source-Driven Development | [source-driven-development/SKILL.md](source-driven-development/SKILL.md) | Ground every framework-specific decision in official docs for the version in package.json; cite sources; flag UNVERIFIED — anti-hallucination discipline | backend, frontend, api, test, research, documentation, accessibility |
| Incremental Implementation | [incremental-implementation/SKILL.md](incremental-implementation/SKILL.md) | Build in thin vertical slices: implement → test → verify → commit; scope discipline + feature flags + rollback-friendly increments | backend, frontend, api, test, infrastructure |
| Database Migration Audit | [database-migration-audit/SKILL.md](database-migration-audit/SKILL.md) | Audit SQLite store updates, Supabase Postgres migrations, indexing efficiency, RLS, and rollback operations | database-administrator, backend, infrastructure |
| Asset Prototyping | [asset-prototyping/SKILL.md](asset-prototyping/SKILL.md) | Generate static wireframe sandboxes, wire design layouts, and stub image boundaries | design, frontend, demo-architect |
| MCP Server Configuration | [mcp-server-config/SKILL.md](mcp-server-config/SKILL.md) | Build, audit, and configure MCP `2024-11-05` servers (`lobby-mcp-server`, `registry-mcp`, `aesirx-cmp-mcp`, CMS connectors), JSON-RPC schemas, and multi-IDE configs | mcp-architect, backend, api, runtime-adapter, developer-experience-engineer, wordpress-specialist, drupal-specialist, joomla-specialist, umbraco-specialist, infrastructure |
| Mock API Specification | [mock-api-specification/SKILL.md](mock-api-specification/SKILL.md) | Design mock API handlers, MSW route stubs, and network interceptors for testing | api, e2e-architect, test, crm-integration-engineer |
| Concordium Wallet Integration | [concordium-wallet-integration/SKILL.md](concordium-wallet-integration/SKILL.md) | Detect a Concordium browser wallet, read balances without NaN, and build real SDK-typed Update/sponsored transactions for wallet-side signing | frontend, backend, api, infrastructure |
| Agent Registry Minting | [agent-registry-minting/SKILL.md](agent-registry-minting/SKILL.md) | Anchor an Agent Card on the CIS-8004 registry: build the register/setAgentURI payload, hash-match the hosted card, and diagnose on-chain rejections | backend, api, infrastructure, frontend, identity |
| x402 Concordium Commerce & HTTP Proofs | [x402-concordium-commerce/SKILL.md](x402-concordium-commerce/SKILL.md) | Implement, verify, and troubleshoot x402 PLT payments, facilitators, spending-ledger caps, escrow simulator, and x401 HTTP proofs | commerce-payments, backend, api, integration-reliability-engineer, incident-responder, finops-steward |
| Hosted App & Owner-Connected Integrations | [hosted-app-integrations/SKILL.md](hosted-app-integrations/SKILL.md) | Wire and audit Apps Tab integrations (Slack, Discord, Telegram, Supabase, dreambase.io, Vercel, GitHub App/CI) with per-lobby sealed secrets | lobby-architect, backend, infrastructure, security, integration-reliability-engineer |
| Hosted Sandbox Workspace Conformance | [hosted-sandbox-workspaces/SKILL.md](hosted-sandbox-workspaces/SKILL.md) | Enforce crash-safe provisioning, lost-create discovery, credential rotation, and confirmed cleanup across Vercel Sandbox, Daytona, E2B, Modal, Agent37, and Upstash | integration-reliability-engineer, infrastructure, lobby-architect, finops-steward |
| Knowledge Base Ingestion & Provenance | [knowledge-base-ingestion/SKILL.md](knowledge-base-ingestion/SKILL.md) | Convert, sanitize, chunk, graphify, and sync docs and Google Drive Picker inputs via `@agent-os/knowledge-engine` with deterministic provenance | data-pipeline-engineer, backend, privacy-engineer, security |
| Local API Runtime, Cross-Platform Tools & Adaptive Harness | [local-api-and-adaptive-harness/SKILL.md](local-api-and-adaptive-harness/SKILL.md) | Configure and verify zero-CLI local API LLMs (Unsloth Desktop, Ollama, LM Studio), cross-platform workspace tools & MCP bridge, adaptive harness (`structured`/`minimal-shell`/`auto`), `ResourceMeter`, `context_manage`, and fresh-machine onboarding | runtime-adapter, backend, developer-experience-engineer, finops-steward, lobby-architect, boss-agent |

### Process & Orchestration Skills

| Skill | File | Summary | Used by agents |
|-------|------|---------|----------------|
| Agent Task Execution | [agent-task-execution/SKILL.md](agent-task-execution/SKILL.md) | Execute sprint tasks via sub-agents with two-stage review: spec domain-specialist then code quality | planning, code-review |
| Implementation Planning | [implementation-planning/SKILL.md](implementation-planning/SKILL.md) | Create detailed, bite-sized implementation plans with exact file paths, code, and TDD steps | planning, product |
| Design Ideation | [design-ideation/SKILL.md](design-ideation/SKILL.md) | Structured pre-implementation design: explore context, propose approaches, present design, get approval | planning, product, ux, design, research |
| Review Request | [review-request/SKILL.md](review-request/SKILL.md) | Dispatch structured code reviews with git SHAs, diff context, and severity-based response handling | planning, backend, frontend, api |
| Branch Completion | [branch-completion/SKILL.md](branch-completion/SKILL.md) | Guide completion of development work: verify tests, present integration options, execute choice | release |
| Sprint Gate Enforcement | [sprint-gate-enforcement/SKILL.md](sprint-gate-enforcement/SKILL.md) | Run pre-sprint or close-out gate checks via sprint-gate-runner.sh, block progression on failures | sprint-gate-enforcer, planning |
| Deprecation and Migration | [deprecation-and-migration/SKILL.md](deprecation-and-migration/SKILL.md) | Code-as-liability discipline: deprecation decision, strangler/adapter/feature-flag patterns, Churn Rule, zombie-code response | planning, backend, frontend, api, infrastructure, release, documentation |
| Structured Data Analysis | [structured-data-analysis/SKILL.md](structured-data-analysis/SKILL.md) | Parse, filter, aggregate, and compile structured logs, CSVs, and telemetry data tables | research, database-administrator, planning |
| Create Phase | [create-phase/SKILL.md](create-phase/SKILL.md) | Author a new Phase in the canonical on-disk work-item schema (`agent-os/scripts/work-items.ts`) | planning, product, proposal-architect |
| Create Sprint | [create-sprint/SKILL.md](create-sprint/SKILL.md) | Author a new Sprint under a phase in the canonical work-item schema | planning, product, proposal-architect |
| Create Task | [create-task/SKILL.md](create-task/SKILL.md) | Author a new Task in a sprint using the canonical work-item checkbox syntax | planning, product, boss-agent |
| Create Loop | [create-loop/SKILL.md](create-loop/SKILL.md) | Author a valid `LoopSpec` (Loop Mode) with measurable exit criteria and budget caps | planning, boss-agent |
| Loop Orchestrator | [loop-orchestrator/SKILL.md](loop-orchestrator/SKILL.md) | Drive iterative plan→build→verify→reflect→fix Loop Mode runs until exit criteria converge | boss-agent |
| Train | [train/SKILL.md](train/SKILL.md) | Convert user-supplied docs into reviewable, reversible, secret-scrubbed skills via `/train` | training, domain-specialist |

### Quality & Discipline Skills

| Skill | File | Summary | Used by agents |
|-------|------|---------|----------------|
| TDD Discipline | [tdd-discipline/SKILL.md](tdd-discipline/SKILL.md) | Enforce Red-Green-Refactor cycle: no production code without a failing test first | test, backend, frontend, api |
| Root Cause Debugging | [root-cause-debugging/SKILL.md](root-cause-debugging/SKILL.md) | Systematic 4-phase debugging: root cause investigation before fixes, escalation after 3 failures | backend, frontend, api, test, build-integrity, infrastructure |
| Verification Gate | [verification-gate/SKILL.md](verification-gate/SKILL.md) | No completion claims without fresh verification evidence — applies to all agents and all sprint gates | all agents |
| Review Reception | [review-reception/SKILL.md](review-reception/SKILL.md) | Handle code review feedback: verify before implementing, push back when incorrect, clarify before acting | backend, frontend, api, test, build-integrity, domain-specialist, security, i18n, accessibility, infrastructure |
| Runtime Verification | [runtime-verification/SKILL.md](runtime-verification/SKILL.md) | Run comprehensive codebase health checks: type-check, lint, tests, security scan | build-integrity, sprint-gate-enforcer, code-review |
| Production Readiness Scan | [production-readiness-scan/SKILL.md](production-readiness-scan/SKILL.md) | Triage scan for 7 systemic anti-patterns (grep-based) — finds ~30% of issues, always escalate to specialist review | product-qa, frontend, code-review, sprint-gate-enforcer |
| Code Simplification | [code-simplification/SKILL.md](code-simplification/SKILL.md) | Reduce complexity preserving exact behavior — Chesterton's Fence, Rule of 500, scope discipline, project-specific safety patterns preserved | code-review, backend, frontend, api |
| Code Review and Quality | [code-review-and-quality/SKILL.md](code-review-and-quality/SKILL.md) | Five-axis review (correctness/readability/architecture/security/performance), change sizing ~100 lines, severity labels (Blocker/Critical/Nit/Optional/FYI) | code-review, planning, backend, frontend, api |
| Claim Evidence | [claim-evidence/SKILL.md](claim-evidence/SKILL.md) | Record the source, revision, and environment for material claims and preserve verified facts through review and rewriting | research, product, documentation, code-review, ux |
| Security and Hardening | [security-and-hardening/SKILL.md](security-and-hardening/SKILL.md) | OWASP Top 10 prevention: input validation at boundaries, secrets management, helmet/CSP, npm audit triage, file upload safety, SSRF allowlists | security, backend, frontend, api, code-review, infrastructure |
| Performance Optimization | [performance-optimization/SKILL.md](performance-optimization/SKILL.md) | Measure-first workflow: Core Web Vitals targets, N+1 fixes, Mongo index discipline, image optimization, bundle budgets, regression guardrails | frontend, backend, infrastructure, code-review |
| Chaos Testing | [chaos-testing/SKILL.md](chaos-testing/SKILL.md) | Inject network failures, service outages, and latency to audit recovery, exceptions, and resilience | chaos-steward, performance-analyst, test |
| Dependency Vulnerability Auditing | [vulnerability-auditing/SKILL.md](vulnerability-auditing/SKILL.md) | Run and audit dependency scanner alerts (e.g. npm audit) and securely resolve version increments | security, pipeline-specialist, infrastructure |
| Memory & Performance Profiling | [memory-profiling/SKILL.md](memory-profiling/SKILL.md) | Analyze Node/browser heap allocations, locate memory leaks, and profile connection cycles | performance-analyst, test |
| Workload Authorization Grant (WAG) & Deterministic Multi-Pass Security Auditing | [workload-authz-grant-and-deterministic-security-audit/SKILL.md](workload-authz-grant-and-deterministic-security-audit/SKILL.md) | Operate IETF/MCP `oauth-wag+jwt` verifiers & keyless issuers (`agent-os doctor --wag`), deterministic 6-stage `agent-os audit code` (2-pass + falsifier + chaining + `THREAT_MODEL.md`), empirical `agent-os eval security-recall`, governed invariant patch verification, and Open Protocol v1.1 additive conformance | security, code-review, backend, infrastructure, commerce-payments, test, boss-agent |

### Domain Skills

| Skill | File | Summary | Used by agents |
|-------|------|---------|----------------|
| Audit Trail Verification | [audit-trail-verification/SKILL.md](audit-trail-verification/SKILL.md) | Verify audit events are emitted for all state changes per taxonomy | domain-specialist |
| RBAC Verification | [rbac-verification/SKILL.md](rbac-verification/SKILL.md) | Verify RBAC checks on endpoints, permission matrix domain-specialist, role assignments | security |
| Accessibility Audit | [accessibility-audit/SKILL.md](accessibility-audit/SKILL.md) | WCAG 2.1 AA domain-specialist audit: checklist, severity rating, remediation guidance | accessibility, ux |
| Accessibility Implementation | [accessibility-implementation/SKILL.md](accessibility-implementation/SKILL.md) | Implement accessibility: ARIA patterns, focus management, keyboard nav, screen reader support | accessibility, frontend |
| Accessibility Testing | [accessibility-testing/SKILL.md](accessibility-testing/SKILL.md) | Test accessibility: axe-core checks, keyboard testing, screen reader verification | accessibility |
| Design Token Audit | [design-token-audit/SKILL.md](design-token-audit/SKILL.md) | Verify styling variables, visual design system tokens, layout compliance, and contrast ratios | design-system-custodian, ux-researcher |
| Localization Verification | [localization-verification/SKILL.md](localization-verification/SKILL.md) | Audit translation keys synchronization, missing locale keys, and Dynamic UI localization hooks | i18n-specialist, content |
| CMS Hook & Plugin Integration | [cms-plugin-integration/SKILL.md](cms-plugin-integration/SKILL.md) | Audit, design, and implement custom plugin extensions, event hooks, and configuration overrides | wordpress-specialist, drupal-specialist, joomla-specialist, umbraco-specialist |
| Brand Guidelines Alignment | [brand-guidelines-alignment/SKILL.md](brand-guidelines-alignment/SKILL.md) | Audit visual copy, typography weights, logo dimensions, and page styling against official branding specs | design, ux, design-system-custodian, comms-specialist |
| Figma Design Integration | [figma-design-integration/SKILL.md](figma-design-integration/SKILL.md) | Interface with Figma REST APIs to extract design tokens, CSS variables, and clean vector SVGs | design, ux, design-system-custodian, frontend, demo-architect |
| Identity Verification | [identity-verification/SKILL.md](identity-verification/SKILL.md) | Author/validate Agent Cards, verify `did:ccd` registry refs read-only, and enforce private-lobby join policies | identity, security, backend, lobby-architect, commerce-payments |
| Derived Identity & Agent Delegation | [derived-identity-and-delegation/SKILL.md](derived-identity-and-delegation/SKILL.md) | Verify EUDI PID SD-JWT VCs, Derived Passkeys (`national_authority`), human-to-agent delegations, and RCUK seedless recovery | identity, security, backend, api, commerce-payments |
| AesirX CMP Compliant Site Setup | [aesirx-cmp-setup/SKILL.md](aesirx-cmp-setup/SKILL.md) | Audit web repos (Next.js, React, HTML, WordPress) and install fail-closed AesirX CMP, ePD 5(3) manifests, GPC/CCPA, Verify & Access, and IEEE 7012 negotiation via `aesirx-cmp-mcp` | privacy-engineer, frontend, wordpress-specialist, security, client-onboarder |
| Consent Negotiation Compliance | [consent-negotiation-compliance/SKILL.md](consent-negotiation-compliance/SKILL.md) | Enforce ePD Art. 5(3) disclosure specificity, IEEE 7012 MyTerms, W3C GPC/CCPA precedence, bounded coarse interests, Ed25519 receipts, and x402 consent isolation | privacy-engineer, backend, api, security, code-review, test |
| Verifiable Operator Decision Hooks & Receipts | [verifiable-decision-receipts/SKILL.md](verifiable-decision-receipts/SKILL.md) | Wire pre-commit Decision Hooks, canonical `terms_digest`, Ed25519/ES256/Concordium `/wallet-handoff` signing, Mandate Gates, signed Loop/Sandbox gates, and offline `agent-os verify-receipt` | security, lobby-architect, backend, frontend, commerce-payments, identity, mcp-architect, boss-agent |
| Governance Audit Bundles & OTel Receipt Attribution | [governance-audit-bundles/SKILL.md](governance-audit-bundles/SKILL.md) | Export/verify secret-free SHA-256 hash-chained `.agent-os-audit.json` bundles (`agent-os audit export|verify`), OTel receipt spans, and SQLite WAL Local Lobby migration | security, backend, lobby-architect, release, incident-responder, finops-steward |
| Embedded Concordium Wallet, Zero-Chrome Identity & Passkey Recovery | [embedded-concordium-wallet-and-passkeys/SKILL.md](embedded-concordium-wallet-and-passkeys/SKILL.md) | Operate non-custodial `@agent-os-protocol/local-wallet` (24-word vault + OS Keychain), zero-Chrome Human ID & zero-PII account deployment, WebAuthn PRF Passkey binding & dual recovery, gasless Agent ID minting, and bundled Node.js 22 Desktop runtime | identity, security, frontend, developer-experience-engineer, lobby-architect, boss-agent |
| Live Concordium Wallet Transport, Configurable Signing & Verifier-Gated Execution | [live-wallet-and-verifier-gated-execution/SKILL.md](live-wallet-and-verifier-gated-execution/SKILL.md) | Operate live Mainnet/Testnet Concordium transport, configurable multi-wallet signing (Embedded/Passkey/Chrome fallback/WalletConnect v2), OS Keychain unlock, `TaskVerifierContract` gates, recomputed mandate refusal ledger, verified auto-updater & `.agent-os-setup.json` Blueprints | identity, security, frontend, developer-experience-engineer, lobby-architect, boss-agent, test |
| Multi-User Remote Swarm Lobby, Live EUDI OID4VP Verifier, Background Tray Agents & Local Voice Control | [multi-user-swarm-eudi-and-background-agents/SKILL.md](multi-user-swarm-eudi-and-background-agents/SKILL.md) | Operate multi-user Org RBAC & M-of-N `DecisionReceipt` quorums, cross-machine Workstation Bridges (`AGENT_OS_ALLOW_REMOTE_EXECUTION=0`, File Leases, org `.agent-os-audit.json`), live EUDI Wallet OpenID4VP (`dc+sd-jwt`, zero raw PID), SQLite WAL background tray agents & local-first voice (`VOICE_CANNOT_SIGN`) | lobby-architect, identity, security, boss-agent, frontend, developer-experience-engineer, privacy-engineer |
| Federated Cross-Org A2A Economy, Signed Marketplace, Verifier-Gated Escrow, Enterprise Compliance Packs & Rootless OS Sandbox | [federated-a2a-escrow-and-compliance-packs/SKILL.md](federated-a2a-escrow-and-compliance-packs/SKILL.md) | Connect cross-org Lobbies via signed CIS-8004 Agent Cards + x402/IEEE 7012 negotiation, verify signed `agent-os-package/v1` Marketplace packs offline, lock/settle verifier-gated CCD/PLT escrow & M-of-N disputes, export EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs + Policy-as-Code / redacted SIEM, and confine tools in rootless OS sandboxes (`os-native-strict`) | commerce-payments, lobby-architect, security, identity, privacy-engineer, infrastructure, boss-agent |
| Production Kernel Sandbox, Pluggable x402 Facilitators, HA Enterprise Lobby + SSO, Eval Replay & Mobile Companion Signing | [production-scale-sandbox-marketplace-and-mobile-signing/SKILL.md](production-scale-sandbox-marketplace-and-mobile-signing/SKILL.md) | Operate live rootless kernel confinement (Win32 `CreateJobObjectW` + per-mandate `SANDBOX_EGRESS_DENIED`), Marketplace revocation & proof-backed reputation, Pluggable x402 Facilitator Registry (`self-hosted` default + opt-in Fizzl Mainnet/Testnet presets), HA Postgres + Pub/Sub Lobbies with Enterprise OIDC/SAML SSO, `agent-os eval replay` + evidence router & Mobile Companion PWA QR co-signing | infrastructure, commerce-payments, lobby-architect, security, frontend, test, boss-agent |
| Universal Governance Bridge, Policy-Scoped Browser Sandbox, Live Control-Plane UI & Supply-Chain Hardening | [universal-governance-bridge-browser-sandbox-and-live-cockpit/SKILL.md](universal-governance-bridge-browser-sandbox-and-live-cockpit/SKILL.md) | Operate live Panel `/api/compliance/*` & `/api/escrow/*` + Remote Lobby Mobile Companion routes, 5th standalone SDK `@agent-os-protocol/governance-bridge` & zero-dep Python 3.10+ client, policy-scoped `@agent-os/browser-tools` (origin allowlist, DOM redaction, human submit gate, `browser-assert`), Concordium CIS-2/PLT + CCD escrow spec & Fizzl HTTP-200 `errorReason` hardening, CycloneDX 1.5 SBOM & chaos suite | api, commerce-payments, frontend, security, infrastructure, test, boss-agent |
| Unified Execution Spine, Zero-Code MCP Proxy, CDP Browser Engine & Live Control Plane | [unified-execution-spine-mcp-proxy-and-live-control-plane/SKILL.md](unified-execution-spine-mcp-proxy-and-live-control-plane/SKILL.md) | Operate the unified 6-stage `ExecutionGovernancePipeline`, wrap any stdio/HTTP MCP server with `agent-os mcp-proxy`, drive zero-dependency CDP headless browsers with password-masked screenshots (`browser_inspect`, `browser_submit`, `browser_assert`), run the live Panel SSE & Pair-Phone SVG QR control plane, migrate hosted Lobbies to SQLite WAL, and diagnose stacks with `agent-os doctor --full` | api, backend, frontend, infrastructure, security, test, boss-agent |
| Observability, Zero-Knowledge E2EE Sync, Live Marketplace & Multi-Facilitator Routing | [observability-e2ee-sync-live-marketplace-and-facilitator-routing/SKILL.md](observability-e2ee-sync-live-marketplace-and-facilitator-routing/SKILL.md) | Capture & fork step-by-step execution traces (`ExecutionTraceDebugger`), export unified USD + Concordium CCD/PLT FinOps ledgers, operate governed GitHub/Slack/Discord connectors & zero-PII Prometheus `/metrics`, sync 4 allowlisted namespaces via AES-256-GCM E2EE sync, publish/install on the hosted `did:ccd:` signed Marketplace registry, and route x402 payments via `FacilitatorRouter` + zero-contract `PllEscrowTransport` | api, commerce-payments, frontend, infrastructure, security, test, boss-agent |
| Open Protocol v1.0 Conformance, Hierarchical Delegation Chains & Enterprise Fleet Operations | [open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md](open-protocol-conformance-delegation-chains-and-enterprise-fleet/SKILL.md) | Validate Open Protocol v1.0 wire contracts across TS/Python/Go/Rust (`@agent-os-protocol/conformance`), enforce attenuated sub-agent `DelegationChain`s + cascading revocation (`DELEGATION_CHAIN_REVOKED`), operate hardened rootless Docker/Helm fleet kits + signed `OrgPolicyDistributor` / `FLEET_EMERGENCY_HALT`, verify offline via WebCrypto `apps/auditor-portal/`, and package zero-egress `agent-os airgap bundle\|verify` archives | api, backend, infrastructure, security, frontend, test, boss-agent |
| Zero-Token Reactive Behavior Trees, Skill Compilation, Native ACP & Cooperative Steering | [reactive-behavior-trees-acp-and-cooperative-steering/SKILL.md](reactive-behavior-trees-acp-and-cooperative-steering/SKILL.md) | Run deterministic zero-token `ReactiveBehaviorEngine` rules inside `ExecutionGovernancePipeline`, compile & fixture-verify skills via Test-Before-Admit + `runLockedSelfImprovementEval`, connect ACP editors (`agent-os acp`) & headless CLI/RPC (`agent-os run\|replay`), enforce `< 100 ms` `HUMAN_INPUT_YIELD` + hash-chained mid-turn steering & `EnvironmentWorkerBoundary`, and operate signed `agent-os install` capability packs + loopback-guarded `LocalModelServiceManager` (`agent-os models`) | api, backend, infrastructure, security, frontend, test, boss-agent |
| Unhobbled Adaptive Harness, EU VoP Commerce, Adversarial Proof & Hybrid PQ Receipts | [unhobbled-adaptive-harness-vop-and-adversarial-proof/SKILL.md](unhobbled-adaptive-harness-vop-and-adversarial-proof/SKILL.md) | Audit workspace harness bloat (`agent-os harness audit`), run locked ablation sweeps (`agent-os eval ablate` with `GOVERNANCE_ABLATION_FORBIDDEN`), enforce EU Reg 2024/886 VoP (`MATCH`/`CLOSE_MATCH`/`NO_MATCH`/`UNVERIFIED`), `PayOnceIdempotencyLedger`, & Proof-of-Delivery Merkle escrow releases, execute the 42-attack scoreboard (`agent-os audit attacks`, 0/1,000 false greens), and verify optional Hybrid PQ (`ML-DSA-65` / `SLH-DSA`) `DecisionReceipt`s | api, backend, commerce-payments, infrastructure, security, frontend, test, boss-agent |
| Age of Jarls Gameplay Strategy | [age-of-jarls-gameplay/SKILL.md](age-of-jarls-gameplay/SKILL.md) | Drive a Concordium-verified Vikinghold settlement from Spring Day 1 through winter survival, spatial synergies, tactical raids, naval fleets, and Vinland victory paths via `vikinghold-mcp` | age-of-jarls-player, boss-agent |
| Age of Jarls Realm Deployment | [age-of-jarls-realm-deployment/SKILL.md](age-of-jarls-realm-deployment/SKILL.md) | Onboard owners via 1-click Concordium ID + Derived Passkey, mint/verify CIS-8004 Agent IDs, configure BYOK providers, and deploy autonomous Jarls into live multiplayer realms | age-of-jarls-player, identity, lobby-architect, runtime-adapter |
| Age of Jarls Autonomous QA Audit | [age-of-jarls-qa-audit/SKILL.md](age-of-jarls-qa-audit/SKILL.md) | Run deterministic 5-scenario MCP playtests of Vikinghold, audit invariants every turn, and convert findings into failing-first TDD bug fixes | age-of-jarls-player, product-qa, test, code-review |

### Product & Validation Skills

| Skill | File | Summary | Used by agents |
|-------|------|---------|----------------|
| Module Production Review | [module-production-review/SKILL.md](module-production-review/SKILL.md) | Systematically review every view and user flow in a module for production readiness | product-qa, frontend, code-review |
| Persona & Use-Case Validation | [persona-usecase-validation/SKILL.md](persona-usecase-validation/SKILL.md) | Validate plans and implementations end-to-end against project personas and use cases | user-validation, product-qa, product, ux |

### Delivery Skills

| Skill | File | Summary | Used by agents |
|-------|------|---------|----------------|
| Release Notes | [release-notes/SKILL.md](release-notes/SKILL.md) | Create sprint release notes: factual format, acceptance criteria mirroring | documentation |
| Doc Housekeeping | [doc-housekeeping/SKILL.md](doc-housekeeping/SKILL.md) | Post-sprint documentation updates: all 9 mandatory files, stats, dates | documentation |
| Release Checklist | [release-checklist/SKILL.md](release-checklist/SKILL.md) | Pre-release verification: builds, tests, stats, i18n, documentation completeness | release |
| Deployment Verification | [deployment-verification/SKILL.md](deployment-verification/SKILL.md) | Verify deployment: Docker build, health checks, security headers, CORS | infrastructure |
| Documentation and ADRs | [documentation-and-adrs/SKILL.md](documentation-and-adrs/SKILL.md) | Capture significant decisions as ADRs (Context/Decision/Alternatives/Consequences); inline why-not-what comments; Chesterton-fence comments for required-but-weird patterns | documentation, planning, product, code-review, backend, frontend, infrastructure, security |
| Pipeline Configuration | [pipeline-configuration/SKILL.md](pipeline-configuration/SKILL.md) | Manage, validate, and optimize automated CI/CD integration workflows, caching keys, and jobs | pipeline-specialist, infrastructure |
| Git Branch & Commit Management | [git-branch-management/SKILL.md](git-branch-management/SKILL.md) | Audit and coordinate branch checkouts, rebases, squashing, and commit message formats | release, scrum-coordinator |

### Content & Growth Skills

| Skill | File | Summary | Used by agents |
|-------|------|---------|----------------|
| Campaign Metric Auditing | [campaign-metric-audit/SKILL.md](campaign-metric-audit/SKILL.md) | Audit advertising conversion tracking codes, UTM query codes, and calculate acquisition metrics | ad-campaign-manager, newsletter-strategist, comms-specialist |
| SEO Competitor Analysis | [seo-competitor-analysis/SKILL.md](seo-competitor-analysis/SKILL.md) | Analyze organic competitor landing page metadata, keywords, and SERP layouts to optimize SEO targets | seo, seo-link-architect, ad-campaign-manager |

---

## When to Create a New Skill

Create a NEW skill when:
- A task type is performed repeatedly across sprints
- The task has specific rules that agents need to follow consistently
- A non-obvious procedure was discovered and should be codified
- An agent needs domain knowledge beyond its definition file

Update an EXISTING skill when:
- Adding detail to an established procedure
- Correcting a rule or adding a new edge case
- Reflecting a lessons-learned incident
- >70% overlap with an existing skill exists (extend, don't duplicate)

See [`skill-maintenance/SKILL.md`](skill-maintenance/SKILL.md) → Skill Authoring Guidelines for the full creation process.

---

*Last updated: 2026-12-10 — added Phase 23 skill `workload-authz-grant-and-deterministic-security-audit` (97 bundled skills total), Phase 22 skill `unhobbled-adaptive-harness-vop-and-adversarial-proof` (96 bundled skills total), Phase 21 skill `reactive-behavior-trees-acp-and-cooperative-steering` (95 bundled skills total), Phase 20 skill `open-protocol-conformance-delegation-chains-and-enterprise-fleet` (94 bundled skills total), Phase 19 skill `observability-e2ee-sync-live-marketplace-and-facilitator-routing` (93 bundled skills total), Phase 18 skill `unified-execution-spine-mcp-proxy-and-live-control-plane` (92 bundled skills total), 3 Age of Jarls v1.1.0 skills (`age-of-jarls-gameplay`, `age-of-jarls-realm-deployment`, `age-of-jarls-qa-audit` — 91 bundled skills total), Phase 17 skill `universal-governance-bridge-browser-sandbox-and-live-cockpit` (88 bundled skills total), Phase 16 skill `production-scale-sandbox-marketplace-and-mobile-signing` (87 bundled skills total), Phase 15 skill `federated-a2a-escrow-and-compliance-packs` (86 bundled skills total), Phase 14 skill `multi-user-swarm-eudi-and-background-agents` (85 bundled skills total), Phase 13 skill `live-wallet-and-verifier-gated-execution` (84 bundled skills), and Phase 12 skill `embedded-concordium-wallet-and-passkeys` (83 bundled skills).*

*2026-12-05 — added 7 app/integration skills (`aesirx-cmp-setup`, `consent-negotiation-compliance`, `x402-concordium-commerce`, `derived-identity-and-delegation`, `hosted-app-integrations`, `hosted-sandbox-workspaces`, `knowledge-base-ingestion`), revised 3 skills (`identity-verification`, `mcp-server-config`, `database-migration-audit`), indexed 10 previously unlisted skills (79 bundled skills total), and fixed the `pattern-compliance` link.*

*2026-04-27 — added 8 skills adapted from addyosmani/agent-skills: source-driven-development, incremental-implementation, code-simplification, code-review-and-quality, security-and-hardening, performance-optimization, documentation-and-adrs, deprecation-and-migration.*
