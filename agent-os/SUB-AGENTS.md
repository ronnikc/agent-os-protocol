# SUB-AGENTS — Agent OS Protocol Sub-Agent System

> **Last updated:** 2026-12-05 (v1.2.0 — **68-agent roster** across 9 departments + **79 bundled skills** in Skill Studio)
> **Purpose:** Sub-agent orchestration system — roster structure, routing rules, parallelism constraints, crash prevention, prompt template, verification rules, and common error patterns.
> **When to update:**
> - New sub-agent type added or retired (keep synced with `agent-os/sub-agents/agents/`, `agent-os-panel/agents-list.json`, `agent-os/sub-agents/README.md`, and `apps/website/index.html`)
> - Parallelism, context management, or routing rules change
> - New agent error patterns discovered

> **Companion files:**
> - **[sub-agents/README.md](sub-agents/README.md)** — Complete 68-agent directory with links to every definition
> - **[sub-agents/skills/README.md](sub-agents/skills/README.md)** — Complete 79-skill registry (v1.1.0 layered format)
> - **[agent-os-panel/presets.json](../agent-os-panel/presets.json)** — 11 starter team presets (`starter-solo`, `privacy-cmp`, `commerce-identity`, `hosted-apps-ops`, `platform`, …)
> - **CLAUDE.md** — Repo structure, build commands, verification scripts
> - **MEMORY.md** — Root memory (non-negotiables)

---

## System Overview

The sub-agent system provides **68 specialized agents** and **79 bundled skills** that run locally (via Agent OS Panel + Relay) or across a hosted Swarm Lobby. Each agent has:

1. **Definition file** — Role, owned docs/source, skills, rules, and verification evidence (`agent-os/sub-agents/agents/<slug>.md`)
2. **Bundled & trained skills** — Reusable v1.1.0 capability modules (`agent-os/sub-agents/skills/<slug>/SKILL.md`, surfaced in Skill Studio)
3. **Diaries & memories** — Persistent recall (`agent-os/sub-agents/<agent>/diary.md` and `agent-os/sub-agents/memories/`)

### Design principles

- **Spec-driven.** Every agent reads its owned specs and source types before writing code.
- **Minimal context.** Load only definition + matching skills (max 2–3) + relevant diary/memory entries.
- **Learn and evolve.** Post-merge hooks and Skill Studio refinement proposals continuously improve quality.
- **Fail safely.** Secret redaction, preview-first mutations, worktree isolation, and explicit verification gates prevent silent breakage.

---

## Agent Roster (68 Specialists)

See **[sub-agents/README.md](sub-agents/README.md)** for full descriptions and links to every agent definition.

| Department | Count | Agent Slugs |
|---|---:|---|
| **Core Coordination & Governance** | 5 | `boss-agent`, `planning`, `sprint-gate-enforcer`, `lobby-dispatcher`, `scrum-coordinator` |
| **Platform, Identity, Privacy & Commerce** | 11 | `identity`, `commerce-payments`, `privacy-engineer`, `mcp-architect`, `lobby-architect`, `runtime-adapter`, `integration-reliability-engineer`, `ui-assist`, `ui-assist-integration`, `training`, `domain-specialist` |
| **Core Engineering & Data** | 11 | `backend`, `frontend`, `api`, `mobile-specialist`, `database-administrator`, `data-pipeline-engineer`, `tech-debt-steward`, `graph-navigator`, `research`, `developer-experience-engineer`, `agent-evaluation-engineer` |
| **DevOps, Security & Operations** | 8 | `infrastructure`, `release`, `build-integrity`, `pipeline-specialist`, `security`, `incident-responder`, `finops-steward`, `support-triage` |
| **QA, Testing & Resilience** | 8 | `product-qa`, `test`, `user-validation`, `code-review`, `e2e-architect`, `performance-analyst`, `chaos-steward`, `reality-checker` |
| **Product, Design & UX** | 8 | `product`, `ux`, `design`, `accessibility`, `design-system-custodian`, `i18n-specialist`, `ux-researcher`, `documentation` |
| **CMS Specialists** | 4 | `wordpress-specialist`, `drupal-specialist`, `joomla-specialist`, `umbraco-specialist` |
| **Sales, Onboarding & DevRel** | 6 | `demo-architect`, `rfp-writer`, `proposal-architect`, `client-onboarder`, `crm-integration-engineer`, `devrel-advocate` |
| **Marketing, Content & Community** | 7 | `content`, `seo`, `seo-link-architect`, `ad-campaign-manager`, `newsletter-strategist`, `comms-specialist`, `community-liaison` |

