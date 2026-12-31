<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 58 Operator Setup — Elastic Actor Hibernation & Worker-Slot Multiplexing

**Applies to:** Agent OS Protocol `v8.3.0` (Desktop Workbench & Hosted Swarm Lobby)  
**Default Posture:** Opt-in remote worker pools; `local_only` Projects remain pinned strictly to `local_desktop` (`0` outbound bytes); Browse-Only `$0` defaults preserved.

---

## 1. Out-of-Checkout Hibernation Storage

Desktop and Hosted use isolated, temporary runtime keys and directories by default. Setting `AGENT_OS_PHASE58_STATE_DIR` alone only changes the temporary storage root. Checkpoints made in this mode cannot resume after restart.

For restart recovery, configure **both** variables in the server process before first use. Supply absolute paths outside every repository and workspace.

- `AGENT_OS_HIBERNATION_STORE_DIR` points to a private directory for bundles, the generation journal and per-runtime slots. Use `0700` directories and `0600` files on POSIX or user-private NTFS ACLs on Windows.
- `AGENT_OS_HIBERNATION_KEYS_FILE` points to a separate, private JSON file outside the store (at most 64 KiB, no links, `0600` on POSIX). Provision `encryptionKeyBase64` (32 bytes decoded), `signerKeyId`, `signerPrivateKeyPem` (Ed25519), and `trustedPublicKeysById` (an independently provisioned map of key IDs to public PEMs including this signer). Keep key material out of clients, logs and checkpoint bundles.

Run one active writer per store. Preserve the journal together with the bundles. If a crash leaves a `.lock` file, stop all writers and reconcile the journal and latest checkpoint before clearing a confirmed stale lock. Never delete the journal to retry a wake.

To recover, restart under the same workspace or lobby with the same storage and keys. Register the same tenant, project and actor with the original base revision, policy digest, latest pinned context digest, locality and required budget. Registration verifies the latest checkpoint and restores the suspended state and work history. Resolve any outstanding gate and reconcile external attempts before wake. Recheck decisions made since suspension. A consumed checkpoint requires reconciliation and cannot be started again.

## 2. Worker Slot Ceiling & Quarantine Operations

- Desktop and Hosted require independent pairing records for remote nodes. Check the current key fingerprint, project approval and fresh heartbeat before scheduling. Local-only work stays local. Positive budgets require an explicit budget policy. The default permits only `$0`.
- Slot migration exercises local worker directories. Physical remote execution requires the separately authorized offload path. The 100-actor / 20-worker replay is a simulation.
- Set `maxActiveSlots` explicitly on `WorkerSlotMultiplexer` (default `4` for local pools). The `20`-actor / `4`-slot ratio (`5:1`) measures **slot capacity sharing only** (`capacitySharingOnly: true`) and never implies 5× faster single-task wall-clock speed.
- Every suspended slot undergoes workspace zeroization and canary verification before reuse. If cleanup fails or residual files/canaries remain, the slot transitions to **`quarantined`** and is excluded from scheduling until an authorized operator clears the underlying host directory and explicitly releases the quarantine.
- Any waiting actor suspended on an open human approval or clarification gate stays blocked (`409 PENDING_GATE_REQUIRED`) upon wake until the originating gate is resolved by an authorized human.

## 3. Verification Commands
```bash
npm run verify-phase58-actor-hibernation
npm run verify-phase58-slot-multiplexer
npm run verify-phase58-fleet-replay-ui
npm run verify-phase58
```
