<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 47 (`v7.0.0`) — Sprints `47.0.1` through `47.0.6` (Updated with Projects & Signed Release Engineering)

**Release:** `v7.0.0` (Phase 47) · **Traceability:** `T19`, `T20` · **Evidence IDs:** `E47-01`–`E47-06` (plus separate Release Engineering track `E47-07`)  
**Prerequisite:** Sprint `47.0.0` Work Packages A, B, and C (`E47-00A`, `E47-00B`, `E47-00C`) merged and verified green.

*Preserves 100% of existing `47.0.1`–`47.0.6` deliverables and identifiers while integrating Projects (`47.0.0`) and verified Windows/macOS signed release engineering (`E47-07`).*

---

## Sprint `47.0.1` — First-Run Experience (Web & Desktop 60-Second Target) (`E47-01`)
- **Projects-Ready Onboarding:**
  - **Hosted Lobby/Panel:** Interactive `$0` guest walkthrough + 60-second target onboarding guiding authenticated users to create or resume a **Project**, pick existing configured roster specialists, appoint a **Project Boss**, and launch their first coordinated Root Thread — while preserving starter **standalone Threads**, `#general`, and zero-spend guest exploration cleanly (zero hidden external connections).
  - **Installed Desktop First-Launch Wizard:** Integrates `agent-os migrate` (`46.0.4`), runtime-detected local hardware & local model servers (Ollama / LM Studio / Unsloth — reporting actual measured RAM/VRAM/GPU truthfully), explicit provider/runtime profiles (`antigravity-agy`, legacy `gemini-cli`, `claude-cli`, `codex-cli`, Meta Muse Standard, Grok, Anthropic/OpenAI/Gemini BYOK, and `$0` Local Offline with explicit billing/entitlement labels and zero nickname inference), and starter Project OR standalone Thread creation.
- **Measured Timings:** Measure and report actual cold and warm first-run timings honestly (target 60s; never fabricate or guarantee universal latency).
- **Evidence:** `[CI-FIXTURE]`, `[CANDIDATE-BROWSER]`, `[NATIVE-CANDIDATE]`, `[DEPLOYED-PROBE]`.

## Sprint `47.0.2` — Platform-Wide Polish, Accessibility & Measured Performance Budgets (`E47-02`)
- **Cross-Surface Coherence & Project Parity:** Website, Hosted Lobby/Panel, Isolated Wallet (`wallet.agent-os-protocol.com`), Desktop App, CLI, MCP server, and 4 language SDKs (TS/Python/Go/Rust) schema & UX parity sweep — including full Hosted/Desktop Project parity, resource/cost/`$0` visibility, continuation boundaries on close/sleep, and actionable recovery flows.
- **Accessibility & Responsive Verification:** Keyboard navigation, focus management, ARIA live status announcements, WCAG AA contrast, Light/Dark/System themes verified in real Chromium across **`390×844`**, **`960×640`**, **`1440×900`**, **`2560×1440`**, and **`200%` zoom** across live data, empty, loading, error, offline, and slow-network states.
- **Measured Performance Workloads (`verify-phase47-projects-ux-and-perf.ts`):**
  - Preserves Phase 43's **25,000+ event** and **5,000-event / 500-message** benchmarks.
  - Adds a realistic **multi-project DAG + shared context workload** (multiple concurrent Projects, bounded cursor pagination, virtualized/paged history, context retrieval & project switching).
  - Reports actual measured cold/warm `p50`/`p95` latencies, bounded payload sizes, and memory/CPU usage (zero unmeasured speed claims).
- **Evidence:** `[CI-FIXTURE]`, `[CANDIDATE-BROWSER]`, `[NATIVE-CANDIDATE]`, `[DEPLOYED-PROBE]`.

## Sprint `47.0.3` — Optional Commerce Integration (Owner-Gated, Non-Blocking) (`E47-03`)
- Draft PRs **`#647`** (x402 v6 delivery-recovery conformance) and **`#781`** (Fizzl Pay Testnet integration) remain strictly untouched in draft unless separately authorized by the Owner following external partner/Foundation sign-off and corroborated evidence.
- **Hard Rule:** External commerce timelines NEVER block `v7.0.0`, and public claims never advertise draft recovery/payment integrations as shipped capabilities.
- **Evidence:** `Not Applicable` unless separately authorized by Owner.

