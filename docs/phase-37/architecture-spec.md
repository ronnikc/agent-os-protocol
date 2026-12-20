<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 37 — Technical Architecture Specification

This specification defines the end-to-end architecture for **Agent OS Protocol `v5.1.0` → `v6.0.0` (`AO-37A` – `AO-37H`)**. All components preserve Agent OS Protocol's core invariants: **Apache-2.0 project code with reviewed dependencies**, **zero custody of user keys**, **fail-closed `DecisionReceipt` governance**, **loopback-only local model SSRF protection**, and **zero proprietary data leakage**.

---

## 1. System Architecture Diagram

```mermaid
flowchart TB
  subgraph UI["apps/workbench-ui (React 19 + TS + Vite + Tailwind v4 + xterm.js · Zero-CDN CSP)"]
    W1["Thread Workbench<br/>Worktrees · Split Diff · PTY · Cmd+K"]
    W2["Forge & Model Studio<br/>Hardware Gauge · Multi-Source Datasets · Tune & Train"]
    W3["NOCA Live Viewport<br/>Computer + Browser + Terminal Takeover"]
    W4["Swarm Feast & Labor Market<br/>Frontier+Local · Watercooler · Marketplace"]
  end

  subgraph CORE["Desktop Sidecar & Relay (Node 22 + Tauri v2 Rust Shell)"]
    PROXY["Zero-Credential Model & Tool Proxy<br/>(NOCA :8090 pattern)"]
    HARNESS["Hardened Local Tool-Call Harness<br/>GBNF Grammar · Multi-Dialect Repair · Micro-Schemas"]
    FORGE["Async Background Forge Pipeline<br/>SFT / DPO / GRPO + Secret/PII Scrubber"]
    GATE["SelfForge Promotion Gate<br/>Frozen model comparison and owner approval"]
    PROV["Model Provenance Signer<br/>(Open Protocol v2.0 Ed25519 + ML-DSA-65)"]
  end

  subgraph RUN["Execution, Training & Coordination Backends"]
    LOCAL["Local Inference & Model Tuning<br/>AMD ROCm/Vulkan (Strix Halo 64GB) · CUDA · MLX · Ollama · LM Studio"]
    TRAIN["Dual-Path Training Targets<br/>uv Worker (Unsloth CUDA / ROCm PEFT / MLX) · Colab/Kaggle .ipynb"]
    FRONTIER["Frontier Teachers (Lobby)<br/>Claude · Codex · Gemini · Antigravity · Astra · Fable"]
    NOCA["Isolated Target Controllers<br/>OS Sandbox · Computer / Browser / Terminal · NOCA / OpenShell"]
    MKT["Autonomous Labor Market<br/>CIS-8004 Reputation · Spend Control · Payment + Escrow"]
  end

  UI --> CORE
  PROXY --> HARNESS --> LOCAL
  PROXY --> FRONTIER
  HARNESS --> NOCA
  HARNESS -. "eligible local events" .-> FORGE
  FORGE --> TRAIN --> GATE --> LOCAL
  GATE --> PROV -. "opt-in public summary" .-> MKT
  FRONTIER -. "verified pairs with reuse permission" .-> FORGE
```

---

## 2. `apps/workbench-ui/` — Build & Serving Model (`AO-37A`)

- **Stack:** React 19, TypeScript (strict), Vite, Tailwind CSS v4, `xterm.js` (integrated PTY terminal), virtualized thread timeline, syntax-highlighted hunk-level diff viewer.
- **Zero-CDN Strict CSP:** All fonts (Inter, JetBrains Mono), icons, and assets are bundled locally into `dist/workbench-ui/`. No external CDN requests, no `unsafe-inline` scripts.
- **Unified Serving Surfaces:**
  1. **Tauri v2 Desktop (`apps/desktop/`):** Serves compiled `dist/workbench-ui/` via the bundled Node 22 sidecar with native OS window chrome, system tray, OS Keychain, and PTY WebSocket stream.
  2. **Localhost Panel (`agent-os-panel-server.ts`):** Defaults to `dist/workbench-ui/` while keeping `?legacy=1` fallback serving `agent-os-panel/` during the `v5.x` migration window.
   3. **Hosted Lobby (`/panel/`)** shares the bundle. Resolve capabilities on the server for every request and stream. Hosted and legacy surfaces cannot grant local execution authority. Omit local PTY, filesystem, config writes, training and local signing from hosted routes.
