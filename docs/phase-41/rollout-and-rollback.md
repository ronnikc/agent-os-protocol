<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Rollout & Reversible Rollback Plan (`v6.4.0`)

[Phase overview](README.md) · [Execution Sequence](execution.md) · [Retirement Ledger](retirement-ledger.md)

## 1. Pre-Rollout Verification Gates

1. Refresh `website-coverage-ledger.csv` against the exact candidate commit and live production state immediately before cutover (`W64-20`).
2. Confirm exact-head CI passes all jobs green (`verify (ubuntu-latest)`, `verify (windows-latest)`, `macos-port-check`, all 4 security audits, plus Phase 41 catalog/SEO/content-parity/zero-legacy suites).
3. Verify artifact integrity (static website deploy bundle, Lobby container image digest, checksummed release metadata) and zero lab/prototype controls shipped.
4. Obtain explicit owner authorization before versioning, deploying, tagging, or announcing `v6.4.0`.

## 2. Reversible Rollout Without Reactivating Legacy UI

- **Known-good modern rollback target:** Maintain the prior verified modern `v6.3.x` static website build and `v6.3.x` Lobby container image digest as the immediate rollback target.
- **Strict rollback prohibitions:**
  - **Never** reactivate the retired classic Panel UI or `/?legacy=1` switch during rollback.
  - **Never** silently revert or truncate user profiles, orders, or workspace data.
- **Cache invalidation & canonical checks:** On deploy or rollback, purge edge/CDN caches for HTML, `sitemap.xml`, `llms.txt`, `rss.xml`, and `/panel/` assets, then execute the read-only post-deployment clean-browser check across `/`, `/quickstart/`, `/catalog/`, `/download/`, `lobby.agent-os-protocol.com/`, `/panel`, and `/panel/`.
