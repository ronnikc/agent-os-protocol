<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 22 — Unhobbled Adaptive Harnesses, Verified Payee Commerce, Adversarial Proof Plane & Post-Quantum Ready Receipts (`v3.2.0`)

**Status** — **Shipped (`v3.2.0`)** · Sprints `22.0.0`–`22.5.0` implemented and verified end-to-end across dual-OS CI. See [Release Evidence](release-evidence.md) and [Unhobbled Harnesses & Verified Commerce Guide](../unhobbled-harnesses-and-verified-commerce.md).

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 21 plan](../phase-21/README.md) · [Phase 20 plan](../phase-20/README.md)

---

## Release objective

Phase 21 (`v3.1.0`) shipped four-tier zero-token reactive control (`0.11 ms` p95, `85%` LLM reduction), fixture-tested Skill Compilation, native ACP server/client, `< 100 ms` cooperative human yield, signed on-demand capability packs, loopback-guarded local model management, four-language offline Ed25519 verification across TypeScript/Python/Go/Rust, and live Open Protocol v1.0 x402 facilitator interop across all 6 npm packages and PyPI.

**Phase 22 (`v3.2.0`) eliminates obsolete LLM scaffolding overhead while raising verifiable commerce, adversarial proof, and cryptographic longevity to an industry-leading bar:**

1. **Unhobbled Adaptive Harness & Scaffolding Bloat Auditor (`AO-22A`):** Make `AdaptiveHarness` and `BossAgent` explicitly **model-capability-aware** — defaulting frontier cloud models to lean, direct single-agent execution (no redundant per-step LLM reviewer loops, no forced sub-agent splits for single-scope work, no `MUST`/`IMPORTANT` ritual bloat) while retaining richer structured scaffolding for smaller 7B–14B local Ollama/LM Studio/Unsloth models. Ship `agent-os harness audit` to classify any repo's rules, skills, and hooks into **Keep (Hard Governance & Domain Facts)**, **Model-Conditional**, or **Ablate Candidates**.
2. **Automated Harness Ablation Lab (`AO-22B`):** Add `agent-os eval ablate` on top of `.agent-os-eval.json` Trace-to-Eval Replay Lab and `runLockedSelfImprovementEval`. Deterministically replays locked fixture suites **with vs. without** individual scaffolding toggles (reviewer off, sub-agent split off, `minimal-shell` vs `structured`, prompt wrapper trimming), emitting exact pass-rate, latency, and token-cost deltas and blocking accuracy regressions fail-closed (`EVAL_REGRESSION_BLOCKED`).
3. **Verification of Payee (`VoP`), Pay-Once Idempotency & Proof-of-Delivery Commerce (`AO-22C`):** Add a pluggable EU Regulation 2024/886-aligned `PayeeVerificationProvider` (`MATCH` / `CLOSE_MATCH` → `APPROVAL_REQUIRED` / `NO_MATCH` / `UNVERIFIED` → `PAYEE_VERIFICATION_FAILED`) plus durable invoice pay-once idempotency (`PAYABLE_ALREADY_PAID`) inside `@agent-os-protocol/concordium-commerce`. Wire opt-in `--online` CIS-8004 badge checks (`agent-registry-mcp.concordium.com/v1/check-badge/...` + Fizzl `concordium_badge_check` + opt-in PayOnce `check_payee`) into `agent-os doctor --x402`, and add a deterministic Proof-of-Delivery Merkle verifier (`GET /delivery/:tx`) hook for `VerifierGatedEscrowEngine` / `PllEscrowTransport`.
4. **Adversarial Attack Catalogue & Verifiable Scoreboard (`AO-22D`):** Ship a single-command offline adversarial red-team suite (`agent-os audit attacks` / `npm run verify-attack-catalogue`) executing **40+ concrete attack vectors** across every Agent OS trust boundary (impostor payee, double-pay invoice, prompt-injection hijack, TOCTOU receipt replay, delegation privilege widening, SSRF metadata, forged admin receipt, voice signing attempt, tampered capability pack, scope-widening steering) plus a **1,000-trial impostor/fuzz false-green stress test** (`0` false allows), outputting a signed deterministic Attack Scoreboard JSON surfaced in Panel and Browser Auditor Portal.
5. **Optional Hybrid Post-Quantum Co-Signed Receipts & Audit Archives (`AO-22E`):** Extend Open Protocol v1.0 with an opt-in **Hybrid Post-Quantum Co-Signature** envelope (`ML-DSA-65` / NIST FIPS 204 alongside Ed25519/ES256) via a pluggable `PqSignatureProvider` and modular `pq-receipts` capability pack, conformance golden vectors, and Browser Auditor Portal PQ verification badge — future-proofing 10+ year EU AI Act / enterprise audit archives without bloating core installs.
6. **Zero-Wallet Interactive Browser Tour (`/try`), `/llms.txt`, Phase 22 E2E Gate, 96th Skill & `v3.2.0` Release (`AO-22F`):** Ship a pure client-side WebCrypto interactive tour at `apps/website/try/` (zero wallet required; visually QA-verified in Chromium) plus machine-readable `apps/website/llms.txt`, deterministic `npm run verify-phase22-e2e`, the 96th bundled v1.1.0 skill, 7 specialist agent upgrades, `v3.2.0` release news post, and docs sync.

