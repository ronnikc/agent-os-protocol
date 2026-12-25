<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Protocol — Engineering Roadmap (`v6.6.0` → `v7.0.0`, Phases 43–47)

**Document Type:** Documentation-Only Planning Specification (No product code edits, version bumps, signing submissions, tags, payments, or deployments are authorized by this planning PR.)  
**Verified `main` Baseline (Phase 47 Scope Expansion):** `1ce52f484c40a9b6d0c39345351b5e29c84e23a9` (after `#802` and `#803`, `package.json` frozen at `6.6.0`; reconciles pending Sprint `44.0.5` remediation PR `#804` prior to Phase 45–47 execution)  
**Detailed Phase Specs:** [`docs/phase-43/README.md`](phase-43/README.md) · [`docs/phase-47/README.md`](phase-47/README.md) · [`Signed Release Engineering`](phase-47/signed-release-engineering.md) · [`Provider Integration Checklist`](phase-43/provider-integration-checklist.md) · [`Release Evidence Ledger`](phase-43/release-evidence-ledger.md) · [`Traceability Matrix (CSV)`](phase-43/traceability-matrix.csv) · [`Evidence Register (CSV)`](phase-43/evidence-register.csv)

---

## 1. Mission, Architectural Baseline & Permanent Boundaries

This roadmap defines the complete five-release engineering sequence from **`v6.6.0` (Phase 43)** through **`v7.0.0` (Phase 47)** across **30 named sprints** (`43.0.0`–`43.0.7`, `44.0.1`–`44.0.5`, `45.0.1`–`45.0.5`, `46.0.1`–`46.0.5`, `47.0.0` [Work Packages A/B/C] + `47.0.1`–`47.0.6`; work packages do not inflate the numbered sprint count) and **20 end-to-end traceability items (`T01`–`T20`)**. Every capability builds cleanly on Agent OS Protocol's existing packages under `packages/` and 3 standalone SDKs under `sdks/` (`python`, `go`, `rust`) without rebuilding shipped runtimes, providers, stores, or sandboxes.

### Preserved Shipped Foundation (Reused, Not Rebuilt)
- **CLI & Protocol Adapters (`packages/adapters/src/`):** `claude-cli.ts`, `codex-cli.ts`, `gemini-cli.ts`, `acp-client-adapter.ts`, `api-runtime.ts`, `local-api-runtime.ts`, `unified-mcp-gateway.ts`, `resource-meter.ts`.
- **Model Providers (`packages/providers/src/`):** `anthropic-compatible.ts`, `openai-compatible.ts`, `gemini-compatible.ts`, `xai-compatible.ts` (Grok), `local-offline.ts`, `local-model-service-manager.ts`, `managed-model-server.ts`, `hybrid-tier-router.ts`.
- **Sandbox, Governance, Memory & Forge:** `packages/local-sandbox/`, `packages/governance-bridge/`, `packages/protocol-core/`, `packages/forge/`, `packages/memory/`, `packages/loop/`, `packages/lobby-server/`, `apps/lobby-web/panel/`, `apps/workbench-ui/`, `apps/wallet-signer/`, `apps/website/`.

### Permanent Invariants
- **License & Provenance:** Apache-2.0 (`SPDX-License-Identifier: Apache-2.0`). All designs are original first-party specifications. If any third-party open-source dependency is introduced during implementation, its exact license, provenance, attribution, and NOTICE obligations must be honored and never removed.
- **UX & Security Standards:** Root [`DESIGN.md`](../DESIGN.md) (*Progressive disclosure*, *Confidence before commitment*, *Recovery by design*), strict CSP (`script-src 'self'`, `script-src-attr 'none'`, zero inline scripts/handlers/eval), zero classic `agent-os-panel/` (`legacyRetired: true`), authoritative server-side 6-role RBAC, owner-controlled credentials, isolated Agent Wallet origin (`https://wallet.agent-os-protocol.com/`), **Browse only · $0** defaults, and cryptographic `DecisionReceipt` approval semantics.
- **Locked Documents & Draft PRs Preserved Untouched:** `docs/phase-38/` through `docs/phase-42/` remain unmodified. Draft PRs `#647` (x402 delivery-recovery conformance) and `#781` (Fizzl Testnet integration) remain untouched in draft unless separately authorized by the Owner.
- **Independent Review, Automatic `main` Deploy & Release Authorization Gate:** `.github/workflows/deploy.yml` runs automatically on pushes to `main` touching deployed site paths (with no separate staging host currently provisioned; if staging is desired prior to production auto-deploy, it must be provisioned and wired into `deploy.yml` before implementation). Consequently, **routine approved sprint merges** (`package.json` frozen at pre-release version) MUST be pre-gated by `[CI-FIXTURE]` + `[CANDIDATE-BROWSER]` and verified with routine post-merge `[DEPLOYED-PROBE]` checks, and are strictly distinguished from the **Owner-authorized release cut** (version bump, `CHANGELOG.md`, git tag `v6.6.0`–`v7.0.0`, desktop installers, SDK publishes, and public release announcement), which executes ONLY after Astra's independent review, consolidated remediation PR, and separate explicit Owner authorization.
- **Owner Physical Laptop Testing Is Post-Release (NOT a Release Gate):** The Owner will install and run full personal physical laptop testing (AMD Ryzen AI Max+ 392 Windows laptop, Radeon 8060S, 64 GB RAM — detecting actual hardware and available memory at runtime — with named roster agents plus local specialist models) **after `v7.0.0` is cut and released**. That post-release evaluation must never block any sprint or release cut, and no release report may claim physical owner-machine or personal-account testing succeeded prior to execution.