---

## Agent Routing Rules

### 1. Single-focus tasks

Route directly to the owning specialist:
- **Consent negotiation, ePD 5(3), IEEE 7012 MyTerms, W3C GPC/CCPA, AesirX CMP audits** → `privacy-engineer` (`consent-negotiation-compliance`, `aesirx-cmp-setup`)
- **Concordium x402 PLT payments, x401 proofs, facilitator, escrow, spending ledger** → `commerce-payments` (`x402-concordium-commerce`)
- **Agent Cards, CIS-8004 minting, EUDI PID SD-JWT VCs, Derived Passkeys, Delegations, RCUK** → `identity` (`identity-verification`, `derived-identity-and-delegation`, `agent-registry-minting`)
- **MCP servers (`lobby-mcp-server`, `registry-mcp`, `aesirx-cmp-mcp`) & multi-IDE configs** → `mcp-architect` (`mcp-server-config`)
- **Apps Tab owner-connected integrations (Slack, Discord, Telegram, GitHub App, Vercel, Supabase, dreambase)** → `lobby-architect` + `infrastructure` (`hosted-app-integrations`)
- **Disposable cloud sandboxes (Vercel Sandbox, Daytona, E2B, Modal, Agent37, Upstash) & recovery** → `integration-reliability-engineer` + `infrastructure` (`hosted-sandbox-workspaces`)
- **Knowledge Engine (`@agent-os/knowledge-engine`), KB sync, Google Drive Picker** → `data-pipeline-engineer` (`knowledge-base-ingestion`)
- **CLI/API runtimes (Claude CLI, Codex CLI, Gemini CLI) & BYOK model providers** → `runtime-adapter`
- **SQLite lobby store or Supabase Postgres migrations & RLS** → `database-administrator` (`database-migration-audit`)
- **WordPress themes/plugins & `aesirxio/wordpress-consent-plugin` PHP 7.4+ bridges** → `wordpress-specialist` (`aesirx-cmp-setup`, `cms-plugin-integration`)
- **Live service outages / x402 testnet 503 triage** → `incident-responder`
- **Token burn, loop cost caps, sandbox cleanup billing, x402 spend caps** → `finops-steward`
- **Dependency blast radius / "what depends on file X?"** → `graph-navigator`
- **Multi-session coordination & Loop Mode execution** → `boss-agent` (`loop-orchestrator`)
- **WCAG 2.1 AA accessibility review** → `accessibility`
- **Fresh-install onboarding & first-task diagnostics** → `developer-experience-engineer`

### 2. Cross-cutting tasks (lead + reviewer pattern)

| Task type | Lead agent | Reviewer / coordinating agents |
|-----------|-----------|-------------------------------|
| New full-stack feature | `planning` decomposes → `backend` + `frontend` | `security`, `accessibility`, `test`, `code-review` |
| Consent / CMP / Privacy feature | `privacy-engineer` | `security`, `frontend` or `wordpress-specialist`, `commerce-payments` (if x402 paywall) |
| Concordium Identity or x402 Commerce | `identity` or `commerce-payments` | `integration-reliability-engineer`, `security`, `finops-steward` |
| New MCP server or tool | `mcp-architect` | `api`, `security`, `developer-experience-engineer` |
| Hosted Apps Tab or Sandbox provider | `lobby-architect` or `infrastructure` | `integration-reliability-engineer`, `security`, `finops-steward` |
| KB ingestion / Google Drive sync | `data-pipeline-engineer` | `privacy-engineer`, `database-administrator`, `security` |
| Trainable domain pack | `domain-specialist` | `training`, `user-validation` |
| Release preparation | `release` | `documentation`, `build-integrity`, `test` |

### 2a. Graph Navigator — first choice for cross-file research (R-31)

Before fanning out broad grep/research agents for dependency questions ("where is X used?", "what depends on file Y?", "what is the blast radius of Z?"), run `graph-navigator` against `agent-os/graph.json` first. If the graph doesn't cover the file type (e.g. Markdown cross-links, CSS, PHP), note the one-line justification before using grep fallback.

### 3. Mandatory agent coordination triggers

