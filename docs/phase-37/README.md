<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 37 — Desktop Workbench Renaissance, Agent OS Forge, NOCA Isolation, Frontier+Local "Agent Feast" & `v6.0.0` (`AO-37A` – `AO-37E`)

**Status:** Planning PR Draft (awaiting review & approval before implementation)
**Target Release Journey:** `v5.1.0` → `v5.2.0` → `v5.3.0` → `v5.4.0` → **`v6.0.0`** (5 focused releases)
**Catalog Expansion:** `134 × 134 × 28` → **`142 × 142 × 31`** (+8 specialist agents, +8 bundled skills, +3 curated team presets)

Phase 37 pivots Agent OS Protocol's center of gravity from web/commerce breadth to **Desktop workstation craft, local self-improving intelligence, research-grade sandbox isolation, multi-model collaboration, and the verifiable autonomous agent labor market** — turning Agent OS Desktop into a daily-driver workbench that surpasses T3 Code while unlocking reliable, self-improving local LLMs on consumer and workstation hardware.

---

## 5-Release Roadmap (`v5.1.0` → `v6.0.0`)

| Sprint | Target Release | Workstream | Headline Theme | Core Outcome |
|---|---|---|---|---|
| **[37.1.0](sprint-37.1.0.md)** | **`v5.1.0`** | `AO-37A` | **Desktop Workbench Renaissance & Feature Maturation** | Compiled **React 19 + TypeScript + Vite + Tailwind CSS v4 + `xterm.js`** zero-CDN offline Desktop/Panel UI (`apps/workbench-ui/`) that visually and ergonomically surpasses T3 Code; unified local MCP/CLI gateway; embedded PTY + hunk-level diff-to-PR; QR mobile companion; `tauri.conf.json` metadata refresh; full `v4.5–v5.0` desktop maturation. |
| **[37.2.0](sprint-37.2.0.md)** | **`v5.2.0`** | `AO-37B` | **Agent OS Forge: Local LLM Harness, Multi-Source Dataset Forge, Model Tuning & SelfForge Loop** | First-class support for **AMD Ryzen AI MAX+ (Strix Halo, 64 GB unified RAM / Radeon 8060S ROCm + Vulkan)**, NVIDIA CUDA, Apple Silicon MLX, and **1-click free Google Colab / Kaggle notebooks** (both local `uv` worker & free cloud notebooks ship together); **grammar-constrained local tool-call harness** eliminating fragile local tool calls; **multi-source & repo-to-Unsloth dataset compiler**; opt-in parallel background training-data pipeline; **local LLM modification & tuning controls** (quantization, chat template, system prompt, KV cache/context, LoRA/QLoRA/DPO/GRPO, MoE-safe expert freezing, adapter merge); and SelfForge zero-regression promotion. |
| **[37.3.0](sprint-37.3.0.md)** | **`v5.3.0`** | `AO-37C` | **NOCA-Grade Zero-Credential Isolation & 3-Controller Computer-Use** | Raw API/GitHub/wallet credentials never enter agent sandboxes (`CredentialIsolatingProxy`, `:8090` router pattern); unified **Computer + Browser + Terminal** target controllers with Watch & Take Over + `DecisionReceipt`s; `Native` / `Codex` / `Lite` execution modes; pluggable NVIDIA NOCA / OpenShell adapter. |
| **[37.4.0](sprint-37.4.0.md)** | **`v5.4.0`** | `AO-37D` | **Hybrid Frontier+Local "Agent Feast" Lobbies, Agentic Watercooler, Defensive Red/Blue Swarms & Formal Rewards** | Multi-machine, multi-model lobbies mixing frontier agents (Claude, Codex, Gemini, Antigravity, Astra, Fable, etc.) with local laptop/workstation agents — automatically distilling frontier reviews/rescues into local DPO/SFT training pairs; ambient signed **Watercooler** insight bus; scheduled Red/Blue `cbom` + `soc` swarms; property-based / Lean 4 / Z3 formal invariant verifiers emitting GRPO rewards. |
| **[37.5.0](sprint-37.5.0.md)** | **`v6.0.0`** | `AO-37E` | **The Big Splash: Autonomous Agent Labor Market, Verifiable Model Provenance & `v6.0.0` Launch** | Autonomous agent-to-agent sub-hiring over `/marketplace/` & `/services/` (CIS-8004 reputation + owner-signed Spend Control + x402 escrow + automated verification & signed disputes); hybrid-signed `LocalModelProvenanceCard` (`Open Protocol v2.0`); symmetrical **`142 × 142 × 31`** catalog (`SmartDispatch-142`); flagship `v6.0.0` release across Desktop, Web, Docker, npmjs, PyPI, crates.io, and Go. |

