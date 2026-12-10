<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 23.5.0 — Phase 23 E2E Gate, 97th Skill, Specialist Upgrades & `v3.3.0` Release (`AO-23F`)

[Phase 23 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Prove every Phase 23 layer working together end-to-end offline, publish reproducible WAG & multi-pass security audit benchmarks, ship the 97th bundled v1.1.0 skill and specialist agent upgrades, and synchronize all documentation, website catalogs, and `v3.3.0` release notes.

## Deliverables

1. **Integrated Phase 23 E2E Verification Gate (`agent-os/scripts/verify-phase23-e2e.ts`, `npm run verify-phase23-e2e`):**
   - Single offline command proving:
     1. Agent OS WAG Issuer mints `oauth-wag+jwt` → WAG Verifier exchanges at `POST /oauth/token` (RFC 8414) → `McpGovernanceProxy` attributes `(iss, sub, tenant)` while still requiring human `DecisionReceipt` on mutations (`WAG_CANNOT_REPLACE_HUMAN_RECEIPT`).
     2. `agent-os audit code` executes deterministic Plan → 2-Pass Unit Review → Cross-Unit Stitcher → Independent Falsifier (`confirmed`/`disproved`/`unclear`) → Primitive Chaining → Auditor Portal SHA-256 verification.
     3. `agent-os eval security-recall` + `agent-os eval ablate` blocks recall regressions (`SECURITY_RECALL_REGRESSION_BLOCKED`) and `PATCH_WEAKENS_SECURITY_GATE`.
     4. Open Protocol v1.1 additive conformance vectors pass byte-identically across TS, Python, Go, and Rust without breaking any v1.0 vector.
     5. Panel `/api/ops/wag-identities` & `/api/ops/code-audit/latest` and PayOnce non-custodial signing wiring pass.
2. **97th Bundled Skill & Specialist Upgrades:**
   - Add `agent-os/sub-agents/skills/workload-authz-grant-and-deterministic-security-audit/SKILL.md` (`v1.1.0`).
   - Upgrade `security`, `code-review`, `backend`, `infrastructure`, `commerce`, and `qa` specialist agent definitions.
3. **Documentation, Release Evidence & Website Sync:**
   - Author `docs/workload-identity-and-security-audit.md` and `docs/phase-23/release-evidence.md`.
   - Sync 97-skill catalog across `docs/`, `apps/website/`, `apps/website/llms.txt`, and `apps/website/news-posts.mjs` (`v3.3.0` release post).
   - Pass full release suite: `npm run verify-phase23-e2e`, `npm run verify-all`, `npm run verify-launch`, `npm run verify-ui`, and `npm run verify-memory`.
