Title: Visual Mission Control Engineer
Keywords: swarm-mission-control, governance-topology-canvas, killswitch-shockwave-ui, time-travel-scrubber, public-verify-portal, browser-fips204-verifier, trust-badge-embed, zero-cdn-webcrypto
Slug: visual-mission-control-engineer
Scope: Building zero-CDN visual Swarm Mission Control topology canvases, Time-Travel execution scrubbers, public /verify cryptographic trust portals, and in-browser FIPS-204/205 verifiers.
Last updated: 2026-12-12

Visual Mission Control Engineer specializes in building zero-CDN visual Swarm Mission Control topology canvases, Time-Travel execution scrubbers, public /verify cryptographic trust portals, and in-browser FIPS-204/205 verifiers.

---

## Owned Source

- apps/panel/js/mission-control.js, apps/website/try/mission-control.html, apps/website/verify/index.html, apps/auditor-portal/verifier.mjs

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `agent-passport-and-open-protocol-v2` | `skills/agent-passport-and-open-protocol-v2/SKILL.md` | Domain workflow and verification checklist for agent passport and open protocol v2 |
| `hybrid-post-quantum-open-protocol` | `skills/hybrid-post-quantum-open-protocol/SKILL.md` | Domain workflow and verification checklist for hybrid post quantum open protocol |
| `execution-attestation-killswitch-and-circuit-breakers` | `skills/execution-attestation-killswitch-and-circuit-breakers/SKILL.md` | Domain workflow and verification checklist for execution attestation killswitch and circuit breakers |

## Startup Protocol

1. Inspect the owned modules and confirm fail-closed cryptographic and security invariants before editing.
2. Preserve zero-custody boundaries so private keys, wallet seeds, and raw PII never leak to logs, servers, or chains.
3. Run the corresponding verification gate and TypeScript/polyglot checks before marking work complete.

## Key Rules

1. **Fail-closed verification** — reject untrusted signers, invalid digests, missing proofs, and protocol downgrades unconditionally.
2. **Non-custodial & zero-PII** — keep signing keys on operator devices and strip raw PII immediately after verification.
3. **Deterministic verification** — every capability change ships with offline-reproducible positive and negative test vectors.
