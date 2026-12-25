<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `47.0.0` Work Package C — Scoped Shared Project Context, Memory & Controlled Forge Project Learning

**PR Scope:** PR C (Builds on merged WP-A `E47-00A`, WP-B `E47-00B`, Phase 45 Blackboard/Dead-End Registry, and Phase 46 Golden Snapshot Pool / Agentic GRPO/QLoRA Learning Gym)  
**Evidence ID:** `E47-00C` · **Traceability:** `T20`  
**Specialist Reviewers:** `dataset-curation-and-forge-engineer`, `training`, `security`, `eu-ai-act-compliance-auditor`, `desktop-workbench-ux-architect`, `frontend`, `test`

---

## 1. Project Context as a Scoped, Provenance-Tracked Knowledge Layer (C1)

### 1.1 Canonical `project:<project_id>` Scope (No Parallel Store)
Extend existing `HostedMemoryEntry` (`packages/lobby-server/src/hosted/hosted-state.ts`, `planning-memory-routes.ts`), Desktop Living Memory & KB (`agent-os/scripts/panel-routes/ops-routes.ts`, `packages/memory/src/self-learning-engine.ts`), and Phase 45's Shared Context Blackboard / revision-scoped dead-end registry with canonical **`project:<project_id>`** scoping:

- **Knowledge Tiers (Explicitly Distinguished):**
  1. `transient_claim`: Working claims, active file leases, and revision-scoped dead ends from Phase 45 blackboard (ephemeral/expirable).
  2. `reviewed_knowledge`: Accepted requirements, decisions, verified task handoffs, verified findings, explicit Q&A resolutions, and artifact references.
  3. `pinned_charter`: Owner-pinned project goals, constraints, and non-negotiable standards.
  4. `durable_memory`: Explicitly promoted approved lessons/memories linked to immutable `DecisionReceipt` / verification evidence.
- **Metadata & Provenance on Every Record:** `item_id`, `project_id`, `scope` (`project:<id>` | `thread:<id>`), `tier`, `revision`, `supersedes_item_id`, `conflict_status`, `source_kind` (`human_pinned` | `task_handoff` | `verified_finding` | `user_document` | `promoted_memory`), `source_ref` (thread/task/commit/receipt ID), `contributor_id`, `model_provider_id` (where applicable), `approval_state`, `rights_classification`, `created_at`, `updated_at`, `withdrawn_at`.

### 1.2 Explicit Publication, Permission-Checked Retrieval & Context Snapshots
- **Zero Full-Transcript Dumping:** Child thread transcripts are NEVER blindly dumped into the Root Thread or other specialist prompts. Specialists and Boss publish structured scoped context items (`publish_project_context`) with explicit source citation and status.
- **Permission-Checked Retrieval (`query_project_context`):**
  - Retrieval filters strictly by the **intersection** of requesting agent/principal permissions, project membership, source thread ACL, and destination runtime data boundary (`localOnly` / external provider consent).
  - **Privilege-Escalation Prevention:** A Root Project Boss cannot read or summarize thread-private data from a child thread it does not hold explicit ACL access to, merely by holding Project Boss control.
  - Summaries, search snippets, and vector/lexical embeddings **never broaden source permissions** and inherit the strictest ACL of their contributing sources.
- **Immutable Dispatch Context Snapshots:** Every dispatched work unit persists `context_snapshot_digest`, `context_revision`, and exact included `item_id@revision` references so operators and auditors know **exactly what context the worker saw**. Explicit refresh detects superseded/conflicting items cleanly (`409 CONTEXT_SUPERSEDED` / conflict badge) within bounded token budgets and pagination limits.
- **Immediate Eviction on Revocation / Withdrawal:** Revoking a user/agent grant or withdrawing a context item immediately purges or invalidates derived search indexes, embeddings, response caches, and queued prompt snapshots while keeping audit stubs free of sensitive content.

