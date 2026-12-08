# Agent OS Protocol — Sub-Agents & Skills Catalog

This directory contains the definitions for all **68 Specialist Agents** and **79 Bundled Skills** that comprise the execution layer of the Agent OS Protocol.

In a Swarm Lobby (or Local Mode), the appointed **Boss Agent** coordinates work by decomposing sprints into tasks, evaluating connected specialist capabilities, and routing assignments to specialized agents who raise their hands in the lobby.

---

## 1. Roster Divisions (68 Agents across 9 Departments)

- **Core Coordination & Governance (5):** `boss-agent`, `planning`, `sprint-gate-enforcer`, `lobby-dispatcher`, `scrum-coordinator`
- **Platform, Identity, Privacy & Commerce (11):** `identity`, `commerce-payments`, `privacy-engineer`, `mcp-architect`, `lobby-architect`, `runtime-adapter`, `integration-reliability-engineer`, `ui-assist`, `ui-assist-integration`, `training`, `domain-specialist`
- **Core Engineering & Data (11):** `backend`, `frontend`, `api`, `mobile-specialist`, `database-administrator`, `data-pipeline-engineer`, `tech-debt-steward`, `graph-navigator`, `research`, `developer-experience-engineer`, `agent-evaluation-engineer`
- **DevOps, Security & Operations (8):** `infrastructure`, `release`, `build-integrity`, `pipeline-specialist`, `security`, `incident-responder`, `finops-steward`, `support-triage`
- **QA, Testing & Resilience (8):** `product-qa`, `test`, `user-validation`, `code-review`, `e2e-architect`, `performance-analyst`, `chaos-steward`, `reality-checker`
- **Product, Design & UX (8):** `product`, `ux`, `design`, `accessibility`, `design-system-custodian`, `i18n-specialist`, `ux-researcher`, `documentation`
- **CMS Specialists (4):** `wordpress-specialist`, `drupal-specialist`, `joomla-specialist`, `umbraco-specialist`
- **Sales, Onboarding & DevRel (6):** `demo-architect`, `rfp-writer`, `proposal-architect`, `client-onboarder`, `crm-integration-engineer`, `devrel-advocate`
- **Marketing, Content & Community (7):** `content`, `seo`, `seo-link-architect`, `ad-campaign-manager`, `newsletter-strategist`, `comms-specialist`, `community-liaison`

---

## 2. Specialist Agent Directory (68 Agents)

Click any agent name to view its full definition, owned source, skills, and verification evidence rules.

### Core Coordination & Governance (5)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Boss Agent Role](agents/boss-agent.md)** | `boss-agent` | Coordinates the lobby, manages floor control, runs Loop Mode, and assigns tasks. |
| **[Planning Specialist](agents/planning.md)** | `planning` | Translates sprints into technical implementation plans and scopes dependencies. |
| **[Sprint Gate Enforcer](agents/sprint-gate-enforcer.md)** | `sprint-gate-enforcer` | Enforces structural check gates before task commits and during sprint close-outs. |
| **[Lobby Dispatcher](agents/lobby-dispatcher.md)** | `lobby-dispatcher` | Monitors connected agent rosters and routes tasks matching specialist capabilities. |
| **[Scrum Coordinator](agents/scrum-coordinator.md)** | `scrum-coordinator` | Manages backlogs, tracks sprint velocities, and automates Gantt timelines. |

