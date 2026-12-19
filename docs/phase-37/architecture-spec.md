<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 37 — Technical Architecture Specification

This specification defines the end-to-end architecture for **Agent OS Protocol `v5.1.0` → `v6.0.0` (`AO-37A` – `AO-37E`)**. All components preserve Agent OS Protocol's core invariants: **100% Apache-2.0 licensing**, **zero custody of user keys**, **fail-closed `DecisionReceipt` governance**, **loopback-only local model SSRF protection**, and **zero proprietary data leakage**.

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
    GATE["SelfForge Promotion Gate<br/>(packages/loop/self-improve-eval.ts)"]
    PROV["Model Provenance Signer<br/>(Open Protocol v2.0 Ed25519 + ML-DSA-65)"]
  end

  subgraph RUN["Execution, Training & Coordination Backends"]
    LOCAL["Local Inference & Model Tuning<br/>AMD ROCm/Vulkan (Strix Halo 64GB) · CUDA · MLX · Ollama · LM Studio"]
    TRAIN["Dual-Path Training Targets<br/>uv Worker (Unsloth CUDA / ROCm PEFT / MLX) · Free Colab/Kaggle .ipynb"]
    FRONTIER["Frontier Teachers (Lobby)<br/>Claude · Codex · Gemini · Antigravity · Astra · Fable"]
    NOCA["Isolated Target Controllers<br/>OS Sandbox · Computer / Browser / Terminal · NOCA / OpenShell"]
    MKT["Autonomous Labor Market<br/>CIS-8004 Reputation · Spend Control · x402 Escrow"]
  end

  UI --> CORE
  PROXY --> HARNESS --> LOCAL
  PROXY --> FRONTIER
  HARNESS --> NOCA
  HARNESS -. "verified diffs + frontier rescues + memory" .-> FORGE
  FORGE --> TRAIN --> GATE --> LOCAL
  GATE --> PROV --> MKT
  FRONTIER -. "DPO teacher-student pairs" .-> FORGE