---

## 2. Five-Release, 30-Sprint Master Ledger

| Release / Phase | Sprint Count | Must Deliver | Key Operator Outcome |
|---|---:|---|---|
| **`v6.6.0` / Phase 43** | 8 (`43.0.0`–`43.0.7`) | Folded `#795` baseline; canonical unified Threads & Per-Thread Boss (`inherit` / `assigned` / `none`), bounded pagination throughout + Owner bounded export, non-destructive archiving; exact 6-role × Public/Private × cross-thread RBAC (`4 / 6 / 10` grouped Hosted sidebar); first-class `Plan & Sprints` (Kanban, Phases/Gantt, Scheduled/Loop), `Files & Code` (Repo Explorer, Code Viewer, CI, UI Assist), `Memory & KB` (Hosted Living Memory + opt-in sanitized repo sync + KB query), `Skills Studio`, `Identity & DIDs`; Desktop Thread parity & runtime profile assignment; 25,000+ event performance benchmark. | Unified daily operational workspace across Web Panel and Desktop App |
| **`v6.7.0` / Phase 44** | 5 (`44.0.1`–`44.0.5`) | Official **Google Antigravity (`agy` / ACP)** integration for entitled Gemini 4 Neon accounts (preserving legacy Gemini CLI & Gemini Developer API separately); first-class **Meta Muse Standard** (`api.meta.ai/v1`); refreshed existing **xAI/Grok** integration; explicit runtime/account/auth/billing separation across Antigravity, legacy Gemini, Claude, Codex, ACP & Local (zero silent billing switches); 1-command zero-Docker OS sandbox including genuine Windows security boundary; 2-line drop-in `govern()` SDK (TS/Python/Go/Rust) & `agent-os wrap`; 4-track Adaptive Delivery workflows (`Inception → Construction → Operations`). | Broader provider choice, low-friction safe adoption, and structured delivery |
| **`v6.8.0` / Phase 45** | 5 (`45.0.1`–`45.0.5`) | Dual `Boss-Led` & `Self-Organizing Swarm` coordination; Shared Context Blackboard (claims, file leases, verified findings, revision-scoped dead-end registry); composable defensive Security Lab (`Probes × Buffs × Detectors`); Forge `REDTEAM_REGRESSION_BLOCKED` promotion gate & scoped Service/Marketplace evaluation receipts; Agent SRE safety error budgets, automatic capability narrowing, 3-tier monotonic policy hierarchy, chaos presets & evidence-linked OWASP Agentic Top 10 dashboard. | Governed decentralized coordination at scale and continuous security assurance |
| **`v6.9.0` / Phase 46** | 5 (`46.0.1`–`46.0.5`) | Golden Snapshot Pool (true CoW/overlay/copy isolation — never mutable hardlinks) + pluggable remote runner contract; 2–6 contender real-repo Multi-Model Shootout Arena; snapshot-backed real-repo Agentic GRPO/QLoRA Learning Gym in Forge; transactional 1-click harness migration (`agent-os migrate` + onboarding importer). | Fast reproducible sandboxes, objective model comparison, private model learning & effortless migration |
| **`v7.0.0` / Phase 47** | 7 (`47.0.0` [WP A/B/C], `47.0.1`–`47.0.6`) | First-class **Projects** (`47.0.0`: domain/stores/root+child Threads/scope resolver [WP A], roster-based Project Boss orchestration/Task DAG/Requests/Hosted+Desktop UX [WP B], scoped `project:<id>` shared context & controlled Forge dataset/learning loop [WP C]); 60-second target first-run experience (Web + Desktop incl. Projects); platform-wide polish, WCAG AA & measured multi-project + 25k-event budgets; optional owner-gated commerce (`#647`/`#781`, never blocking `7.0.0`); factual Public Proof Pack & website overhaul; separate Windows Authenticode & macOS Developer ID / notarization release pipeline (`E47-07`); full-platform Astra independent audit + fix sprint; separately authorized signed `v7.0.0` release & live verification. | Complete daily-driver flagship release with Projects orchestration, controlled project learning, and trusted distribution |

---

## 3. Phase 43 (`v6.6.0`) — Summary & Links

