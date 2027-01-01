<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `58.0.4` — Independent Astra Audit, Consolidated Remediation & Separately Authorized `v8.3.0` Release

**Phase:** 58 (`v8.3.0`)  
**Branch:** `sprint/58.0.4-review-remediation` followed by separately authorized `release/v8.3.0`  
**Traceability:** `E58-05`, `E58-06`, `V9-24`

## 1. Independent Audit & Remediation Gate
- Freeze root `package.json` at `8.2.0` throughout Sprints `58.0.0`–`58.0.3` and Astra's independent audit.
- Hand the green stacked PRs (`58.0.0`–`58.0.3`), exact SHAs, `verify-phase58` + full `verify-all` logs, Chrome CDP `1440×900` & `390×844` evidence, and honest `evidence-register.csv` to Astra.
- Resolve all audit findings in one consolidated remediation PR with permanent failing-first regressions before requesting separate Owner release authorization.

## 2. Separately Authorized `v8.3.0` Release Procedure
- Follow `RELEASING.md` and `agent-os-minor-release-cycle`:
  1. Separate `release/v8.3.0` PR bumping versions (`8.2.0 → 8.3.0`), `CHANGELOG.md`, `README.md`, `agent-os/STATE.md`, `docs/release-history.md`, website product/tour/Proof Pack/Trust/News pages, and a fresh privacy-safe Chromium screenshot for Phase 58.
  2. Confirm 100% green CI across all jobs on the release PR head, merge to `main`, verify exact merged Git tree, tag `v8.3.0`, and monitor `publish-sdk.yml` through `verify-publication` (all 20 assets).
  3. Open follow-up `chore(release): sync v8.3.0 published download manifest and SHA256SUMS` PR archiving published `SHA256SUMS.txt`, pinning the 6 verified digests, verifying `verify-phase41-downloads-and-news`, merging, and confirming live deployment.
  4. Keep `V9-24` signing and physical hardware status honest throughout.
