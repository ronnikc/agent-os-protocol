<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 59 Operator Setup — Declarative Swarm Protocols & Budgeted Message Bus

**Applies to:** Agent OS Protocol `v8.4.0` (Desktop Workbench & Hosted Swarm Lobby)  
**Default Posture:** Browse-Only **`$0`** metered cost ceiling (`maxMeteredCostMicroUsd: 0`); strict closed `swarm-protocol/v1` YAML allowlist; `authorityBoundary: 'informational-only'` on all bus messages; human authorization required before acting on any consensus recommendation.

---

## 1. Out-of-Checkout Bus & Protocol Persistence

Desktop and Hosted runtimes store hash-chained Swarm Message Bus journals, delivery intents, budget ledgers, and protocol round tuples strictly **outside** every git repository and active workspace checkout:

- **Default ephemeral runtime directory:** isolated per-workspace / per-lobby directory under the OS user data root (or `AGENT_OS_PHASE59_STATE_DIR`) using `0o700` directories and `0o600` files on POSIX (user-private NTFS ACLs on Windows), rejecting symlinks and hardlinks.
- **Restart-durable production configuration:** configure both variables before first use with absolute paths outside every checkout:
  - `AGENT_OS_SWARM_BUS_STORE_DIR`: private directory holding the hash-chained bus logs, delivery intents, and protocol run state.
  - `AGENT_OS_SWARM_BUS_KEYS_FILE`: private JSON key file outside the store (max `64 KiB`, no links, `0o600` on POSIX) containing the HMAC-SHA256 journal authentication key (`journalHmacKeyBase64`) and authoritative principal Ed25519 signing/verification keyring.
- **Tamper & Restart Rules:** On restart, the bus authenticates the journal HMAC and verifies the full SHA-256 hash chain before accepting new messages or reads. Any file modification fails closed (`409 BUS_LOG_TAMPERED`) rather than silently resetting spent budgets or delivery records.

## 2. Budget Ceilings & Interrupted Metered Call Fencing

Every run enforces hard caps across 8 dimensions:
1. `maxMessagesPerAgent` & `maxRunMessages`
2. `maxBytesPerMessage`, `maxBytesPerAgent`, & `maxRunBytes`
3. `maxFanOutPerMessage`
4. `maxRounds`
5. `maxQueueDepthPerRecipient` & `maxTotalQueueDepth`
6. `maxWallTimeMs`
7. `maxConcurrentInferenceSlots`
8. `maxMeteredCostMicroUsd` (defaults strictly to **`0`**; positive spend requires explicit operator authorization)

If a process restarts while a metered inference call is `in_flight`, recovery marks that reservation **`uncertain_fenced`**. Its reserved cost and concurrency slot remain consumed and blocked (`409 RESERVATION_RECONCILIATION_REQUIRED`) until an authorized operator explicitly reconciles it as `confirmed_spent` or `confirmed_not_charged`.

## 3. Declarative `swarm-protocol.yaml` Safety

- Only `schemaVersion: swarm-protocol/v1` documents matching [`swarm-protocol-v1.schema.json`](swarm-protocol-v1.schema.json) are accepted.
- YAML anchors (`&`), aliases (`*`), merge keys (`<<`), custom tags (`!`/`!!`), duplicate keys, unknown properties, and payloads above `64 KiB` fail closed before any runner starts.
- Switching topology mid-run (`switchProtocol`) never widens channel/recipient/spend ACLs and never resets spent budget counters.
- Scripted zero-key offline comparisons (`scripted_offline_fixture`) are always labeled separately from live model runs (`live_model_run`).

## 4. Verification Commands
```bash
npm run verify-phase59-swarm-message-bus
npm run verify-phase59-swarm-protocols
npm run verify-phase59-protocol-ui
npm run verify-phase59
```