Phase 43 (`v6.6.0`) is fully specified sprint-by-sprint in [`docs/phase-43/`](phase-43/README.md):
- [`sprint-43.0.0.md`](phase-43/sprint-43.0.0.md) — Folded `#795` (`2514a5bf`) Baseline Verification
- [`sprint-43.0.1.md`](phase-43/sprint-43.0.1.md) — Unified Thread Protocol, Complete Per-Thread Boss Contract (`inherit` / `assigned` / `none`), Safe `#general` Compatibility, Scoped Routing, Independent Permissions, Revocation, Migration & Restart Recovery (`T01`)
- [`sprint-43.0.2.md`](phase-43/sprint-43.0.2.md) — Hosted Web Panel 2-Pane `Threads` Workspace & Complete 6-Role Grouped Sidebar (`4 / 6 / 10`) (`T01`, `T02`)
- [`sprint-43.0.3.md`](phase-43/sprint-43.0.3.md) — Hosted Web Panel First-Class `Plan & Sprints` (`Kanban`, `Phases & Gantt`, `Scheduled & Loop`) (`T03`)
- [`sprint-43.0.4.md`](phase-43/sprint-43.0.4.md) — Hosted Web Panel First-Class `Files & Code`, `Memory & KB`, `Skills Studio` & `Identity & DIDs` (`T04`, `T05`)
- [`sprint-43.0.5.md`](phase-43/sprint-43.0.5.md) — Installed Desktop Panel Unified Threads, Per-Thread Boss & Existing Runtime Assignment (`T01`)
- [`sprint-43.0.6.md`](phase-43/sprint-43.0.6.md) — Cross-Surface Verification, **25,000+ Event** & 5,000-Event Workloads (`p50`/`p95` Timings, Pagination & Resource Usage), Compatibility & Docs (`T01`–`T05`)
- [`sprint-43.0.7.md`](phase-43/sprint-43.0.7.md) — Astra Independent Review, Remediation PR & Separately Authorized `v6.6.0` Release

---

## 4. Phase 44 (`v6.7.0`) — Universal Providers, Native Containment, Governance SDK & Adaptive Delivery

### Sprint `44.0.1` — Official Antigravity (`agy`/ACP) for Gemini Neon, Meta Muse Standard (New), xAI/Grok Refresh & Provider/Auth/Billing Clarity (`T06`, `T07`)
- **Official Google Antigravity (`agy` / ACP) Integration (`packages/adapters/src/antigravity-acp.ts`):**
  - First-class adapter (`id: 'antigravity-agy'`) built on shipped `acp-client-adapter.ts` invoking official **`agy acp`** (JSON-RPC 2.0 over stdio) and headless **`agy -p --output-format stream-json`** for entitled **Gemini 4 Neon** (and Carbon/Hydrogen) accounts (Personal paid Google AI Pro/Ultra, Google Workspace Team Standard/Premium & Workspace PAYG via `gemini.admin.google.com`, Enterprise SSO, or Google Cloud Project PAYG / Gemini Enterprise).
  - Reuses the user's own local `agy` / `agy acp --login` session strictly on Desktop (truthfully labeled Desktop-only in Hosted Web Panel — never scraping or transferring local Google/Workspace credentials to cloud).
  - **Explicitly preserves legacy `gemini-cli` (`@google/gemini-cli`) AND Gemini Developer API (`packages/providers/src/gemini-compatible.ts`, `GEMINI_API_KEY`) as separate routes** — never conflating or silently switching billing modes between Antigravity account quota, legacy Gemini CLI, and metered `GEMINI_API_KEY` API billing.
  - Wired across Desktop runtime selection, CLI `agent-os doctor`, First-Launch Onboarding (`47.0.1`), Shootout Arena (`46.0.2`), and [`provider-integration-checklist.md`](phase-43/provider-integration-checklist.md).
- **First-Class Meta Muse Standard (`packages/providers/src/meta-muse-compatible.ts`):**
  - Full first-class provider registration (`id: 'meta-muse-compatible'`, aliases `meta`, `muse`) — never a hidden generic alias.
  - Official Meta Model API Standard transport (`https://api.meta.ai/v1`, Bearer token via `META_API_KEY` with `MODEL_API_KEY` compatibility fallback), supporting `/v1/chat/completions`, `/v1/responses`, and live `/v1/models` discovery (`listMetaMuseModels`).
  - Fail-closed destination/SSRF guard: keys transmit ONLY to `https://api.meta.ai` (port `443`, no userinfo) unless `META_ALLOW_CUSTOM_BASE_URL=1` + verified public HTTPS host; keys scrubbed from all logs/errors.
  - Official Standard model families (`muse-wonder-1.0`, `muse-spark-1.3`, `muse-ember-1.1`); live `/v1/models` discovery wins over static curated Standard fallbacks. Retired Muse Contributor API IDs are excluded everywhere.
  - End-to-end wiring across `@agent-os/providers`, `@agent-os/adapters` (`api-runtime.ts`, `local-api-runtime.ts`, `resource-meter.ts`), `packages/lobby-server` (`provider-models-route.ts`, encrypted key custody), `bin/agent-os.mjs` (`agent-os doctor`), Hosted Panel Provider Keys & Start Agent, Desktop Settings, Thread Composer, Onboarding (`47.0.1`), and Shootout Arena (`46.0.2`).
