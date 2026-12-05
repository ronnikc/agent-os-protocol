<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 6 — Risk & Gaps Register

| ID | Risk / Gap | Impact | Mitigation | Verification |
| :--- | :--- | :--- | :--- | :--- |
| **R6-01** | `node:sqlite` experimental warning or cross-OS WAL lock cleanup on Windows | Flaky CI on `windows-latest` when temp SQLite DBs are removed | Explicitly call `db.close()` in `finally` blocks + retry temp cleanup on Windows | `npm run verify-memory-v3` on Ubuntu + Windows CI |
| **R6-02** | Self-learning auto-mutating active skills with bad/hallucinated rules | Silent degradation of agent quality across tasks | Strictly review-gated: learning ONLY writes `pendingRefinement` drafts + regression eval cases; human promotion required (same invariant as Skill Studio) | `npm run verify-self-learning` asserts active skill unchanged until approved |
| **R6-03** | Live Loop Mode running arbitrary unguarded shell commands | Security boundary regression in Local Sandbox | All live loop command evaluators run through `@agent-os/local-sandbox` (`buildSanitizedChildEnv`, timeout, redacted output) + checkpoint approval for irreversible actions | `npm run verify-loop-live` + `npm run verify-local-sandbox-security` |
| **R6-04** | Regression rollback failing to restore workspace cleanly | Partial broken files left in host workspace | Speculative sandbox snapshots live isolated from host workspace until explicit apply; regression reverts sandbox copy to pre-iteration baseline | `npm run verify-loop-live` tests forced regression rollback byte-for-byte |
| **R6-05** | Blackboard concurrent write races between parallel agents | Lost interface contracts or plan decisions | Optimistic concurrency via `revision` counter (`409 Conflict` on stale write) | `npm run verify-coordination` tests concurrent write conflict rejection |
| **R6-06** | Stale file/scope leases blocking subsequent tasks after agent crash | Swarm deadlock | Mandatory lease TTL expiry + explicit release on task settle/fail/disconnect | `npm run verify-coordination` tests TTL expiry and crash release |
| **R6-07** | Memory prompt injection / secret leakage into SQLite or FTS5 recall | Sensitive tokens exposed across agents | Pass all ingested memories and failure episodes through `redactSensitiveText()` before persistence | `npm run verify-memory-v3` verifies API keys/private keys are redacted before insert |
| **R6-08** | Release artifact glob picking up cached `linuxdeploy*.AppImage` on Linux | Extra helper binaries uploaded to GitHub Release | Exclude `linuxdeploy*` in `.github/workflows/release-desktop.yml` `Collect installer artifacts` step | Checked in `verify-desktop-packaging` & `v1.4.0` release run |
