<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Unhobbled Adaptive Harnesses, Verified Payee Commerce & Adversarial Proof (`v3.2.0`)

Agent OS Protocol `v3.2.0` (Phase 22) removes obsolete LLM scaffolding overhead on frontier models while strengthening verifiable agent commerce, continuous red-team proof, and long-term post-quantum archive integrity.

---

## 1. Model-Capability-Aware Adaptive Harness & Bloat Auditor (`AO-22A`)

Frontier cloud models no longer need heavy per-step reviewer loops, forced sub-agent delegation for single-scope edits, or ritualistic prompt boilerplate — while smaller 7B–14B local models (Ollama, LM Studio, Unsloth Desktop) still benefit from structured scaffolding.

- **`classifyModelCapabilityTier(modelId)`** & **`resolveAdaptiveExecutionPolicy()`** (`@agent-os/adapters`) adapt harness behavior automatically:
  - `frontier-cloud`: direct single-agent execution, `frontierLean` diary context (`packages/relay/src/spawn-prompt-context.ts`), minimal prompt overhead.
  - `mid-tier`: balanced scaffolding.
  - `small-local`: structured schema guidance and explicit tool-use guardrails.
- **`agent-os harness audit [--json]`** (`packages/protocol-core/src/harness-auditor.ts`, loopback `GET /api/ops/harness-audit`) classifies workspace rules, skills, and hooks into three buckets:
  1. **`keep`** — Hard governance gates & domain facts (explicitly marked `removable: false` so no automated tool can weaken them).
  2. **`retune`** — Model-conditional scaffolding candidates.
  3. **`ablate`** — Obsolete prompt wrappers or redundant loops eligible for eval-backed removal.

---

## 2. Automated Harness Ablation Lab (`AO-22B`)

Before removing any scaffolding toggle, prove it measurably helps without losing accuracy:

```bash
npx agent-os eval ablate path/to/fixture.agent-os-eval.json --toggles disableRedundantReviewer,leanDiaryMode
```

- Powered by `runHarnessAblationSuite()` (`@agent-os/loop`), comparing baseline vs. ablated pass rate, token usage, USD cost, and latency, and emitting a canonical SHA-256 `ablationReportSha256`.
- **Fail-closed safety invariants:**
  - Attempting to ablate any governance gate (`disableDecisionReceipt`, `disableMandateGate`, `disablePromptFirewall`, `disableVerifierGate`, `disablePayeeVerification`, etc.) is rejected immediately with **`GOVERNANCE_ABLATION_FORBIDDEN`**.
  - Any pass-rate regression below baseline is rejected fail-closed with **`EVAL_REGRESSION_BLOCKED`**.

---

## 3. EU Reg 2024/886 Verification of Payee (`VoP`), Pay-Once Idempotency & Proof-of-Delivery (`AO-22C`)

`@agent-os-protocol/concordium-commerce` now protects agentic payments BEFORE signing and verifies delivery BEFORE escrow release — while preserving **zero custom Rust/WASM smart contracts** (`PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'`):

- **Verification of Payee (`evaluatePayeeVerificationGate`):**
  - `MATCH` → allowed.
  - `CLOSE_MATCH` → paused with `APPROVAL_REQUIRED` (proceeds only with explicit verified human `DecisionReceipt`).
  - `NO_MATCH` / `UNVERIFIED` → blocked fail-closed with `PAYEE_VERIFICATION_FAILED` even if a human receipt is attached.
