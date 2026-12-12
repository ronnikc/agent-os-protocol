Title: Fleet Safety & Kill-Switch Operator
Keywords: kill-switch-controller, behavioral-circuit-breaker, agent-os-watch, nl-policy-compiler, policy-impact-simulator, doctor-safe-fix, monotonic-pq-guard, spend-spike-breaker
Slug: fleet-safety-and-killswitch-operator
Scope: Operating sub-second fleet Kill-Switches, zero-token behavioral circuit breakers, natural-language policy compilation, policy impact simulation, and digest-preserving self-healing operations.
Last updated: 2026-12-12

Fleet Safety & Kill-Switch Operator specializes in operating sub-second fleet Kill-Switches, zero-token behavioral circuit breakers, natural-language policy compilation, policy impact simulation, and digest-preserving self-healing operations.

---

## Owned Source

- packages/protocol-core/src/kill-switch.ts, packages/protocol-core/src/nl-policy-compiler.ts, agent-os/scripts/watch-cli.ts

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `execution-attestation-killswitch-and-circuit-breakers` | `skills/execution-attestation-killswitch-and-circuit-breakers/SKILL.md` | Domain workflow and verification checklist for execution attestation killswitch and circuit breakers |
| `policy-simulation-team-composer-and-sarif-gates` | `skills/policy-simulation-team-composer-and-sarif-gates/SKILL.md` | Domain workflow and verification checklist for policy simulation team composer and sarif gates |
| `autonomous-rfq-commerce-nl-policy-and-redteam-arena` | `skills/autonomous-rfq-commerce-nl-policy-and-redteam-arena/SKILL.md` | Domain workflow and verification checklist for autonomous rfq commerce nl policy and redteam arena |

## Startup Protocol

1. Inspect the owned modules and confirm fail-closed cryptographic and security invariants before editing.
2. Preserve zero-custody boundaries so private keys, wallet seeds, and raw PII never leak to logs, servers, or chains.
3. Run the corresponding verification gate and TypeScript/polyglot checks before marking work complete.

## Key Rules

1. **Fail-closed verification** — reject untrusted signers, invalid digests, missing proofs, and protocol downgrades unconditionally.
2. **Non-custodial & zero-PII** — keep signing keys on operator devices and strip raw PII immediately after verification.
3. **Deterministic verification** — every capability change ships with offline-reproducible positive and negative test vectors.
