<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `57.0.4` — Independent Astra Audit, Consolidated Remediation & Separately Authorized `v8.2.0` Release

**Phase:** 57 (`v8.2.0`)  
**Branch:** `sprint/57.0.4-review-remediation` followed by separately authorized `release/v8.2.0`  
**Traceability:** `E57-05`, `E57-06`, `V9-24`

## 1. Independent Audit & Remediation Gate
- Freeze root `package.json` at `8.1.0` throughout Sprints `57.0.0`–`57.0.3` and during Astra's independent audit.
- Hand the green stacked PRs (`57.0.0`–`57.0.3`), exact SHAs, `verify-phase57` + full `verify-all` logs, Chrome CDP `1440×900` & `390×844` evidence, and honest `evidence-register.csv` to Astra.
- Resolve all audit findings in one consolidated remediation PR with permanent failing-first regressions before requesting separate Owner release authorization.

## 2. Separately Authorized `v8.2.0` Release Procedure
- Follow `RELEASING.md` and `agent-os-minor-release-cycle`:
  1. Separate `release/v8.2.0` PR bumping versions, `CHANGELOG.md`, `README.md`, `agent-os/STATE.md`, `docs/release-history.md`, website product/tour/news pages, and a fresh privacy-safe Chromium screenshot for Phase 57 features.
  2. Confirm 100% green CI across all jobs on the release PR head, merge to `main`, verify exact merged Git tree, tag `v8.2.0`, and monitor `publish-sdk.yml` through `verify-publication` (all 20 assets).
  3. Open follow-up `chore(release): sync v8.2.0 published download manifest and SHA256SUMS` PR archiving published `SHA256SUMS.txt`, pinning the 6 verified digests, verifying `verify-phase41-downloads-and-news`, merging, and confirming live 3-origin `/health` & `/download/release-manifest.json`.
  4. Keep `V9-24` signing and physical hardware status honest throughout.
