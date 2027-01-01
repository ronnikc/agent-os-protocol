<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 59.0.1 — Budgeted, Recipient-Checked Swarm Message Bus

**Branch:** `sprint/59.0.1-swarm-message-bus` (stacked on `59.0.0`)  
**Traceability:** `V9-16`, `E59-02`

## Scope
- `packages/protocol-core/src/swarm-message-bus.ts` (exported via `packages/protocol-core/src/index.ts`):
  - Private inboxes (`dm`) and topical boards (`board`) with authoritative server principal/ACL registries (`403 RECIPIENT_FORBIDDEN`, `403 CHANNEL_FORBIDDEN`, `403 SENDER_REVOKED`).
  - Hard per-agent and run send budgets across all 8 dimensions: messages, payload/cumulative bytes, fan-out, rounds, per-recipient & total queue depth, wall time, bounded concurrent inference slots, and metered cost (`$0` default; explicit opt-in for positive spend).
  - Synchronous atomic reservation + hash-chained message recording + delivery-intent commit persisted to out-of-checkout private storage (`0o700`/`0o600`, symlink/hardlink refusal, HMAC-SHA256 journal verification on reload).
  - Stable `messageId` idempotency (identical canonical retry returns original committed receipt without double-charging even across restart after commit before acknowledgement; conflicting payload returns `409 MESSAGE_ID_CONFLICT`).
  - Live ACL re-verification at delivery and replay time (revoked recipients lose access immediately).
  - Interrupted paid inference call fencing across restart (`uncertain_fenced`, `409 RESERVATION_RECONCILIATION_REQUIRED`) until explicit operator reconciliation.
- `agent-os/scripts/verify-phase59-swarm-message-bus.ts` covering all success, refusal, race, restart, revocation, tamper, and fencing cases.