- **Unified Local MCP & CLI Gateway (`packages/adapters/src/unified-mcp-gateway.ts`):** Single Desktop panel discovers local CLI installations (Claude Code, Codex CLI, Gemini CLI, OpenCode, Cursor), previews dry-run JSON/TOML config diffs, rejects secret exposure (`CONNECT_SECRET_EXPOSURE_BLOCKED`), and syncs MCP servers and governance proxy endpoints in one click.

### Execution policy from `AO-37A`

Bind operations to principal, workspace, thread, target, action and expiry. Check current policy at execution and on reconnect, including legacy routes. Apply a minimal child environment, scoped filesystem and network access and independent cancellation to PTY, CLI and training workers. Deny unsupported operations when the required isolation is unavailable. Extend this boundary in `AO-37C`.

---

## 3. Hardened Local LLM Tool-Call Harness (`AO-37B`)

Local open-weight models often fail under generic cloud harnesses because of bloated tool catalogs, formatting drift, and unrecovered syntax errors. `packages/adapters/src/local-tool-harness.ts` solves this at the harness layer:

1. **GBNF / JSON-Schema Constrained Decoding:** Emits backend-native grammar constraints when talking to `llama-server`, Ollama structured output, or compatible OpenAI-format local endpoints.
2. **Multi-Dialect Tool-Call Recovery Parser:** Normalizes Hermes `<tool_call>`, Qwen XML, Llama 3.x JSON, Mistral `[TOOL_CALLS]`, and markdown fenced JSON blocks into one canonical validated tool-call envelope.
3. **Field-Level Repair Loop:** On JSON or schema mismatch, returns compact field-specific correction guidance (up to a bounded retry limit) rather than dumping raw stack traces.
4. **Micro-Schema Lazy Projection:** Uses `ToolCatalogManager` to expose only the 3–8 most relevant compact tool schemas per turn so 7B–35B local models avoid schema confusion and preserve context budget.
5. **20-Task Model Qualification Benchmark (`agent-os forge qualify-model <model>`):** Runs deterministic file-read, hunk-edit, shell, search, and multi-step tool-calling tasks before allowing a local model to execute autonomous worktrees. Failed tasks can escalate to a frontier teacher only under the separate routing policy in `37.4.0`. A rescue cannot count as an independent local pass.

---

## 4. Multi-Source & Repo-to-Unsloth Dataset Compiler + Parallel Forge (`AO-37B`)

The new `@agent-os/forge` package (`packages/forge/`) runs purely in Node.js (zero Python required for dataset building):

### 4.1 Multi-Source Ingestion & Format Compilers
- **Source Adapters:**
  - Source repositories (AST/symbol-aware chunking + `packages/memory/src/dependency-graph.ts` context neighborhoods)
  - Git commit & PR diffs (refactoring pairs, bug-fix before/after pairs)
  - Technical docs, Markdown, plain text, HTML, and PDFs (e.g., architecture specs, regulatory/legal references, internal handbooks)
  - Workspace Knowledge Base entries, agent diaries, and approved `SkillPatchProposal`s from `packages/memory/src/self-learning-engine.ts`
  - Live verified agent execution trajectories (off the hot path)
- **Output Dataset Formats (Unsloth-Ready):**
  - **SFT:** ChatML / ShareGPT JSONL with configurable system prompt & chat template
  - **DPO / ORPO:** `(prompt, rejected, chosen)` preference pairs mined from failed-attempt → verified-fix sequences and `sandbox_undo` recoveries
  - **GRPO** records a prompt, approved verifier ID and expected assertions. Resolve the verifier from a local registry. Treat imported rows as data with no execution authority.
