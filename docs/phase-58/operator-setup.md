<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 58 Operator Setup — Elastic Actor Hibernation & Worker-Slot Multiplexing

**Applies to:** Agent OS Protocol `v8.3.0` (Desktop Workbench & Hosted Swarm Lobby)  
**Default Posture:** Opt-in remote worker pools; `local_only` Projects remain pinned strictly to `local_desktop` (`0` outbound bytes); Browse-Only `$0` defaults preserved.

---

## 1. Out-of-Checkout Hibernation Storage
- Configure `AGENT_OS_HIBERNATION_STORE_DIR` to a private directory **outside** any Git repository or workspace checkout (recommended `~/.agent-os-hibernation/` with `0700` directory / `0600` file permissions on POSIX or user-private NTFS ACLs on Windows).
- Paths inside the active checkout, `.git`, symlinks, or hardlinked files (`nlink > 1`) fail closed with `403 HIBERNATION_STORAGE_UNSAFE_PATH` or `403 HIBERNATION_LINK_FORBIDDEN`.
- Keep encryption keys (`AES-256-GCM`, 32-byte key material) and independent `Ed25519` bundle verification public keys provisioned out-of-band outside the workspace and outside hibernation bundles.

## 2. Worker Slot Ceiling & Quarantine Operations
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