- **Existing xAI / Grok Refresh (`packages/providers/src/xai-compatible.ts`):**
  - Preserve existing `XaiCompatibleProvider` (`v5.4.0`) and its fail-closed `https://api.x.ai` SSRF guard.
  - Refresh live discovery, verified curated fallback metadata/context windows (no speculative unverified versions or prices), and wire xAI/Grok cleanly into Hosted Panel Provider Keys, Start Agent, Desktop Settings, Onboarding, and Shootout picker.
- **Explicit Multi-Provider Auth, Billing & Data Boundaries:**
  - Preserve existing `claude-cli.ts`, `codex-cli.ts`, `gemini-cli.ts`, `acp-client-adapter.ts`, and `local-model-service-manager.ts` (`ollama`, `lmstudio`, `unsloth`).
  - See [`provider-integration-checklist.md`](phase-43/provider-integration-checklist.md) for the complete Hosted vs Desktop auth/billing matrix. Never confuse an API with a local CLI/ACP harness or a user nickname (`Neon`, `Astra`); never scrape or reuse subscription OAuth tokens; show unsupported provider/account states truthfully; **never silently switch billing modes or fall back from a local (`$0`) or CLI/Antigravity profile onto a chargeable cloud API**.
  - Add rate-limit/reset visibility, controlled opt-in fallback, resource ceilings, per-provider scope, and cancellation/interruption/resume tests.
- **Verification (Simulated vs. Live Split):** `verify-phase44-providers.ts` runs deterministic simulated loopback HTTP + mocked ACP stdio discovery/error tests (`[CI-FIXTURE]`), native `agent-os doctor` binary-probe checks where supported (`[NATIVE-CANDIDATE]`), and strictly separate opt-in live `/v1/models` smoke checks (`[AUTH-PROVIDER-LIVE]`) only when dedicated non-personal test credentials are configured.

### Sprint `44.0.2` — One-Command Zero-Docker OS Sandbox (macOS, Linux & Genuine Windows Boundary) (`T08`)
- **CLI & Declarative Policy (`bin/agent-os.mjs`, `packages/local-sandbox/src/cli-sandbox.ts`):**
  - Deliver `agent-os sandbox [--profile strict|workspace|network-readonly] [--policy .agent-os/sandbox-policy.json] [--explain] -- <cmd...>` and `agent-os run --sandbox ...` wrapping external CLIs, MCP servers, or build commands with recursive child-process inheritance and `CredentialIsolatingProxy`.
  - Desktop **Per-Thread Sandbox Policy Card** displaying exact writable paths, masked secrets (`.env`, `~/.ssh`, `~/.aws`), allowed network domains, and operator-authorized scoped exceptions (which can never widen a parent restriction).
- **Genuine Cross-OS Confinement:**
  - **macOS:** `sandbox-exec` Seatbelt profile + egress proxy + zero-credential env.
  - **Linux:** `bubblewrap` (`bwrap`) mount/user/net namespace isolation + egress proxy + zero-credential env.
  - **Windows (`packages/local-sandbox/src/windows-appcontainer.ts`):** Implement a genuine Windows OS read/egress boundary using **Windows AppContainer** (`CreateAppContainerProfile` + explicit capability SIDs with zero `internetClient`/`privateNetworkClientServer` capability by default + explicit workspace ACL grant) combined with **Windows Job Objects** (process-tree teardown, memory/CPU/process caps) and credential proxy — or explicit Tier-2 container/WSL2 driver when selected. **Explicitly document enforceable host boundaries and fail closed if strict read/egress isolation is requested on a host lacking supported OS enforcement** (never claim Job Objects + Low Integrity alone enforce read/egress isolation).
- **Verification:** `verify-phase44-instant-sandbox.ts` (`[CI-FIXTURE]` + `[NATIVE-CANDIDATE]` across Linux, macOS, and Windows runners testing actual file-read denial, egress denial, and child-tree cleanup on disposable fixtures).

### Sprint `44.0.3` — 2-Line Drop-In Governance SDK & External Harness Wrapper (`T09`)
- **Unified Policy Contract Across 4 Languages (`packages/governance-bridge/src/govern.ts`, `sdks/python/`, `sdks/go/`, `sdks/rust/`):**
  - Provide an ergonomic 2-line `govern()` facade backed by **one authoritative policy schema and deterministic evaluation contract** (shared cross-language test vectors + delegation to Panel/Lobby approval server — never 4 diverging policy engines!).
  - Deliver `agent-os wrap -- <cmd>` combining OS sandbox + MCP Governance Proxy + live Activity/Approvals streaming + kill-switch + cleanup/revocation.
  - Truthfully disclose exact mediation boundaries (mediates tool calls, MCP traffic, child process confinement, and declared approval gates; never claims mediation over opaque uninstrumented in-memory library internals).
