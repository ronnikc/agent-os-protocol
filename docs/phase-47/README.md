<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 47 | Projects, Specialist Orchestration, Project Learning, Signed Releases & Flagship `v7.0.0` Launch

**Start here** · [Master Roadmap (`v6.6.0` → `v7.0.0`)](../roadmap-v6.6-to-v7.0.md) · [Provider Integration Checklist](../phase-43/provider-integration-checklist.md) · [Release Evidence Ledger](../phase-43/release-evidence-ledger.md) · CSVs: [Traceability Matrix (`T01`–`T20`)](../phase-43/traceability-matrix.csv) · [Evidence Register](../phase-43/evidence-register.csv)

**Document Type:** Documentation-Only Planning Specification (**STOP** after independent review — no product code changes, version bumps, signing enrollments/submissions, tags, publishing, or deployments are authorized by this planning PR.)  
**Inspected `main` Baseline:** `1ce52f484c40a9b6d0c39345351b5e29c84e23a9` (after `#802` and `#803`, `package.json` version frozen at `6.6.0`)  
**Mandatory Earlier-Phase Prerequisites:** Sprint `44.0.5` consolidated remediation ([PR `#804`](https://github.com/ronnikc/agent-os-protocol/pull/804) pending Astra review and merge) → separately authorized `v6.7.0` cut → Phase 45 (`v6.8.0`: Swarms/Blackboard, File Leases, Security Lab, Forge Gate, Agent SRE) → Phase 46 (`v6.9.0`: Golden Snapshot Pool, Shootout Arena, Agentic GRPO/QLoRA Learning Gym, Harness Migration) → **Phase 47 (`v7.0.0`)**.

---

## 1. Mission & Flagship Scope Addition

Phase 47 (`v7.0.0`) adds **Projects — orchestrated teams, shared context, and project learning** (`Sprint 47.0.0`, Traceability `T20`) as the final flagship capability before comprehensive polish, independent audit, signed release engineering, and the `v7.0.0` public launch.

- **Connect, do not replace:** Projects unite existing Lobbies, canonical Threads (`#general` and standalone Threads preserved unchanged), Tasks, Requests, configured roster specialists, team presets, Living Memory, Knowledge Base, and Forge into one coherent daily coordination workspace across **Hosted Web Panel** and **Installed Desktop Panel**.
- **Coordinating layer, not a model provider:** Agent OS orchestrates configured providers and local runtimes concurrently (e.g., an owner coordinating named roster agents such as Astra, Opus, Neon, and/or Node alongside local specialist models). **Never infer provider IDs, model IDs, or billing entitlements from agent nicknames.**
- **Original UI within root [`DESIGN.md`](../../DESIGN.md):** Extend Agent OS Protocol's established Hosted Panel and React Workbench architecture, navigation, accessibility, and progressive disclosure. Do **not** clone any third-party chat interface, sidebar layout, terminology beyond ordinary project concepts, assets, or implementation.
- **Separate Distribution Trust Track:** Windows Authenticode and macOS Developer ID / notarization pipeline integration is planned and executed separately from Project features ([Signed Release Engineering Plan](signed-release-engineering.md), Evidence `E47-07`), with zero credentials required in PR builds and zero enrollment/spend executed automatically.

---

## 2. Phase 47 Sprint Map (7 Sprints, 30 Total Across Phases 43–47)

*Work packages `A`, `B`, and `C` divide Sprint `47.0.0` into three individually testable PRs without inflating the numbered sprint count (30 named sprints total across `v6.6.0`–`v7.0.0`).*

| Sprint / WP | Evidence ID | Traceability | Title & Deliverable Scope | Specification |
|---|---|---|---|---|
| **`47.0.0` (WP A)** | `E47-00A` | `T20` | **Projects Domain, Persistence, Membership, Root/Child Threads, Migration & Scope Resolver** (PR A) | [sprint-47.0.0-wp-a-domain-storage-scope.md](sprint-47.0.0-wp-a-domain-storage-scope.md) |
| **`47.0.0` (WP B)** | `E47-00B` | `T20` | **Roster-Based Project Boss Orchestration, Task DAG, Requests & Complete Hosted/Desktop UX** (PR B) | [sprint-47.0.0-wp-b-orchestration-dag-requests.md](sprint-47.0.0-wp-b-orchestration-dag-requests.md) |
| **`47.0.0` (WP C)** | `E47-00C` | `T20` | **Scoped Project Shared Context/Memory, Retrieval & Controlled Forge Dataset/Learning Loop** (PR C) | [sprint-47.0.0-wp-c-context-memory-forge-learning.md](sprint-47.0.0-wp-c-context-memory-forge-learning.md) |
| **`47.0.0` (Overview)** | `E47-00A/B/C` | `T20` | Master Projects Specification, 8-Category Failing-First Test Plan & Real-Executing Orchestration Exercise | [sprint-47.0.0.md](sprint-47.0.0.md) |
| **`47.0.1`** | `E47-01` | `T19`, `T20` | **First-Run Experience (Web & Desktop 60s Target):** Project creation/resume, roster & Boss picker, standalone Threads & `$0` guest walkthrough | [sprint-47.0.1-to-47.0.6.md#sprint-4701](sprint-47.0.1-to-47.0.6.md) |
| **`47.0.2`** | `E47-02` | `T19`, `T20` | **Platform-Wide Polish, WCAG AA, Responsive/Zoom & Measured Budgets** (multi-project + 25k-event workloads, resource/cost/recovery) | [sprint-47.0.1-to-47.0.6.md#sprint-4702](sprint-47.0.1-to-47.0.6.md) |
| **`47.0.3`** | `E47-03` | `T19` | **Optional Owner-Gated Commerce (`#647` / `#781`):** Remains in draft unless separately authorized; never blocks `v7.0.0` | [sprint-47.0.1-to-47.0.6.md#sprint-4703](sprint-47.0.1-to-47.0.6.md) |
| **`47.0.4`** | `E47-04` | `T19`, `T20` | **Public `v7.0.0` Proof Pack & `agent-os-protocol.com` Overhaul:** Real project workflow witness, redacted dataset preview, evidence-class labels | [sprint-47.0.1-to-47.0.6.md#sprint-4704](sprint-47.0.1-to-47.0.6.md) |
| **`47.0.5`** | `E47-05` | `T19`, `T20` | **Full-Platform Astra Independent Audit + Dedicated Fix Sprint + Phase 42 Carry-Forward (116 IDs)** | [sprint-47.0.1-to-47.0.6.md#sprint-4705](sprint-47.0.1-to-47.0.6.md) |
| **`47.0.6`** | `E47-06` | `T19`, `T20` | **Separately Authorized `v7.0.0` Signed Release, Rollout & Live Domain Verification** | [sprint-47.0.1-to-47.0.6.md#sprint-4706](sprint-47.0.1-to-47.0.6.md) |
| **Release Eng. Track** | `E47-07` | `T19` | **Windows Authenticode & macOS Developer ID / Notarization Release Pipeline Integration** (separate PRs from Projects) | [signed-release-engineering.md](signed-release-engineering.md) |

---

## 3. Execution Dependency Graph

```mermaid
flowchart TD
    P44["Phase 44.0.5 Remediation (PR #804) & v6.7.0 Cut"]
    P45["Phase 45 (v6.8.0): Blackboard, File Leases, Fencing, Security Lab, Agent SRE"]
    P46["Phase 46 (v6.9.0): Golden Snapshot Pool, Shootout Arena, Forge GRPO/QLoRA Gym, Migrate"]
    WPA["47.0.0 WP-A (E47-00A): Project Domain, Stores, Migration, Root/Child Threads & Scope Resolver"]
    WPB["47.0.0 WP-B (E47-00B): Roster Boss Orchestration, Task DAG, Requests & Hosted/Desktop UX"]
    WPC["47.0.0 WP-C (E47-00C): Scoped Project Context/Memory, Retrieval & Forge Dataset/Learning"]
    SIGN["Release Engineering Track (E47-07): Pluggable Windows & macOS Signing Pipeline"]
    S471["47.0.1 First-Run Experience (Projects + Standalone + Guest $0)"]
    S472["47.0.2 Platform Polish, WCAG AA, Multi-Project & 25k-Event Perf"]
    S473["47.0.3 Optional Commerce (#647/#781 — Owner-Gated, Non-Blocking)"]
    S474["47.0.4 Public Proof Pack & Website Overhaul"]
    S475["47.0.5 Astra Full-Platform Independent Audit + Fix Sprint"]
    S476["47.0.6 Separately Authorized v7.0.0 Signed Release & Live Verification"]
    POST["Post-v7.0.0 Owner Physical Laptop Evaluation (O1-O8, Non-Blocking)"]

    P44 --> P45
    P45 --> P46
    P44 --> SIGN
    P46 --> WPA
    WPA --> WPB
    WPA --> WPC
    WPB --> WPC
    WPB --> S471
    WPC --> S471
    S471 --> S472
    S472 --> S474
    S473 -. "optional if authorized" .-> S475
    S474 --> S475
    SIGN --> S475
    S475 --> S476
    S476 --> POST
```

> **Sequencing Rule:** Do NOT build Phase 47 Projects on unresolved approval, dispatch, concurrency, or sandbox defects. Reconcile `44.0.5` (`#804`) plus actual post-implementation Phase 45 (`swarm-blackboard`, work claims, file leases, fencing, Security Lab, Agent SRE) and Phase 46 (`SnapshotPool`, `grpo-gym-runner`, `harness-migrator`) symbols before starting `47.0.0` WP-A.

---

## 4. Actual Repository Integration, Entry-Point, Migration & Authorization Map

*Every baseline file below was verified at `main` (`1ce52f484c40a9b6d0c39345351b5e29c84e23a9`). Proposed Phase 47 symbols and endpoints are explicitly marked as **proposed** pending implementation.*

| Baseline File / Verified Symbols (`1ce52f48`) | Phase 47 Extension (Reuse, Do Not Reimplement) | Work Package |
|---|---|---|
| `packages/protocol-core/src/lobby-protocol.ts`: `LobbyRoom`, `LobbyThread`, `normalizeLobbyThread`, `ThreadBossMode`, `resolveEffectiveThreadBoss`, `isAgentEligibleForThread`, `shouldThreadDispatchBroadcast`, `LobbyTask`, `LobbyRequest`, `DEFAULT_ROOM_ID` | Add versioned `ProjectRecord`, `ProjectMember`, `ProjectStatus`, `ProjectVisibility`, optional `project_id` / `parent_thread_id` / `thread_depth` on `LobbyThread`, optional `project_id` / `root_thread_id` / `child_thread_id` on `LobbyTask` & `LobbyRequest`, and deterministic `resolveProjectEffectiveBoss()`. Preserve `thread_id === room_id` and `#general` untouched. | WP-A, WP-B |
| `packages/lobby-server/src/routes/thread-routes.ts` | Enforce canonical Project Scope Resolver inside existing Thread creation, message posting, preset expansion, archiving, pagination, and export routes. Zero parallel chat storage. | WP-A |
| `packages/lobby-server/src/store.ts`, `sqlite-store.ts`, `hosted/hosted-state.ts` (`HostedState`, `HostedMemoryEntry`, `HostedPlanningState`, `HostedWorkUnitClaim`) | Add transactional SQLite schema v3 migration (`projects`, `project_members`, `project_context_items`, `project_dispatch_outbox`, scoped indexes) + matching `InMemoryLobbyStore` / `FileLobbyStore` parity with pre-migration backup, rollback, and per-project CAS revision fencing. | WP-A, WP-B, WP-C |
| `packages/protocol-core/src/thread-workbench.ts` (`WorkbenchThread`, `ThreadWorkbenchManager`), `agent-os/scripts/panel-routes/workbench-routes.ts` | Add Desktop-native `DesktopProjectStore` (lock-fenced CAS JSON/SQLite persistence) and optional `projectId` / `parentThreadId` on `WorkbenchThread`. **Invariant:** Existing `WorkbenchThread.projectDir` remains the filesystem path and is NEVER overloaded as `projectId`. | WP-A, WP-B |
| `docs/agent-roster-workflows.md`, `packages/lobby-server/src/hosted/roster-drafts.ts`, `boss-delegation.ts` | Reuse configured specialist identities, skills, providers, named delegation, and request triage. Project Boss is a scoped appointment of an existing roster agent, never a new global role or synthesized per-task agent. | WP-A, WP-B |
| `packages/lobby-server/src/coordinator.ts`, `hosted/task-dag.ts`, `hosted/task-repository.ts`, `packages/protocol-core/src/delivery-workflow.ts` (`DeliveryWorkflowStore`) | Single dispatch & work-unit lifecycle connecting Project Boss plans, project-linked DAGs, worktree/branch scope, DeliveryWorkflow tracks, and verified commit/test/PR evidence (built atop `44.0.5` fixes and Phase 45 work claims/file leases/fencing). | WP-B |
| `packages/relay/src/lobby-mcp-server.ts`, `agent-host.ts`, `packages/adapters/src/api-runtime.ts`, `local-api-runtime.ts` | Provider-neutral structured project tools (`create_child_thread`, `assign_project_task`, `inspect_project_board`, `ask_project_agent`, `triage_project_request`, `publish_project_context`, `query_project_context`) + isolated per-project runtime sessions behind existing MCP & governance boundaries. | WP-B, WP-C |
| `agent-os/scripts/panel-routes/local-requests-routes.ts`, `packages/protocol-core/src/decision-receipts.ts` | Reuse canonical Requests queue and trusted `DecisionReceipt` verification bound to `(lobby_id, project_id, thread_id, task_id, actor, revision, operation_digest)`. | WP-B |
| `packages/lobby-server/src/routes/planning-memory-routes.ts`, `agent-os/scripts/panel-routes/ops-routes.ts`, `packages/memory/src/self-learning-engine.ts` | Extend `workspace` / `thread:<id>` memory scopes with canonical `project:<id>` scope, versioned provenance/supersession, permission-checked retrieval, and cache/index eviction on revocation. Integrates Phase 45 blackboard & dead-end registry. | WP-C |
| `packages/forge/src/dataset-compiler.ts`, `dataset-store.ts`, `permissions-and-lineage.ts`, `background-capture.ts`, `agent-os/scripts/forge-service.ts`, `panel-routes/forge-routes.ts` | Add Project data-source adapter, purpose-separate `ForgePermissionStore` grants (capture/curation, export, local-train, provider-reuse, activation), SFT/DPO/GRPO compiler with frozen leak-free splits, portable private export, and Phase 46 snapshot gym + generation lineage/rollback. Preserves `docs/phase-37/sprint-37.6.1.md` & `sprint-37.8.1.md` privacy controls. | WP-C |
| `DESIGN.md`, `apps/workbench-ui/src/App.tsx`, `views/ThreadWorkspaceView.tsx`, `apps/lobby-web/panel/hosted-role-shell.js`, `hosted-plan-view.js` | Add first-class Projects entry & scope selector within existing grouped navigation, progressive disclosure, strict CSP, WCAG AA, Light/Dark/System, and responsive desktop/mobile views. | WP-B, WP-C, `47.0.1`, `47.0.2` |
| `.github/workflows/release-desktop.yml`, `.github/workflows/publish-sdk.yml`, `apps/desktop/src-tauri/tauri.conf.json`, `scripts/release/release-plan.mjs`, `scripts/generate-desktop-release-manifests.mjs`, `RELEASING.md` | Separate Release Engineering PRs implementing pluggable Windows Authenticode + macOS Developer ID / notarization verification, protected release environments, and post-signing manifest/hash/updater regeneration. | `E47-07`, `47.0.6` |

---

## 5. Assigned Existing Specialist Reviewers (`agent-os/sub-agents/`)

Per Section 7, every Phase 47 work package and release engineering PR is cross-reviewed before merge by existing named specialists from `agent-os/sub-agents/agents-list.json` (plus Astra's independent Sprint `47.0.5` full-platform audit):

| Domain | Assigned Existing Specialist Slug(s) | Scope Owned |
|---|---|---|
| Architecture, Protocol & Storage | `lobby-architect`, `backend`, `database-administrator`, `api`, `open-protocol-v2-standards-architect` | Project domain schemas, SQLite/Desktop migrations, CAS/outbox reliability, canonical API parity |
| Hosted Web & Desktop Workbench UX | `desktop-workbench-ux-architect`, `frontend`, `ux` | `DESIGN.md` integration, progressive disclosure, Projects selector, root/child Thread UX, zero cloned layouts |
| Security, RBAC & Isolation | `security`, `enterprise-sso-rbac-architect`, `threat-modeling-architect`, `computer-use-and-sandbox-isolation-architect` | 6-role × 2-project isolation, cross-project canary tests, revocation eviction, prompt-injection & secret guards |
| Governance, Spend & Approvals | `spend-control-and-order-engine-architect`, `eu-ai-act-compliance-auditor`, `polyglot-sdk-maintainer` | `DecisionReceipt` scope binding, zero self-approval, Browse-Only `$0` defaults, SDK/schema compatibility |
| Forge, Dataset Curation & Learning | `dataset-curation-and-forge-engineer`, `training` | Project-to-Forge compiler, consent/rights/provider-terms enforcement, leak-free splits, local hardware gym & rollback |
| Runtime, Boss & MCP | `runtime-adapter`, `mcp-architect`, `boss-agent` | Roster-bound Boss orchestration, decoupled runtimes, structured MCP tools, quota/restart/cancel recovery |
| Accessibility, QA & Benchmarks | `accessibility`, `e2e-architect`, `product-qa`, `test`, `technical-benchmark-analyst` | WCAG AA, 390–2560px + 200% zoom, 8-category failing-first suites, 25k+ & multi-project measured `p50`/`p95` |
| Distribution Trust & Release | `release`, `supply-chain-sbom-auditor`, `pqc-pki-and-tls-migration-architect`, `build-integrity`, `documentation` | Windows Authenticode (single eligible publisher cert evaluation; SignPath declined) & separate Apple notarization / Store MSIX tracks, post-signing checksums/manifests |

---

## 6. Requirement-to-Work-Package & Test Coverage Matrix

Every directive requirement in Sections 1–9 is explicitly assigned below with zero orphan requirements:

| Directive Section | Core Requirement | Assigned Sprint / WP | Verification Suite(s) & Evidence Class |
|---|---|---|---|
| **§1** | Add `47.0.0` (WP A/B/C), `E47-00A/B/C`, `T20`, update 30-sprint counts, preserve `47.0.1`–`47.0.6` & locked docs | Planning PR (this PR) | Doc & CSV structural audit + Astra planning review |
| **§2** | Reuse existing protocol, stores, workbench, roster, DAG, MCP, requests, memory, Forge & UI without parallel reimplementation | `47.0.0` WP-A/B/C | Architecture review + integration tests on canonical stores |
| **§3 (A1–A3)** | Project domain model, atomic root + bounded child Threads, `#general` untouched, deterministic Project Boss resolution, transactional CAS/migrations across Hosted SQLite + Desktop, unified Project Scope Resolver, private-by-default 6-role RBAC & revocation | `47.0.0` WP-A (`E47-00A`) | `verify-phase47-projects-domain.ts` (Cat. 1 Back-compat & Migration + Cat. 2 Scope Enforcement) `[CI-FIXTURE]` `[NATIVE-CANDIDATE]` |
| **§4 (B1–B3)** | Roster-based Boss planning & structured delegation, decoupled multi-provider/local runtimes, real child Thread/Task/worktree/sprint/PR lifecycle, outbox/lease/fencing/restart/quota/cancel recovery, unified Task & Requests triage vs human-only `DecisionReceipt` | `47.0.0` WP-B (`E47-00B`) | `verify-phase47-projects-orchestration.ts` (Cat. 3 Orchestration, Cat. 4 Recovery/Contention, Cat. 5 Requests) + Real-Executing Two-Project Orchestration Exercise `[CI-FIXTURE]` `[CANDIDATE-BROWSER]` `[NATIVE-CANDIDATE]` |
| **§5 (C1–C3)** | Scoped `project:<id>` shared context & provenance/supersession, explicit publication & permission-checked retrieval with revocation eviction, "Create training dataset from project" Forge compiler with separate grants & provider-terms exclusion, leak-free splits, portable private export, local specialist training/overseer review/generation rollback | `47.0.0` WP-C (`E47-00C`) | `verify-phase47-projects-context-and-forge.ts` (Cat. 6 Context Isolation & Security + Cat. 7 Training/Forge/Export/Rollback) `[CI-FIXTURE]` `[CANDIDATE-BROWSER]` `[NATIVE-CANDIDATE]` |
| **§6** | `DESIGN.md`-native Projects UX (no cloned layout), progressive disclosure, live status/cost/boundary transparency, WCAG AA, Light/Dark/System, 390–2560px + 200% zoom, bounded pagination & multi-project + 25k-event measured `p50`/`p95` | `47.0.0` WP-B/C, `47.0.1`, `47.0.2` | `verify-phase47-projects-ux-and-perf.ts` (Cat. 8 End-to-End UX & Perf) + real Chromium E2E `[CANDIDATE-BROWSER]` `[DEPLOYED-PROBE]` |
| **§7** | Real-executing disposable two-project orchestration exercise (Hosted + Desktop), all 8 failing-first test categories, specialist pre-PR reviews, 6 separated evidence classes, Astra full audit | `47.0.0` WP-A/B/C, `47.0.4`, `47.0.5` | Full CI (`verify-all`, TS/Py/Go/Rust, audits) + Astra `47.0.5` audit + `evidence-register.csv` |
| **§8 & §8.1** | Separate pluggable Windows Authenticode (`signCommand` + `SignTool` verify) & macOS Developer ID / notarization / stapling pipeline, protected release env, post-signing checksum/manifest/updater regeneration, single eligible publisher certificate evaluation (SignPath declined; no reapplication pending) & separate Microsoft Store MSIX / Apple Developer ID tracks | Release Eng. Track (`E47-07`) + `47.0.6` | `verify-release-workflows.ts` + clean Windows/macOS candidate verification + `verify-publication` `[CI-FIXTURE]` `[NATIVE-CANDIDATE]` |

---

## 7. Genuine Owner-Decision Blockers (Tracked Transparently — Non-Blocking for Planning)

1. **Windows Public-Trust Publisher Certificate Evaluation (Owner Action):** SignPath Foundation declined Windows OSS signing (no reapplication pending). Evaluate a single eligible public-trust Windows Authenticode publisher certificate usable across both projects (without purchasing or selecting a provider yet), while keeping **Apple Developer ID / notarization** and **Microsoft Store MSIX** (`https://storedeveloper.microsoft.com/`, noting MSIX does not sign direct GitHub EXE/MSI) as separate tracks. *Neon will NOT submit applications, select/purchase a provider, accept legal terms, or incur payment on the owner's behalf.*
2. **Apple Developer Program Secret Provisioning (Owner Action):** Once Apple Developer enrollment is approved, create the Developer ID Application certificate (`.p12`) and App-Specific Password / App Store Connect API key in the protected GitHub Release environment (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_APP_PASSWORD`, `APPLE_TEAM_ID`) — never pasted into chat prompts or repository files.
3. **Signed-Release Policy Toggle (`AGENT_OS_REQUIRE_RELEASE_SIGNING`):** Before cutting `v7.0.0`, Owner confirms whether both Windows Authenticode AND macOS Developer ID notarization are ready to enforce as hard release gates, or explicitly authorizes any temporary platform signing disclosure if an external CA review is still pending.
4. **Optional Draft Commerce PRs (`#647` / `#781`):** Separate owner decision whether to keep in draft past `v7.0.0` (default) or authorize inclusion after external partner/Foundation sign-off.
5. **Separately Authorized Release Cuts:** Each release cut (`v6.7.0`, `v6.8.0`, `v6.9.0`, `v7.0.0`) requires separate explicit Owner authorization after Astra's review and remediation PR.
