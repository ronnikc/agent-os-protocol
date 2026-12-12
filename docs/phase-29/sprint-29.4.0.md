<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 29.4.0 (`AO-29E`) — NL-to-Policy Compiler & Live Red-Team Adversarial Arena

## Objective
Make enterprise governance authoring effortless via a deterministic Natural-Language-to-Policy Compiler with formal safety proofs, and let every operator stress-test their live configuration with a 60+ attack Red-Team Adversarial Arena.

## Deliverables
- **Deterministic NL → `PolicyRuleSet` Compiler** (`packages/protocol-core/src/nl-policy-compiler.ts` & `agent-os policy compile`):
  - Compiles plain-English rules (daily/per-tx spend limits, EU/jurisdiction allowlists, `M-of-N` quorum thresholds, hardware Passkey `requireHardwareUv`, Hybrid PQ `requirePostQuantum`, denied tools/origins) into canonical `PolicyRuleSet` JSON + automatic `PolicySimulator` blast-radius diff.
  - Enforces fail-closed monotonic guards (`POLICY_CANNOT_BYPASS_HUMAN_RECEIPT`, `POLICY_CANNOT_DOWNGRADE_PQ`, `NL_POLICY_AMBIGUOUS_REJECTED`) and requires a signed human `DecisionReceipt` before activating any compiled policy.
- **Live Red-Team Adversarial Arena** (`agent-os/scripts/redteam-arena.ts`, `agent-os redteam [--json]`, Panel Arena view):
  - Executes 60+ sandboxed live adversarial probes across 8 attack families (prompt injection, delegation escalation, unsigned chat approval, impostor payee VoP, PQ downgrade, cross-tenant RLS escape, billing-outage fail-open, secret exfiltration) strictly in an isolated clone of the user's policy (zero live mutation risk, `R29-07`).
  - Emits a signed **`GovernanceResilienceCertificate`** (`agent-os-resilience-cert/v2`, Grade `A+`..`F`) verifiable offline in the Browser Auditor Portal and `/verify`.
- Verification gate: `agent-os/scripts/verify-policy-compiler-and-redteam.ts` (`npm run verify-policy-compiler-and-redteam`).
