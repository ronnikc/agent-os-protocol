<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.2.0 — Agent OS Forge: Local LLM Harness, Multi-Source Dataset Forge, Model Tuning & SelfForge Loop (`v5.2.0` / `AO-37B`)

**Status:** Planning Draft (awaiting Phase 37 approval)
**Target Release:** `v5.2.0`
**Catalog Milestone:** `135 × 135 × 28` → `138 × 138 × 29`

## Goal
Make local LLMs genuinely reliable as coding and domain specialists on consumer and workstation hardware (**AMD Ryzen AI MAX+ 64 GB / Radeon 8060S ROCm + Vulkan**, NVIDIA CUDA, Apple Silicon MLX) by shipping a **grammar-constrained local tool-call harness**, a **multi-source & repo-to-Unsloth dataset compiler**, an **opt-in parallel background training-data pipeline**, **local LLM modification & tuning controls** (quantization, chat template, system prompt, context/KV cache, LoRA/QLoRA/DPO/GRPO, MoE-safe freezing, adapter merge), **both** an isolated local `uv` GPU training worker and 1-click free Colab/Kaggle notebooks, and a **SelfForge zero-regression promotion loop**.

## Dependencies
- Sprint `37.1.0` (`apps/workbench-ui/`).
- `packages/providers/src/local-model-service-manager.ts`, `packages/memory/src/self-learning-engine.ts`, `packages/memory/src/dependency-graph.ts`, `packages/loop/src/self-improve-eval.ts`.
- Strict **100% Apache-2.0 boundary**: never vendor/link AGPL-3.0 Unsloth Studio UI.
- Zero changes to draft `PR #647` (`258fd99`) or `x402#4774`.

## Affected Modules
- `packages/adapters/src/local-tool-harness.ts` *(GBNF/JSON-Schema grammar-constrained tool calling, multi-dialect repair, micro-schema lazy projection, deterministic retry & qualification benchmark)*
- `packages/providers/src/hardware-profiler.ts` *(AMD Strix Halo / Radeon 8060S ROCm + Vulkan unified-RAM detector, NVIDIA CUDA, Apple Silicon MLX, safe VRAM budgeter)*
- `packages/forge/` *(new Apache-2.0 package `@agent-os/forge`: multi-source & repo-to-dataset compiler, async parallel trajectory harvester, secret/PII/license filter, Colab/Kaggle `.ipynb` generator, model tweak/quant/merge helper, local `uv` training worker supervisor, SelfForge promotion evaluator)*
- `packages/memory/src/self-learning-engine.ts` & `.husky/post-merge` *(opt-in async Forge event emission)*
- `agent-os/scripts/forge-cli.ts` & `bin/agent-os.mjs` (`agent-os forge export-repo|ingest|capture|dataset|notebook|tune|quantize|train|qualify-model|promote|hardware`)
- `agent-os/scripts/panel-routes/forge-routes.ts` & `apps/workbench-ui/src/views/ForgeStudio.tsx`
- `agent-os/sub-agents/` *(3 new specialist agents + 3 new bundled skills + `local-llm-self-forge-lab` preset → `138 × 138 × 29`)*
- `agent-os/scripts/verify-phase37-forge.ts` *(wired into `npm run verify-all`)*

## Acceptance Criteria
1. **Hardware Auto-Profiler & Multi-Vendor Local Model Studio:** Automatically detects **AMD Ryzen AI MAX+ / Radeon 8060S (ROCm + Vulkan + unified RAM up to 64 GB+)**, NVIDIA CUDA, Apple Silicon MLX, or CPU-only laptops; calculates safe unified/VRAM budgets; manages 1-click pull/start/stop/swap across `llama-server`, Ollama, LM Studio, MLX, and Unsloth Desktop strictly over loopback (`LOCAL_MODEL_LOOPBACK_ONLY`).
2. **Hardened Local LLM Tool-Call Harness (`local-tool-harness.ts`):** Eliminates local LLM tool-call fragility via:
   - Native **GBNF / JSON-Schema constrained sampling** when supported by `llama-server` / Ollama / OpenAI-compatible local backends.
   - **Multi-dialect tool-call recovery parser** (Hermes `<tool_call>`, Qwen XML, Llama 3.x JSON, Mistral `[TOOL_CALLS]`, markdown fenced JSON) + schema validation with exact field-level repair prompts.
   - **Micro-schema lazy projection** (binding only the 3–8 relevant compact tool schemas per turn from `ToolCatalogManager` so 7B–35B local models stay sharp).
   - **20-task live Tool-Call Qualification Benchmark** (`agent-os forge qualify-model <model>`) scoring file-edit, shell, search, and multi-step tool tasks before enabling a model for autonomous worktrees.
