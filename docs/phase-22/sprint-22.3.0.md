<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 22.3.0 — Adversarial Attack Catalogue & Verifiable Scoreboard (`AO-22D`)

## Goal
Package Agent OS Protocol's end-to-end fail-closed defenses into a single reproducible adversarial red-team runner (`agent-os audit attacks`) proving 100% refusal across 40+ real-world attack vectors and 0 false-green allows across 1,000 randomized impostor/fuzz trials.

## Deliverables
1. **Adversarial Attack Catalogue (`agent-os/scripts/attack-catalogue.ts`, wired into `bin/agent-os.mjs` `agent-os audit attacks`):**
   - Execute **40+ deterministic attack scenarios** spanning cryptographic receipt forgery/TOCTOU/replay, bare SSO & `VOICE_CANNOT_SIGN`, `ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`, hierarchical delegation widening/depth/revocation, VoP impostor & `PAYABLE_ALREADY_PAID` double-pay, stale `feePayer` replay, forged delivery Merkle proof, reactive tick bomb, unsafe `curl | sh` skill compilation, mid-turn scope-widening steering, `WORKER_PLACE_SCOPE_DENIED`, `GOVERNANCE_ABLATION_FORBIDDEN`, browser SSRF & prompt-injection hijack, E2EE `SYNC_SCOPE_FORBIDDEN`, air-gap `SECRET_MATERIAL_FORBIDDEN`, tampered `PACK_SIGNATURE_INVALID`, and `LOCAL_MODEL_LOOPBACK_ONLY` / `LOCAL_MODEL_MEMORY_EXCEEDED`.
   - Execute a **1,000-trial randomized impostor/fuzz stress test** asserting `falseGreenCount === 0`.
   - Emit a deterministic `AttackScoreboardReport` (`scoreboardSha256`, refusal code matrix, zero-false-green tally).
2. **Panel & Browser Auditor Portal Integration (`ops-routes.ts`, `control-plane-live.js`, `apps/auditor-portal/`):**
   - Expose loopback `GET /api/ops/attack-scoreboard` and allow `apps/auditor-portal/` to inspect and verify exported Attack Scoreboard JSON files client-side.
3. **Verification (`agent-os/scripts/verify-attack-catalogue.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Asserts >= 40/40 adversarial attacks refused with their exact expected refusal code, 0/1,000 false greens under fuzz load, and deterministic `scoreboardSha256`.
