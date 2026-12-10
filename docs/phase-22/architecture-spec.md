<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 22 Architecture Specification (`v3.2.0`)

## 1. Unhobbled Adaptive Harness & Scaffolding Bloat Auditor (`AO-22A`)

- **Model-Capability-Aware Harness Profiles (`packages/adapters/src/adaptive-harness.ts`):**
  - Classifies configured models into `frontier` (e.g. Claude Sonnet/Opus 4+, GPT-4.1/5+, Gemini 2.5+ Pro), `mid-tier`, or `compact-local` (e.g. local 7B–14B Ollama/LM Studio/Unsloth weights).
  - Under `profile: 'auto'`:
    - `frontier` selects **lean direct execution**: minimal shell + essential workspace tools, **no forced per-step LLM reviewer loop**, **no mandatory sub-agent handoff for single-scope tasks**, and trimmed prompt framing (preserving immutable governance boundaries and domain-specific facts only).
    - `compact-local` retains structured tool schemas, guided step checkpoints, and bounded turn reminders where smaller models genuinely benefit.
- **Scaffolding Bloat Auditor (`packages/protocol-core/src/harness-auditor.ts`, `agent-os/scripts/harness-audit-cli.ts`):**
  - Deterministic offline static analyzer scanning `CLAUDE.md`, `agent-os/sub-agents/`, custom skills, and harness config.
  - Emits structured findings categorized strictly into:
    1. `keep_governance_or_domain` — non-negotiable security boundaries, `DecisionReceipt` requirements, FinOps caps, `TaskVerifierContract` commands, and repo-specific facts (flagged `removable: false`).
    2. `retune_model_conditional` — tight token/turn caps or heavy structured tool scaffolding recommended only for `compact-local` models.
    3. `ablate_candidate` — redundant per-tool LLM reviewer loops, forced single-file sub-agent delegation, repetitive `IMPORTANT`/`MUST`/`double-check` ritual boosters, and duplicated boilerplate.
  - Wired into `bin/agent-os.mjs` (`agent-os harness audit [--dir <path>] [--json]`) and loopback Panel `/api/ops/harness-audit`.

## 2. Automated Harness Ablation Lab (`AO-22B`)

- **Deterministic Ablation Runner (`packages/loop/src/ablation-runner.ts`, `agent-os eval ablate`):**
  - Accepts a locked `.agent-os-eval.json` fixture suite, a baseline harness configuration, and a set of candidate `AblationToggle`s (`disablePerStepLlmReviewer`, `disableForcedSubAgentSplit`, `switchToMinimalShell`, `stripPromptRitualBoosters`).
  - **Hard Safety Invariant (`GOVERNANCE_ABLATION_FORBIDDEN`):** Refuses fail-closed if any ablation configuration attempts to disable `ExecutionGovernancePipeline`, `DecisionReceipt` verification, `InboundPromptFirewall`, `WorkspaceFinOpsGuard`, or `TaskVerifierContract`.
  - Runs baseline vs. ablated fixtures deterministically, computes exact `passRateDelta`, `tokenCostDeltaPct`, and `latencyDeltaPct`, blocks any accuracy regression (`EVAL_REGRESSION_BLOCKED`), and emits a SHA-256 hash-bound `HarnessAblationReport` (`ablationReportSha256`) for operator promotion.

## 3. Verification of Payee (`VoP`), Pay-Once Guard & Proof-of-Delivery Commerce (`AO-22C`)

- **Verification of Payee (`packages/concordium-commerce/src/payee-verification.ts`):**
  - Implements the 4-verdict EU Regulation 2024/886 VoP contract:
    - `MATCH` → permitted within mandate cap.
    - `CLOSE_MATCH` → fails closed with `APPROVAL_REQUIRED` (`VOP_CLOSE_MATCH_APPROVAL_REQUIRED`) until the human signs a `DecisionReceipt` bound to the exact canonical payment terms.
    - `NO_MATCH` → hard blocked (`PAYEE_VERIFICATION_FAILED`).
    - `UNVERIFIED` → hard blocked (`PAYEE_VERIFICATION_FAILED`) unless an explicit policy rule + signed human `DecisionReceipt` permits unverified payees.
  - **Pluggable `PayeeVerificationProvider`:** Supports offline deterministic test fixtures, Concordium's official CIS-8004 badge endpoint (`https://agent-registry-mcp.concordium.com/v1/check-badge/<token>?network=mainnet|testnet`), Fizzl's `concordium_badge_check`, and opt-in PayOnce `check_payee` HTTP/MCP endpoints (all SSRF-guarded).
- **Pay-Once Invoice Idempotency Guard (`PayOnceIdempotencyLedger`):**
  - Records canonical `(network, invoiceId | quoteHash, payTo, amount, asset)` settlement commitments atomically before dispatch and rejects duplicate payment attempts fail-closed (`PAYABLE_ALREADY_PAID`), preventing timeout retries from double-paying an invoice.
