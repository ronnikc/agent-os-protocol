<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 23.2.0 — Deterministic Multi-Pass Security Audit Harness (`AO-23C`)

[Phase 23 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Upgrade Agent OS Protocol’s Security Specialist and security skills from prompt-only checklists to a **deterministic, code-orchestrated, read-only multi-pass security audit harness** (`agent-os audit code`) featuring context-matched bug-class routing, 2-pass unit analysis (present code + missing invariants), cross-unit lead stitching, an independent falsification verifier (`confirmed` / `disproved` / `unclear`), and primitive chaining — alongside a repo-root `THREAT_MODEL.md` and modernized `security-and-hardening/SKILL.md`.

## Deliverables

1. **Deterministic Security Audit Engine (`packages/protocol-core/src/security-audit-harness.ts`):**
   - **Stage 1 (Planner):** Enumerates target units (`--diff <base>`, `--incremental`, or `--full`), matches relevant bug-class rules per unit, and computes upfront unit count + estimated token/USD budget (`--dry-run` and `--max-budget-usd` caps).
   - **Stage 2 (Context-Matched Routing):** Routes only matching bug classes (SSRF, AuthZ/RBAC, Injection/Traversal, Crypto/Signature/Replay, Sandbox Escape, Secret Leakage, Commerce/VoP/TOCTOU) + `THREAT_MODEL.md` to each unit reviewer.
   - **Stage 3 (Two-Pass Unit Review):** Forces both *Pass A (trace code that exists)* and *Pass B (identify missing checks/invariants)* in read-only mode.
   - **Stage 4 (Cross-Unit Stitcher):** Tracks cross-file leads and verifies caller/callee trust-boundary mismatches across modules.
   - **Stage 5 (Independent Falsification Verifier):** Re-reads cited file line ranges from disk; must establish input control, concrete impact, and prerequisites, outputting strictly `confirmed`, `disproved`, or `unclear` (`UNVERIFIED_EVIDENCE_REJECTED` if citations don’t match disk).
   - **Stage 6 (Primitive Chainer & Signed Report):** Separates `reachable-now` vs `primitive`, merges composable primitives into chains rated by terminal impact, names the single cheapest sink-level invariant fix, and emits canonical `agent-os-code-audit/v1` JSON with SHA-256 `reportSha256` (verifiable offline in `apps/auditor-portal/`).
2. **CLI & Read-Only Sandbox Integration (`agent-os/scripts/audit-code-cli.ts`, `bin/agent-os.mjs`):**
   - `agent-os audit code [--diff <base> | --incremental | --full] [--threat-model THREAT_MODEL.md] [--dry-run] [--max-budget-usd <n>] [--json] [--out <file>]` executing inside our read-only OS sandbox with zero network egress.
3. **Repo Threat Model & Modernized Security Skill:**
   - Author root `THREAT_MODEL.md` documenting Agent OS Protocol’s trust boundaries, assets, attacker profiles, and non-negotiable invariants.
   - Refresh `agent-os/sub-agents/skills/security-and-hardening/SKILL.md` (replace stale legacy MongoDB/Express snippets with our real TypeScript/Node, SQLite WAL, Rust/Tauri, SSRF, MCP/ACP/WAG, WebCrypto/Ed25519/PQ security invariants) and wire `agent-os audit code` into `agent-os/sub-agents/agents/security.md`.
4. **Verification Gate (`agent-os/scripts/verify-code-audit-harness.ts`, `npm run verify-code-audit-harness`):**
   - Proves offline with deterministic reviewer/falsifier providers: planner chunking & budget estimation, 2-pass missing-check detection, cross-unit lead stitching, falsifier rejecting hallucinated line citations (`UNVERIFIED_EVIDENCE_REJECTED`) and preserving `unclear`, 2-primitive chain synthesis, and Auditor Portal SHA-256 verification.