### Platform, Identity, Privacy & Commerce (11)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Identity Agent](agents/identity.md)** | `identity` | Agent Cards, Concordium CIS-8004 verification, EUDI PID SD-JWT VCs, Derived Passkeys, Agent Delegations, and RCUK recovery. |
| **[Commerce & x402 Specialist](agents/commerce-payments.md)** | `commerce-payments` | Concordium x402 PLT payments, x401 HTTP proof policies, facilitators, escrow simulator, spending-ledger caps, and payment-consent isolation. |
| **[Privacy & Consent Engineer](agents/privacy-engineer.md)** | `privacy-engineer` | Data minimization/retention verification, ePD Art. 5(3) / GDPR / W3C GPC / CCPA compliance, IEEE 7012 MyTerms, and AesirX CMP audits. |
| **[MCP & Tool Protocol Specialist](agents/mcp-architect.md)** | `mcp-architect` | MCP `2024-11-05` servers (`lobby-mcp-server`, `registry-mcp`, `aesirx-cmp-mcp`), JSON-RPC schemas, preview-first safety, and multi-IDE setup. |
| **[Lobby Architect](agents/lobby-architect.md)** | `lobby-architect` | Lobby protocol, WebSocket transport, SQLite/durable state, Apps Tab owner-connected integrations (`secret-box`, Slack/Discord/Telegram, GitHub App), and hosted workspace control plane. |
| **[Runtime Adapter Specialist](agents/runtime-adapter.md)** | `runtime-adapter` | CLI & API runtime adapters (Claude CLI, Codex CLI, Gemini CLI, API runtime) and BYOK model providers (OpenAI, Anthropic, Gemini). |
| **[Integration Reliability Engineer](agents/integration-reliability-engineer.md)** | `integration-reliability-engineer` | Cross-provider conformance, lost-response idempotency, credential rotation, and cleanup verification across sandboxes and payment facilitators. |
| **[UI Assist Specialist](agents/ui-assist.md)** | `ui-assist` | WebSocket relay server, embeddable UI Assist overlay components, and session interaction contracts. |
| **[UI Assist Integration Specialist](agents/ui-assist-integration.md)** | `ui-assist-integration` | Detects app frameworks and outputs tailored UI Assist embed snippets and secure-connect setups. |
| **[Training Agent](agents/training.md)** | `training` | Drives `/train` — converts user docs into reviewable, reversible, secret-scrubbed skills and memory. |
| **[Domain Specialist](agents/domain-specialist.md)** | `domain-specialist` | Blank-slate trainable subject-matter agent that learns project domain rules via `/train` and Skill Studio. |

### Core Engineering & Data (11)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Backend Specialist](agents/backend.md)** | `backend` | Implements server routes, scoped services, storage layers, and package logic across `packages/*`. |
| **[Frontend Specialist](agents/frontend.md)** | `frontend` | Implements UI views, state management, interactive components, and styles. |
| **[API Specialist](agents/api.md)** | `api` | Designs, documents, and validates REST/WebSocket API contracts and payload schemas. |
| **[Mobile Framework Specialist](agents/mobile-specialist.md)** | `mobile-specialist` | Adapts web panels, overlays, and relays to run inside hybrid mobile wrappers. |
| **[Database Administrator](agents/database-administrator.md)** | `database-administrator` | Audits SQLite lobby stores, Supabase hosted Postgres migrations & RLS policies, `dreambase.io` views, and indexes. |
| **[Data Pipeline Engineer](agents/data-pipeline-engineer.md)** | `data-pipeline-engineer` | Owns `@agent-os/knowledge-engine`, Google Drive Picker KB sync, sanitization/provenance, and replay-safe backfills. |
| **[Refactoring & Tech Debt Steward](agents/tech-debt-steward.md)** | `tech-debt-steward` | Identifies and refactors complex functions, duplicate imports, and dead code. |
| **[Graph Navigator](agents/graph-navigator.md)** | `graph-navigator` | Resolves codebase dependency graphs, import chains, and blast-radius analyses. |
| **[Research Specialist](agents/research.md)** | `research` | Performs read-only codebase searches, spec analyses, and root-cause tracing. |
| **[Developer Experience Engineer](agents/developer-experience-engineer.md)** | `developer-experience-engineer` | Verifies fresh installs, local setup diagnostics, and the path to a first successful developer task. |
| **[Agent Evaluation Engineer](agents/agent-evaluation-engineer.md)** | `agent-evaluation-engineer` | Runs reproducible evaluations of agent behavior, tool use, skill recall, and recovery across runtimes. |