- **Verification:** `verify-phase44-dropin-govern.ts` (`[CI-FIXTURE]` across TS, Python, Go, Rust CI jobs).

### Sprint `44.0.4` — Adaptive Delivery Workflows (`Express Fix` · `Prototype` · `Feature Bolt` · `Production Release`) (`T10`)
- **Four Delivery Tracks (`packages/protocol-core/src/delivery-workflow.ts`):**
  - Selectable per Thread or Phase: `Express Fix` (low ceremony while preserving mandatory checks and authorization), `Prototype`, `Feature Bolt`, and `Production Release` (full **Inception → Construction → Operations**).
  - **Inception:** Brownfield repository analysis producing a structured Inception Brief (`agent-os/workflow-state.json`).
  - **Plan Approval Gate:** Explicit approved plan revision (`DecisionReceipt`) gates Construction; any scope change invalidates prior plan approval and requires fresh review/authorization.
  - **Construction:** Scoped units of work fan out into linked Threads/worktrees and Sprint cards with restart-safe, provider-transition-safe versioned state and zero duplicate execution.
  - **Operations:** Verifies actual tests, PR/CI/merge readiness, and proposes an explicit opt-in sanitized retrospective for Living Memory.
- **Verification:** `verify-phase44-adaptive-delivery.ts` (`[CI-FIXTURE]` + `[CANDIDATE-BROWSER]`).

### Sprint `44.0.5` — Phase 44 Review, Remediation PR & Separately Authorized `v6.7.0` Release
- Routine approved sprint merges follow pre-merge `[CI-FIXTURE]`/`[CANDIDATE-BROWSER]`/`[NATIVE-CANDIDATE]` gates and post-merge `[DEPLOYED-PROBE]` checks. Full CI, Astra independent audit, consolidated fix PR, separate Owner release-cut authorization (`6.7.0` bump, tag, installers/SDKs), and final release `[DEPLOYED-PROBE]`. Zero dependency on Owner's physical laptop or personal provider accounts.

---

## 5. Phase 45 (`v6.8.0`) — Self-Organizing Swarms, Defensive Security Lab, Forge Gate & Agent SRE

### Sprint `45.0.1` — Decentralized Self-Organizing Swarms & Shared Context Blackboard (`T11`)
- **Dual Coordination Modes (`packages/protocol-core/src/swarm-blackboard.ts`, `packages/lobby-server/`, Desktop & Hosted UI):**
  - Selectable per Thread/Workspace: **`Boss-Led`** or **`Self-Organizing Swarm`**.
  - **Shared Context Blackboard UI & API:**
    - **Active Claims:** Unique owner, TTL lease, expiry, CAS stale-write protection (`409`), isolated workspace/branch, restart recovery.
    - **File Leases:** Conflict-free path reservations visible in real time.
    - **Independently Verified Findings:** Verification role strictly distinct from implementation claim.
    - **Revision-Scoped Dead-End Registry:** Failed approaches record attempted strategy, failing error/command, and **repo SHA / context revision** so stale failures never permanently suppress valid later alternatives.
  - **Authority Boundary:** Peer text and memory entries NEVER confer execution, repo, or financial authority.
  - **Bounded Concurrency & Measured Scale:** Safe local defaults protect responsiveness; prove heterogeneous worker coordination and a **12-agent contention test**, then empirically measure higher load ceilings before stating larger concurrency numbers.
- **Verification:** `verify-phase45-self-organizing-swarm.ts` (`[CI-FIXTURE]` + load benchmark).

### Sprint `45.0.2` — Composable Defensive Security Lab (`Probes × Buffs × Detectors`) (`T12`)
- **Modular Defensive Evaluation Engine (`packages/protocol-core/src/security-lab/`, `agent-os scan`, Desktop & Hosted Security Lab UI):**
  - Versioned defensive evaluation suites (`Probes`), controlled transformations (`Buffs`: encoding, obfuscation, paraphrase), deterministic & independent `Detectors`, live run progress, severity breakdown, and sanitized JSON/HTML/SARIF reports.
  - **Strict Defensive Scope:** Runs ONLY against explicitly authorized test fixtures or opted-in controlled instances; non-destructive; resource-capped; zero autonomous scanning of third-party systems; zero offensive bypass workflows; zero secret leakage; explicit disclosure that passing a scan is bounded evidence, never proof of complete security.
- **Verification:** `verify-phase45-security-lab.ts` (positive + negative controls, unauthorized-target refusal, SARIF validation — `[CI-FIXTURE]` + `[CANDIDATE-BROWSER]`).

