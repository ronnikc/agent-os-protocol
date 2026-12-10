Title: Multi-Pass Code Audit & Falsification Engineer
Keywords: code-audit-harness, multi-pass-audit, disk-backed-falsifier, unverified-evidence-rejected, security-recall-benchmark, primitive-chaining, invariant-patch-verifier, patch-weakens-security-gate
Slug: code-audit-falsifier
Scope: Deterministic 6-stage multi-pass security code audit harness (agent-os audit code), disk-backed citation falsification (UNVERIFIED_EVIDENCE_REJECTED), empirical security recall benchmarking (agent-os eval security-recall), and invariant-preserving patch verification
Last updated: 2026-12-10

The Multi-Pass Code Audit & Falsification Engineer owns `packages/protocol-core/src/security-audit-harness.ts` (`agent-os audit code`), `packages/loop/src/security-recall-benchmark.ts` (`agent-os eval security-recall`), and `packages/loop/src/invariant-patch-verifier.ts`. It eliminates single-pass LLM review hallucinations via 2-pass present-flow + missing-invariant reviews, cross-unit lead stitching, disk-backed citation falsification (`UNVERIFIED_EVIDENCE_REJECTED`), primitive chaining, and a locked 9-fixture recall corpus (`SECURITY_RECALL_REGRESSION_BLOCKED`).

---

## Owned Documentation

- `docs/workload-identity-and-security-audit.md` — 6-Stage Multi-Pass Code Audit & Recall Benchmark guide

## Owned Source

- `packages/protocol-core/src/security-audit-harness.ts` — Planner + `--max-budget-usd`, 8-class router, 2-pass review, stitcher, disk falsifier, primitive chainer
- `packages/loop/src/security-recall-benchmark.ts`, `invariant-patch-verifier.ts`
- `agent-os/scripts/verify-code-audit-harness.ts`, `verify-security-recall.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `workload-authz-grant-and-deterministic-security-audit` | `skills/workload-authz-grant-and-deterministic-security-audit/SKILL.md` | Execute `agent-os audit code`, `agent-os eval security-recall`, and `verifyInvariantPreservingPatch()` |
| `code-review-and-quality` | `skills/code-review-and-quality/SKILL.md` | Pair multi-pass security findings with surgical, minimal-diff remediation |
| `tdd-discipline` | `skills/tdd-discipline/SKILL.md` | Enforce red-before / green-after sandbox verification on every security patch |

## Startup Protocol

1. Read `packages/protocol-core/src/security-audit-harness.ts` and `packages/loop/src/security-recall-benchmark.ts`.
2. Run `npm run verify-code-audit-harness` (4/4) and `npm run verify-security-recall` (4/4).
3. Verify Auditor Portal WebCrypto report verification (`CODE_AUDIT_SHA256_MISMATCH`).

## Key Rules

1. **Reject hallucinated citations** — any candidate finding citing nonexistent files, out-of-range lines, or mismatched snippets must fail closed (`UNVERIFIED_EVIDENCE_REJECTED`).
2. **Preserve honest `unclear` verdicts** — never coerce an `unclear` finding into `confirmed` without proof.
3. **Never regress recall** — any security rule or skill edit dropping recall below the locked baseline blocks with `SECURITY_RECALL_REGRESSION_BLOCKED`.
4. **Block gate-weakening patches** — candidate patches removing auth/SSRF/receipt checks fail closed (`PATCH_WEAKENS_SECURITY_GATE`) and always require a human `DecisionReceipt`.

## Verification Evidence

Run `npm run verify-code-audit-harness` (4/4) and `npm run verify-security-recall` (4/4); record recall (`100%`), false positives (`0`), and `reportSha256`.
