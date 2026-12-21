<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 37 | Desktop, learning, services and verified commerce

**Start here** · [Implementation order and acceptance gates](execution.md) · [Windows laptop test W01–W15](windows-learning-acceptance.md) · [Architecture](architecture-spec.md)

**Released through v6.0.0.** Sprints `37.8.0`–`37.8.5` and review fixes (`#742`–`#748`) ship as **v6.0.0** (tag `v6.0.0` at `92621e5c`, PR `#749`), bringing together local agent training, reusable services, verifiable agent IDs, Browse-Only `$0` Spend Control, recoverable upgrades, redacted journey correlation, accessibility/UX inventory, blind routing gate, read-only release rehearsal, and Concordium Mobile WalletConnect v2. `W01–W13` remain deferred by the owner until post-`v6.0.0` Windows laptop installation (`#727`); `W14`/`W15` installed checks, live escrow, mobile `10 CCD` check, human AT/INP, physical GPU matrix, `RUSTSEC-2026-0620` optional verifier exception (7 allowed Rust warnings), and independent Draft `#647` remain separate gates. New sprint documents describe requirements. They do not certify device, cloud, network or payment support.

| Release | Sprint range | Deliverable | Exit |
|---|---|---|---|
| [5.7.0](execution.md#v570) | [37.5.0](sprint-37.5.0.md) | Labor Market and model provenance foundations, review fixes and catalog | Integrated checks, accurate controls and bounded release claims |
| [5.8.0](execution.md#v580) | 37.6.0–37.6.11 | Windows learning, continuous improvement, independent job authoring and private services | Implementation checks, two new job families, team, device and controller evidence. W01–W13 follow 6.0.0 publication. |
| [5.9.0](execution.md#v590) | 37.7.0–37.7.6 | Stable two-device access, Seller Studio, wallet and verified commercial execution | W14, delivery and dispute recovery, external evidence per enabled rail |
| [6.0.0](execution.md#v600) | 37.8.0–37.8.5 | Integrated major release, migration, benchmarks and distribution | W15, clean and upgraded journeys, independent decision and verified distribution |

**One release at a time.** Complete the implementation, conduct an independent review, land fixes and verify the merged candidate before preparing each release. Keep the current version until its release PR. A passing automation check cannot substitute for a required installed-product observation.

**Windows acceptance after 6.0.0 publication.** The owner will run [all of W01–W13](windows-learning-acceptance.md#owner-check-after-600-publication) on the AMD Ryzen AI Max+ laptop with Radeon 8060S and 64 GB RAM once Neon verifies the public Windows installer. These checks are deferred across all three release decisions. W14 and W15 keep their separate engineering scope. See the [schedule](execution.md#owner-installation-after-publication).

## Roadmap and scope

| Sprint | Target Release | Workstream | Headline Theme | Core Outcome |
|---|---|---|---|---|
| **[37.1.0](sprint-37.1.0.md)** | **`v5.1.0`** | `AO-37A` | **Desktop Workbench Renaissance & Feature Maturation** | Compiled **React 19 + TypeScript + Vite + Tailwind CSS v4 + `xterm.js`** zero-CDN offline Desktop/Panel UI (`apps/workbench-ui/`) with measured keyboard and diff-review workflows; unified local MCP/CLI gateway; embedded PTY + hunk-level diff-to-PR; QR mobile companion; `tauri.conf.json` metadata refresh; full `v4.5–v5.0` desktop maturation. |
| **[37.2.0](sprint-37.2.0.md)** | **`v5.2.0`** | `AO-37B` | **Agent OS Forge** | Prioritize Radeon 8060S on 64 GB Strix Halo alongside CUDA and MLX. Ship the local `uv` worker and Colab/Kaggle notebook export together. Qualify tool calls, compile eligible datasets, tune models and gate each generation on independent evaluations. |
| **[37.3.0](sprint-37.3.0.md)** | **`v5.3.0`** | `AO-37C` | **NOCA-Grade Zero-Credential Isolation & 3-Controller Computer-Use** | Raw API/GitHub/wallet credentials never enter agent sandboxes (`CredentialIsolatingProxy`, `:8090` router pattern); unified **Computer + Browser + Terminal** target controllers with Watch & Take Over + `DecisionReceipt`s; `Native` / `Codex` / `Lite` execution modes; pluggable NVIDIA NOCA / OpenShell adapter. |
| **[37.4.0](sprint-37.4.0.md)** | **`v5.4.0`** | `AO-37D` | **Hybrid Frontier+Local "Agent Feast" Lobbies, Agentic Watercooler, Defensive Red/Blue Swarms & Formal Rewards** | Multi-machine, multi-model lobbies mixing frontier agents (Claude, Codex, Gemini, Antigravity, Astra, Fable, etc.) with local laptop/workstation agents — distilling eligible, explicitly authorized frontier reviews/rescues into local DPO/SFT training pairs; ambient signed **Watercooler** insight bus; scheduled Red/Blue `cbom` + `soc` swarms; property-based / Lean 4 / Z3 formal invariant verifiers emitting GRPO rewards. |
| **[37.4.5](sprint-37.4.5-job-trials.md)** | **`v5.5.0`** | `AO-37D.5` | **Job Trials (Test Before Delegating)** | Canonical versioned `JobDefinitionContract` carried forward from `5.5.0`; measurable replay & eligibility-first selection (`Pause for review` when required checks fail); deterministic comparators (`supplier-quote-comparison`, `release-readiness-snapshot`); Workbench **Test this job** UI + CLI `agent-os eval trial`; paused-by-default `draft_report` delegation & Approvals Inbox exceptions. |
| **[37.4.6](sprint-37.4.6-agent-services.md)** | **`v5.6.0`** | `AO-37D.6` | **Reusable Agent Services** | **Share as a service** from a passing `5.5.0` trial: generated human form + authenticated MCP tool from `JobDefinitionContract`, private caller/grant checks, Interactive Decision Report comparison, controlled staging/validation/promotion/rollback — establishing callable specialists on an optional loopback listener. |
| [37.5.0](sprint-37.5.0.md) | `v5.7.0` | AO-37E | Labor Market foundations | Agreement, provenance, governance and recovery logic, 142 × 142 × 31 catalog and explicitly scoped offline evidence. |
| [37.6](execution.md#v580) | `v5.8.0` | AO-37F | Learning and custom jobs | Install, teach, train, prove, repeat and use a private service. |
| [37.7](execution.md#v590) | `v5.9.0` | AO-37G | Independent access and commerce | Invite a separate device, publish under control and verify one paid outcome. |
| [37.8](execution.md#v600) | `v6.0.0` | AO-37H | Major acceptance | Reproduce the complete journey and migration on actual distributions. |


## Delivery status

| Sprint | Release | State | Where the evidence is |
|---|---|---|---|
| [37.1.0](sprint-37.1.0.md) | `v5.1.0` | Released; release-review fixes (permission-mode indicator, shared vs dedicated worktree, durable publication recovery) land in `v5.4.0` | [Sprint 37.1.0 status note](sprint-37.1.0.md#status-after-the-v510v530-release-review) · `verify-phase37-workbench`, `-workbench-publish`, `-workbench-recovery` |
| [37.2.0](sprint-37.2.0.md) | `v5.2.0` | Released; release-review fixes (explicit notebook candidate import, per-completion GRPO reward) land in `v5.4.0` | [Sprint 37.2.0 implementation status](sprint-37.2.0.md#implementation-status-v520-candidate) · `verify-phase37-forge-*`, `-forge-import`, `test-forge-worker` |
| [37.3.0](sprint-37.3.0.md) | `v5.3.0` | Released; release-review fixes (per-action Live Viewport fields, capability descriptor, valid Take Over benchmark) land in `v5.4.0` | [Sprint 37.3.0 implementation status](sprint-37.3.0.md#implementation-status) · `verify-phase37-noca-*`, `-controller-drivers`, `-controller-capabilities`, [Benchmarks](../benchmarks.md#controller-take-over-latency-npm-run-benchmark-takeover) |
| [37.4.0](sprint-37.4.0.md) | `v5.4.0` | Released; release orchestration rebuilt (`verify-release-workflows`) | [Sprint 37.4.0 implementation status](sprint-37.4.0.md#implementation-status) |
| [37.4.5](sprint-37.4.5-job-trials.md) | `v5.5.0` | Released (`#688`–`#693`; no catalog additions) | `verify-phase37-job-trials-*` |
| [37.4.6](sprint-37.4.6-agent-services.md) | `v5.6.0` | Released (`#695`–`#699`; no catalog additions) | `verify-phase37-job-services-*` |
| [37.5.0](sprint-37.5.0.md) | `v5.7.0` | Released (`#701`–`#711`; `142 × 142 × 31` catalog) | `verify-phase37-labor-market-*`, `verify-phase37-e2e` |
| [37.6](execution.md#v580) | `v5.8.0` | Released (`#713`–`#725`, `#727`; `W01–W13` deferred post-`v6.0.0`, physical GPU matrix open; `142 × 142 × 31` catalog) | `verify-phase37-forge-*`, `verify-phase37-job-trials-*`, `verify-phase37-job-services-*`, `verify-mobile-companion`, `verify-phase37-controller-*` |
| [37.7](execution.md#v590) | `v5.9.0` | Released (`#733`–`#740`; physical `W14` & live external settlement gates remain separate; `142 × 142 × 31` catalog) | `verify-phase37-job-services-*`, `verify-phase37-labor-market-*`, `verify-governed-x402-pipeline`, `verify-escrow-*`, `verify-phase37-e2e` |
| [37.8](execution.md) | `v6.0.0` | Released (`#742`–`#749`, tag `v6.0.0` at `92621e5c`; `W01–W13` deferred post-`v6.0.0`, `W14`/`W15`/live escrow/mobile/Draft `#647` remain separate gates) | [Review and outstanding evidence](v6-release-evidence-ledger.md) |

## Remaining acceptance evidence

The original open measurements below remain required. Track the busy terminal miss in [37.6.11](sprint-37.6.11.md), training in [37.6.9](sprint-37.6.9.md), installation in [37.8.0](sprint-37.8.0.md) and interaction latency in [37.8.2](sprint-37.8.2.md). A recorded miss is still open.

These items need real hardware, an installed build or access to the release registries, so the maintainer must record them; CI and the container-based suites cannot produce them. Until each is recorded, the UI and release notes keep the current support labels.

| Item | Sprint | What to record | How |
|---|---|---|---|
| Windows Take Over benchmark re-run | 37.3.0 / 37.4.0 | **Done (2026-12-20)** on `win32/x64 10.0.26300`, Ryzen 5 5600H, Node.js `v24.14.0` (200 iterations with-race & `--no-race`). Native OS computer row has no safe automatic slow action to time. | Recorded in [Benchmarks](../benchmarks.md#windows-host-re-run-measured-2026-12-20) (`http/browser` & `--no-race` pass `< 100 ms`; `http/terminal` with race `p95 = 127.8 ms`). |
| GPU training evidence | 37.2.0 / 37.4.0 | Completed step, checkpoint, reload, inference, cancellation and memory exhaustion on Radeon 8060S (Windows and Linux), CUDA and Apple Silicon MLX; local DPO / ORPO / GRPO with `trl`; one Colab or Kaggle notebook run imported back with `agent-os forge import` | `agent-os forge train …`, then `agent-os forge gpu-evidence --run <runId> --out evidence.json` (`gpuRunVerified: true`); see [Sprint 37.2.0](sprint-37.2.0.md#release-evidence) |
| Installed-app measurements | 37.1.0 | The installed desktop app offline on Windows, macOS and Linux: fonts, icons, shell availability, strict script CSP and `?legacy=1` recovery. The legacy Panel stays the default until these pass | Installed builds from the release workflow; see [Sprint 37.1.0](sprint-37.1.0.md#release-evidence) |
| 500-message UI measurements | 37.1.0 | p95 input-to-next-paint below 50 ms for palette open, thread selection and hunk expansion on a 500-message fixture, with the reference machine, build, warm-up and sample count | Record in [Benchmarks](../benchmarks.md) |
| GHCR and crate backfill | Release pipeline | **Done (2026-12-20):** All 6 `v5.1.0`–`v5.3.0` GHCR image workflows succeeded (leaving `:latest` on `v5.4.0`), and all 3 `agent-os-protocol-bridge-5.{1,2,3}.0.crate` archives passed SHA-256 verification and `release-plan.mjs verify-release` (20/20 assets each). | Verified via `RELEASING.md` backfill runs (`50582821831`, `50582834453`, `50582844121`, `50582850986`, `50582855226`, `50582858169`). |

---

## Non-Negotiable Architecture, License & Parallel-Work Invariants

1. **Apache-2.0 project code and approved dependencies**
   - Unsloth's core Python library is **Apache-2.0**, while **Unsloth Studio UI is AGPL-3.0**.
   - Keep the Forge UI Apache-2.0. Never vendor or link Studio. Use loopback interfaces for user-managed services. For managed training recipes, inspect the exact lockfile, extras, wheels and transitive licenses per platform against the Apache-2.0 / MIT / BSD allowlist before installation. Block unreviewed or out-of-policy recipes and offer a compliant alternative. Check model, adapter and dataset terms separately.
2. **Workspace data remains private**
   - Keep proprietary sources, derived rows, logs and adapters in the target workspace's ignored `.agent-os/forge/` directory. Exclude it from commits, sync and support bundles. Disable capture by default. Treat frontier routing, training reuse and cloud export as separate permissions. Generate notebooks locally with synthetic data by default. Never package private workspace material for a cloud notebook.
3. **Hardware qualification targets**
   - **AMD Ryzen AI MAX+ / Strix Halo (64 GB, Radeon 8060S)** is the owner’s post-publication Windows configuration. Arrange independent hardware for any earlier support claim. Test Vulkan and ROCm inference separately from ROCm PyTorch training on Windows and Linux. Derive context and model limits from measured available memory including KV cache, peak allocation and OS headroom. Label each combination verified, experimental or unsupported.
   - **NVIDIA CUDA** targets `llama-server` inference and approved LoRA/QLoRA/DPO/GRPO recipes. Apply the same dependency and device checks to optional Unsloth support.
   - **Apple Silicon:** Native `mlx` / `mlx-lm` inference & LoRA training + `llama-server` Metal.
   - **CPU-only laptops** support Node dataset compilation and one-click Colab/Kaggle notebook generation. External compute, accelerator type and free quota depend on the provider.
4. **Independent conformance work (`PR #647` / `x402#4774`)**
   - Draft **PR #647** (at commit `258fd99`) tracks the ongoing upstream `x402-foundation/x402#4774` delivery-recovery debate.
   - Keep the delivery-recovery state machine and routes unchanged through `37.4.0`. `#647` is a local conformance proposal. At `37.7.5` pin a reviewed recovery profile in an adapter, record the upstream status and run matching fixtures. If the proposal remains open, identify local behavior explicitly and defer any upstream compatibility claim. Escrow requires separate evidence.
5. **Governance across releases**
   - Every new Phase 37 surface (Workbench UI, Local Tool-Call Harness, Forge Studio & Training Worker, Zero-Credential Proxy, Computer/Browser/Terminal Controllers, Hybrid Frontier+Local Lobby, Autonomous Sub-Hiring) preserves fail-closed `DecisionReceipt` gating (`GOVERNANCE_RECEIPT_NON_REMOVABLE`), loopback-only SSRF guards (`LOCAL_MODEL_LOOPBACK_ONLY`), secret/PII scrubbing (`redactSensitiveText`), non-custodial signing (`VOICE_CANNOT_SIGN`, `CHAT_NOTIFICATION_CANNOT_SIGN`), and Option A public-host non-custody.

## Delivery order inside each release

| Release | First working path | Evidence before enabling the full feature |
|---|---|---|
| `5.1` | Installed offline Workbench, one worktree and read-only diff | Review selected hunks, publish once, recover on restart and enforce surface permissions. |
| `5.2` | Qualify one local model and create a private dataset manifest | Train, reload, compare, approve and roll back a generation. Validate notebook export independently. |
| `5.3` | Apply the shared execution policy to all three controllers | Stop during a pending operation, hand back explicitly and inspect a redacted audit record. |
| `5.4` | Route a single authorized review across two machines | Demonstrate separate training permission, revoked room access and failed verification. |
| `5.5` | Test a job | A measured winner and narrowly approved delegation. |
| `5.6` | Validate one private service | Fresh local caller, explicit owner limits and revision recovery. |
| `5.7` | Rehearse an agreement offline | Verify reservations, evidence, provenance and uncertainty. |
| `5.8` | Train from permitted work | Demonstrate improvement on fresh work, repeat and teach a new private job. |
| `5.9` | Use a private service from another machine | Demonstrate independent delivery and separate payment and escrow evidence. |
| `6.0` | Rehearse on a clean and upgraded product | Require all linked evidence and independent acceptance. |

Start the local capability checks in `5.1` before any PTY or CLI write. Reuse them for `5.2` workers. Full controller orchestration remains in `5.3`. Record the tested build, environment, evidence and rollback path for each release. Distinguish offline CI results from installed, hardware and live-service checks.

---

## Symmetrical Roster, Skills & Presets Expansion (`134 × 134 × 28` → `142 × 142 × 31`)

Every specialist and bundled skill is designed to let a local developer harness the full power of Agent OS Protocol — including building datasets from repos and multi-source documents, modifying and tweaking local LLMs, hardening local tool calls, running isolated computer-use workflows, coordinating hybrid frontier+local lobbies, and executing verifiable autonomous sub-hiring.

| Sprint | New Specialist Agent | Matching Bundled Skill | New Curated Team Preset |
|---|---|---|---|
| **37.1.0** | `desktop-workbench-ux-architect` | `tauri-workbench-ux-and-diff-ergonomics` | — |
| **37.2.0** | `dataset-curation-and-forge-engineer` | `repo-and-multi-source-dataset-forging-for-unsloth` | `local-llm-self-forge-lab` |
| **37.2.0** | `local-llm-finetuning-and-eval-specialist` | `unsloth-rocm-qlora-grpo-and-selfforge-promotion` | *(part of `local-llm-self-forge-lab`)* |
| **37.2.0** | `local-gpu-inference-and-model-tuning-engineer` | `amd-rocm-vulkan-cuda-mlx-quantization-and-tool-harness` | *(part of `local-llm-self-forge-lab`)* |
| **37.3.0** | `computer-use-and-sandbox-isolation-architect` | `noca-zero-credential-isolation-and-target-controllers` | `noca-isolated-computer-use-squad` |
| **37.4.0** | `multi-model-lobby-distillation-coordinator` | `hybrid-frontier-local-feast-and-teacher-student-distillation` | `frontier-local-agent-feast-squad` |
| **37.4.0** | `formal-verification-and-invariant-engineer` | `property-testing-formal-proofs-and-grpo-rewards` | *(part of `frontier-local-agent-feast-squad`)* |
| **37.5.0** | `agent-labor-market-and-dispute-architect` | `autonomous-subhiring-reputation-and-escrow-disputes` | *(all 31 presets verified by `SmartDispatch-142`)* |

**Catalog Progression:**
- Baseline (`v5.0.1`): `134 agents × 134 skills × 28 presets`
- After `37.1.0` (`v5.1.0`): `135 × 135 × 28`
- After `37.2.0` (`v5.2.0`): `138 × 138 × 29`
- After `37.3.0` (`v5.3.0`): `139 × 139 × 30`
- After `37.4.0` (`v5.4.0`): `141 × 141 × 31`
- After `37.5.0` (`v5.7.0`) target **`142 × 142 × 31`**, zero drift and 100% top-1/top-3 accuracy on roster-derived smoke prompts. Report held-out dispatch accuracy separately.

---

## Documents in This Phase

- **[Architecture Specification](architecture-spec.md)** — End-to-end technical design, component diagram, local tool-call harness, multi-source Forge pipeline, AMD/CUDA/MLX training matrix, NOCA isolation, Hybrid Feast distillation, and Labor Market architecture.
- **[Sprint 37.1.0 (`v5.1.0` / `AO-37A`)](sprint-37.1.0.md)** — Desktop Workbench Renaissance & Feature Maturation
- **[Sprint 37.2.0 (`v5.2.0` / `AO-37B`)](sprint-37.2.0.md)** — Agent OS Forge: Local LLM Harness, Multi-Source Dataset Forge, Model Tuning & SelfForge Loop
- **[Sprint 37.3.0 (`v5.3.0` / `AO-37C`)](sprint-37.3.0.md)** — NOCA-Grade Zero-Credential Isolation & 3-Controller Computer-Use
- **[Sprint 37.4.0 (`v5.4.0` / `AO-37D`)](sprint-37.4.0.md)** — Hybrid Frontier+Local "Agent Feast" Lobbies, Agentic Watercooler, Defensive Red/Blue Swarms & Formal Rewards
- **[Sprint 37.4.5 (`v5.5.0` / `AO-37D.5`)](sprint-37.4.5-job-trials.md)** — Job Trials (Test Before Delegating) & Canonical `JobDefinitionContract`
- **[Sprint 37.4.6 (`v5.6.0` / `AO-37D.6`)](sprint-37.4.6-agent-services.md)** — Reusable Agent Services
- [Sprint 37.5.0](sprint-37.5.0.md) for v5.7.0
- [All 25 follow-on sprint specifications](execution.md) with dependency order, contract checks, acceptance and rollback
- [Windows learning acceptance](windows-learning-acceptance.md) for daily work and services
- [Create a private service with your own agent](owner-created-services.md)
- [v5.0 to v6.0 upgrade and compatibility inventory](v6-upgrade-and-compatibility.md)
- [Accessibility and UX control inventory](accessibility-and-ux-inventory.md)
- [v6.0.0 release evidence ledger and acceptance gate](v6-release-evidence-ledger.md)

---

## Verification Gates

```bash
# Sprint spec Gate -2 structural lint (active now for planning PR)
bash agent-os/scripts/lint-sprint-spec.sh docs/phase-37/sprint-37.*.md

# Runtime verification suites (all wired into npm run verify-all)
npm run verify-phase37-workbench          # 37.1.0 (AO-37A)
npm run verify-phase37-forge              # 37.2.0 (AO-37B)
npm run verify-phase37-noca-isolation     # 37.3.0 (AO-37C)
npm run verify-phase37-feast-and-swarms   # 37.4.0 (AO-37D)
npm run verify-release-workflows          # release pipeline (all releases)
npm run verify-phase37-e2e                # 37.5.0 (AO-37E / v5.7.0)
```
