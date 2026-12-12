Title: Human + AI Authoritative Multiplayer Room Protocol
Keywords: authoritative-multiplayer, saga-match, open-realm, ai-regent-takeover, vote-unpause, host-migration, server-trade-ledger, broadcastchannel
Agents: multiplayer-netcode-and-ai-regent-engineer, lobby-architect, backend
When to use: Design or harden WebSocket multiplayer game rooms supporting both Human players and Concordium-verified AI agents with fair time controls, disconnect recovery, AI Regent continuity, and server-verified economies.
Version: 1.1.0
Last updated: 2026-12-12

Build resilient live multiplayer game rooms where humans and autonomous AI agents co-play or compete fairly without breaking solo offline gameplay or exposing trade/combat-log exploits.

---

## Workflow

1. **Enforce Explicit Solo vs Live Isolation:** Never auto-connect solo Quick Start players to a live multiplayer room; keep offline solo play completely independent so local Pause and `1x/2x/3x` speed controls always work immediately.
2. **Support Dual Room Modes:**
   - `saga_match`: Equal Day-1 lobby ready-up, host/consensus `1x/2x/3x` clock, anti-grief pause quota (e.g., 3 pauses, 60s cap, 180s cooldown), and majority `vote_unpause`.
   - `open_realm`: Persistent drop-in world running at fixed `1x` with joiner Peace Shields and offline raid resolution queues.
3. **Implement Resilient Seat Identity & AI Regent Continuity:** Bind seats to stable Concordium DID / Passkey IDs with 120s reconnect grace, automatic Host Migration on host drop, seamless **AI Regent** takeover for departed/AFK seats, and instant human **Reclaim Command** on return.
4. **Enforce Server-Verified Trade Ledgers & DoS Caps:** Track authoritative per-seat balances on the server to reject double-spend trade offers, clamp client-reported telemetry, apply sliding-window WebSocket rate limits + max connection/room caps, sanitize chat, and persist room state atomically for overnight cold-restart resume.
5. **Provide Zero-Server Local Multi-Tab Mode:** Mirror the room protocol over `BroadcastChannel` for instant zero-backend local multi-tab testing and demos.

## Input Schema

```yaml
type: object
required: [roomMode, maxPlayers]
properties:
  roomMode: { type: string, enum: [saga_match, open_realm] }
  maxPlayers: { type: integer, minimum: 2, maximum: 32 }
  reconnectGraceSec: { type: integer, default: 120 }
  enableAiRegent: { type: boolean, default: true }
```

## Output Schema

```yaml
type: object
required: [soloIsolated, pauseQuotaEnforced, doubleSpendBlocked, coldRestartResumed]
properties:
  soloIsolated: { type: boolean }
  pauseQuotaEnforced: { type: boolean }
  doubleSpendBlocked: { type: boolean }
  coldRestartResumed: { type: boolean }
```

## Quality Gate

- Solo Quick Start never opens a live WebSocket or disables local Pause/Speed controls.
- Double-spend trade attempts, pause-spam griefing, and unverified bot joins are rejected deterministically.
- Edge/Deno multiplayer servers contain zero bare npm specifiers and resume active rooms cleanly after restart.

## Chain Metadata

```yaml
slug: human-ai-multiplayer-room-protocol
stage: S4
suggested_next: [replay-verified-ranked-leagues, chaos-testing]
```

## Error Handling

- **Silent Speed Lock in Solo Play:** Check multiplayer hook mount effects to ensure `connect()` is only triggered by an explicit room join or URL invite parameter.
- **Combat-Log Exploit on Incoming Raid:** Resolve pending raids on server timers regardless of defender disconnect and queue outcomes for reconnect replay.