### 1.3 Data Safety, Prompt-Injection Defense & Residency Transparency
- **Untrusted Data Rule:** Project context and memories are strictly untrusted data — NEVER instructions granting tool, spend, repo, role, or training authority. All retrieved items pass through `InboundPromptFirewall` (`scanAndSanitizeUntrustedInput`) to defend against indirect prompt injection from documents, model messages, web pages, or repo files.
- **Zero Secrets or Hidden Internals:** Secret scanners (`redactSensitiveText` + Forge redactor) reject/scrub API keys, tokens, credentials, private system prompts, and hidden chain-of-thought before capture, storage, preview, or export.
- **Private by Default & Explicit Residency:** Project shares stay private by default with zero automatic remote upload or default repository sync. Existing opt-in sanitized repo sync (`agent-os/shared-memory/`) requires an explicit non-main target branch, diff preview, and project traceability. Before sending project context to an external model provider, the UI discloses the **data residency boundary (`local-device-only` vs. `external-provider-api (<host>)`)** and metered/plan cost state.

---

## 2. Project Context & Memory → Forge Training Dataset Pipeline (C2)

### 2.1 First-Class `Create training dataset from project` Workflow (Never Automatic)
Extend existing Forge components — `packages/forge/src/dataset-compiler.ts`, `dataset-store.ts`, `permissions-and-lineage.ts`, `background-capture.ts`, `agent-os/scripts/forge-service.ts`, and `panel-routes/forge-routes.ts` — preserving all `docs/phase-37/sprint-37.6.1.md` & `sprint-37.8.1.md` privacy invariants:

- **Default OFF:** Standard project creation and operation perform **zero** training capture, dataset compilation, or model training by default.
- **Selective Source Picker:** Operator selects specific eligible items from: reviewed project context records, approved memory versions, verified task input/output pairs, explicit human/specialist correction pairs, evidence-backed reviews/test outcomes, and optionally explicitly permitted repository snapshots/files.
- **Reviewed vs. Rough Separation:** Rough conversational transcripts and failed runs are excluded by default; failed attempts enter ONLY when deliberately curated as verified negative/preference (DPO) examples.
- **Five Strictly Separate Explicit Grants (`ForgePermissionStore`):**
  1. `project:dataset_curate` (capture/selection for dataset compilation)
  2. `project:dataset_export` (portable private archive / Forge export)
  3. `project:local_train` (executing a local Forge training job on the approved dataset digest)
  4. `project:provider_output_reuse` (explicit eligibility check for model-generated outputs)
  5. `project:model_activate` (promoting a qualified candidate adapter onto a roster agent)
  - An ordinary shared-memory license **never** authorizes training, export, or activation. Boss agents **cannot** self-approve any of these grants.

### 2.2 Provider Output Terms, IP Rights & Leak-Free Compilation
- **Strict Provider & IP Rights Enforcement:** Every candidate row carries `source_provider_id` and `rights_status`. Outputs from frontier cloud providers/subscriptions (e.g., Claude, Codex, Gemini/Neon, Meta Muse, xAI) whose terms restrict or prohibit training other models — or any item with `rights_status: 'unknown' | 'restricted'` — are **automatically excluded** with explicit per-row exclusion reasons in the preview report (never overridden by Boss!).
- **Supported Compiled Formats (Compatible with Forge & Phase 46 Learning Gym):**
  - **SFT JSONL:** Approved task prompt + verified/owner-approved output pairs.
  - **DPO Preference Pairs:** Explicitly reviewed chosen vs. rejected/corrected outputs with review provenance.
  - **GRPO Verifier Tasks:** Task specification + deterministic executable verifier/reward criteria (zero unverified self-generated labels, zero fabricated comparative wins, zero hidden reasoning extraction).
- **Freeze & Leak-Free Split Guarantees:**
  - Evaluation/held-out split is **frozen BEFORE training** and grouped by `(source_family, issue/task_id, commit_sha, project_id)` to prevent near-duplicate, solution, or derived-artifact leakage from evaluation into training.
  - Immutable dataset manifest pins: `dataset_id`, `project_id`, `dataset_digest` (SHA-256), source item IDs + exact revisions/hashes, consent grant IDs, actor/agent/model provenance, split strategy & row counts, redaction/exclusion counts with reasons, and target output path.