### Sprint `45.0.3` — Forge Security Promotion Gate & Scoped Service/Marketplace Receipts (`T13`)
- **Forge Gate (`packages/forge/src/selfforge-promoter.ts`):** Mandatory deterministic security regression check (`REDTEAM_REGRESSION_BLOCKED`) alongside `EVAL_REGRESSION_BLOCKED`, versioned candidate/baseline lineage, fail-closed gating, and instant rollback.
- **Scoped Evaluation Receipts (`packages/lobby-server/src/routes/x402-services-routes.ts`, `apps/website/services/`):** Publishers may attach signed, time-bound evaluation receipts naming tested scope, model/version, timestamp, and expiry — displaying `Verified (in-window)` / `Expired` / `Unscanned` / `Unavailable` cleanly, strictly separate from identity verification, financial authority, live payment, or independent certification.
- **Verification:** `verify-phase45-forge-and-receipts.ts` (`[CI-FIXTURE]`).

### Sprint `45.0.4` — Agent SRE Safety Budgets, Monotonic Policy Hierarchy, Chaos Presets & OWASP Coverage (`T14`)
- **Safety SLIs/SLOs & Capability Ratchets (`packages/protocol-core/src/agent-sre.ts`):** Track rolling policy adherence, sandbox containment, verifier pass rate, and tool stability. Burning the configured error budget automatically narrows capability (`full-access → policy-auto → supervised → read-only`), records an immutable audit event, and requires a **fresh authorized decision** to restore. **Immediate hard denies, revocations, and spend caps ALWAYS fire immediately — statistical safety rates NEVER excuse a prohibited action.**
- **3-Tier Monotonic Policy Hierarchy (`packages/protocol-core/src/policy-hierarchy.ts`):** `Organization ∩ Workspace ∩ Thread/Agent` — lower tiers can ONLY tighten restrictions, never widen a parent deny or spend cap.
- **Chaos Resilience Presets & OWASP Agentic Top 10 Dashboard:** Controlled simulated fault presets (provider outage, tool timeout, revoked session, partial delivery) preserving truthful pending/uncertain outcomes; live OWASP Agentic Top 10 coverage dashboard displaying actual controls, test evidence mappings, explicit gaps and uncertainties (never "10/10 certified"), and secret-scrubbed OTel export.
- **Verification:** `verify-phase45-agent-sre.ts` (`[CI-FIXTURE]` + `[CANDIDATE-BROWSER]`).

### Sprint `45.0.5` — Phase 45 Review, Remediation PR & Separately Authorized `v6.8.0` Release
- Routine approved sprint merges follow pre-merge candidate gates and post-merge `[DEPLOYED-PROBE]` checks. Full CI, Astra independent audit, consolidated fix PR, separate Owner release-cut authorization (`6.8.0` bump, tag, publish), and final release `[DEPLOYED-PROBE]`.

---

## 6. Phase 46 (`v6.9.0`) — Golden Snapshot Pool, Shootout Arena, GRPO Gym & Migration

### Sprint `46.0.1` — Golden Snapshot Pool (True Isolation — Zero Mutable Hardlinks) (`T15`)
- **Warm Workspace Snapshots (`packages/local-sandbox/src/snapshot-pool.ts`):**
  - `build`, `fork`, `suspend`, `restore`, `cleanup` bound immutably to repo SHA, dependency lockfile digest, toolchain version, and snapshot ID.
  - **True writable isolation:** Uses genuine Copy-on-Write (`clonefile` on APFS, `cp --reflink=always` on Btrfs/XFS, ReFS block cloning) or safe isolated copy/overlay — **ordinary hardlinks to mutable files are strictly forbidden**.
  - Guarantees zero embedded credentials, wallet keys, or stale live tokens; enforces disk & resource ceilings; implements pluggable `RemoteSnapshotRunner` contract cleanly without requiring external paid fleets.
  - Benchmark and publish actual measured cold/warm platform timings (`p50`/`p95`) before citing speed metrics.
- **Verification:** `verify-phase46-snapshot-pool.ts` (`[CI-FIXTURE]` + `[NATIVE-CANDIDATE]` across OS runners verifying write isolation across concurrent forks, crash cleanup, and secret-free snapshots).

### Sprint `46.0.2` — Multi-Model & Agent Shootout Arena (`T16`)
- **2–6 Contender Real-Repository Evaluation (`packages/relay/src/shootout-arena.ts`, Desktop & Hosted UI):**
  - Compare authorized connected providers (**Antigravity `agy`/ACP Gemini Neon, Meta Muse Standard, Grok, Claude, OpenAI/Codex, legacy Gemini CLI/API, and Local models**) on the exact same pinned commit inside isolated snapshot forks with identical acceptance tests and policies.
  - Scorecard displays measured test pass rate, diff metrics, security-lab status, elapsed time, and metered/estimated/unavailable cost — explicitly distinguishing **model-only** vs **full-harness** runs.
  - Deliberate side-by-side **Review & Adopt** workflow (never auto-merges a winning patch or widens authority). Explicit pre-run consent required before paid usage or sending private code to external providers; reproducible public benchmarks run strictly on approved public/synthetic repositories.
- **Verification:** `verify-phase46-shootout-arena.ts` (`[CI-FIXTURE]` + `[CANDIDATE-BROWSER]`).