- **Privacy & Safety Gate:** Every row passes through `redactSensitiveText`, respects `<target-repo>/.agent-os-forgeignore`, deduplicates near-identical examples, and writes strictly inside `<target-repo>/.agent-os/forge/datasets/` (gitignored by default).
- **Lineage** starts before chunking. Record source revision, workspace, permitted uses, provider and policy revision, split, transformations and expiry in a private manifest. Isolate evaluation material by project or time and exclude duplicates across splits. Recheck eligibility before capture, training and export. Propagate withdrawal to derived rows and pending jobs and flag affected generations for review.

### 4.2 Opt-In Parallel Background Capture
- **Default:** `OFF` per workspace. Enabled via an explicit toggle in the Workbench UI header or `agent-os forge capture --enable`.
- **Non-Blocking Dispatch:** Emits structured trajectory events asynchronously (`< 2 ms` hot-path overhead) whenever turns finish, tests pass/fail, retries resolve, worktrees merge, or memories/skills update.
- **Outcome and permission** must both pass. Include a failed attempt only as an eligible, scrubbed negative paired with its verified correction. Exclude held-out replay, unapproved provider text and private payloads from capture, queues and telemetry.

---

## 5. Local LLM Modification, Tweaking & Dual-Path Training (`AO-37B`)

### 5.1 Apache-2.0 License Boundary
- Unsloth core (`unsloth` Python package) is Apache-2.0; Unsloth Studio UI is AGPL-3.0.
- Keep the UI in `apps/workbench-ui/`. Apply the [managed dependency policy](README.md) to the user-side `uv` worker and generated recipes. Record pinned dependency inventories per platform. Disable unsupported recipes.

### 5.2 Hardware Auto-Profiler & Backend Matrix (`packages/providers/src/hardware-profiler.ts`)
| Hardware Class | Inference Backend | Training Backend | Notes |
|---|---|---|---|
| **AMD Ryzen AI MAX+ / Strix Halo (64 GB, Radeon 8060S)** | Vulkan / ROCm (`llama-server` / Ollama) | Test ROCm PyTorch `peft` + `trl` separately for bf16 and QLoRA | Budget from measured memory. Only select a verified recipe on the detected stack. |
| **NVIDIA CUDA GPUs** | CUDA (`llama-server` / Ollama / LM Studio) | Approved `peft` / `trl` or eligible Unsloth recipes | Verify each method and device profile independently. |
| **Apple Silicon (M-series)** | MLX / Metal (`llama-server` / Ollama / LM Studio) | `mlx-lm` native LoRA | Unified memory budgeting tuned for Metal. |
| **CPU-only laptops** | Optional CPU `llama-server` | Local Colab / Kaggle `.ipynb` generator | Synthetic sample and re-import steps included. Remote execution requires separate consent and capacity. |

### 5.3 Model Modification & Tuning Surface (`ForgeStudio.tsx` + `agent-os forge`)
- **Runtime Tuning:** Context length, KV-cache quantization, GPU layer offload, flash attention toggle, temperature/top-p/min-p, system prompt templates, and chat-template inspection/override.
- **Training Tweaks:** Method (`LoRA`, `QLoRA`, `DPO`, `ORPO`, `GRPO`), rank `r`, `alpha`, dropout, learning rate, warmup, scheduler, target modules, and **SelfForge MoE-safe presets** (freeze routed experts on sparse MoE architectures, train shared backbone modules).
- **Adapter Merge & Quantization:** Merge LoRA adapters back into base weights, quantize to GGUF / IQ4_XS / Q4_K_M / Q8_0 (or MLX quant), and hot-register into the Local Model Studio.

