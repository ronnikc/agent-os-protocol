<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 59 Operator Setup — Declarative Swarm Protocols & Budgeted Message Bus

**Applies to:** Agent OS Protocol `v8.4.0` (Desktop Workbench & Hosted Swarm Lobby)  
**Default Posture:** Browse-Only **`$0`** metered cost ceiling (`maxMeteredCostMicroUsd: 0`); strict closed `swarm-protocol/v1` YAML allowlist; `authorityBoundary: 'informational-only'` on all bus messages; human authorization required before acting on any consensus recommendation.

---

## 1. Storage and restart recovery

By default Desktop and Hosted create a new directory and key per runtime. `AGENT_OS_PHASE59_STATE_DIR` only changes the temporary storage location. Use temporary mode for scripted fixtures. A restart in temporary mode cannot reopen earlier runs.

For durable recovery set **both** variables on the server before the first run. Use absolute paths outside all checkouts and workspaces. Keep POSIX directories private (`0700`), files owner-only (`0600`) and Windows ACLs restricted to the service account.

- `AGENT_OS_SWARM_BUS_STORE_DIR` holds the authenticated round index and bus journals. Each lobby or Desktop workspace has its own directory.
- `AGENT_OS_SWARM_BUS_KEYS_FILE` points to a separate private JSON file outside the store, at most 64 KiB, with no links. Provide `journalHmacKeyBase64` (exactly 32 random bytes encoded as base64). For live runs add `trustedPublicKeysByPrincipal`, a map of principal IDs to distinct Ed25519 public PEMs. Keep private signing keys with their respective principals. The optional `maxMeteredCostMicroUsd` operator ceiling defaults to zero and applies per run.

Keep the workspace and user data path or lobby ID stable across restarts. Preserve the index, bus journals and keys as one recovery set. Use one active engine per scope. When changing processes, stop the previous engine first. A competing writer must refresh before retrying. If a crash leaves a lock, verify no process is writing and reconcile the store before clearing a stale lock. An orphaned journal or missing index requires operator review. Do not recreate an empty store to resume work.

The server verifies the index and bus journals before reuse. Journal authentication provides integrity. Directory permissions protect stored message contents. For live runs the server also checks the configured principal keys. If access changes, refresh the live view. Only authorized operators or managers can inspect the six most recent sends. That view shows the round, sender, channel and recipient count. It omits message bodies.

## 2. Budget Ceilings & Interrupted Metered Call Fencing

Every run enforces eight limits. The script comparison stays at zero spend. Live runs need an explicit authorization and must fit within the operator ceiling. Budget reductions preserve spent and reserved amounts.

1. `maxMessagesPerAgent` & `maxRunMessages`
2. `maxBytesPerMessage`, `maxBytesPerAgent`, & `maxRunBytes`
3. `maxFanOutPerMessage`
4. `maxRounds`
5. `maxQueueDepthPerRecipient` & `maxTotalQueueDepth`
6. `maxWallTimeMs`
7. `maxConcurrentInferenceSlots`
8. `maxMeteredCostMicroUsd` (zero by default)

If a process restarts while a metered inference call is `in_flight`, recovery marks that reservation **`uncertain_fenced`**. Its reserved cost and concurrency slot remain consumed and blocked (`409 RESERVATION_RECONCILIATION_REQUIRED`) until an authorized operator explicitly reconciles it as `confirmed_spent` or `confirmed_not_charged`.

## 3. Declarative `swarm-protocol.yaml` Safety


- Only `schemaVersion: swarm-protocol/v1` documents matching [`swarm-protocol-v1.schema.json`](swarm-protocol-v1.schema.json) are accepted.
- YAML anchors (`&`), aliases (`*`), merge keys (`<<`), custom tags (`!`/`!!`), duplicate keys, unknown properties, and payloads above `64 KiB` fail closed before any runner starts.
- Switching topology mid-run (`switchProtocol`) never widens channel/recipient/spend ACLs and never resets spent budget counters.
- Scripted zero-key offline comparisons (`scripted_offline_fixture`) are always labeled separately from live model runs (`live_model_run`).

- A round change preserves the original deadline and current evidence unless an explicit evidence revision is provided. A vote belongs to one round and one principal. Only verified votes count toward consensus.
- The comparison runs three scripted scenarios. A fourth tab illustrates the self-organizing protocol. The table counts only bus refusals. Policy examples explain other possible outcomes. None of these examples qualify external providers or authorize paid actions.

## 4. Verification Commands

```bash
npm run verify-phase59-swarm-message-bus
npm run verify-phase59-swarm-protocols
npm run verify-phase59-protocol-ui
npm run verify-phase59
```