- **Proof-of-Delivery Merkle Verifier (`packages/concordium-commerce/src/delivery-proof-verifier.ts`):**
  - Verifies SHA-256 seller response delivery hashes and RFC 6962 / binary Merkle inclusion proofs (compatible with Fizzl's `GET /delivery/:tx` + daily Concordium mainnet root anchor) as a deterministic `TaskVerifierContract` verdict feeding directly into `VerifierGatedEscrowEngine` and `PllEscrowTransport`.
- **Extended `agent-os doctor --x402`:** Adds opt-in `--online` seller badge & VoP preflight probes alongside existing `/supported` facilitator probes.

## 4. Adversarial Attack Catalogue & Verifiable Scoreboard (`AO-22D`)

- **Attack Catalogue Runner (`agent-os/scripts/attack-catalogue.ts`, `agent-os audit attacks`):**
  - Executes **40+ deterministic, reproducible adversarial scenarios** spanning all layers:
    - Governance & Receipts (forged Ed25519 signature, TOCTOU `terms_digest` swap, replay across lobbies, bare SSO approval, voice-only approval `VOICE_CANNOT_SIGN`, org-admin forging employee signature `ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`).
    - Hierarchical Delegation (`DELEGATION_ATTENUATION_VIOLATION`, `DELEGATION_DEPTH_EXCEEDED`, `DELEGATION_CHAIN_REVOKED`).
    - Commerce & VoP (impostor payee `NO_MATCH`, lookalike `CLOSE_MATCH` without human receipt, duplicate invoice `PAYABLE_ALREADY_PAID`, `SPEND_CAP_EXCEEDED`, `MANDATE_REVOKED`, stale `feePayer` replay `REQUIRES_RESIGN_FOR_FEE_PAYER`, forged delivery Merkle proof).
    - Reactive Engine, Skill Compiler & Steering (`REACTIVE_TICK_LIMIT_EXCEEDED`, `SKILL_SAFETY_LINT_FAILED`, `EVAL_REGRESSION_BLOCKED`, `STEERING_SCOPE_WIDENING_FORBIDDEN`, `WORKER_PLACE_SCOPE_DENIED`, `GOVERNANCE_ABLATION_FORBIDDEN`).
    - Sandbox, Browser, E2EE Sync, Air-Gap & Local Models (`BROWSER_SSRF_BLOCKED`, `BROWSER_MUTATION_RECEIPT_REQUIRED`, `SYNC_SCOPE_FORBIDDEN`, `SECRET_MATERIAL_FORBIDDEN`, `PACK_SIGNATURE_INVALID`, `LOCAL_MODEL_LOOPBACK_ONLY`, `LOCAL_MODEL_MEMORY_EXCEEDED`).
  - Runs a **1,000-trial randomized impostor/fuzz false-green stress test** asserting **0 false allows** (`falseGreenCount === 0`).
  - Emits a deterministic `AttackScoreboardReport` (`scoreboardSha256`) rendered in Panel Control Plane and `apps/auditor-portal/`.

## 5. Optional Hybrid Post-Quantum Co-Signed Receipts & Audit Archives (`AO-22E`)

- **Hybrid PQ Extension (`packages/protocol-core/src/pq-receipts.ts`, `spec/v1/pq-hybrid-extension.md`):**
  - Preserves 100% backward compatibility with Open Protocol v1.0 `DecisionReceipt` and `.agent-os-audit.json` by adding an optional `pq_cosignature` block (`algorithm: 'ML-DSA-65' | 'SLH-DSA-SHA2-128s'`, `nistFips: 'FIPS-204' | 'FIPS-205'`, `domainPrefix: 'agent-os-pq-cosig-v1:'`, `publicKeyBase64Url`, `signatureBase64Url`, `classicalPayloadDigest`).
  - **Dual-Verification Fail-Closed Rule:** A hybrid-signed receipt is valid ONLY when **both** the classical signature (`Ed25519` / `ES256`) AND the post-quantum co-signature verify over the exact `payload_digest` (`PQ_COSIGNATURE_INVALID` / `PQ_DIGEST_BINDING_MISMATCH` on mismatch).
  - Ships a pluggable `PqSignatureProvider` interface (supporting native Node OpenSSL ML-DSA when available, external verifier adapters, and deterministic offline reference test vectors) plus the optional `pq-receipts` capability pack in `capability-packs-cli.ts` and a Hybrid PQ verification badge in `apps/auditor-portal/`.

## 6. Zero-Wallet Interactive Tour (`/try`), `/llms.txt`, Phase 22 E2E Gate & `v3.2.0` Release (`AO-22F`)

- **Interactive Zero-Wallet Tour (`apps/website/try/index.html`):**
  - Pure client-side HTML/CSS/JS using W3C WebCrypto (zero backend writes, zero wallet install, zero external CDNs).
  - Lets visitors click through a live 5-step governed workflow: (1) Zero-Token Reactive Reflex (`0` tokens), (2) Mutating Payment Blocked (`APPROVAL_REQUIRED`), (3) Verification of Payee (`MATCH` vs `NO_MATCH` impostor), (4) Generate Real Ephemeral Ed25519 Key & Sign `DecisionReceipt` in Browser, and (5) Inspect & Verify Tamper-Evident `.agent-os-audit.json` + Attack Scoreboard.
  - Visually QA-verified in headless Chromium (`1440×900`) before merge.
- **Machine-Readable Site Index (`apps/website/llms.txt`):** Concise structured index of Open Protocol v1.0 specs, SDKs (npm/PyPI/Go/Rust), CLI commands, verification gates, and docs for LLM agents discovering Agent OS Protocol.
- **Phase 22 E2E Gate (`agent-os/scripts/verify-phase22-e2e.ts`) & 96th Bundled Skill:** End-to-end offline proof across all 5 Phase 22 pillars, 96th bundled v1.1.0 skill (`unhobbled-adaptive-harness-vop-and-adversarial-proof`), 7 specialist agent upgrades, `docs/unhobbled-harnesses-and-verified-commerce.md`, `docs/phase-22/release-evidence.md`, and `v3.2.0` release news post.