- **Durable Pay-Once Idempotency (`PayOnceIdempotencyLedger`):** Refuses duplicate invoice settlement attempts fail-closed with `PAYABLE_ALREADY_PAID`.
- **Proof-of-Delivery Merkle Verifier (`verifyDeliveryProofForEscrow`):** Verifies SHA-256 response body digest (`DELIVERY_HASH_MISMATCH`) and binary Merkle inclusion proof against facilitator/Concordium anchored roots (`DELIVERY_PROOF_INVALID`), outputting a standard `VerificationVerdict` that releases `InMemoryPllEscrowTransport.releaseWithVerdict()`.
- **Opt-In Doctor, PayOnce VoP + `payable_registry_v3` & Fizzl x402 Doctor Probes:**
  - `agent-os doctor --x402 --payonce-book` (inspects PayOnce’s deployed `payable_registry_v3` Payee Book contracts on Mainnet `<10115,0>` & Testnet `<13172,0>` plus Testnet relay sponsor config)
  - `agent-os doctor --x402 --payonce-vop <payee> --payee-name "<legal name>" [--network mainnet|testnet]` (live read-only EU Reg 2024/886 VoP preflight against `https://payonce-api-n98a.onrender.com/api/vop/check`, failing closed when `payable !== true` even on `MATCH`)
  - `agent-os doctor --x402 --payonce-prepare-ack <payee> --payee-name "<legal name>" [--network mainnet|testnet]` & `--payonce-prepare-pay ... --payable-id <id> --amount-micro-ccd <micro>` (governance-gated non-custodial wallet-signed `UpdateContract` builders + byte-exact Concordium Rust `Serial` binary encoders for PayOnce’s already-deployed `payable_registry_v3` contracts, plus optional Testnet sponsored relay `preparePayOnceSponsoredUpdate` / `buildPayOnceSenderFirstUpdate` — while Agent OS itself authors zero custom smart contracts)
  - `agent-os doctor --x402 --fizzl-badge <badge-or-agent-id>` (`POST https://x402-doctor.fizzl.eu/api/v1/concordium/badge`, returning `valid`, `issues`, `network`, `owner`, `agentWallet`, `card`, `card_origins`, `external_key.still_bound`, `spending_rules`)
  - `agent-os doctor --x402 --fizzl-seller <https-x402-url>` (`POST https://x402-doctor.fizzl.eu/api/v1/concordium/seller`, returning `badge.verdict` and verified `payTo` outcomes)
  - `agent-os doctor --x402 --badge <token> | --check-payee <payTo> --payee-name "<legal name>" --vop-url <https-url>` (all endpoints SSRF-guarded).

---

## 4. 42-Attack Adversarial Catalogue & Verifiable Scoreboard (`AO-22D`)

```bash
npx agent-os audit attacks --json --out scoreboard.json
```

- Executes **42 concrete fail-closed adversarial attacks** across 7 security domains (DecisionReceipts, Delegation Chains, Commerce/VoP/Pay-Once/Delivery, Reactive/Skill Admission/Ablation, ACP/Steering/Yield, Local AI/Pack Signatures/Firewall, Audit Chains/E2EE Sync/Marketplace) producing **31 distinct machine-readable refusal codes** plus **1,000 impostor/fuzz trials** asserting **`0` false-green allows**.
- Emits a deterministic SHA-256 `agent-os-attack-scoreboard/v1` JSON verifiable offline in `apps/auditor-portal/` and exposed on loopback `GET /api/ops/attack-scoreboard`.

---

## 5. Optional Hybrid Post-Quantum Co-Signed Receipts (`AO-22E`)

For 10+ year compliance archives, operators can opt in via the signed 6th capability pack (`agent-os install pq-receipts`) and `spec/v1/pq-hybrid-extension.md`:

- Attaches an additive `pq_cosignature` envelope (`ML-DSA-65` / NIST FIPS-204 or `SLH-DSA-SHA2-128s` / NIST FIPS-205) over `agent-os-pq-cosig-v1:<receipt.payload_digest>`.
- Supports native zero-dependency Node/OpenSSL FIPS-204 ML-DSA-65 (`createNativeMlDsa65Provider()`) plus pluggable FIPS-204/205 providers.
- 100% backward-compatible with classical-only v1 receipts unless `requirePq: true`; fails closed with `PQ_DIGEST_BINDING_MISMATCH`, `PQ_COSIGNATURE_INVALID`, or `PQ_PROVIDER_REQUIRED`.

---

## 6. Zero-Wallet Live Tour (`/try/`) & `/llms.txt` (`AO-22F`)

- **`https://agent-os-protocol.com/try/`** — Pure client-side W3C WebCrypto 5-step interactive guided tour (zero wallet extension, zero CLI, zero external CDNs).
- **`https://agent-os-protocol.com/llms.txt`** — Structured machine-readable index of Open Protocol v1.0 specs, published npm/PyPI/Go/Rust SDKs, CLI commands, and security invariants for AI agents.