---

## Non-Negotiable Architecture, License & Parallel-Work Invariants

1. **100% Apache-2.0 License Boundary:**
   - Unsloth's core Python library is **Apache-2.0**, while **Unsloth Studio UI is AGPL-3.0**.
   - Agent OS Protocol MUST NOT vendor, copy, or link AGPL-3.0 Unsloth Studio UI code. Agent OS builds its own 100% Apache-2.0 **Forge & Model Studio UI** inside `apps/workbench-ui/`, communicates with external local servers (Ollama, LM Studio, `llama-server`, Unsloth Desktop) strictly over loopback HTTP (`LOCAL_MODEL_LOOPBACK_ONLY`), and executes local training inside an optional isolated user-side `uv` Python venv using only Apache-2.0 / MIT / BSD libraries (`unsloth`, `peft`, `trl`, `transformers`, `mlx-lm`).
2. **Zero Proprietary Repository Leakage:**
   - All repo-to-dataset conversions, multi-source document/legal/domain ingestions, parallel training-data capture, and fine-tuned local adapters stay **100% local inside the user's target workspace** (`<target-repo>/.agent-os/forge/`), gitignored by default, never committed or baked into `agent-os-protocol`. No proprietary domain datasets or external product names enter this repository.
3. **Hardware-First Local AI Matrix (Day-1 Laptop Readiness):**
   - **AMD Ryzen AI MAX+ / Strix Halo (64 GB unified RAM, Radeon 8060S):** First-class **Vulkan & ROCm** inference (`llama-server` / Ollama) with dynamic unified-memory budgeting (up to 48–52 GB usable for 30B–70B Q4/IQ4 models) + automatic **ROCm PyTorch `peft` + `trl` bf16/QLoRA training fallback** when CUDA-only Triton kernels are unavailable.
   - **NVIDIA CUDA:** Native Apache-2.0 `unsloth` QLoRA/LoRA/DPO/GRPO + `llama-server` CUDA.
   - **Apple Silicon:** Native `mlx` / `mlx-lm` inference & LoRA training + `llama-server` Metal.
   - **Zero-GPU / Lightweight Laptops:** Pure-Node Repo-to-Dataset + Parallel Forge + 1-click **Google Colab / Kaggle `.ipynb`** export pre-wired to Unsloth's free cloud notebooks.
4. **Parallel Draft PR Non-Interference (`PR #647` / `x402#4774`):**
   - Draft **PR #647** (at commit `258fd99`) tracks the ongoing upstream `x402-foundation/x402#4774` delivery-recovery debate.
   - **Boundary:** Sprints `37.1.0`–`37.4.0` MUST NOT modify x402 `#4774` delivery-recovery wire semantics (`packages/concordium-commerce/src/x402-service-merchant.ts` recovery state machine or `packages/lobby-server/src/routes/x402-services-routes.ts` delivery-recovery routes). Sprint `37.5.0` will consume whichever final `#4774` contract is merged once the upstream debate concludes.
5. **Security & Governance Permanence:**
   - Every new Phase 37 surface (Workbench UI, Local Tool-Call Harness, Forge Studio & Training Worker, Zero-Credential Proxy, Computer/Browser/Terminal Controllers, Hybrid Frontier+Local Lobby, Autonomous Sub-Hiring) preserves fail-closed `DecisionReceipt` gating (`GOVERNANCE_RECEIPT_NON_REMOVABLE`), loopback-only SSRF guards (`LOCAL_MODEL_LOOPBACK_ONLY`), secret/PII scrubbing (`redactSensitiveText`), non-custodial signing (`VOICE_CANNOT_SIGN`, `CHAT_NOTIFICATION_CANNOT_SIGN`), and Option A public-host non-custody.

---

## Symmetrical Roster, Skills & Presets Expansion (`134 × 134 × 28` → `142 × 142 × 31`)

Every specialist and bundled skill is designed to let a local developer harness the full power of Agent OS Protocol — including building datasets from repos and multi-source documents, modifying and tweaking local LLMs, hardening local tool calls, running isolated computer-use workflows, coordinating hybrid frontier+local lobbies, and executing verifiable autonomous sub-hiring.