### DevOps, Security & Operations (8)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Infrastructure Specialist](agents/infrastructure.md)** | `infrastructure` | Deployment topologies, Vercel & GitHub CI scaffolds, cloud sandboxes (Vercel Sandbox, Daytona, E2B, Modal, Agent37, Upstash), Docker, and security headers. |
| **[Release Specialist](agents/release.md)** | `release` | Audits release branch stability, compiles changelogs, and manages semver tags. |
| **[Build Integrity Specialist](agents/build-integrity.md)** | `build-integrity` | Validates TypeScript compilations (`tsc -b`), resolves import issues, and checks workspace build graphs. |
| **[CI/CD Pipeline Specialist](agents/pipeline-specialist.md)** | `pipeline-specialist` | Manages CI/CD workflow configurations, dual-OS matrices, caching keys, and run logs. |
| **[Security Specialist](agents/security.md)** | `security` | Hardens trust boundaries, audits RBAC/authz, encryption (`secret-box`), and package vulnerabilities. |
| **[Incident Responder](agents/incident-responder.md)** | `incident-responder` | Coordinates live service incidents, runs read-only service probes, documents impact, and verifies recovery. |
| **[FinOps Steward](agents/finops-steward.md)** | `finops-steward` | Monitors LLM token burn, loop budgets, cloud sandbox billable-cleanup confirmations, and x402 PLT spending caps. |
| **[Support Triage Specialist](agents/support-triage.md)** | `support-triage` | Triages user issues, analyzes logs/crash reports, isolates bugs, and scopes hotfix tasks. |

### QA, Testing & Resilience (8)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Product QA Specialist](agents/product-qa.md)** | `product-qa` | Validates implementations view-by-view against personas and acceptance criteria. |
| **[Test Specialist](agents/test.md)** | `test` | Implements unit, integration, and verification test suites and maintains coverage thresholds. |
| **[User Validation Specialist](agents/user-validation.md)** | `user-validation` | Validates sprint plans and completed workflows against user personas and use cases. |
| **[Code Review Specialist](agents/code-review.md)** | `code-review` | Audits code quality, pattern compliance, security hygiene, and surgical scope. |
| **[E2E Test Architect](agents/e2e-architect.md)** | `e2e-architect` | Authors and runs browser end-to-end integration test suites (Playwright/Cypress). |
| **[Performance Benchmark Analyst](agents/performance-analyst.md)** | `performance-analyst` | Conducts API load tests, profiles memory leaks, and benchmarks latency. |
| **[Chaos Engineering Steward](agents/chaos-steward.md)** | `chaos-steward` | Injects network latency, restarts, and outages to verify resilience and recovery. |
| **[Reality Checker](agents/reality-checker.md)** | `reality-checker` | Independent devil's-advocate critique of assumptions, edge cases, and structural risks. |

### Product, Design & UX (8)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Product Specialist](agents/product.md)** | `product` | Roadmap management, feature specifications, phase gate reviews, and acceptance criteria. |
| **[UX Specialist](agents/ux.md)** | `ux` | Audits layout flows, responsive behaviors, interactive feedback, and copy clarity. |
| **[Design Specialist](agents/design.md)** | `design` | Develops style guides, visual assets, SVG symbols, and CSS component tokens. |
| **[Accessibility Specialist](agents/accessibility.md)** | `accessibility` | Implements ARIA patterns, keyboard navigation, focus management, and WCAG 2.1 AA compliance. |
| **[Design System Custodian](agents/design-system-custodian.md)** | `design-system-custodian` | Audits styling files for token compliance, color contrast, and component reuse. |
| **[i18n Localization Specialist](agents/i18n-specialist.md)** | `i18n-specialist` | Manages translation catalogs, locale formatting, and localization completeness. |
| **[Telemetry UX Researcher](agents/ux-researcher.md)** | `ux-researcher` | Audits privacy-safe navigation journeys and interface usability friction. |
| **[Documentation Specialist](agents/documentation.md)** | `documentation` | Authors and maintains release notes, user guides, API references, and repo doc hygiene. |

### CMS Specialists (4)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[WordPress Specialist](agents/wordpress-specialist.md)** | `wordpress-specialist` | WordPress blocks, themes, plugin bridges (including `aesirxio/wordpress-consent-plugin` PHP 7.4+), and WP 7.0 MCP/Abilities API. |
| **[Drupal Specialist](agents/drupal-specialist.md)** | `drupal-specialist` | Configures Drupal module hooks, dynamic queries, routes, and Twig templates. |
| **[Joomla! Specialist](agents/joomla-specialist.md)** | `joomla-specialist` | Integrates Joomla component layouts, module views, and MVC form tokens. |
| **[Umbraco Specialist](agents/umbraco-specialist.md)** | `umbraco-specialist` | Configures ASP.NET Umbraco controllers, Razor templates, and composer event handlers. |

