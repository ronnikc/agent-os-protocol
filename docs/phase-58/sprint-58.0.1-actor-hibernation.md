<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `58.0.1` — Signed, Encrypted, Secret-Scrubbed Actor Hibernation Bundles (`V9-14`)

**Phase:** 58 (`v8.3.0`)  
**Branch:** `sprint/58.0.1-actor-hibernation` (stacked on `sprint/58.0.0-baseline-and-spec`)  
**Traceability:** `V9-14`, `E58-02`

## 1. Deliverables
- `packages/protocol-core/src/actor-hibernation.ts` (exported via `packages/protocol-core/src/index.ts`):
  - `ActorHibernationManager`, `ActorHibernationStore`, `ActorHibernationError`, `createActorHibernationBundle`, `verifyAndRestoreActorHibernationBundle`.
  - AES-256-GCM encryption + AAD binding `(tenantId, projectId, actorId, checkpointGeneration, baseRevision, sourceLeaseEpoch, policyDigest, destinationEligibility, fileManifestSha256, plaintextSha256)` + independently verified Ed25519 signature.
  - Ordered deterministic manifest (`path`, `type`, `size`, `sha256`, `executable`, `rowCount`, `rowDigestsSha256`) plus explicit `deletions[]`, `threadCursor`, `pinnedContextDigest`, `assignmentRevision`, `pendingGate`, and `unresolvedExternalAttempts[]`.
  - Atomic out-of-checkout private storage (`0o700`/`0o600`, refusing in-checkout paths, `.git`, symlinks, and hardlinks) retaining the previous verified generation across crashes.
- `agent-os/scripts/verify-phase58-actor-hibernation.ts` (wired into `package.json` and `tsconfig.scripts.json`).

## 2. Mandatory Fail-Closed Cases
1. Swapped or altered file on restore fails closed with `409 SNAPSHOT_ARTIFACT_MISMATCH` even when file counts and aggregate byte/line totals match.
2. Missing or extra restored file fails closed with `409 SNAPSHOT_ARTIFACT_MISMATCH`.
3. Secret file or embedded token/private-key/credential/grant/process handle fails closed with `403 HIBERNATION_SECRET_FORBIDDEN`.
4. Symlinks, hardlinks, `..` traversal, absolute/UNC/drive paths, Windows reserved names, and case-insensitive path collisions (`Foo.txt` vs `foo.txt`) fail closed before persistence and on restore.
5. `local_only: true` actor refuses migration to any non-`local_desktop` worker (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`, `0` outbound bytes).
6. Unknown signer (`403 HIBERNATION_UNTRUSTED_SIGNER`), tampered ciphertext/tag (`409 HIBERNATION_TAMPERED`), replay generation (`409 HIBERNATION_REPLAY_DETECTED`), stale base revision (`409 HIBERNATION_STALE_INPUT`), oversized bundle (`413 HIBERNATION_BUNDLE_TOO_LARGE`), and in-checkout storage (`403 HIBERNATION_STORAGE_UNSAFE_PATH`) all fail closed.
7. Mid-checkpoint crash preserves the previous verified checkpoint untouched.
