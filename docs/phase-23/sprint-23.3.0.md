<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 23.3.0 — Empirical Security Recall Benchmark & Governed Patch Verifier (`AO-23D`)

[Phase 23 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Prove empirically that every security skill, prompt, or bug-class routing update improves real vulnerability recall (never adding unmeasured bloat), and provide a sandboxed, human-receipt-gated **Invariant Patch Verifier** that validates candidate fixes before a human ever reviews a PR.

## Deliverables

1. **Empirical Security Recall Benchmark (`packages/loop/src/security-recall-benchmark.ts`, `agent-os/scripts/eval-replay-cli.ts`):**
   - Curated deterministic fixture suite of pre-fix vulnerable code snapshots with ground-truth vulnerability IDs, seeded from `agent-os/sub-agents/security/lessons/` plus multi-file SSRF, auth-bypass, TOCTOU, signature-forgery, and 2-step primitive-chain cases.
   - `agent-os eval security-recall [--json]`: computes precision, recall, F1, false-positive rate, and deterministic `benchmarkSha256`.
   - Wired directly into `runHarnessAblationSuite()` (`agent-os eval ablate`): any skill/prompt change that lowers security recall fails closed with **`SECURITY_RECALL_REGRESSION_BLOCKED`**.
2. **Governed Invariant Patch Proposer (`packages/loop/src/invariant-patch-verifier.ts`):**
   - For a `confirmed` finding from `agent-os-code-audit/v1`, builds an isolated sandbox copy, verifies the reproduction test fails **before** the patch (`red`) and passes **after** the patch (`green`), runs static + invariant checks blocking any diff that weakens or deletes security gates (**`PATCH_WEAKENS_SECURITY_GATE`**), and packages the verified diff with canonical `termsDigest` for mandatory human `DecisionReceipt` approval (never auto-merges).
3. **Verification Gate (`agent-os/scripts/verify-security-recall.ts`, `npm run verify-security-recall`):**
   - Proves offline: baseline recall scoring, `SECURITY_RECALL_REGRESSION_BLOCKED` when a degraded skill misses a known regression, `red -> green` sandbox patch verification, `PATCH_WEAKENS_SECURITY_GATE` rejecting a patch that removes an auth check, and fail-closed `APPROVAL_REQUIRED` before patch promotion without a verified human `DecisionReceipt`.
