<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Release Evidence Ledger (`v6.6.0` → `v7.0.0`, Phases 43–47)

This ledger establishes the **six strictly separated evidence classes** used across Phases 43–47 (`v6.6.0`–`v7.0.0`) and carries forward all prior Phase 42 evidence IDs ([`docs/phase-42/release-evidence-ledger.md`](../phase-42/release-evidence-ledger.md), 116 IDs) without erasing or conflating historical proofs.

---

## 1. Six Distinct Evidence Classes (Never Conflated)

| Evidence Class | Code | What It Proves | What It Does NOT Prove | Release Gate Role |
|---|---|---|---|---|
| **Automated CI & Controlled Fixtures** | `[CI-FIXTURE]` | Deterministic unit/integration logic, RBAC 401/403 matrices, CSP static scans, negative controls, migration/rollback, restart recovery, and mocked provider/hardware flows across Ubuntu, Windows, and macOS CI runners. | Does not prove live third-party provider billing, production host state, or personal laptop GPU performance. | **Mandatory Gate** for every PR & release |
| **Real Chromium Candidate Verification** | `[CANDIDATE-BROWSER]` | Real headless/headed Chromium rendering, desktop (`1440×900`, `960×640`) & mobile (`390×844`) responsive layout, scrolling, keyboard focus, dialog flows, real fetch/SSE timing, and zero console/CSP errors against local seeded candidate servers. | Does not prove production DNS/TLS/proxy behavior or signed desktop installer execution. | **Mandatory Gate** for every UI sprint & release |
| **Native Candidate / Installer / OS Containment Tests** | `[NATIVE-CANDIDATE]` | Actual native OS confinement behavior (macOS Seatbelt, Linux `bwrap`, Windows AppContainer + Job Objects), real CoW/copy `SnapshotPool` isolation, real desktop installer packaging/smoke runs, and native local model service lifecycle on actual OS build runners. | Does not replace the Owner's personal hardware (Radeon 8060S, 64 GB) or real personal accounts. | **Mandatory Where Runner Supports OS/Feature**; otherwise logged explicitly as environment-bounded |
| **Authorized Real Provider Integration Tests** | `[AUTH-PROVIDER-LIVE]` | Opt-in, explicitly authorized smoke/discovery verification against real provider APIs (e.g., Meta Muse Standard `api.meta.ai/v1`, xAI `api.x.ai/v1`, Anthropic, OpenAI, Gemini) using dedicated non-personal test credentials when available. Strictly split from simulated `[CI-FIXTURE]` loopback discovery. | Distinct from synthetic CI mocks AND distinct from Ronni's personal accounts/subscriptions. | **Opt-In Only** when authorized test credentials are provided; never blocks CI if unconfigured |
| **Production Deployed Domain Probes** | `[DEPLOYED-PROBE]` | Read-only and non-destructive post-deploy verification against live `https://agent-os-protocol.com/`, `https://lobby.agent-os-protocol.com/`, `https://lobby.agent-os-protocol.com/panel/`, and `https://wallet.agent-os-protocol.com/` confirming exact deployed revisions, fast bounded loads, scroll, CSP, SEO/OG, and zero console/HTTP errors. Explicitly logs whether the probe verified a **routine pre-release `main` merge** (from existing `.github/workflows/deploy.yml`) vs. an **Owner-authorized release cut (`v6.6.0`–`v7.0.0`)**. | Does not execute paid transactions or private-account mutations; routine pre-release `main` probes do not constitute release publication. | **Mandatory Post-Merge & Post-Release Gate** whenever `deploy.yml` runs |
| **Owner Post-Release Physical Laptop Evaluation** | `[OWNER-POST-V7]` | Ronni's personal daily-driver testing on his **AMD Ryzen AI Max+ Windows laptop (Radeon 8060S, 64 GB)** with real authorized Gemini (`Neon`), Claude (`Opus`), Codex (`Astra`), Meta Muse, xAI Grok, and local GPU training/inference. | Never fabricated or pre-marked passed prior to physical execution. | **Post-Release Evaluation Program — EXPLICITLY NOT A RELEASE GATE** for `v6.6.0`–`v7.0.0` |

---

## 2. Carry-Forward Integrity Rules

1. **Phase 42 Carry-Forward (`116` IDs):** All 104 capability checks and 12 connected cross-surface journeys (`X01`–`X12`) in `docs/phase-42/` remain active regression baselines across Phases 43–47. No supported workflow may disappear silently; any intentional evolution must be documented explicitly in the corresponding sprint spec.
2. **No Synthetic-as-Real Substitution:** Every row in [`evidence-register.csv`](evidence-register.csv) records `CI_FIXTURE_STATUS`, `CANDIDATE_BROWSER_STATUS`, `NATIVE_CANDIDATE_STATUS`, `AUTH_PROVIDER_LIVE_STATUS`, `DEPLOYED_PROBE_STATUS`, and `OWNER_POST_V7_STATUS` in **separate columns**. An unrun column remains `Pending` or `Not Applicable` — never filled from another class.
3. **Exact Commit & Artifact Pinning:** Before each release cut (`6.6.0` → `7.0.0`), every executed evidence cell must reference the exact commit SHA, CI job URL or command output, and verified screenshot/report artifact path.