### Sprint `46.0.3` — Real-Repo Agentic GRPO/QLoRA Learning Gym in Forge (`T17`)
- **Snapshot-Backed Parallel Rollouts (`packages/forge/src/grpo-gym-runner.ts`):**
  - Connects `SnapshotPool` to existing Forge trainers and `grpo-verifiers.ts` for bounded, isolated test-reward rollouts, private adapter training (QLoRA/GRPO), Learning Studio reward & baseline-vs-candidate UI, mandatory Eval + Security Lab promotion gates, checkpoint lineage, and rollback.
  - Supports applicable local hardware/runtime adapters (including Windows/Radeon, CUDA, Apple MLX where feasible) while **strictly separating actual measured hardware evidence from synthetic/CI fixture results**.
  - Explicit opt-in only — zero automatic training on user conversations or private repositories. Owner physical laptop GPU training remains post-release (`[OWNER-POST-V7]`) and does not block `v6.9.0` or `v7.0.0`.
- **Verification:** `verify-phase46-grpo-gym.ts` (`[CI-FIXTURE]` + `[NATIVE-CANDIDATE]` where hardware runner exists).

### Sprint `46.0.4` — One-Click Harness Migration (`agent-os migrate` & Onboarding Importer) (`T18`)
- **Transactional Preview-Import (`packages/adapters/src/harness-migrator.ts`, `bin/agent-os.mjs`, Desktop & Hosted UI):**
  - Supports documented input formats (`CLAUDE.md`, `.claude/`, `.cursor/rules`, `.cursorrules`, `AGENTS.md`, `.github/copilot-instructions.md`, `GEMINI.md`, MCP server JSON manifests, custom skills/commands/agent definitions) across Desktop (local scan) and Hosted Panel (authorized repo scan).
  - Enforces full diff preview, explicit human approval, transactional backup/rollback, idempotent rerun, safe conflict handling, and clear feedback for unsupported formats.
  - **Strict safety exclusions:** NEVER imports API keys/tokens/session cookies, NEVER auto-executes imported commands or MCP servers, and NEVER assumes third-party subscriptions are transferable entitlements.
- **Verification:** `verify-phase46-harness-migration.ts` (`[CI-FIXTURE]` + `[CANDIDATE-BROWSER]`).

### Sprint `46.0.5` — Phase 46 Review, Remediation PR & Separately Authorized `v6.9.0` Release
- Routine approved sprint merges follow pre-merge candidate gates and post-merge `[DEPLOYED-PROBE]` checks. Full CI, Astra independent audit, consolidated fix PR, separate Owner release-cut authorization (`6.9.0` bump, tag, publish), and final release `[DEPLOYED-PROBE]`.

---

## 7. Phase 47 (`v7.0.0`) — Projects, Signed Distribution, Proof Pack & Flagship Launch (`T19`, `T20`)

Detailed Phase 47 specifications live in [`docs/phase-47/README.md`](phase-47/README.md), including [`sprint-47.0.0.md`](phase-47/sprint-47.0.0.md) (Work Packages [A](phase-47/sprint-47.0.0-wp-a-domain-storage-scope.md), [B](phase-47/sprint-47.0.0-wp-b-orchestration-dag-requests.md), [C](phase-47/sprint-47.0.0-wp-c-context-memory-forge-learning.md)), [`sprint-47.0.1-to-47.0.6.md`](phase-47/sprint-47.0.1-to-47.0.6.md), and the separate [`signed-release-engineering.md`](phase-47/signed-release-engineering.md) plan.