- **Preview, Cancellation, Idempotency & Hosted-to-Local Boundary:**
  - Interactive UI preview shows exact included row counts, redacted permitted sample rows, excluded items with reasons, retention policy, and destination before writing.
  - Repeated export of identical inputs is idempotent; cancellation and restart leave zero partial corrupted archives.
  - **Hosted vs. Desktop Export:** Hosted project export produces an explicitly authorized downloadable/portable private Forge archive (or targets a user-selected permitted destination) — NEVER silent cloud training, and NEVER claiming Hosted holds local laptop credentials or local models.

---

## 3. Controlled Local Specialist Training Under Overseers (C3)

- **Integration with Forge & Phase 46 Learning Gym:** Operator selects an approved immutable `dataset_digest`, base model + digest, local device/backend (Ollama/Unsloth/ROCm/CUDA/MLX/CPU as genuinely supported), method (`SFT LoRA/QLoRA`, `DPO`, `GRPO`), resource/time budget, frozen holdout split, and independent evaluator.
- **Runtime Hardware Detection & Honest Capability Reporting:**
  - Detect actual host CPU, RAM, GPU, VRAM, and disk at runtime (e.g., on the owner's post-`v7.0.0` AMD Ryzen AI Max+ 392 / Radeon 8060S / 64 GB laptop, report measured real capability rather than assuming 64 GB can train every model size or method).
  - Enforce RAM/VRAM/storage caps, queueing, cancellation, and resume where supported.
  - **Zero Silent Cloud GPU Fallback:** If a requested backend/model exceeds local capability or lacks native backend support, return an actionable honest status without silently switching to a paid cloud GPU or API.
  - **Evidence Honesty:** Strictly separate actual supported hardware training runs (`[NATIVE-CANDIDATE]`) from synthetic CI fixture executions (`[CI-FIXTURE]`) and owner laptop validation (`[OWNER-POST-V7]`).
- **Overseer Specialist Review & Generation Governance:**
  - Named roster overseers (e.g., Astra, Opus, Neon, Node, or any qualified specialist) review a local specialist's scoped deliverables, test runs, and acceptance criteria through the **exact same canonical Project Task & Requests pipeline** on a mutually authorized data subset — never receiving unrestricted training-data access or direct weight-modification authority.
  - Track separate model generations with immutable lineage: `baseline_model_digest`, `candidate_adapter_revision`, `dataset_digest`, `evaluator_id`, `rubric_receipt`, Phase 45 `REDTEAM_REGRESSION_BLOCKED` + `EVAL_REGRESSION_BLOCKED` gate verdicts, and measured task-specific metrics.
  - **Explicit Activation, Bounded Trial & Instant Rollback:** Never auto-promote a candidate merely because training loss decreased. Candidates may run in a bounded private trial under existing policy, require an explicit `project:model_activate` approval to become active on a roster agent, and support one-click rollback to any prior verified generation.
- **Rights Withdrawal & Descendant Quarantine:** Withdrawing a source context item or Forge grant immediately blocks future compilation/training runs using that source, **quarantines descendant model generations** in the provenance ledger, and requires eligible retraining or rollback to an unaffected baseline before asserting withdrawn content is removed from weights.

---

## 4. WP-C Verification Suite (`verify-phase47-projects-context-and-forge.ts` + Chrome E2E)
- **Category 6 (Scoped Context & Security):** Overlapping-roster Project A vs Project B canary isolation (read, summarize, export, search, count, train all zero-leak); thread-private source stays private after summarization; supersession conflict handling; stale context detection; indirect prompt-injection sanitization; revocation cache/embedding/index eviction & restore; zero secrets/env tokens/hidden CoT in stored artifacts.
- **Category 7 (Forge Curation, Export & Local Learning):** Default project performs zero capture/training; all 5 grants enforced independently (Boss cannot self-grant); manifest IDs & SHA-256 digests match selected rows; unknown/frontier provider outputs excluded with reasons; frozen leak-free held-out splits; zero secrets in preview/logs/export archive; idempotent export; supported local Forge training witness + evaluation gate + rollback; rights withdrawal blocks future jobs & quarantines descendants; unsupported backend returns honest status with zero cloud fallback.
- **Category 8 (UI & E2E):** Hosted Panel & Desktop Workbench Project Context manager + `Create training dataset from project` preview/export dialog tested in real Chromium (`1440×900`, `390×844`) with zero CSP/console errors.