---

## 3. Post-Release Owner Physical Laptop Evaluation Guide

> **Policy:** Executed **after `v7.0.0` is cut, tagged, and published**. Any defects discovered during this program are logged as a dedicated post-`v7.0.0` follow-up quality pass (e.g., `v7.0.1`). Lack of these checks prior to `v7.0.0` is **not** a defect and must **not** delay any release.

### Target Machine & Environment
- **Host:** Owner's AMD Ryzen AI Max+ 392 Windows laptop (Radeon 8060S integrated GPU, 64 GB unified RAM, Windows 11 — actual hardware and available memory detected at runtime, never assumed to support every model or training method).
- **Profiles Tested (Owner's Authorized Accounts):** Local Ollama/Unsloth/Forge specialist models on Radeon 8060S, plus the owner's configured named roster agents (e.g., Astra, Opus, Neon, and/or Node mapped explicitly to their configured official local harnesses or BYOK APIs — never inferred from nicknames), plus Concordium Wallet / Passkey on `https://lobby.agent-os-protocol.com/panel/`.

### Executable Owner Acceptance Checklist (`O1`–`O8`)

| ID | Check Area | Step-by-Step Verification | Pass Criteria & Evidence to Log |
|---|---|---|---|
| **`O1`** | **Install, Signature Trust & Upgrade** | Install the released `v7.0.0` Windows installer over the prior desktop installation (or clean install); check Authenticode signature & publisher chain on the installer and installed app/sidecar (`Get-AuthenticodeSignature`); launch app; inspect tray, compact wallet, and existing workspace continuity. | Clean startup, verified Authenticode status (or explicit release signing disclosure if still pending CA approval), zero crash, existing profile/receipts preserved, exact installer SHA-256 & version logged. |
| **`O2`** | **Provider & CLI Auth Profiles** | Open Settings / First-Launch Wizard; connect desired official local harnesses (`agy` / ACP for Gemini 4 Neon, legacy `gemini`, `claude`, `codex`), BYOK API keys (Meta Muse Standard, Grok, etc.), and local Ollama/Unsloth server. Run `agent-os doctor --json`. | Accurate runtime/auth/billing/data-boundary labels for every profile; zero silent billing switch; `doctor` JSON + screenshot logged. |
| **`O3`** | **Daily Multi-Agent Project & Delivery** | Create a real Project from one coordinating Root Thread, appoint an existing named Project Boss (distinct from Lobby Boss) and mixed named specialists (remote + local), run a bounded dependency graph (backend/frontend/independent review/docs) with a `Feature Bolt` track, inspect child Threads & handoffs, decide one human-only Request with `DecisionReceipt`, and merge a real PR under existing repository authority. | Exact project & thread isolation, distinct Project Boss resolution, verified `DecisionReceipt` resuming once only, zero duplicate tasks or duplicate PRs; Project ID, Thread IDs & PR URL logged. |
| **`O4`** | **Windows Sandbox & Resource Control** | Run a real build/test command via `agent-os sandbox` and inside a Desktop Thread; attempt to read `~/.ssh` / `.env` and contact an unlisted domain; cancel mid-run. | Blocked file & domain refusals visible in UI; child process tree cleanly terminated on cancel; healthy RAM/CPU usage logged. |
| **`O5`** | **Offline Local Inference, Quota & Restart Recovery** | Disconnect Wi-Fi and run a local-only Project/Thread on Radeon 8060S; reconnect and trigger/simulate a cloud rate-limit or app restart mid-sprint. | Local-only task completes offline with zero cloud failover; restart restores project/outbox state cleanly with zero duplicate executions or lost drafts. |
| **`O6`** | **Project-to-Forge Curation & Local GPU Training (Opt-In)** | From a real Project, review scoped `project:<id>` context, run **Create training dataset from project** with explicit separate grants, inspect excluded provider-restricted rows & leak-free held-out manifest, run an opt-in Forge QLoRA/GRPO job on runtime-detected Radeon 8060S hardware, have an overseer specialist review candidate output, and test explicit activation + rollback. | Real hardware capability reported accurately, zero frontier-output policy bypass, manifest digests verified, Eval + Security Lab promotion gate enforced, rollback clean; dataset digest, Forge run ID & metrics logged. |
| **`O7`** | **Live Hosted Web Panel & Cross-Surface Sync** | Sign in via Concordium Wallet / Passkey on `https://lobby.agent-os-protocol.com/panel/`; verify Projects, Root/Child Threads, Per-Thread Boss, Plan & Sprints (Kanban/Gantt), Files & CI, Memory & KB, and Desktop remote-lobby connection. | Responsive, fast desktop & mobile experience, zero auth lockout, zero console/CSP errors; live screenshots + any follow-up UX items logged. |
| **`O8`** | **macOS Signed/Notarized Verification (Optional/Where Mac Available)** | Verify released `v7.0.0` `arm64`/`x64` `.dmg` via Gatekeeper (`spctl --assess`) and `xcrun stapler validate` when Apple Developer signing is active. | Valid Developer ID signature & notarization ticket confirmed (or exact signing disclosure verified). |