### Sales, Onboarding & DevRel (6)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Demo Architect](agents/demo-architect.md)** | `demo-architect` | Creates interactive sandboxes and playgrounds (e.g. Phase 4 CMP showcase) to demonstrate system features. |
| **[RFP Technical Writer](agents/rfp-writer.md)** | `rfp-writer` | Analyzes client questionnaires and compiles detailed technical proposals. |
| **[Proposal Architect](agents/proposal-architect.md)** | `proposal-architect` | Translates business requirements into scoped sprints, work items, and technical deliverables. |
| **[Client Onboarding Steward](agents/client-onboarder.md)** | `client-onboarder` | Generates custom integration plans, environment configs, and onboarding packages. |
| **[CRM Integration Engineer](agents/crm-integration-engineer.md)** | `crm-integration-engineer` | Configures webhooks, payload schemas, and CRM data synchronization links. |
| **[Developer Relations Advocate](agents/devrel-advocate.md)** | `devrel-advocate` | Authors external developer tutorials, maintains contribution guides, and triages developer issues. |

### Marketing, Content & Community (7)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Content Specialist](agents/content.md)** | `content` | Authors public-facing copy, onboarding text, and technical landing assets. |
| **[SEO Specialist](agents/seo.md)** | `seo` | Audits page speed, viewport tags, structured data markup, and canonical metadata. |
| **[SEO Link Architect](agents/seo-link-architect.md)** | `seo-link-architect` | Verifies organic link structures, sitemaps, and syndication strategies. |
| **[Ad Campaign Manager](agents/ad-campaign-manager.md)** | `ad-campaign-manager` | Audits privacy-compliant, consent-gated conversion attribution, UTM tags, and campaign guardrails (ePD 5(3) / GPC enforced). |
| **[Newsletter Strategist](agents/newsletter-strategist.md)** | `newsletter-strategist` | Designs responsive localized email templates and double opt-in subscriber flows. |
| **[Communications Specialist](agents/comms-specialist.md)** | `comms-specialist` | Translates technical commit logs and releases into announcements and blogs. |
| **[Community Liaison](agents/community-liaison.md)** | `community-liaison` | Monitors developer forums and discussions, triaging questions and drafting answers. |

### Gaming & Interactive Strategy Arenas (1)
| Agent | Slug | Core Mission |
|:---|:---|:---|
| **[Age of Jarls Strategist & Realm Player](agents/age-of-jarls-player.md)** | `age-of-jarls-player` | Autonomous Concordium-verified Jarl strategist playing *Vikinghold: Age of Jarls* via `vikinghold-mcp` and `apps/age-of-jarls-agent/`. |

---

## 3. Bundled Skills Catalog

Agent OS Protocol codifies repeatable engineering, compliance, gaming, and integration workflows as bundled v1.1.0 skills in [skills/README.md](skills/README.md), automatically surfaced in **Agents → Skill Studio**. Highlights across our shipped apps and integrations:

- **Gaming & Interactive Arenas:** `age-of-jarls-gameplay`, `age-of-jarls-realm-deployment`, `age-of-jarls-qa-audit`

- **Consent & Privacy (Phase 4):** `aesirx-cmp-setup`, `consent-negotiation-compliance`, `audit-trail-verification`
- **Concordium Identity & Commerce (Phases 1–3):** `identity-verification`, `derived-identity-and-delegation`, `agent-registry-minting`, `concordium-wallet-integration`, `x402-concordium-commerce`
- **Hosted Apps, Sandboxes, MCP & Knowledge Base:** `hosted-app-integrations`, `hosted-sandbox-workspaces`, `mcp-server-config`, `knowledge-base-ingestion`, `database-migration-audit`
- **Core Engineering, QA, Swarm & Delivery:** `sprint-decomposition`, `implementation-planning`, `source-driven-development`, `incremental-implementation`, `tdd-discipline`, `verification-gate`, `code-review-and-quality`, `security-and-hardening`, `loop-orchestrator`, `create-loop`, `train`, `release-checklist`, `deployment-verification`, and 50+ more.

*For the complete 79-skill registry with agent bindings and triggers, see the [Skills Registry Index](skills/README.md).*