> **Strategic Boundaries Preserved:**
> - **No custom Rust/WASM smart contracts:** Concordium escrow remains **PLL-ready** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'` + `PllEscrowTransport`), now enhanced with Proof-of-Delivery Merkle verification and read-only on-chain/API Payee Verification.
> - **Concordium Website ID:** Remains parked awaiting Concordium's official specification.
> - **Non-Custodial Human Authority:** Harness ablation can NEVER weaken or remove Stage 1–3 governance boundaries, cryptographic `DecisionReceipt` gates, FinOps caps, or `TaskVerifierContract` verifiers.

---

## Architecture overview

```mermaid
flowchart TB
    AUDIT["Harness Bloat Auditor & Ablation Lab (22.0–22.1)\n(agent-os harness audit · agent-os eval ablate)"]
    ADAPT["Model-Aware Adaptive Harness\n(Frontier: Lean Direct · Small Local: Structured)"]
    SPINE["Immutable Governance Spine (Never Ablated)\n(Mandate / Policy / Delegation / DecisionReceipt / VoP / Pay-Once)"]
    VOP["Verification of Payee & Proof-of-Delivery (22.2)\n(MATCH / CLOSE_MATCH / NO_MATCH / UNVERIFIED · Delivery Merkle)"]
    RED["Adversarial Attack Catalogue (22.3)\n(40+ Attacks + 1,000 Impostor Fuzz · 0 False Greens)"]
    PQ["Optional Hybrid PQ Co-Signatures (22.4)\n(Ed25519/ES256 + ML-DSA-65 · Auditor Portal & /try 22.5)"]

    AUDIT -- "eval-verified trim" --> ADAPT
    ADAPT --> SPINE
    SPINE --> VOP
    SPINE --> RED
    SPINE --> PQ
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [22.0.0 — Unhobbled Adaptive Harness & Scaffolding Bloat Auditor (`AO-22A`)](sprint-22.0.0.md) | Model-capability-aware `AdaptiveHarness` + `BossAgent`, `harness-auditor.ts` (`agent-os harness audit`), lean audit of `spawn-prompt-context.ts` | `npm run verify-harness-audit` · `npm run verify-adaptive-harness` |
| [22.1.0 — Automated Harness Ablation Lab (`AO-22B`)](sprint-22.1.0.md) | `ablation-runner.ts` (`agent-os eval ablate`), locked fixture delta metrics (pass rate, tokens, latency), fail-closed `EVAL_REGRESSION_BLOCKED`, Panel Eval Lab card | `npm run verify-eval-ablation` · `npm run verify-eval-replay` |
| [22.2.0 — Verification of Payee (`VoP`), Pay-Once Guard & Proof-of-Delivery (`AO-22C`)](sprint-22.2.0.md) | `payee-verification.ts` (4-verdict VoP + `PAYABLE_ALREADY_PAID`), `delivery-proof-verifier.ts` (Merkle proof for `VerifierGatedEscrowEngine` / `PllEscrowTransport`), opt-in `--online` CIS-8004/Fizzl/PayOnce checks in `agent-os doctor --x402` | `npm run verify-payee-vop-and-delivery` · `npm run verify-facilitator-router-pll` |
| [22.3.0 — Adversarial Attack Catalogue & Verifiable Scoreboard (`AO-22D`)](sprint-22.3.0.md) | `attack-catalogue.ts` (`agent-os audit attacks`, 40+ attacks + 1,000-trial impostor fuzz, deterministic SHA-256 Attack Scoreboard JSON), Panel & Auditor Portal view | `npm run verify-attack-catalogue` · `npm run verify-security-firewall` |
| [22.4.0 — Optional Hybrid Post-Quantum Receipts & Audit Archives (`AO-22E`)](sprint-22.4.0.md) | `pq-receipts.ts` (hybrid `Ed25519` + `ML-DSA-65` extension schema, pluggable `PqSignatureProvider`, `pq-receipts` capability pack), Open Protocol v1.0 PQ extension spec + vectors, Auditor Portal PQ badge | `npm run verify-pq-receipts` · `npm run verify-protocol-conformance` |
| [22.5.0 — Zero-Wallet Tour (`/try`), `/llms.txt`, Phase 22 E2E Gate, 96th Skill & `v3.2.0` Release (`AO-22F`)](sprint-22.5.0.md) | `apps/website/try/` (WebCrypto no-wallet interactive tour), `apps/website/llms.txt`, `verify-phase22-e2e`, 96th bundled v1.1.0 skill, 7 specialist upgrades, docs & `v3.2.0` release news | `npm run verify-phase22-e2e` · `npm run verify-all` · `npm run verify-launch` · `npm run verify-ui` |
