<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 22 Release Evidence (`v3.2.0`)

**Status:** Complete & Verified across Ubuntu + Windows CI

## Shipped Sprints & Pull Requests

| Sprint | Scope | Merged PR | Verification Gate |
| :--- | :--- | :--- | :--- |
| Phase 22 Spec Suite | Architecture spec, risk register & sprint plans `22.0.0`–`22.5.0` | PR #494 (`2510909`) | Docs & Gate -2 |
| `22.0.0` (`AO-22A`) | Unhobbled Model-Capability-Aware Adaptive Harness & Scaffolding Bloat Auditor (`agent-os harness audit`, `/api/ops/harness-audit`, `frontierLean` diary) | PR #495 (`fedb5e5`) | `verify-harness-audit` (3/3), `verify-adaptive-harness` |
| `22.1.0` (`AO-22B`) | Automated Harness Ablation Lab (`agent-os eval ablate`, `GOVERNANCE_ABLATION_FORBIDDEN`, `EVAL_REGRESSION_BLOCKED`) | PR #496 (`2b87024`) | `verify-eval-ablation` (4/4), `verify-eval-replay` |
| `22.2.0` (`AO-22C`) | EU Reg 2024/886 VoP (`MATCH`/`CLOSE_MATCH`/`NO_MATCH`/`UNVERIFIED`), `PayOnceIdempotencyLedger`, Proof-of-Delivery Merkle Verifier, `doctor --x402 --badge --check-payee` | PR #497 (`c7dfd83`) | `verify-payee-vop-and-delivery` (4/4), `verify-facilitator-router-pll` (5/5) |
| `22.3.0` (`AO-22D`) | 42-Attack Real-Code Adversarial Catalogue (31 distinct refusal codes) + 1,000 impostor fuzz trials (`0` false greens), `agent-os audit attacks`, Auditor Portal WebCrypto verification | PR #498 (`cf835c0`) | `verify-attack-catalogue` (4/4), `verify-security-firewall` (4/4), `verify-auditor-portal-airgap` (3/3) |
| `22.4.0` (`AO-22E`) | Optional Hybrid Post-Quantum Co-Signed Receipts (`ML-DSA-65` FIPS-204 / `SLH-DSA-SHA2-128s` FIPS-205, native OpenSSL ML-DSA-65 verified live), `spec/v1/pq-hybrid-extension.md`, `pq-receipts` 6th capability pack | PR #499 (`223fb92`) | `verify-pq-receipts` (5/5), `verify-capability-packs-and-models` (4/4), `verify-protocol-conformance` (3/3) |
| `22.5.0` (`AO-22F`) | Zero-Wallet Interactive WebCrypto Tour (`/try/`, visually QA-verified at `1440×900`), `/llms.txt`, integrated `verify-phase22-e2e` (6/6), 96th bundled v1.1.0 skill, 8 specialist upgrades & docs/website sync | Sprint 22.5.0 PR | `verify-phase22-e2e` (6/6), `verify-launch`, `verify-ui`, `verify-all` |

## Strategic Invariants Confirmed
- **Zero Custom Smart Contracts:** `PROTOCOL_LEVEL_ESCROW_MODE = 'pll-ready-no-custom-contract'` preserved across all escrow and delivery-proof paths.
- **Immutable Governance Gates:** `removable: false` on all Stage 1–3 governance controls; `GOVERNANCE_ABLATION_FORBIDDEN` enforced fail-closed.
- **Zero False Greens:** 42/42 real adversarial attacks refused + `0/1,000` impostor fuzz false greens.
- **Visual & Interactive QA:** `apps/website/try/index.html` inspected in headless Chromium (`1440×900`) confirming single-line navbar, live W3C WebCrypto Ed25519 signing, `+1¢` tamper rejection (`INVALID_DECISION_RECEIPT`), and `.agent-os-audit.json` sealing.