### 5.4 SelfForge Zero-Regression Promotion Gate
- Add a model-specific evaluator under `packages/forge/`. Reuse `runAbEvalSuite` for case execution and reporting. `runLockedSelfImprovementEval` evaluates compiled skills. Neither existing recommendation is sufficient for model promotion.
- Freeze the baseline, candidate, tokenizer, template, runtime profile, evaluation suite, scoring units, trial count and tolerances. Compare identical held-out tasks and all 20 qualification tasks. Block any lost required case, unauthorized effect, missing evidence or breached threshold (`EVAL_REGRESSION_BLOCKED`). Token or latency gains cannot offset a failed required case.
- Bind explicit human approval to the exact artifact, report, profile and active baseline. Revalidate on activation, atomically switch the active generation and retain the previous one for rollback. Evaluate the final merged or quantized artifact before activating it.

---

## 6. NOCA-Grade Zero-Credential Isolation & 3-Controller Computer-Use (`AO-37C`)

Modeled on NVIDIA NOCA's 3-tier isolation architecture:

1. **Operator Host & Zero-Credential Proxy (`packages/local-sandbox/src/credential-proxy.ts`):** Mirrors NOCA's `:8090` router pattern. Sandboxed agents and CLI subprocesses receive only short-lived scoped `sessionToken`s. The proxy injects real LLM API keys, GitHub tokens, and external credentials strictly outside the sandbox after policy + budget checks. Rust `apps/desktop/src-tauri/src/os_sandbox.rs` scrubs sensitive env vars prior to spawning confined processes (`SANDBOX_CREDENTIAL_LEAK_BLOCKED`). Treat each session token as a revocable credential scoped to one target, allowed actions and expiry. Keep long-lived provider, GitHub and wallet secrets outside the worker.
2. **Three Unified Target Controllers (`packages/browser-tools/src/target-controllers.ts`):**
   - **Browser Controller:** Extends `BrowserTakeoverSession` + CDP + Teach-a-Skill recorder.
   - **Terminal Controller:** Scoped PTY with policy allowlists, secret redaction, and honest exit statuses.
   - **Computer Controller (opt-in):** OS accessibility tree + bounded screenshot/window interaction gated by app/window allowlists and `COMPUTER_MUTATION_RECEIPT_REQUIRED` on destructive actions.
3. **Execution Modes:** `Native` (autonomous inside policy), `Codex` (terminal/code-focused), `Lite` (human-in-the-loop step confirmation) — with irreversible actions always receipt-gated.
4. **Optional NOCA / OpenShell Adapter (`packages/local-sandbox/src/noca-adapter.ts`):** Connects over verified HTTPS/mTLS to an external VM/container target running NVIDIA NOCA / OpenShell with full `Open Protocol v2.0` receipts and replayable audit timelines.

---

## 7. Hybrid Frontier+Local "Agent Feast", Watercooler & Formal Rewards (`AO-37D`)

- **Hybrid Feast Router (`packages/lobby-server/src/hybrid-feast-router.ts`):** Coordinates multi-machine lobbies combining frontier cloud agents (Claude, Codex, Gemini, Antigravity, Astra, Fable, etc.) with local laptop/workstation execution agents via the Workstation Bridge. Routes planning/architecture/review to frontier teachers and high-volume execution/testing to local agents, escalating after `N` stalls only within authorized destination, data and cost limits. Otherwise pause locally.
- **Teacher-Student Distiller (`packages/forge/src/teacher-student-distiller.ts`)** requires capture consent, allowed reuse for the provider/model and purpose, workspace permission and a verified outcome. Deny unknown rights. Keep the operational review usable even when reuse is blocked.
- **Agentic Watercooler (`packages/lobby-server/src/watercooler-bus.ts`):** Signed, room-ACL-isolated (`WATERCOOLER_ACL_ISOLATED`), compact `InsightBeacon` events (`<= 280 chars`) retrieved selectively via `HybridRecall` within a strict `<= 400 tokens/turn` budget so parallel agents share discoveries without context bloat.
- **Continuous defensive review (`packages/loop/src/defensive-red-blue-preset.ts`)** schedules authorized inventory, SOC rule checks and isolated regression fixtures, with human review of proposed fixes.
- **Formal & Property-Based Invariant Verifiers (`packages/loop/src/formal-invariant-verifier.ts`):** Runs property-based suites (plus optional user-installed Lean 4 / Z3 CLIs) returning deterministic `0.0–1.0` rewards consumable by `@agent-os/forge` GRPO jobs.

