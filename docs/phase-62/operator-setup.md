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
1. Initializes a clean disposable Git repository and `DesktopProjectStore` with two active Coordinators projected through `buildProcessFlowGraph` (`agent-os/process-flow/v1`).
2. Dispatches a code-repair actor on `worker-1` (`WorkerSlotMultiplexer`), writes an initial fix, and suspends into a signed `AES-256-GCM` + `Ed25519` Actor Hibernation Bundle while waiting on an explicit human permission gate.
3. Resolves the permission gate inline with a single-use Ed25519 `DecisionReceipt` (confirming `VOICE_CANNOT_SIGN` and `SELF_REVIEW_FORBIDDEN` fail closed), migrates the bundle to `worker-2` with exact byte/row SHA-256 verification (confirming swapped-file bundles fail closed with `409 SNAPSHOT_ARTIFACT_MISMATCH`).
4. Runs `SwarmProtocolEngine` **Adversarial Structured Debate (`PRO` vs `CON` + independent judge)** over the diff with distinct Ed25519 voter keys, trims one hunk (confirming `409 SELECTION_RETEST_REQUIRED` until retested on the exact trimmed tree via `runIndependentWorktreeVerifiers`), signs the Draft PR intent (`draft: true`, zero remote PR created), emits full and recipient-redacted `Delivery Record v1.1` envelopes, and verifies both offline across TypeScript, zero-dep Python, Go, Rust, and air-gapped `/verify/`.

### Track B — Non-Code Fleet (Three Printed Shipping Box Offers, Zero Repo/Wallet)
1. Loads three approved text offers for identical printed shipping box quantities displaying quantity, freight, total, deadline, and warranty before ranking.
2. Runs real `SwarmProtocolEngine` **Peer-to-Peer Mesh** and **Adversarial Debate** rounds over approved source texts with zero repository, zero wallet, zero paid service, zero training consent, and zero live ordering.
3. Updates one supplier's freight charge (`Baltic`), proving `ThreeSupplierComparisonSession` preserves unrelated verified facts (`preserved_verified`), invalidates strictly the affected total and dependent rankings (`re_review_required`), blocks export until independent review (`409 STALE_SOURCE_REVIEW_REQUIRED`, `403 SELF_REVIEW_FORBIDDEN`), emits complete and recipient-redacted `Delivery Record v1.1` envelopes, and verifies offline that the redacted copy reports `coverage: incomplete_omissions` even when its authorized signature verifies.

---

## 4. Lossless `v8.0.0` & `v8.6.0 → v9.0.0` Upgrade & §7.2 Periodic Restore Procedure

1. Stop active writers/schedulers and pass an absolute store path strictly outside any repository checkout (symlinks and hardlinks are rejected fail-closed).
2. Both direct (`v8.0.0 → v9.0.0`, `v8.6.0 → v9.0.0`) and sequential (`v8.0.0 → v8.6.0 → v9.0.0`) upgrades create a SHA-256 verified pre-migration backup, stage into a fresh path, validate schema/rows/references/digests/paused actors, and commit atomically while preserving `legacy_worker_reported` and `Delivery Record v1.0` records verbatim.
3. After any backup or periodic private bucket restore, verify the external recovery journal (refusing stale signed snapshots and missing journals), confirm `session_epoch` advancement invalidating pre-restore tokens/cursors/invites/leases, confirm revoked operators remain revoked, and reconcile every `reconciliation_required` external operation against authoritative external state before resuming (`dbRestoreDoesNotReverseExternalActions: true`, `409 RECONCILIATION_REQUIRED`).

---

## 5. Offline Proof Pack v3 Verification

Every Proof Pack v3 witness file (`apps/website/proof-pack/v9-*.json`, `v9-proof-pack-witness-key.pub.pem`) is independently SHA-256 pinned in `packages/protocol-core/src/v9-proof-catalog.ts`, and all three interactive replays (`/proof-pack/process-flow-replay.html`, `/proof-pack/fleet-handoff-replay.html`, `/proof-pack/swarm-protocol-replay.html`) enforce `connect-src 'none'` for zero-network cold startup. Obtain real organization signer keys out-of-band; never reuse the sample witness key for real deliveries.
