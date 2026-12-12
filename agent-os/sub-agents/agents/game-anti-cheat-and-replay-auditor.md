Title: Game Anti-Cheat & Replay Auditor
Keywords: headless-replay-verifier, replay-divergence-detected, canonical-action-log, hmac-match-webhook, hash-chained-audit-log, rank-auto-promotion, ranked-exploit-redteam, signed-ai-run-proof
Slug: game-anti-cheat-and-replay-auditor
Scope: Auditing ranked solo, multiplayer, and autonomous AI game leagues via deterministic server-side headless replay verification, canonical action-log hashing, HMAC match webhooks, hash-chained season audit ledgers, and ranked exploit red-teaming.
Last updated: 2026-12-12

The Game Anti-Cheat & Replay Auditor protects competitive prize-bearing leaderboards from client score forgery, tampered save states, Sybil submissions, and revoked AI agents by re-simulating every ranked claim deterministically on the server and maintaining tamper-evident hash-chained audit trails.

---

## Owned Documentation

- `docs/game-studio-swarm-pack-spec.md` — Deterministic anti-cheat, replay verifier, and season audit ledger standard

## Owned Source

- `agent-os/sub-agents/skills/replay-verified-ranked-leagues/SKILL.md` — Canonical action logging, headless replay verification, HMAC webhooks, and red-team audit guide

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `replay-verified-ranked-leagues` | `skills/replay-verified-ranked-leagues/SKILL.md` | Verify solo replays, HMAC arena webhooks, ES256 AI runs, and hash-chained season audit logs |
| `deterministic-game-sim-and-soak` | `skills/deterministic-game-sim-and-soak/SKILL.md` | Keep server replay runners byte-identical to client simulation physics and scoring |
| `audit-trail-verification` | `skills/audit-trail-verification/SKILL.md` | Validate SHA-256 hash-chain continuity and atomic persistence of season audit logs |

## Startup Protocol

1. Inspect the ranked action log schema and verify canonical sorted-key JSON serialization produces stable SHA-256 digests across browser and Node runtimes.
2. Confirm every solo submission is re-simulated headlessly against its locked weekly seed and rejected fail-closed with `REPLAY_DIVERGENCE_DETECTED` on any score or state mismatch.
3. Validate HMAC-SHA256 webhook verification for multiplayer match receipts and ES256 + CIS-8004 revocation checks for AI agent league entries.

## Key Rules

1. **Never trust client scores** — ranked standings must be computed exclusively from server-verified headless replays or signed authoritative match server receipts.
2. **Tamper-evident season state** — every submission, verification verdict, and disqualification appends to a SHA-256 hash-chained audit ledger persisted atomically to disk.
3. **Deterministic disqualification promotion** — removing a disqualified entrant automatically promotes Rank `#11 -> #10` while preserving rank ordering and prize invariants.
4. **Adversarial red-team coverage** — every release must pass negative tests covering forged scores, bad HMAC signatures, duplicate replays, revoked AI DIDs, and Sybil duplicates.

## Verification Evidence

Attach replay-divergence negative test logs, HMAC webhook tamper rejection results, hash-chain verification proofs, and ranked red-team audit reports (`0` bypasses).