```

---

## 2. `apps/workbench-ui/` — Build & Serving Model (`AO-37A`)

- **Stack:** React 19, TypeScript (strict), Vite, Tailwind CSS v4, `xterm.js` (integrated PTY terminal), virtualized thread timeline, syntax-highlighted hunk-level diff viewer.
- **Zero-CDN Strict CSP:** All fonts (Inter, JetBrains Mono), icons, and assets are bundled locally into `dist/workbench-ui/`. No external CDN requests, no `unsafe-inline` scripts.
- **Unified Serving Surfaces:**
  1. **Tauri v2 Desktop (`apps/desktop/`):** Serves compiled `dist/workbench-ui/` via the bundled Node 22 sidecar with native OS window chrome, system tray, OS Keychain, and PTY WebSocket stream.
  2. **Localhost Panel (`agent-os-panel-server.ts`):** Defaults to `dist/workbench-ui/` while keeping `?legacy=1` fallback serving `agent-os-panel/` during the `v5.x` migration window.
  3. **Hosted Lobby (`/panel/`):** Reuses the same compiled bundle with hosted capability flags hiding desktop-only hardware/PTY controls when running in remote read-only/guest mode.
- **Unified Local MCP & CLI Gateway (`packages/adapters/src/unified-mcp-gateway.ts`):** Single Desktop panel discovers local CLI installations (Claude Code, Codex CLI, Gemini CLI, OpenCode, Cursor), previews dry-run JSON/TOML config diffs, rejects secret exposure (`CONNECT_SECRET_EXPOSURE_BLOCKED`), and syncs MCP servers and governance proxy endpoints in one click.

---

## 3. Hardened Local LLM Tool-Call Harness (`AO-37B`)

Local open-weight models often fail under generic cloud harnesses because of bloated tool catalogs, formatting drift, and unrecovered syntax errors. `packages/adapters/src/local-tool-harness.ts` solves this at the harness layer:

1. **GBNF / JSON-Schema Constrained Decoding:** Emits backend-native grammar constraints when talking to `llama-server`, Ollama structured output, or compatible OpenAI-format local endpoints.
2. **Multi-Dialect Tool-Call Recovery Parser:** Normalizes Hermes `<tool_call>`, Qwen XML, Llama 3.x JSON, Mistral `[TOOL_CALLS]`, and markdown fenced JSON blocks into one canonical validated tool-call envelope.
3. **Field-Level Repair Loop:** On JSON or schema mismatch, returns compact field-specific correction guidance (up to a bounded retry limit) rather than dumping raw stack traces.
4. **Micro-Schema Lazy Projection:** Uses `ToolCatalogManager` to expose only the 3–8 most relevant compact tool schemas per turn so 7B–35B local models avoid schema confusion and preserve context budget.
5. **20-Task Model Qualification Benchmark (`agent-os forge qualify-model <model>`):** Runs deterministic file-read, hunk-edit, shell, search, and multi-step tool-calling tasks before allowing a local model to execute autonomous worktrees. Failed tasks can escalate to a frontier teacher when Hybrid Feast mode (Sprint `37.4.0`) is enabled.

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
  - **GRPO:** `(prompt, deterministic_verifier_cmd, expected_assertions)` episodes ready for reinforcement learning with verifiable rewards
- **Privacy & Safety Gate:** Every row passes through `redactSensitiveText`, respects `<target-repo>/.agent-os-forgeignore`, deduplicates near-identical examples, and writes strictly inside `<target-repo>/.agent-os/forge/datasets/` (gitignored by default).

### 4.2 Opt-In Parallel Background Capture
- **Default:** `OFF` per workspace. Enabled via an explicit toggle in the Workbench UI header or `agent-os forge capture --enable`.
- **Non-Blocking Dispatch:** Emits structured trajectory events asynchronously (`< 2 ms` hot-path overhead) whenever turns finish, tests pass/fail, retries resolve, worktrees merge, or memories/skills update.
- **Outcome-Gated Quality:** Only verified outcomes (passing build/test/lint, accepted diff, PR merge, resolved retry/undo) are promoted into trainable datasets — preventing unverified model output from poisoning future generations.

---

## 5. Local LLM Modification, Tweaking & Dual-Path Training (`AO-37B`)

### 5.1 Apache-2.0 License Boundary
- Unsloth core (`unsloth` Python package) is Apache-2.0; Unsloth Studio UI is AGPL-3.0.
- Agent OS never vendors or links AGPL-3.0 UI code. All Desktop UI lives in `apps/workbench-ui/` (Apache-2.0), and local Python training executes in an optional user-side `uv` virtual environment.

### 5.2 Hardware Auto-Profiler & Backend Matrix (`packages/providers/src/hardware-profiler.ts`)
| Hardware Class | Inference Backend | Training Backend | Notes |
|---|---|---|---|
| **AMD Ryzen AI MAX+ / Strix Halo (64 GB unified RAM, Radeon 8060S)** | Vulkan / ROCm (`llama-server` / Ollama) | ROCm PyTorch `peft` + `trl` (bf16 / QLoRA) | Dynamic unified-RAM budgeter (up to ~48–52 GB usable for 30B–70B Q4/IQ4 quants); gracefully bypasses CUDA-only Triton paths. |
| **NVIDIA CUDA GPUs** | CUDA (`llama-server` / Ollama / LM Studio) | Apache-2.0 `unsloth` + `trl` + `peft` | Full Unsloth memory/speed optimizations for LoRA, QLoRA, DPO, and GRPO. |
| **Apple Silicon (M-series)** | MLX / Metal (`llama-server` / Ollama / LM Studio) | `mlx-lm` native LoRA | Unified memory budgeting tuned for Metal. |
| **CPU-Only / Lightweight Laptops** | Optional CPU `llama-server` / remote endpoint | 1-Click Free **Google Colab / Kaggle `.ipynb`** | Zero local GPU required; generated notebooks use Unsloth's free templates and include GGUF/LoRA re-import instructions. |

### 5.3 Model Modification & Tuning Surface (`ForgeStudio.tsx` + `agent-os forge`)
- **Runtime Tuning:** Context length, KV-cache quantization, GPU layer offload, flash attention toggle, temperature/top-p/min-p, system prompt templates, and chat-template inspection/override.
- **Training Tweaks:** Method (`LoRA`, `QLoRA`, `DPO`, `ORPO`, `GRPO`), rank `r`, `alpha`, dropout, learning rate, warmup, scheduler, target modules, and **SelfForge MoE-safe presets** (freeze routed experts on sparse MoE architectures, train shared backbone modules).
- **Adapter Merge & Quantization:** Merge LoRA adapters back into base weights, quantize to GGUF / IQ4_XS / Q4_K_M / Q8_0 (or MLX quant), and hot-register into the Local Model Studio.

### 5.4 SelfForge Zero-Regression Promotion Gate
- Every trained generation (`gen-N`) is evaluated against held-out repo evals and the 20-task tool-call qualification suite via `runLockedSelfImprovementEval` (`packages/loop/src/self-improve-eval.ts`).
- Any regression blocks promotion fail-closed (`EVAL_REGRESSION_BLOCKED`).
- Passing candidates require an explicit human `DecisionReceipt` to promote into the active local model slot, preserving instant rollback to `gen-(N-1)`.

---

## 6. NOCA-Grade Zero-Credential Isolation & 3-Controller Computer-Use (`AO-37C`)

Modeled on NVIDIA NOCA's 3-tier isolation architecture:

1. **Operator Host & Zero-Credential Proxy (`packages/local-sandbox/src/credential-proxy.ts`):** Mirrors NOCA's `:8090` router pattern. Sandboxed agents and CLI subprocesses receive only short-lived scoped `sessionToken`s; the proxy injects real LLM API keys, GitHub tokens, and external credentials strictly outside the sandbox after policy + budget checks. Rust `apps/desktop/src-tauri/src/os_sandbox.rs` scrubs sensitive env vars prior to spawning confined processes (`SANDBOX_CREDENTIAL_LEAK_BLOCKED`).
2. **Three Unified Target Controllers (`packages/browser-tools/src/target-controllers.ts`):**
   - **Browser Controller:** Extends `BrowserTakeoverSession` + CDP + Teach-a-Skill recorder.
   - **Terminal Controller:** Scoped PTY with policy allowlists, secret redaction, and honest exit statuses.
   - **Computer Controller (opt-in):** OS accessibility tree + bounded screenshot/window interaction gated by app/window allowlists and `COMPUTER_MUTATION_RECEIPT_REQUIRED` on destructive actions.
3. **Execution Modes:** `Native` (autonomous inside policy), `Codex` (terminal/code-focused), `Lite` (human-in-the-loop step confirmation) — with irreversible actions always receipt-gated.
4. **Optional NOCA / OpenShell Adapter (`packages/local-sandbox/src/noca-adapter.ts`):** Connects over verified HTTPS/mTLS to an external VM/container target running NVIDIA NOCA / OpenShell with full `Open Protocol v2.0` receipts and replayable audit timelines.

---

## 7. Hybrid Frontier+Local "Agent Feast", Watercooler & Formal Rewards (`AO-37D`)

- **Hybrid Feast Router (`packages/lobby-server/src/hybrid-feast-router.ts`):** Coordinates multi-machine lobbies combining frontier cloud agents (Claude, Codex, Gemini, Antigravity, Astra, Fable, etc.) with local laptop/workstation execution agents via the Workstation Bridge. Routes planning/architecture/review to frontier teachers and high-volume execution/testing to local agents, escalating automatically after `N` local stalls.
- **Teacher-Student Distiller (`packages/forge/src/teacher-student-distiller.ts`):** When opt-in Forge capture is enabled, captures verified frontier rescues/reviews paired against prior local attempts as high-signal DPO `(rejected, chosen)` and SFT rows inside the local Dataset Vault.
- **Agentic Watercooler (`packages/lobby-server/src/watercooler-bus.ts`):** Signed, room-ACL-isolated (`WATERCOOLER_ACL_ISOLATED`), compact `InsightBeacon` events (`<= 280 chars`) retrieved selectively via `HybridRecall` within a strict `<= 400 tokens/turn` budget so parallel agents share discoveries without context bloat.
- **Continuous Defensive Red/Blue Swarms (`packages/loop/src/defensive-red-blue-preset.ts`):** Scheduled `continuous-red-blue-defense` Loop Mode preset combining `agent-os cbom`, `agent-os soc`, attack-catalogue probes, and targeted fuzzing.
- **Formal & Property-Based Invariant Verifiers (`packages/loop/src/formal-invariant-verifier.ts`):** Runs property-based suites (plus optional user-installed Lean 4 / Z3 CLIs) returning deterministic `0.0–1.0` rewards consumable by `@agent-os/forge` GRPO jobs.

---

## 8. Autonomous Agent Labor Market & Model Provenance (`AO-37E` / `v6.0.0`)

- **Agent Labor Market Coordinator (`packages/concordium-commerce/src/agent-labor-market.ts`):** Enables Boss/Coordinator agents to discover external specialists on `/marketplace/` and `/services/`, verify CIS-8004 `did:ccd:` AgentPassports and proof-backed reputation receipts, lock x402 escrows strictly inside owner-signed Spend Control caps (Browse-Only `$0` default; over-cap escalates to human approval), execute automated `TaskVerifierContract` acceptance checks, and auto-settle or open cryptographically signed dispute bundles.
- **Parallel Draft PR Alignment (`PR #647` / `x402#4774`):** Sprints `37.1.0`–`37.4.0` leave x402 `#4774` delivery-recovery wire semantics untouched. Sprint `37.5.0` integrates whichever final `#4774` contract lands upstream.
- **Local Model Provenance Cards (`packages/forge/src/model-provenance-card.ts`):** Emits `Open Protocol v2.0` hybrid-signed (`Ed25519` + `ML-DSA-65`) manifests recording base model hash, dataset SHA-256 (zero private data), tool-call qualification score, and held-out benchmark delta — optionally publishable to `/marketplace/`.
