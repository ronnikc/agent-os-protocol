<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 61.0.4 — Independent Astra Audit, Consolidated Remediation & `v8.6.0` Release Gate

**Branch:** `sprint/61.0.4-review-remediation` (authored by independent reviewer Astra after Sprints `61.0.0`–`61.0.3` pass 100% CI)

## Gate Rules
- Root `package.json` remains pinned at `8.5.0` until Astra independent review completes, all findings are resolved with permanent regression tests in one consolidated remediation PR, and the Owner explicitly authorizes `release/v8.6.0`.
- Reconcile parallel signing and physical AMD Ryzen AI Max+ 392 / Radeon 8060S hardware tracks (`V9-24`, `O1`–`O8`) honestly without fabricating unmeasured results.

## Findings and regression coverage

Reviewed #951 through #954 at `58429ee9` on the `8.5.0` baseline. The cumulative remediation branch includes the original commits. The merge commit and deployment run belong in the PR evidence.

| Reproduction | Permanent check |
| --- | --- |
| The final injected exception reported failure with the source already at v5. A second restore of the same backup reused the previous session epoch. | Run ten rollback points with a WAL connection open, refuse busy checkpoints, read the last committed v5 write from backup and restore twice. |
| The v4 path only counted in-flight operations. The v3 and restore paths wrote a status the real outbox writer did not check. | Reopen the actual Lobby store, verify the lobby-scoped recovery record and reject stale writes with `RECONCILIATION_REQUIRED`. Check retired waiters and leases. |
| A direct retry jumped eligible queued work. An idle tenant distorted the share of grants. A mismatched scheduler could release another lease. | Run both SQL backends with two schedulers, 5:2 weights plus an idle tenant, repeated direct retries and conflicting capacity reductions. |
| The previous fixture restored in memory, assigned retest evidence and skipped Go during combined checks. | Dispatch approved encrypted checkpoints over the authenticated worker channel, reject replay, run the selected bytes, execute both scripted protocol runs and verify full and recipient-scoped records across five readers. |
| The dashboard showed active protocols and readiness without a snapshot. | Check empty, populated and replay states. Verify both viewport widths, the model versus fixture split, recent hops and the air-gapped reader. |

The fixture uses a paired loopback worker, a scripted local inference engine, disposable identities and synthetic work. Ubuntu CI runs the isolated Docker verifier. The portable fallback reports its own scope. This suite provides no physical dual-host, paid provider, production signing or AMD O1–O8 measurements. Those remain separate V9-24 tracks. No version change, release tag or publisher action belongs to this sprint.