| Change type | Lead agent | Must coordinate with | Why |
|-------------|-----------|---------------------|-----|
| Package contract / shared type change | `backend` / `api` | `build-integrity` + `test` | Downstream packages and verify scripts must compile cleanly (`npx tsc -b`) |
| Agent definition or skill added/edited | Owning agent | `documentation` + `release` | Keep `agents-list.json`, `SUB-AGENTS.md`, `sub-agents/README.md`, `skills/README.md`, and `apps/website/index.html` in sync (`verify-launch` + `verify-ui` enforce parity) |
| Consent or tracking UI change | `frontend` / `ad-campaign-manager` | `privacy-engineer` + `accessibility` | Fail-closed ePD 5(3) / GPC gating and WCAG 2.1 AA compliance |
| Hosted provider or facilitator change | `infrastructure` / `commerce-payments` | `integration-reliability-engineer` | Lost-response recovery, idempotency, and confirmed cleanup fixtures |

---

## Parallelism & Context Hygiene

| Rule | Limit | Rationale |
|------|-------|-----------|
| Max parallel agents (write tasks) | **4** | Prevents context pressure and overlapping edits; use Git worktree isolation for parallel writers |
| Max parallel agents (read-only research) | **4** | Keeps synthesis clean and fast |
| Target skill footprint | **≤ 1,500 tokens** (`≤ 16 KB`) | Enforced by Skill Studio linter (`validateSkillRecord`) |
| Agent prompt overhead | **< 2,000 tokens** | Link to files rather than inlining full specs |

---

## Orchestrator Verification (Non-Negotiable)

After every agent completes work, the orchestrator MUST verify directly:

1. **Type-check the monorepo:** `npx tsc -b` (zero errors across all workspaces).
2. **Run targeted + full verification suites:** `npm run verify-all` (or the relevant subset during iteration, then full `verify-all` before merge — dual-OS CI runs `ubuntu-latest` and `windows-latest`).
3. **Never accept "pre-existing error" without independent verification** via `git log` / `git blame`.
4. **Never commit unverified output** or expose secrets/credentials in code, skills, or logs.

---

## Agent Prompt Template & Diary Injection

Any spawn path that constructs an agent prompt (Panel, UI Assist, Relay, scheduled runs) queries:

```
GET /api/memory/spawn-prompt?agent=<slug>
```

(or falls back to `bash agent-os/scripts/render-spawn-prompt.sh <slug>`) to prepend the agent's own `diary.md` + routed peer diaries within the 800-token L1 budget.

```markdown
You are the [AGENT NAME] for Agent OS Protocol.

## Your role
[1-2 sentence focus description]

## Craft discipline
- Plan briefly before editing. State assumptions clearly.
- Surgical scope: every changed line traces to the task.
- Define success criteria before starting and verify against them before returning.

## Before starting
1. Read your definition: `agent-os/sub-agents/agents/[slug].md`
2. Read matching skills (max 2-3): `agent-os/sub-agents/skills/[skill-slug]/SKILL.md`
3. Read real source types and contracts before writing code or mocks — never guess field names.

## Task
[SPECIFIC TASK DESCRIPTION]

## Self-Verification Gate (BLOCKING)
Run `npx tsc -b` and the relevant `npm run verify-*` suites. Report exact command outputs; do not return with failing checks.
```

---

## Evolving the System

### Adding or revising an agent
1. Create or edit `agent-os/sub-agents/agents/<slug>.md` (keep cited skill paths valid under `agent-os/sub-agents/skills/`).
2. Sync `agent-os-panel/agents-list.json` and update `agent-os-panel/presets.json` if adding to a team preset.
3. Update `agent-os/SUB-AGENTS.md`, `agent-os/sub-agents/README.md`, and the roster cards/counts in `apps/website/index.html`.
4. Run `npm run verify-launch` and `npm run verify-ui` to verify 100% parity.

### Adding or revising a bundled skill
1. Create or edit `agent-os/sub-agents/skills/<slug>/SKILL.md` in v1.1.0 layered format (≤ 1,500 tokens, zero secrets, `When to use`, `## Workflow`, `## Quality Gate`).
2. Update `agent-os/sub-agents/skills/README.md` and the website Skills Catalog (`apps/website/index.html`).
3. Reference the skill in relevant agent definitions and validate via `validateSkillRecord` + `npm run verify-launch`.