---

## 8. Autonomous Agent Labor Market & Model Provenance (`AO-37E` / `v5.7.0` foundations)

- **Agent Labor Market Coordinator (`packages/concordium-commerce/src/agent-labor-market.ts`)** checks identity and reputation, applies the current owner-signed Spend Control policy and reserves obligations before hiring. Browse-only stays the default. Hard-limit violations deny. Only eligible in-policy orders can request approval. Separate payment confirmation, fulfillment, independent acceptance and escrow disposition.
- **Recovery profile** follows the [parallel work boundary](README.md). Keep `#647` independent. Pin the chosen adapter and run the [37.5 acceptance cases](sprint-37.5.0.md) and [37.7.5 evidence](sprint-37.7.5.md) before enabling a rail.
- **Local Model Provenance Cards (`packages/forge/src/model-provenance-card.ts`)** derive an opt-in, hybrid-signed (`Ed25519` + `ML-DSA-65`) public summary from the private `5.2` manifest. Include the permitted artifact reference, evaluation scope and results. Keep private paths, source content, prompts and private dataset fingerprints local.

## 9. Learning and job contracts (AO-37F, v5.8.0)

The following are target contracts. Reuse existing stores and migrate additively. Never rewrite a signed record or recompute a historical digest under new semantics.

| Boundary | Immutable binding | On change or failure |
|---|---|---|
| Verified task → lesson | Workspace, source revision, observed outcome, correction, reviewer, reuse purpose and grant | Quarantine unverified data. Dismissal leaves the current skill intact. |
| Lesson → training batch | Rights snapshot, lineage, exclusions, evaluation split, base, recipe, toolchain, destination | Revalidate before use. Withdrawing rights freezes descendants pending review. |
| Training → serving | Original package, output bytes, tokenizer, runtime profile, actual loaded artifact, blind report | Requalify after conversion. Switch only the selected agent after approval and probe. |
| Definition → trial | Canonical definition and evaluator revisions, skill, tools, destination, model and frozen cases | Any semantic change invalidates eligibility. Retain v1.0 compatibility. |
| Trial → service | Authenticated owner, exact measured winner, fresh target probe, revision, allowed tools and budget | Stage immutably, promote atomically, pin admitted work. Rollback affects new calls. |

Agent recall and skill updates have their own version history. Model training is a separate, opt-in path. Use [the four-condition evaluation](windows-learning-acceptance.md#how-to-tell-whether-the-model-learned) to attribute a change. Raw private inputs never leave their authorized environment.

## 10. Two-device operation and settlement (AO-37G, v5.9.0)

Separate the operator Panel, the named caller origin, discovery and listing, and the isolated signer. Keep model connections local. A caller grant permits only the bound service and actions. It conveys no workspace authority, publication, training right or spending grant. Require independent authority at each transition.

Resolve the listing, executable revision, terms and provider fingerprint before admitting an order. Store purchase, invocation, delivery and disposition IDs separately. Use atomic durable claims with payload digests and observed outcomes across processes. Late results belong to the original revision. A lost response triggers lookup. Uncertain payment retains the reservation. Confirmed payment with uncertain delivery pauses fulfillment. No unverified state may authorize payment, automatic replay or escrow release. See [paid invocation](sprint-37.7.3.md) and [recovery](sprint-37.7.5.md).

## 11. Major release boundary (AO-37H, v6.0.0)

Carry forward compatibility fixtures, authority decisions and redacted evidence across the upgrade. Separate local data recovery from reconciliation of external effects. Revalidate the served identity, current grants, open reservations and pending decisions before reopening admission. Use [the execution order](execution.md#v600) to trace installed, upgraded and published artifacts to a single reviewed source tree.
