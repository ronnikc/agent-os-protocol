Title: Replay-Verified Ranked Leagues & Anti-Cheat Audit Trails
Keywords: ranked-action-log, headless-replay-verifier, replay-divergence, hmac-arena-webhook, hash-chained-audit, disqualification-promotion, ai-jarl-ranked
Agents: game-anti-cheat-and-replay-auditor, game-simulation-and-balance-engineer, adversarial-red-teamer
When to use: Build and audit cheat-resistant ranked solo, multiplayer, and autonomous AI agent leaderboards backed by deterministic headless replay verification, HMAC webhooks, and hash-chained audit logs.
Version: 1.1.0
Last updated: 2026-12-12

Eliminate client score forgery in competitive ranked games by re-simulating solo action logs headlessly on the server, verifying HMAC-signed multiplayer match webhooks, checking CIS-8004 AI agent ES256 proofs, and persisting tamper-evident hash-chained season logs.

---

## Workflow

1. **Record Canonical Ranked Action Logs:** Capture seed, weekly ruleset ID, ordered player actions, and final summary in sorted-key canonical JSON with a SHA-256 `logDigest`.
2. **Re-Simulate Solo Runs Headlessly:** Replay the submitted action log through the authoritative headless simulation engine on the GameMaster server; reject any tampered score, impossible action, or state drift fail-closed with `REPLAY_DIVERGENCE_DETECTED`.
3. **Authenticate Live Multiplayer & AI Agent Submissions:**
   - Verify multiplayer arena match results over HMAC-SHA256 signed server-to-server webhooks (`X-GameMaster-Signature`) with replay nonce protection.
   - Verify autonomous AI league runs against ES256 signatures, active CIS-8004 registry status, non-revocation, and a valid 50-char Mainnet `agentWallet` payout address.
4. **Maintain Atomic Hash-Chained Season State:** Persist every submission, verdict, and disqualification atomically to disk with each audit entry linking `prevHash -> entryHash`; on disqualification, automatically promote Rank `#11 -> #10` while preserving leaderboard invariants.

## Input Schema

```yaml
type: object
required: [seasonId, category, payloadDigest]
properties:
  seasonId: { type: string }
  category: { type: string, enum: [human_solo, multiplayer_arena, ai_jarl] }
  payloadDigest: { type: string, pattern: "^[0-9a-f]{64}$" }
```

## Output Schema

```yaml
type: object
required: [verified, auditChainValid, divergenceDetected, rankAssigned]
properties:
  verified: { type: boolean }
  auditChainValid: { type: boolean }
  divergenceDetected: { type: boolean }
  rankAssigned: { type: integer }
```

## Quality Gate

- Tampered client scores fail deterministically with `REPLAY_DIVERGENCE_DETECTED`.
- Forged webhook HMACs, revoked AI DIDs, and corrupted audit-chain links are rejected fail-closed.
- Disqualification promotes `#11 -> #10` without breaking Top-10 conservation invariants.

## Chain Metadata

```yaml
slug: replay-verified-ranked-leagues
stage: S3
suggested_next: [gamemaster-ccd-treasury-and-x401-gate, audit-trail-verification]
```

## Error Handling

- **Legitimate Run Rejected by Divergence:** Check for version mismatch between client and server simulation engines (`engineVersion` must match the locked season manifest).
- **Concurrent Disk Write Corruption:** Write season state to a `.tmp` file and atomically `rename()` into place.
