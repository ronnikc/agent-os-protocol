<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.2.0 — Agent OS Forge: Local LLM Harness, Multi-Source Dataset Forge, Model Tuning & SelfForge Loop (`v5.2.0` / `AO-37B`)

**Phase:** 37

**Created:** 2026-12-20 (follow-up contract)

**Priority:** Preserve shipped behavior

**Status:** Shipped in v5.2.0 (#672, #673, #674, #675 — hardware evidence & listed follow-ups tracked below)
**Target Release:** `v5.2.0`
**Catalog Milestone:** `135 × 135 × 28` → `138 × 138 × 29`

## Goal
Make local LLMs genuinely reliable as coding and domain specialists on consumer and workstation hardware (**AMD Ryzen AI MAX+ 64 GB / Radeon 8060S ROCm + Vulkan**, NVIDIA CUDA, Apple Silicon MLX) by shipping a **grammar-constrained local tool-call harness**, a **multi-source & repo-to-Unsloth dataset compiler**, an **opt-in parallel background training-data pipeline**, **local LLM modification & tuning controls** (quantization, chat template, system prompt, context/KV cache, LoRA/QLoRA/DPO/GRPO, MoE-safe freezing, adapter merge), **both** an isolated local `uv` GPU training worker and one-click Colab/Kaggle notebook export, and a **SelfForge zero-regression promotion loop**.

## Dependencies
- Sprint `37.1.0` (`apps/workbench-ui/`).
- `packages/providers/src/local-model-service-manager.ts`, `packages/memory/src/self-learning-engine.ts`, `packages/memory/src/dependency-graph.ts`, `packages/loop/src/self-improve-eval.ts`.
- Maintain Apache-2.0 project code, review resolved dependency licenses and exclude AGPL-3.0 Unsloth Studio UI.
- Zero changes to draft `PR #647` (`258fd99`) or `x402#4774`.

## Affected Modules
- `packages/adapters/src/local-tool-harness.ts` *(GBNF/JSON-Schema grammar-constrained tool calling, multi-dialect repair, micro-schema lazy projection, deterministic retry & qualification benchmark)*
- `packages/providers/src/hardware-profiler.ts` *(AMD Strix Halo / Radeon 8060S ROCm + Vulkan unified-RAM detector, NVIDIA CUDA, Apple Silicon MLX, safe VRAM budgeter)*
- `packages/forge/` *(new Apache-2.0 package `@agent-os/forge`: multi-source & repo-to-dataset compiler, async parallel trajectory harvester, secret/PII/license filter, Colab/Kaggle `.ipynb` generator, model tweak/quant/merge helper, local `uv` training worker supervisor, SelfForge promotion evaluator)*
- Workspace registration, build graph, lockfiles and verification scripts for `@agent-os/forge`.
- `packages/memory/src/self-learning-engine.ts` & `.husky/post-merge` *(opt-in async Forge event emission)*
- `agent-os/scripts/forge-cli.ts` & `bin/agent-os.mjs` (`agent-os forge export-repo|ingest|capture|dataset|notebook|tune|quantize|train|qualify-model|promote|hardware|gpu-evidence`)
- `agent-os/scripts/panel-routes/forge-routes.ts` & `apps/workbench-ui/src/views/ForgeStudio.tsx`
- `agent-os/sub-agents/` *(3 new specialist agents + 3 new bundled skills + `local-llm-self-forge-lab` preset → `138 × 138 × 29`)*
- `agent-os/scripts/verify-phase37-forge.ts` *(wired into `npm run verify-all`)*

## Acceptance Criteria
1. **Hardware Auto-Profiler & Multi-Vendor Local Model Studio:** Automatically detects **AMD Ryzen AI MAX+ / Radeon 8060S (ROCm + Vulkan + unified RAM up to 64 GB+)**, NVIDIA CUDA, Apple Silicon MLX, or CPU-only laptops; calculates safe unified/VRAM budgets; manages 1-click pull/start/stop/swap across `llama-server`, Ollama, LM Studio, MLX, and Unsloth Desktop strictly over loopback (`LOCAL_MODEL_LOOPBACK_ONLY`).
2. **Local tool calls (`local-tool-harness.ts`)** Require valid arguments, current tool permissions and bounded repair attempts for every dialect. An invalid or ambiguous result must cause zero dispatches. Test each path below.
   - Native **GBNF / JSON-Schema constrained sampling** when supported by `llama-server` / Ollama / OpenAI-compatible local backends.
   - **Multi-dialect tool-call recovery parser** (Hermes `<tool_call>`, Qwen XML, Llama 3.x JSON, Mistral `[TOOL_CALLS]`, markdown fenced JSON) + schema validation with exact field-level repair prompts.
   - **Micro-schema lazy projection** (binding only the 3–8 relevant compact tool schemas per turn from `ToolCatalogManager` so 7B–35B local models stay sharp).
   - **20-task live Tool-Call Qualification Benchmark** (`agent-os forge qualify-model <model>`) scoring file-edit, shell, search, and multi-step tool tasks before enabling a model for autonomous worktrees.
3. **Multi-Source & Repo-to-Trainable-Format Compiler (`agent-os forge export-repo` & `ingest`):** Pure-Node compiler (zero Python required) converting source repositories (AST/symbol chunks + `dependency-graph.ts` context neighborhoods, git commit/PR diffs, unit tests) **and other developer sources** (Markdown docs, PDFs, HTML/text legal & domain references, Knowledge Base entries, diaries, accepted `SkillPatchProposal`s) into Unsloth-ready **SFT (ChatML/ShareGPT JSONL)**, **DPO (chosen/rejected JSONL)**, and **GRPO (prompt + approved verifier ID)** datasets — strictly honoring `.agent-os-forgeignore`, secret/PII redaction (`redactSensitiveText`), deduplication, and workspace-local storage (`<target-repo>/.agent-os/forge/`, gitignored by default).
4. **Opt-In Parallel "Build Trainable Data While Agents Work" Pipeline:** Toggled per workspace (`OFF` by default) in Workbench UI header & Memory settings. Dispatches asynchronously off the hot path (`< 2 ms` overhead) on verified worktree diffs & PR merges (SFT), retried failures / `sandbox_undo` followed by passing fix (DPO), memory/diary & approved skill updates (domain SFT), and verifier-backed Loop tasks (GRPO).
5. **Local LLM Modification & Tweaking Controls:** Inside `ForgeStudio.tsx` and `agent-os forge tune|quantize`, local developers can configure inference knobs (context length, KV-cache quantization, GPU layer offload, flash attention, temperature/top-p/min-p, system prompt, chat-template inspection/override), training hyperparameters (LoRA/QLoRA/DPO/ORPO/GRPO, rank `r`, `alpha`, dropout, LR, target modules, **SelfForge MoE-safe expert freezing**), and post-training adapter merge + GGUF/IQ (`IQ4_XS`, `Q4_K_M`, `Q8_0`) or MLX quantization & hot-registration.
6. **Dual-Path Training (Both Ship Together in `v5.2.0`):**
   - **Local GPU worker (`uv`).** Target CUDA, ROCm PyTorch `peft` + `trl` on Radeon 8060S and `mlx-lm` on Apple Silicon. Select recipes only after dependency and hardware checks. Show loss, step, throughput, memory and clear unsupported states. Never silently switch to cloud compute.
   - **One-click notebook export.** Generate Colab and Kaggle notebooks locally with a synthetic sample, schema, approved recipe and import instructions. Require a separate scoped export decision for any eligible non-private data. Check the generated artifact for disallowed content. Provider quotas and GPU allocation are outside this gate.
7. **Model promotion.** Implement the [SelfForge gate](architecture-spec.md) with frozen, disjoint held-out cases, the tool qualifier and per-case comparisons. Require evidence of no regressions on the defined suite and a human `DecisionReceipt`. Demonstrate rollback to the previous generation.
8. **Symmetrical Local-Developer Roster Expansion (`138 × 138 × 29`):** Adds:
   - `dataset-curation-and-forge-engineer` + `repo-and-multi-source-dataset-forging-for-unsloth`
   - `local-llm-finetuning-and-eval-specialist` + `unsloth-rocm-qlora-grpo-and-selfforge-promotion`
   - `local-gpu-inference-and-model-tuning-engineer` + `amd-rocm-vulkan-cuda-mlx-quantization-and-tool-harness`
   - Team preset: `local-llm-self-forge-lab`
   Passing `agent-os roster audit` with `0` drift and `0` dangling/orphan skills.
9. **Pagination, Error Parsing & Loading States:** Dataset browser, training runs, and eval history endpoints return paginated `{ data, total, page, page_size }` unwrapped via `(res as any).data ?? []` per **R-23**. Errors surface via `err?.response?.data?.error ?? error.message` in `toast.error`. Export, Ingest, Generate Notebook, Tune, Quantize, Start Training, Qualify, and Promote buttons enforce `disabled={saving || loading}`.

### Release evidence

- Start with one tool-call qualification run, then an eligible local dataset, then training and re-import. Enforce source rights and record the private lineage manifest from ingestion. Exclude held-out material and derived examples from background capture. Verify capture off, retention expiry and permission withdrawal. A full queue cannot block dispatch.
- On the 64 GB Radeon 8060S reference host, publish separate Windows and Linux results for Vulkan inference, ROCm inference and training. For every advertised configuration record device, driver, OS, backend, model, context, peak memory and evidence of the claimed operation. Training requires a completed step, checkpoint, reload and inference. Exercise cancellation and memory exhaustion. Apply the same rules to CUDA and MLX.
- Check both notebook formats offline with synthetic input, no workspace paths or embedded credentials, and a round-trip import fixture. Record real provider runs separately. Require dependency review for the resolved training environment.
- Reject promotion when two variants pass 19/20 but the cheaper one loses a required approval case. Reject incomplete reports and artifact changes after evaluation. Verify successful promotion, restart and rollback.

## Reuse Check (R-43)
- **Reusing:** `LocalModelServiceManager` (`packages/providers/src/local-model-service-manager.ts`), `SelfLearningEngine` (`packages/memory/src/self-learning-engine.ts`), `DependencyGraph` (`packages/memory/src/dependency-graph.ts`), `runAbEvalSuite` (`packages/relay/src/eval-harness.ts`) for scoring, the existing locked skill evaluator for its design only, `ToolCatalogManager` (`packages/adapters/src/harness-tool-scheduler.ts`), and `redactSensitiveText` (`packages/protocol-core`).
- **No match:** `@agent-os/forge` (multi-source & repo-to-Unsloth compiler, hardware profiler for AMD Strix Halo/ROCm/Vulkan, Colab/Kaggle `.ipynb` generator, model tweak/quant helper, and `uv` training worker supervisor) and `local-tool-harness.ts` (GBNF grammar + multi-dialect tool-call repair).

## C.1 API Contract Trace
- Mount point: `agent-os/scripts/agent-os-panel-server.ts` → `/api/forge/*` (`agent-os/scripts/panel-routes/forge-routes.ts` over `agent-os/scripts/forge-service.ts`). Every route enforces the loopback `Host`/`Origin` guard, is refused on hosted surfaces (`403 FORGE_HOSTED_DENIED`) and is pinned to the Panel's active workspace (`400 FORGE_WORKSPACE_PINNED` for any other `workspaceDir`).
- Endpoints (as shipped):
  - `GET /api/forge/hardware` → live profile (`hardwareClass`, `gpuModel`, `inferenceBackends`, `recommendedVramBudgetMb`, `budgetSource`, `trainingSupport`, `probe`) + `capture` stats + `trustedSignerConfigured`.
  - `GET /api/forge/datasets` → `{ data, total, page, page_size }` (R-23).
  - `POST /api/forge/export-repo` | `POST /api/forge/ingest` → `formats[]`, optional `datasetId`, `includeGitHistory`, `documents[]`, `diffPairs[]`, `grpoItems[]`. Redaction is always on.
  - `POST /api/forge/datasets/:datasetId/permit` → `manifestDigest`, `uses[]` (`local-training`, `notebook-export`). Records the approval and re-digests the dataset.
  - `GET|POST /api/forge/permissions`, `POST /api/forge/permissions/:grantId/revoke` → `purpose`, explicit `eligibleSources[]`; data-bound purposes need `datasetId` + `manifestDigest`; optional `baseModel`, `recipe`, `providerId`, `destination`, `ttlMs`. Revoke takes `reason` and `withdrawData`.
  - `GET /api/forge/capture`, `POST /api/forge/capture-toggle` (`enabled`, optional `grantId`; enabling needs a `background-capture` grant), `POST /api/forge/capture/flush`.
  - `POST /api/forge/notebook` → `target`, `baseModel`, `recipe`, `mode` (`synthetic` default; `dataset` needs `datasetId`, `manifestDigest` and a `notebook-export` `grantId`); `GET /api/forge/notebooks/:filename` downloads it with `X-Agent-OS-Sha256`.
  - `GET|POST /api/forge/tune` → runtime profile (`modelId`, `backend`, `quant`, `contextTokens`, `temperature`, `topP`, `maxTokens`, optional `paramsBillions`) with a server-computed `profileDigest`; `POST /api/forge/quantize` → memory plan (`400` when it does not fit).
  - `POST /api/forge/qualify` → `baseUrl` (loopback), `backend`, `model`; stores the report as `qr_…`. `GET /api/forge/qualifications`.
  - `POST /api/forge/train` (`202`) → `datasetId`, `manifestDigest`, `grantId`, `baseModel`, optional `backend` (`unsloth-cuda`|`rocm-peft`|`mlx-lora`) and `hyperparams`. The grant must be bound to the dataset digest and, when pinned, the base model and recipe.
  - `GET /api/forge/runs` (R-23 + SelfForge summary), `GET /api/forge/runs/:runId` (run, resolved artifact, merge jobs), `GET /api/forge/runs/:runId/stream` (SSE: `snapshot`, `update`, `merge`, `end`).
  - `POST /api/forge/runs/:runId/cancel` → idempotent; `cancelling` until the worker exits, then `cancelled` with `workerTerminated: true`.
  - `POST /api/forge/runs/:runId/merge` → merge + optional GGUF quantization job.
  - `GET /api/forge/servers` → `{ configured, binary, kind, reason, endpointPolicy, modelStores, servers }`; `POST /api/forge/servers/start` (`202`) → exactly one of `runId` (serve a completed run's artifact; the server re-digests it and refuses `409 FORGE_MODEL_SERVER_ARTIFACT_MISMATCH` on drift) or `modelPath` (+ optional `modelId`; must resolve inside a model store, else `400 FORGE_MODEL_PATH_OUTSIDE_STORE`). The Panel spawns `AGENT_OS_FORGE_MODEL_SERVER_BIN` itself (argv only, loopback port it allocated, scrubbed env); with no binary configured it answers `501 FORGE_MODEL_SERVER_UNAVAILABLE`, and a port another process holds is `409 FORGE_MODEL_SERVER_PORT_IN_USE`. `POST /api/forge/servers/verify` → `{ baseUrl, modelId, runId? }` returns the endpoint identity; `POST /api/forge/servers/stop` → `serverId`. Client-supplied digests are refused. `verified_managed_server` requires an OS proof that every LISTEN socket on the port belongs to the child (`portOwnership`: `procfs-inode` on Linux, `lsof` on macOS, `get-nettcpconnection` or `netstat` on Windows); when the tool is missing or fails the endpoint stays `operator_attested`. During a verified evaluation the proof is repeated before and after every evaluation call (Linux also requires every accepted server-side socket on the port to be the child's), so an SO_REUSEPORT co-listener bound mid-suite fails the evaluation with `409 FORGE_ENDPOINT_IDENTITY_CHANGED` and no report is stored, even if it leaves before the final re-check. Live children are recorded one file per entry in `<userData>/forge/model-servers.ledger.d/<serverId>.json` (no shared file is rewritten, so Panels sharing a user-data dir cannot lose each other's entries; a legacy `model-servers.ledger.json` is still read and pruned) (pid, process group, port, binary and executable real paths, OS start-time identity, owner pid and boot id); the next Panel boot reaps entries whose owner is gone when the process's start time and executable still match (never a reused pid) and reports them as `orphanReap` on `GET /api/forge/servers`.
  - `POST /api/forge/runs/:runId/evaluate` → candidate and baseline loopback endpoints plus their stored qualification report IDs; returns a server-stored `evalReportId`. Each endpoint is recorded as `verified` (a Panel-managed child that owns the listening port and serves the re-digested artifact) or `operator_attested` with the reason. The promotion gate refuses non-verified endpoints (`ENDPOINT_NOT_VERIFIED`) unless `AGENT_OS_FORGE_ALLOW_ATTESTED_ENDPOINTS=1`; the identity kinds and policy are part of the signed promotion terms.
  - `POST /api/forge/runs/:runId/promote` → `evalReportId`, `profileModelId`, optional tokenizer/template change approvals, `decisionReceipt`; `preview: true` returns the gate verdict, exact terms and `termsDigest`. Artifact, profile, tokenizer and template digests are computed server-side; client reports, generation IDs and artifact digests are refused.
  - Notebook round trip (imported candidates, `origin: imported`, ids `imp_…`): `POST /api/forge/imports` (`201`) → `adapterDir` (absolute), `datasetId`, `baseModel`, optional `manifestDigest`, `notebookExport: { filename?, sha256 }`. The PEFT folder must hold `adapter_config.json` and a structurally valid `adapter_model.safetensors`; symlinks / junctions (`FORGE_IMPORT_SYMLINK_REFUSED`), hard links and paths leaving the folder (`FORGE_IMPORT_PATH_ESCAPE`), pickle files (`FORGE_IMPORT_UNSAFE_FORMAT`) and folders over `AGENT_OS_FORGE_IMPORT_MAX_BYTES` (default 8 GiB) / `AGENT_OS_FORGE_IMPORT_MAX_FILES` (default 256) (`413 FORGE_IMPORT_TOO_LARGE`) are refused; `checkpoint-*` and `training_args.bin` are left behind. Every file is copied into `<workspace>/.agent-os/forge/imports/<imp_id>/artifact` with its SHA-256; the record (sealed by a digest) keeps the notebook export, base model, dataset lineage, importer and time. A synthetic notebook, another dataset or base model is `409 FORGE_IMPORT_PROVENANCE_MISMATCH`. `GET /api/forge/imports` (R-23), `GET /api/forge/imports/:runId` (+ live `integrity`), `POST /api/forge/imports/:runId/requalify` → `baseUrl`, `backend`, `model`: the live 20-task qualification bound to the candidate (under `verified_required` the endpoint must be a Panel-managed server serving the imported artifact, else `409 FORGE_IMPORT_ENDPOINT_UNVERIFIED`). Evaluate and promote use `/api/forge/runs/<imp_id>/evaluate|promote`; evaluation needs the requalification (`409 FORGE_IMPORT_REQUALIFICATION_REQUIRED`), and promotion needs the candidate's own evaluation of the current digest (`409 FORGE_IMPORT_EVALUATION_STALE`). Serving, requalification, evaluation (before and after the suite) and promotion (and its preview) re-hash the stored files in chunks that yield to the Panel's event loop: any difference invalidates the candidate (`409 FORGE_IMPORT_ARTIFACT_CHANGED`, then `FORGE_IMPORT_INVALIDATED`). The import routes are loopback-guarded and hosted-refused but not operator-gated (promotion still needs a trusted-signer receipt). Merge / quantize of an imported adapter is `409 FORGE_IMPORT_MERGE_UNSUPPORTED`. CLI: `agent-os forge import <dir> --dataset <id> --base <model> [--notebook-manifest <exported.ipynb>]`, `imports`, `serve <imp_id>`, `requalify <imp_id> --base-url … --model …`, then `evaluate` / `promote`.
  - `agent-os forge gpu-evidence [--run <runId>] [--out evidence.json]` → schema `agent-os.forge.gpu-evidence.v2`: a live hardware probe (memory values tagged `measured`, `estimated` or `unavailable`) plus, with `--run`, the run's recorded worker device facts. `gpuRunVerified` is true only for a completed `uv` worker run that recorded a GPU device, steps and peak memory; otherwise `executionDevice` says `not_executed`, `cpu` or `unknown`. Secrets and the home directory are scrubbed from the output.
  - `GET /api/forge/selfforge`, `POST /api/forge/baseline/freeze` (`baselineModelDir`, `profileModelId`, `suite`, `decisionReceipt` when replacing an active baseline, `preview`), `POST /api/forge/rollback` (`targetGenerationId`, `decisionReceipt`, `preview`).

## Implementation Status (`v5.2.0` candidate)
- **Automated evidence:** `verify-phase37-forge-harness`, `-hardware`, `-core`, `-training`, `-promotion`, `-service` and `-forge` (live Panel + CLI) run in `verify-all` on Linux and Windows. The service suite exercises the real routes end to end: capture producers, dataset permit, grants and pins, notebook download, live 20-task qualification against scripted loopback models, training with SSE, server-side evaluation, signed promotion, replay refusal, rollback and data withdrawal.
- **Outstanding release evidence:** the real-hardware runs listed under *Release evidence* (Radeon 8060S on Windows and Linux, CUDA, MLX: completed step, checkpoint, reload, inference, cancellation and memory exhaustion) have not been recorded. Automated training uses an in-process worker seam.
- **Not yet implemented from the acceptance criteria (at `v5.2.0`):** local DPO, ORPO and GRPO training (refused locally; DPO and GRPO notebook recipes exist), ROCm training on Windows, the KV-cache / GPU-offload / flash-attention / min-p / chat-template knobs and server start/stop from Forge Studio (criteria 1 and 5), and runtime producers for retried-task and verifier-task capture events (the inbox accepts them).
- **Trust boundary (at `v5.2.0`):** the evaluation endpoints are attested by the operator; the gate binds the evaluated run's artifact digest, but cannot prove which weights a loopback server is serving.
- **Update in Sprint 37.4.0 (`#682` and its review fix wave):**
  - Local DPO, ORPO and GRPO training run on `rocm-peft` and `unsloth-cuda` (`mlx-lora` stays LoRA-only). GRPO rows must name an executable completion verifier (`exact-answer`, `regex-full-match`, `json-schema`, `python-unit-tests`, `smt-unsat`, `formal-invariant`); provenance-only rows are refused with `409 FORGE_GRPO_VERIFIER_NOT_EXECUTABLE`. `python-unit-tests` runs the tests and the model's solution in separate processes (in `bwrap` by default), so the solution cannot forge the verdict, and a reward-variance guard fails runs with no learning signal.
  - Forge Studio starts, verifies and stops Panel-managed model servers (`/api/forge/servers/*`, `AGENT_OS_FORGE_MODEL_SERVER_BIN`). An endpoint is `verified` only when it is a Panel-managed child that owns the listening port and serves the re-digested artifact; identity is re-checked before the report is stored. The promotion gate refuses other endpoints unless `AGENT_OS_FORGE_ALLOW_ATTESTED_ENDPOINTS=1`, and the signed terms are now `agent-os-forge-selfforge-terms/v3` (v2 receipts no longer match).
  - Loop retries and verifier-backed Loop tasks are real capture producers; `agent-os forge gpu-evidence` emits schema `v2`.
  - Still outstanding: the real-hardware release evidence above, ROCm training on Windows, and GRPO with `trl` on a real GPU. Port ownership on macOS and Windows was checked with canned tool output only.
- **Status after the `v5.1.0`–`v5.3.0` release review (fixed for `v5.4.0`):**
  - *Notebook instructions led to a dead end* (the final cell said to copy the adapter into the Forge directory, but evaluation needs a known run): **fixed.** The final cell now lists `agent-os forge import`, `serve`, `requalify`, `evaluate`, `promote --preview` and `promote` with a receipt, and the import is real: checksummed copy with provenance, requalification on a verified Panel-managed endpoint, evaluation against the frozen suite, the unchanged signed promotion gate, and permanent invalidation when the stored files change (see the import routes in the C.1 trace above). `agent-os forge promote --preview` also no longer reports every preview as blocked. Verified by `verify-phase37-forge-import` (fresh workspace, restart mid-flow, signed promote, rollback, tamper; in process and through the real Panel and CLI).
  - *GRPO rewarded the wrong answer* (the `v5.2.0` notebook's placeholder reward was always 0; the follow-up local worker dropped the verifier id and could score comment text): **fixed.** The worker keeps each row's verifier and scores every completion through it, refuses whole-row scores, and runs the verifier preflight before `import torch`; the exported notebook embeds the worker's portable verifiers, refuses code-executing and bridge verifiers, and will not train without a real reward function. Verified by `test-forge-worker` (`GrpoAdditionRegressionTest`: the correct `add` outranks the wrong one with the expected assertions in a comment) and `verify-phase37-forge-core` (all eight notebooks executed offline). CI now runs `test-forge-worker` on Linux.
  - Still open: Forge Studio has no import screen (CLI and Panel API only), an imported adapter cannot be merged or quantized, and the notebook GPU runs are part of the hardware evidence above.

## C.2 Form Completeness Gate
- Entity reference check: Base Model, Dataset, Source Types, Training Backend, LoRA Preset (incl. MoE-Safe), Quantization Format, and Target Cloud (`colab`|`kaggle`) use `<select>` / multi-select controls.
- Required field check: Matches backend route validation; opt-in capture toggle includes explicit local-only privacy notice.
- Button state check covers ordinary submissions with `disabled={saving || loading}`. Keep Cancel responsive during training and show the actual worker state.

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
| Publishing signed Model Provenance Cards to `/marketplace/` | Deferred improvement | Sub-sprint 37.7.6 (`AO-37G`) after local card support in 37.5.0 |
| Bundling PyTorch/CUDA/ROCm wheels inside the Tauri binary | Scope boundary | Kept strictly in optional user-side `uv` venv to preserve lean cross-platform Tauri installers |
| Vendoring AGPL-3.0 Unsloth Studio UI | Scope boundary | Preserves Agent OS Protocol's 100% Apache-2.0 license boundary |

## Work Breakdown for release regression

Run 37.6.0–37.6.4 on approved local inputs, then close the hardware matrix in 37.6.9. Use the exact served generation again in 37.7.6. See the [execution order](execution.md).

## Risk Assessment for follow-up work

A trained model may differ from the served model. Requalify the final bytes and preserve the previous generation for rollback.
