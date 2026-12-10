<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 23 — Risk & Gaps Register (`v3.3.0`)

[Phase 23 README](README.md) · [Architecture Spec](architecture-spec.md)

---

| ID | Risk / Gap | Severity | Concrete Mitigation Built Into Phase 23 |
| :--- | :--- | :--- | :--- |
| `R23-01` | **IETF WAG & MCP `ext-auth` draft drift:** `draft-carleton-workload-authz-grant` and `workload-identity-federation.mdx` are still active drafts; header/claim names (`typ`, `tenant`, `authorization_grant_profiles_supported`) could evolve. | High | Isolate wire parsing behind a versioned profile adapter (`wag-profile-v0`) with configurable claim mapping, strict fail-closed validation, and golden conformance vectors so spec revisions are a 1-file additive update. |
| `R23-02` | **WAG JWKS discovery SSRF or key-confusion attack:** Accepting arbitrary `iss` URLs or `alg: "none"` / symmetric `HS256` tokens could lead to SSRF or forged workload tokens. | Critical | Enforce explicit operator-configured `trustedIssuers[]` allowlist (zero dynamic untrusted `iss`), pass every discovery/JWKS URL through `validateFacilitatorUrl()` SSRF guard, require `typ === "oauth-wag+jwt"`, allowlist `ES256`/`EdDSA` only, and enforce bounded `jti` anti-replay cache (`WAG_REPLAY_DETECTED`). |
| `R23-03` | **Confusing workload auth with human approval:** Operators might assume a valid WAG token authorizes destructive tool mutations or financial spend autonomously. | Critical | Hard-code invariant `WAG_CANNOT_REPLACE_HUMAN_RECEIPT` inside `ExecutionGovernancePipeline` Stage 3: WAG authenticates the *calling agent*, never replaces human `DecisionReceipt` signatures or M-of-N quorums. |
| `R23-04` | **Hallucinated vulnerability claims or noisy false positives in `agent-os audit code`:** LLMs can invent exploit paths or flood developers with low-value warnings. | High | Enforce independent read-only Falsification Verifier ("Disprover") requiring exact disk file/line verification and mandatory `unclear` escape hatch (`UNVERIFIED_EVIDENCE_REJECTED`), plus empirical recall/precision gating in `agent-os eval security-recall`. |
| `R23-05` | **Runaway API cost during `--full` codebase security audits:** Auditing large repositories without upfront budgeting can surprise operators. | Medium | Deterministic Planner prints exact unit count and estimated USD/token budget *before* executing reviews, supports `--dry-run`, `--max-budget-usd`, `--diff <base>` (PR-scoped), and `--incremental` (changed units only). |
| `R23-06` | **Automated patch proposer weakening security gates to make tests pass:** A buggy patch could remove an auth check or alter a test expectation. | Critical | Patch proposer runs inside an isolated sandbox with read-only test verification (`red -> green`), enforces `PATCH_WEAKENS_SECURITY_GATE` static & invariant checks, and always requires an explicit human `DecisionReceipt` before applying changes. |
| `R23-07` | **Open Protocol `v1.1` breaking `v1.0` implementers:** External partners (e.g., Fizzl) already conform to Open Protocol `v1.0`. | High | All `v1.1` additions (`workload_identity`, `pq_cosignature`, `vop_close_match`) are strictly **additive and optional**; every `v1.0` golden vector and digest rule remains byte-identical across TS, Python, Go, and Rust. |
| `R23-08` | **Upstream delivery-hash endpoint schema not finalized yet:** Prematurely hard-coding unverified third-party response fields creates brittle code. | Medium | Keep `delivery-proof-verifier.ts` wired to a clean pluggable adapter interface; only bind a live facilitator URL preset once upstream confirms production endpoint & schema. |
