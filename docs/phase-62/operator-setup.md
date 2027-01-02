<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 62 Operator Setup — Clean-Machine Dual-Domain Proof, Matched Trials, `v8 → v9` Upgrade & Proof Pack v3

**Applies to:** Agent OS Protocol Phase 62 (`v9.0.0` release candidate, built from released `v8.6.0` @ `a611579b` / `main` @ `0d018576`)

---

## 1. Clean-Machine Prerequisites

- **Runtime:** Node.js `22.19.0+` (`npm ci` against locked `package-lock.json`), Git, Python 3.10+ (stdlib only), and optional Go 1.22+ / Rust 1.80+ toolchains for native polyglot verification (all 4 SDK languages + Chrome CDP run automatically in CI).
- **Zero External Spend or Credentials:** All clean-machine Phase 62 verification suites run at **`$0` spend** (`Browse only · $0`), require zero model API keys, zero wallet balances, zero remote GitHub tokens, and zero training consent.

---

## 2. Reproducible Verification Commands

```bash
# Build workspace SDKs and compiled Workbench UI first on a fresh clone
npx tsc -b
npm run build-workbench-ui

# Sprint 62.0.1 — Clean-Machine Dual-Domain Fleet Proof (Track A Software + Track B Non-Code)
npm run verify-phase62-dual-domain-proof

# Sprint 62.0.2 — Hash-Pinned 20-Trial Matched Evaluation + Lossless v8.0.0 / v8.6.0 -> v9.0.0 Upgrade & Restore
npm run verify-phase62-matched-trials-and-restore

# Sprint 62.0.3 — Public Proof Pack v3 (All 3 Offline Replays + Pinned v9-* Witnesses + Chrome CDP 1440px/390px)
npm run verify-phase62-proof-pack-v3-cdp

# Full Phase 62 Unified Gate (prepended to verify-all)
npm run verify-phase62
```

---

## 3. Clean-Machine Dual-Domain Runbook

### Track A — Software Fleet (Local Disposable Git Worktree)
1. Initializes a clean disposable Git repository and `DesktopProjectStore` with two active Coordinators projected through `buildProcessFlowSnapshot` (`agent-os/process-flow/v1`).
2. Dispatches a code-repair actor on `worker-1` (`WorkerSlotMultiplexer`), writes an initial fix, and suspends into a signed `AES-256-GCM` + `Ed25519` Actor Hibernation Bundle while waiting on an explicit human permission gate.
3. Checks that the first slot and its canary are cleared, revokes worker 1 and removes the source checkout. After a blocked wake, verifies the fixture operator’s Ed25519 `DecisionReceipt` (confirming `VOICE_CANNOT_SIGN` and `SELF_REVIEW_FORBIDDEN` fail closed), migrates the bundle to `worker-2` with exact byte/row SHA-256 verification (confirming swapped-file bundles fail closed with `409 SNAPSHOT_ARTIFACT_MISMATCH`).
4. Runs `SwarmProtocolEngine` **Adversarial Structured Debate (`PRO` vs `CON` + independent judge)** over the diff with distinct Ed25519 voter keys, trims one hunk (confirming `409 SELECTION_RETEST_REQUIRED` until retested on the exact trimmed tree via `runIndependentWorktreeVerifiers`), signs the Draft PR intent (`draft: true`, zero remote PR created), emits full and recipient-redacted `Delivery Record v1.1` envelopes, and verifies both offline across TypeScript, zero-dep Python, Go, Rust, and air-gapped `/verify/`.

### Track B — Non-Code Fleet (Three Printed Shipping Box Offers, Zero Repo/Wallet)
1. Loads three approved text offers for identical printed shipping box quantities displaying quantity, freight, total, deadline, and warranty before ranking.
2. Runs real `SwarmProtocolEngine` **Peer-to-Peer Mesh** and **Adversarial Debate** rounds over approved source texts with zero repository, zero wallet, zero paid service, zero training consent, and zero live ordering.
3. Updates one supplier's freight charge (`Baltic`), proving `ThreeSupplierComparisonSession` preserves unrelated verified facts (`preserved_verified`), invalidates strictly the affected total and dependent rankings (`re_review_required`), blocks export until independent review (`INCOMPLETE_PARTIAL_REVIEW`, `403 SELF_REVIEW_FORBIDDEN`), emits complete and recipient-redacted `Delivery Record v1.1` envelopes, and verifies offline that the redacted copy reports `coverage: incomplete_omissions` even when its authorized signature verifies.

---

## 4. Lossless `v8.0.0` & `v8.6.0 → v9.0.0` Upgrade & §7.2 Periodic Restore Procedure

Stop all writers, schedulers and executors first. Keep a trusted recovery journal, private backups and the current store outside all checkouts on unlinked local paths. Save the backup digest and the latest recovery epoch independently. These offline helpers run only under a trusted operator. Do not expose them as HTTP endpoints.

### Native projects

Use `upgradeDesktopProjectStoreToV9` with the absolute `storePath`, `backupDir` and the verified `sourceVersion`. Both tags use numeric schema 3. The version marker records the application transition and recovery epoch. Use `targetVersion` of `8.6.0` for the intermediate step on the sequential route. Reopen with `DesktopProjectStore` and compare project, assignment and decision IDs against inventory.

For rollback, use `restoreDesktopProjectStoreV9` with `backupPath`, `expectedBackupSha256`, `sourceVersion`, a **new** `targetStorePath`, `priorRecoveryEpoch` and `consumedSinceBackup` (receipt digests including `draft_pr:` prefixes where present). Supply `currentAuthoritySha256` from the current trusted membership and decision inventory. It is the SHA-256 of UTF-8 `JSON.stringify([projects.map(p => [p.lobby_id, p.project_id, p.owner_id, p.members, p.status, p.revision]), requests])` in inventory order. Never compute this from the backup being restored. A change requires independent reconciliation before restoring authority. Retain the returned epoch externally before activation.

### Profiles and external actions

`upgradeDesktopStoreToV9` and `restoreDesktopStoreFromVerifiedBackup` handle portable profiles. Supply the latest epoch, all revoked owner IDs and all consumption rows since the backup. Restore requires a fresh target. Keep the old files until the recovered copy is verified. A paused actor's reference is distinct from the checkpoint bytes. Verify its signed bundle and current policy before permitting a wake.

For every restored job compare current assignment and recovery epoch against the trusted external journal, GitHub and provider ledger. Include jobs committed after the snapshot. Submit only complete, scoped observations with `expectedRecoveryEpoch`. A positive charge without a PR stays blocked. A completed job cannot execute again. A paid retry requires an explicitly confirmed open reservation. A missing response is unknown. Escalate unresolved effects and avoid dispatch while any applicable fence remains. Restoring a database cannot reverse a PR, message or charge.

For Hosted cold-start restore verify the external journal and latest generation, rotation of `session_epoch`, revocations, consumed invitations and outstanding actions on two restarts. Follow the [review notes](sprint-62.0.4.md) for the scope of the rehearsals.

## 5. Offline Proof Pack v3 Verification

Every Proof Pack v3 witness file (`apps/website/proof-pack/v9-*.json`, `v9-proof-pack-witness-key.pub.pem`) is independently SHA-256 pinned in `packages/protocol-core/src/v9-proof-catalog.ts`, and all three interactive replays (`/proof-pack/process-flow-replay.html`, `/proof-pack/fleet-handoff-replay.html`, `/proof-pack/swarm-protocol-replay.html`) enforce `connect-src 'none'` for zero-network cold startup. Obtain real organization signer keys out-of-band; never reuse the sample witness key for real deliveries.