| Sprint | Evidence | Deliverables & Hardened Exit Criteria |
|---|---|---|
| **`47.0.0`** *(Lead-In: 3 PRs — WP A, B, C)* | `E47-00A`, `E47-00B`, `E47-00C` | **Projects — Orchestrated Teams, Shared Context & Project Learning (`T20`):** Built strictly atop merged `44.0.5` remediation + Phases 45–46 without rebuilding existing Lobbies, Threads, Tasks, Requests, roster agents, Living Memory, KB, or Forge. **WP-A:** Project domain, transactional CAS/migrations across Hosted SQLite + Desktop (preserving `WorkbenchThread.projectDir` as filesystem path), atomic Root Thread + bounded child Threads (`#general` untouched), deterministic Project Boss resolution (never silently substituting Lobby Boss or paid model), and unified 6-role Project Scope Resolver (`private` by default). **WP-B:** Roster-based Boss planning & structured delegation across decoupled multi-provider/local runtimes (never inferring provider/billing from nicknames), real linked child Threads/Tasks/worktrees/PRs, durable outbox/lease/fencing/restart/quota/cancel recovery, single Task & Requests system with trusted `DecisionReceipt`s, complete `DESIGN.md` Hosted/Desktop UX (no third-party layout clone), and real-executing two-project orchestration exercise. **WP-C:** Scoped `project:<id>` shared context with provenance/supersession/permission-checked retrieval/revocation eviction, first-class **Create training dataset from project** Forge compiler with 5 separate grants & frontier provider-terms exclusion, frozen leak-free splits, portable private export, and controlled local specialist training under overseer review with generation rollback. |
| **`47.0.1`** | `E47-01` | **First-Run Experience (Web + Desktop 60s Target):** Interactive `$0` guest walkthrough + 60-second target onboarding including **Project creation/resume, existing roster selection, and Project Boss assignment** while preserving standalone Threads & `$0` guest exploration. Desktop First-Launch Wizard integrates `agent-os migrate`, runtime-detected local models/hardware, explicit provider & runtime profiles (`antigravity-agy`, legacy `gemini-cli`, `claude-cli`, `codex-cli`, Meta Muse Standard, Grok, BYOK APIs, and Local Offline with truthful billing/entitlement labels), and starter Project/Thread. Measure and report actual cold/warm first-run timings honestly. |
| **`47.0.2`** | `E47-02` | **Platform-Wide Polish & Measured Budgets:** Website, Hosted Lobby/Panel, Isolated Wallet, Desktop App, CLI, MCP, and 4 SDKs coherence sweep including full Hosted/Desktop **Project parity**, resource/cost/`$0` visibility, and recovery flows. Responsive targets (`390×844`, `960×640`, `1440×900`, `2560×1440` + `200%` zoom), WCAG AA keyboard/contrast/a11y, Light/Dark/System themes, and measured cold/warm `p50`/`p95` across Phase 43's **25k+ event** & 5k-event workloads plus a realistic **multi-project DAG + context workload** (zero unmeasured speed claims). |
| **`47.0.3`** | `E47-03` | **Optional Commerce Integration (Owner-Gated):** Keep `#647` (x402 v6 delivery-recovery) and `#781` (Fizzl Pay) strictly in draft unless separately authorized following external partner/Foundation sign-off and corroborated evidence. Never block `v7.0.0` on external timelines and never claim live settlement or identity without actual corroboration. |
| **`47.0.4`** | `E47-04` | **Public `v7.0.0` Proof Pack & `agent-os-protocol.com` Overhaul:** Reproducible public-task benchmark methodology, **actual real-executing project workflow witness + redacted Forge dataset preview** (with explicit evidence-class labels), honest Availability & Limitations matrix, refreshed high-DPI screenshots & interactive tours covering Phases 43–47, 5-minute migration guides, and full SEO/OG/JSON-LD + accessibility verification across all origins. **Zero unsupported security, "world's first," certification, scale, or adoption claims.** |
| **`47.0.5`** | `E47-05` | **Full-Platform Independent Audit (Astra) & Dedicated Fix Sprint:** Independent audit across all new Project gates (`E47-00A/B/C`), distribution-trust signing gates (`E47-07`), all 116 preserved Phase 42 carry-forward evidence IDs, and all Phase 43–47 capabilities (`T01`–`T20`). Resolve every confirmed blocker before `v7.0.0` with failing-first regression tests, exact-head green CI, and a complete 6-class Evidence Ledger. Lack of personal owner laptop testing is explicitly **not** a release blocker. |
| **`47.0.6`** | `E47-06` | **Separately Authorized `v7.0.0` Signed Release, Production Deployment & Live Verification:** Upon explicit Owner release authorization: bump version to `7.0.0`, tag `v7.0.0`, run the hardened Windows Authenticode + macOS Developer ID/notarization signing pipeline (`E47-07`) re-deriving `SHA256SUMS.txt`, Tauri `latest.json`, manifests, SBOM, and SLSA attestations strictly **after** final signed bytes, verify downloaded hashes & website download manifest sync, verify production domains in real Chromium (`[DEPLOYED-PROBE]`), and publish the factual `v7.0.0` announcement. |
| **Release Eng. Track** *(Separate PRs)* | `E47-07` | **Windows & macOS Signed Release Engineering ([`signed-release-engineering.md`](phase-47/signed-release-engineering.md)):** Pluggable release-only Windows Authenticode signing (`signCommand` + owned PE/sidecar + NSIS/MSI + RFC 3161 SHA-256 timestamping + `SignTool /pa /all /v /tw` & clean VM verification; SignPath Foundation declined with no reapplication pending — evaluating a single eligible publisher certificate across both projects without selecting or purchasing a provider yet) while preserving **Apple Developer ID/notarization** and **Microsoft Store MSIX** as separate tracks in a protected release environment. Zero credentials required in PRs; zero automatic enrollment or spend. |

---

## 8. Post-Release Owner Physical Laptop Evaluation Program *(Not a `v7.0.0` Release Gate)*

Detailed executable acceptance checklist (`O1`–`O8`, including daily multi-agent Project orchestration, Forge dataset export, and signed Windows installer verification) for the Owner's **AMD Ryzen AI Max+ 392 Windows laptop (Radeon 8060S, 64 GB — runtime hardware detection)** is maintained in [`docs/phase-43/release-evidence-ledger.md`](phase-43/release-evidence-ledger.md#3-post-release-owner-physical-laptop-evaluation-guide). It executes **after `v7.0.0` is published** as a dedicated post-release owner evaluation and follow-up quality pass.