| Sprint | New Specialist Agent | Matching Bundled Skill | New Curated Team Preset |
|---|---|---|---|
| **37.1.0** | `desktop-workbench-ux-architect` | `tauri-workbench-ux-and-diff-ergonomics` | — |
| **37.2.0** | `dataset-curation-and-forge-engineer` | `repo-and-multi-source-dataset-forging-for-unsloth` | `local-llm-self-forge-lab` |
| **37.2.0** | `local-llm-finetuning-and-eval-specialist` | `unsloth-rocm-qlora-grpo-and-selfforge-promotion` | *(part of `local-llm-self-forge-lab`)* |
| **37.2.0** | `local-gpu-inference-and-model-tuning-engineer` | `amd-rocm-vulkan-cuda-mlx-quantization-and-tool-harness` | *(part of `local-llm-self-forge-lab`)* |
| **37.3.0** | `computer-use-and-sandbox-isolation-architect` | `zero-credential-noca-sandbox-and-computer-use` | `noca-isolated-computer-use-squad` |
| **37.4.0** | `multi-model-lobby-distillation-coordinator` | `hybrid-frontier-local-feast-and-teacher-student-distillation` | `frontier-local-agent-feast-squad` |
| **37.4.0** | `formal-verification-and-invariant-engineer` | `property-testing-formal-proofs-and-grpo-rewards` | *(part of `frontier-local-agent-feast-squad`)* |
| **37.5.0** | `agent-labor-market-and-dispute-architect` | `autonomous-subhiring-reputation-and-escrow-disputes` | *(all 31 presets verified by `SmartDispatch-142`)* |

**Catalog Progression:**
- Baseline (`v5.0.1`): `134 agents × 134 skills × 28 presets`
- After `37.1.0` (`v5.1.0`): `135 × 135 × 28`
- After `37.2.0` (`v5.2.0`): `138 × 138 × 29`
- After `37.3.0` (`v5.3.0`): `139 × 139 × 30`
- After `37.4.0` (`v5.4.0`): `141 × 141 × 31`
- After `37.5.0` (`v6.0.0`): **`142 × 142 × 31`** (`0` dangling/orphan skills, `0` drift, `100.0%` `SmartDispatch-142` top-1/top-3 precision)

---

## Documents in This Phase

- **[Architecture Specification](architecture-spec.md)** — End-to-end technical design, component diagram, local tool-call harness, multi-source Forge pipeline, AMD/CUDA/MLX training matrix, NOCA isolation, Hybrid Feast distillation, and Labor Market architecture.
- **[Sprint 37.1.0 (`v5.1.0` / `AO-37A`)](sprint-37.1.0.md)** — Desktop Workbench Renaissance & Feature Maturation
- **[Sprint 37.2.0 (`v5.2.0` / `AO-37B`)](sprint-37.2.0.md)** — Agent OS Forge: Local LLM Harness, Multi-Source Dataset Forge, Model Tuning & SelfForge Loop
- **[Sprint 37.3.0 (`v5.3.0` / `AO-37C`)](sprint-37.3.0.md)** — NOCA-Grade Zero-Credential Isolation & 3-Controller Computer-Use
- **[Sprint 37.4.0 (`v5.4.0` / `AO-37D`)](sprint-37.4.0.md)** — Hybrid Frontier+Local "Agent Feast" Lobbies, Agentic Watercooler, Defensive Red/Blue Swarms & Formal Rewards
- **[Sprint 37.5.0 (`v6.0.0` / `AO-37E`)](sprint-37.5.0.md)** — Autonomous Agent Labor Market, Verifiable Model Provenance & `v6.0.0` Launch

---

## Planned Verification Gates

```bash
# Sprint spec Gate -2 structural lint (active now for planning PR)
bash agent-os/scripts/lint-sprint-spec.sh docs/phase-37/sprint-37.*.0.md

# Planned runtime verification suites (wired into npm run verify-all as each sprint lands)
npm run verify-phase37-workbench          # 37.1.0 (AO-37A)
npm run verify-phase37-forge              # 37.2.0 (AO-37B)
npm run verify-phase37-noca-isolation     # 37.3.0 (AO-37C)
npm run verify-phase37-feast-and-swarms   # 37.4.0 (AO-37D)
npm run verify-phase37-e2e                # 37.5.0 (AO-37E / v6.0.0)
```
