<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 58 (`v8.3.0`) — Elastic Actor Hibernation, Snapshot Migration & Worker-Slot Multiplexing

**Target Release:** `v8.3.0` (third of seven releases on the [`v8.1.0 → v9.0.0` Roadmap](../roadmap-v8.1-to-v9.0.md))  
**Released Baseline:** `v8.2.0` @ `093c873c` (Release `53002720565` 13/13, Deploy sites `53002720462` 8/8) + `main` @ `088734b2` (PR `#915` download manifest & `SHA256SUMS.txt` sync, 12/12 CI pass)  
**Version Freeze:** Root `package.json` remains **`8.2.0`** throughout Sprints `58.0.0`–`58.0.3` and Astra independent review (`58.0.4`) until separate explicit Owner release authorization.  
**Traceability:** `V9-14`, `V9-15`, `V9-24`, `E58-01`–`E58-06`

---

## 1. Product Goal & Core Invariants
Make active worker, container, and GPU capacity **elastic** without sacrificing workspace isolation, credential separation, or artifact integrity:
1. **Signed, Encrypted, Secret-Scrubbed Actor Hibernation Bundles (`V9-14`, `58.0.1`):**
   - Hibernates paused or approval-waiting actors into `AES-256-GCM` + `Ed25519`-signed bundles bound to `(tenantId, projectId, actorId, checkpointGeneration, baseRevision, sourceLeaseEpoch, policyDigest, destinationEligibility, fileManifestSha256, plaintextSha256)`.
   - Captures an ordered deterministic manifest (path, type, size, SHA-256, executable flag, row count, per-row digests) plus explicit `deletions[]`, `threadCursor`, `pinnedContextDigest`, `assignmentRevision`, `pendingGate`, and `unresolvedExternalAttempts[]`.
   - Fails closed on swapped or altered restored files (`409 SNAPSHOT_ARTIFACT_MISMATCH`) even when aggregate file counts or totals match, on any secret/token/grant/handle (`403 HIBERNATION_SECRET_FORBIDDEN`), on unsafe paths/links/collisions (`403 HIBERNATION_UNSAFE_ENTRY`, `403 HIBERNATION_LINK_FORBIDDEN`), on replay/stale inputs (`409 HIBERNATION_REPLAY_DETECTED`, `409 HIBERNATION_STALE_INPUT`), on unknown signers (`403 HIBERNATION_UNTRUSTED_SIGNER`), on oversized bundles (`413 HIBERNATION_BUNDLE_TOO_LARGE`), and on `local_only` remote migration (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`, `0` outbound bytes).
   - Stores checkpoints outside workspace checkouts (`0o700`/`0o600`, refusing symlinks/hardlinks) via atomic temp-fsync-rename while preserving the prior verified generation on mid-checkpoint crash.
2. **Elastic Worker-Slot Multiplexer & Verified Cleanup (`V9-15`, `58.0.2`):**
   - Integrates into `multi-machine-queue.ts`, `paired-node-runner.ts`, Desktop Workbench routes (`/api/workbench/phase58/*`), and Hosted Panel routes (`/api/v1/agent-lobby/lobbies/:id/hibernation/*` across SQLite WAL v3 & v4).
   - Enforces the strict hibernation barrier: **quiesce writes → preserve unresolved external attempts → durably verify complete checkpoint → fence old lease (`409 WORK_UNIT_FENCED`) → scrub & canary-verify slot (quarantine on failure) → release slot**.
   - Serializes concurrent wakes with atomic generation CAS so two owners can never execute simultaneously, re-evaluating live access, node trust, `local_only`, pending human gates (`409 PENDING_GATE_REQUIRED`), and budgets before releasing work.
   - Exercises a real **`20`-actor / `4`-slot** ceiling (`capacitySharingOnly: true`, never claiming 5× single-task speedup) plus real Linux sandbox slot execution/cleanup on Ubuntu CI.
3. **Offline `100`-Actor / `20`-Worker Fleet Handoff Replay & Strict-CSP UI (`V9-15`, `58.0.3`):**
   - Ships a zero-setup, zero-key, `connect-src 'none'` offline **`100`-actor / `20`-worker Fleet Handoff Replay** inside Desktop/Hosted Process Flow Canvas and `/proof-pack/fleet-handoff-replay.html`, clearly distinguished from live `20/4` slot telemetry and any hardware measurements.
   - Verifies Desktop, Hosted, and offline replay via real Headless Chrome CDP at `1440×900` and `390×844` (`0px` horizontal overflow, `0` CSP/console errors, `0` inline `style=` attributes) and wires `npm run verify-phase58` at the front of `verify-all`.

## 2. Linear R-35 Sprint Stack
- `58.0.0` (`sprint/58.0.0-baseline-and-spec`): Baseline contract, JSON schema, traceability matrix, and 6-class evidence register.
- `58.0.1` (`sprint/58.0.1-actor-hibernation`): `packages/protocol-core/src/actor-hibernation.ts` + `verify-phase58-actor-hibernation.ts`.
- `58.0.2` (`sprint/58.0.2-worker-slot-multiplexer`): `packages/protocol-core/src/worker-slot-multiplexer.ts`, Desktop & Hosted routes, container/sandbox slot recycling + `verify-phase58-slot-multiplexer.ts`.
- `58.0.3` (`sprint/58.0.3-fleet-replay-and-cdp-gates`): Offline 100/20 Fleet Handoff Replay, Desktop/Hosted Process Flow slot-density UI, `verify-phase58-fleet-replay-ui.ts`, and unified `verify-phase58.ts` at front of `verify-all`.
- `58.0.4` (`sprint/58.0.4-review-remediation`): Independent Astra audit, consolidated remediation PR, and separately authorized `release/v8.3.0`.

## 3. Preserved Boundaries
- Locked `docs/phase-38/`–`docs/phase-42/` and Draft PRs `#647` & `#781` remain untouched.
- Parallel signing tracks and physical AMD hardware checks (`O1`–`O8`, `V9-24`) remain honestly `Pending`.