3. **Multi-Source & Repo-to-Trainable-Format Compiler (`agent-os forge export-repo` & `ingest`):** Pure-Node compiler (zero Python required) converting source repositories (AST/symbol chunks + `dependency-graph.ts` context neighborhoods, git commit/PR diffs, unit tests) **and other developer sources** (Markdown docs, PDFs, HTML/text legal & domain references, Knowledge Base entries, diaries, accepted `SkillPatchProposal`s) into Unsloth-ready **SFT (ChatML/ShareGPT JSONL)**, **DPO (chosen/rejected JSONL)**, and **GRPO (prompt + deterministic verifier command)** datasets — strictly honoring `.agent-os-forgeignore`, secret/PII redaction (`redactSensitiveText`), deduplication, and workspace-local storage (`<target-repo>/.agent-os/forge/`, gitignored by default).
4. **Opt-In Parallel "Build Trainable Data While Agents Work" Pipeline:** Toggled per workspace (`OFF` by default) in Workbench UI header & Memory settings. Dispatches asynchronously off the hot path (`< 2 ms` overhead) on verified worktree diffs & PR merges (SFT), retried failures / `sandbox_undo` followed by passing fix (DPO), memory/diary & approved skill updates (domain SFT), and verifier-backed Loop tasks (GRPO).
5. **Local LLM Modification & Tweaking Controls:** Inside `ForgeStudio.tsx` and `agent-os forge tune|quantize`, local developers can configure inference knobs (context length, KV-cache quantization, GPU layer offload, flash attention, temperature/top-p/min-p, system prompt, chat-template inspection/override), training hyperparameters (LoRA/QLoRA/DPO/ORPO/GRPO, rank `r`, `alpha`, dropout, LR, target modules, **SelfForge MoE-safe expert freezing**), and post-training adapter merge + GGUF/IQ (`IQ4_XS`, `Q4_K_M`, `Q8_0`) or MLX quantization & hot-registration.
6. **Dual-Path Training (Both Ship Together in `v5.2.0`):**
   - **Local GPU Worker (`uv` isolated venv):** Orchestrates Apache-2.0 `unsloth` on CUDA/supported ROCm, **automatic ROCm PyTorch `peft` + `trl` bf16/QLoRA fallback** for AMD Radeon 8060S / Strix Halo (avoiding CUDA-only Triton failures), and `mlx-lm` on Apple Silicon; streams live loss, step, tok/s, and VRAM/RAM curves to `ForgeStudio.tsx`.
   - **1-Click Free Cloud Notebook Export:** Generates self-contained `.ipynb` bundles for **Google Colab (T4/L4/A100)** and **Kaggle** pre-wired to Unsloth's free notebook templates, dataset schemas, LoRA/GRPO hyperparameters, and GGUF/LoRA re-import instructions.
7. **SelfForge Zero-Regression Promotion Gate:** Replays held-out repo + tool-call qualification evals against every newly trained generation (`gen-N`) via `runLockedSelfImprovementEval`. Blocks promotion fail-closed on any regression (`EVAL_REGRESSION_BLOCKED`), requires explicit human `DecisionReceipt` approval, and preserves instant rollback to `gen-(N-1)`.
8. **Symmetrical Local-Developer Roster Expansion (`138 × 138 × 29`):** Adds:
   - `dataset-curation-and-forge-engineer` + `repo-and-multi-source-dataset-forging-for-unsloth`
   - `local-llm-finetuning-and-eval-specialist` + `unsloth-rocm-qlora-grpo-and-selfforge-promotion`
   - `local-gpu-inference-and-model-tuning-engineer` + `amd-rocm-vulkan-cuda-mlx-quantization-and-tool-harness`
   - Team preset: `local-llm-self-forge-lab`
   Passing `agent-os roster audit` with `0` drift and `0` dangling/orphan skills.
9. **Pagination, Error Parsing & Loading States:** Dataset browser, training runs, and eval history endpoints return paginated `{ data, total, page, page_size }` unwrapped via `(res as any).data ?? []` per **R-23**; errors surface via `err?.response?.data?.error ?? error.message` in `toast.error`; Export, Ingest, Generate Notebook, Tune, Quantize, Start Training, Cancel, Qualify, and Promote buttons enforce `disabled={saving || loading}`.

## Reuse Check (R-43)
- **Reusing:** `LocalModelServiceManager` (`packages/providers/src/local-model-service-manager.ts`), `SelfLearningEngine` (`packages/memory/src/self-learning-engine.ts`), `DependencyGraph` (`packages/memory/src/dependency-graph.ts`), `runLockedSelfImprovementEval` (`packages/loop/src/self-improve-eval.ts`), `ToolCatalogManager` (`packages/adapters/src/harness-tool-scheduler.ts`), and `redactSensitiveText` (`packages/protocol-core`).
- **No match:** `@agent-os/forge` (multi-source & repo-to-Unsloth compiler, hardware profiler for AMD Strix Halo/ROCm/Vulkan, Colab/Kaggle `.ipynb` generator, model tweak/quant helper, and `uv` training worker supervisor) and `local-tool-harness.ts` (GBNF grammar + multi-dialect tool-call repair).