## Sprint `47.0.4` — Public `v7.0.0` Proof Pack & `agent-os-protocol.com` Overhaul (`E47-04`)
- **Real Project Workflow & Redacted Dataset Preview:** Public Proof Pack showcases a reproducible real-executing **Project orchestration workflow** (Root Thread → Boss DAG → mixed specialists → verified PR → scoped context) and a **safe redacted Forge dataset manifest preview**, each explicitly labeled with its exact evidence class (`[CI-FIXTURE]` / `[CANDIDATE-BROWSER]` / `[NATIVE-CANDIDATE]`).
- **Factual Public Claims & Full Website Polish:**
  - Reproducible public-task Shootout methodology & measured results, honest Availability & Limitations matrix (including signing & OS confinement facts), refreshed high-DPI screenshots covering Phases 43–47 (including Projects, Local LLMs, Forge Learning Studio, Marketplace, UI Assist, Concordium Agent ID), 5-minute migration guides, and full SEO/OG/JSON-LD + accessibility verification across `agent-os-protocol.com`, `lobby.agent-os-protocol.com`, and `wallet.agent-os-protocol.com`.
  - **Zero unsupported "world's first," certification, scale, adoption, or unsigned-as-signed claims.**
- **Evidence:** `[CI-FIXTURE]`, `[CANDIDATE-BROWSER]`, `[DEPLOYED-PROBE]`.

## Sprint `47.0.5` — Full-Platform Astra Independent Audit, Dedicated Fix Sprint & Phase 42 Carry-Forward (`E47-05`)
- **Complete Platform Audit:** Astra independently audits the entire `v7.0.0` candidate across:
  - All new Phase 47 Project work packages (`E47-00A/B/C`) and 8 failing-first test categories + two-project real-executing orchestration exercise.
  - All Release Engineering signing/verification gates (`E47-07`, [signed-release-engineering.md](signed-release-engineering.md)).
  - All Phase 43–46 capabilities (`T01`–`T20`) and all **116 preserved Phase 42 carry-forward evidence IDs** (`docs/phase-42/`).
- **Consolidated Fix Sprint:** Resolve every confirmed blocker before `v7.0.0` with permanent failing-first regression tests, full green CI (Ubuntu, Windows, macOS, TS/Python/Go/Rust, security audits), and reconciled 6-class `evidence-register.csv`. No shifting required `v7.0.0` functionality into a post-7.0.0 backlog.
- **Owner Laptop Non-Blocking Rule:** Owner's personal laptop testing remains strictly post-release (`[OWNER-POST-V7]`) and does not delay `v7.0.0`.

## Sprint `47.0.6` — Separately Authorized `v7.0.0` Signed Release, Rollout & Live Verification (`E47-06`)
- **Separate Owner Authorization Required:** After Astra confirms readiness on `main` post-`47.0.5`, and only upon explicit Owner authorization:
  1. Sync versions to `7.0.0`, update `CHANGELOG.md` and release metadata in one release PR; merge on 100% green CI.
  2. Tag that exact merge commit `v7.0.0`.
  3. Execute the hardened signing & publication pipeline ([signed-release-engineering.md](signed-release-engineering.md)): build once → sign owned PE/Mach-O binaries & final installers → verify Windows Authenticode (`SignTool /pa /all /v /tw`) and macOS Gatekeeper/notarization/stapling → **re-derive `SHA256SUMS.txt`, Tauri `latest.json` signatures, Winget/Scoop/Homebrew manifests, SBOM, and SLSA attestations strictly AFTER final signed bytes** → publish & pass `verify-publication` (including downloaded hash verification).
  4. Sync public website download manifest (`apps/website/download/release-manifest.json`, `download/index.html`, `quickstart/index.html`) per `RELEASING.md` Step 8 with exact post-signing `v7.0.0` SHA-256 checksums.
  5. Run live Chromium `[DEPLOYED-PROBE]` checks across `agent-os-protocol.com`, `lobby.agent-os-protocol.com`, `/panel/`, and `wallet.agent-os-protocol.com` at exact `v7.0.0` SHA; finalize factual `v7.0.0` announcement.
  6. Hand off to Owner for post-release physical laptop evaluation (`O1`–`O8` in [`docs/phase-43/release-evidence-ledger.md`](../phase-43/release-evidence-ledger.md)).