## C.1 API Contract Trace
- Mount point: `agent-os/scripts/agent-os-panel-server.ts` → `/api/forge/*`
- Endpoints:
  - `GET /api/forge/hardware` → `{ gpuVendor, gpuModel, backends[], totalRamMb, recommendedVramBudgetMb, trainingSupport }`
  - `GET /api/forge/datasets` → `{ data: ForgeDataset[], total, page, page_size }` (R-23 unwrap)
  - `POST /api/forge/export-repo` & `POST /api/forge/ingest` → required: `workspaceDir`, `sources[]`, `formats[]` (`sft`|`dpo`|`grpo`), `redactSecrets: true`
  - `POST /api/forge/capture-toggle` → required: `workspaceDir`, `enabled`
  - `POST /api/forge/tune` & `POST /api/forge/quantize` → required: `modelId`, `profile`
  - `POST /api/forge/notebook` → required: `datasetId`, `baseModel`, `target` (`colab`|`kaggle`), `recipe` (`qlora`|`lora`|`dpo`|`grpo`)
  - `POST /api/forge/train` → required: `datasetId`, `baseModel`, `backend` (`unsloth-cuda`|`rocm-peft`|`mlx-lora`), `preset`
  - `GET /api/forge/runs` → `{ data: ForgeTrainRun[], total, page, page_size }` + SSE stream `GET /api/forge/runs/:id/stream`
  - `POST /api/forge/runs/:id/promote` → required: `evalReportId`, `decisionReceipt`.

## C.2 Form Completeness Gate
- Entity reference check: Base Model, Dataset, Source Types, Training Backend, LoRA Preset (incl. MoE-Safe), Quantization Format, and Target Cloud (`colab`|`kaggle`) use `<select>` / multi-select controls.
- Required field check: Matches backend route validation; opt-in capture toggle includes explicit local-only privacy notice.
- Button state check: Export, Ingest, Save Tuning Profile, Quantize, Generate Notebook, Start Training, Cancel, Qualify Model, and Promote buttons enforce `disabled={saving || loading}`.

## B5 Accessibility (MANDATORY)
- Live loss/VRAM charts include screen-reader-accessible summary tables (`aria-describedby`), keyboard-navigable dataset row inspection, WCAG 2.1 AA high-contrast status badges (`PASS` / `REGRESSION_BLOCKED` / `TRAINING`), `aria-live="polite"` progress updates, and focus trap on the Promotion Receipt modal.

## Agent Assignment
| Role | Responsibility |
|---|---|
| `local-llm-finetuning-and-eval-specialist` (Lead) | `uv` training worker, LoRA/QLoRA/DPO/GRPO tuning, MoE-safe presets, SelfForge promotion gate |
| `local-gpu-inference-and-model-tuning-engineer` | Local tool-call harness (GBNF + multi-dialect repair), AMD Strix Halo/Radeon 8060S ROCm+Vulkan profiler, quantization & model tweaks |
| `dataset-curation-and-forge-engineer` | Repo + multi-source dataset compiler, parallel background trajectory harvester, Colab/Kaggle `.ipynb` generator |
| `backend` | `forge-routes.ts`, `forge-cli.ts`, `SelfLearningEngine` async event hooks |
| `frontend` | `ForgeStudio.tsx` UI (hardware gauge, model tuner, dataset inspector, live training telemetry, qualifier) |
| Accessibility Specialist (Lead) | WCAG 2.1 AA audit of `ForgeStudio.tsx` charts, tables, toggles, and focus-trapped modals |
| `security` | Secret/PII scrubbing audit, loopback SSRF checks, zero-AGPL license audit |

## Out of Scope
| Item | Classification | Action |
|---|---|---|
| Multi-machine Frontier-Teacher → Local-Student Lobby distillation | Deferred improvement | Sub-sprint 37.4.0 (`AO-37D`) |
| Publishing signed Model Provenance Cards to `/marketplace/` | Deferred improvement | Sub-sprint 37.5.0 (`AO-37E`) |
| Bundling PyTorch/CUDA/ROCm wheels inside the Tauri binary | Scope boundary | Kept strictly in optional user-side `uv` venv to preserve lean cross-platform Tauri installers |
| Vendoring AGPL-3.0 Unsloth Studio UI | Scope boundary | Preserves Agent OS Protocol's 100% Apache-2.0 license boundary |
