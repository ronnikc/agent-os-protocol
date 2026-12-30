<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `56.0.4` — Independent Astra Audit, Consolidated Remediation & Separately Authorized `v8.1.0` Release

**Phase:** 56 (`v8.1.0`)  
**Branch:** `sprint/56.0.4-review-remediation` (remediation PR), followed by separately authorized `release/v8.1.0`  
**Traceability:** `E56-05`, `E56-06`, `V9-24`

---

## 1. Purpose

Subject the complete Phase 56 implementation (`56.0.1`–`56.0.3`) to independent adversarial review by Astra, resolve every finding in one consolidated remediation PR with permanent failing-first regressions, reconcile parallel signing and hardware status honestly, and execute the `v8.1.0` release ONLY after separate explicit Owner authorization.

---

## 2. Independent Audit & Consolidated Remediation Checklist

1. **Freeze Version Until Authorized:** Keep `package.json` and all workspace/SDK manifests strictly at `8.0.0` during Sprints `56.0.1`–`56.0.3` and during Astra's audit/remediation pass.
2. **Pre-Audit Verification Pack for Astra:** Deliver exact commit SHA, PR links, `npm run verify-phase56` + full `npm run verify-all` logs, Chrome CDP `1440×900` & `390×844` DOM/CSP/overflow reports for Desktop and Hosted, and honestly populated `docs/phase-56/evidence-register.csv`.
3. **Adversarial Remediation Scope:** For every finding Astra identifies (ACL edge cases, stale-stream race conditions, SVG/keyboard/CSP regressions, `Mark seen` vs. approval boundary flaws, quota freshness drift), add permanent failing-first regressions to `verify-phase56-*.ts`, fix root causes in one consolidated remediation PR, and return the revised head with green CI for Astra re-verification.
4. **Parallel Signing & Hardware Track Recheck (`V9-24`):**
   - Record current factual status of Windows Authenticode publisher certificate (SignPath Foundation declined; no reapplication pending), Apple Developer Program notarization, Tauri updater signing, MSIX, and physical AMD Ryzen AI Max+ 392 / Radeon 8060S (`O1`–`O8`) checks in `docs/phase-56/evidence-register.csv` without fabricating active signing or live hardware passes.
   - Keep Draft PRs `#647` and `#781` completely untouched.

---

## 3. Separately Authorized `v8.1.0` Release Procedure (Hold Until Owner Approves)

Only after Astra clears the consolidated remediation PR and the Owner explicitly authorizes cutting `v8.1.0`:
1. Follow `RELEASING.md`: sync `8.1.0` across workspace packages, SDKs (`npm`, Python, Go, Rust), `CHANGELOG.md`, `apps/website/news/v8.1.0.html`, and public release metadata in one release-prep PR.
2. Merge release-prep PR on full `13/13` green CI, then tag the exact merged commit `v8.1.0`.
3. Monitor `.github/workflows/publish-sdk.yml` through `verify-publication` (exact 6-installer `SHA256SUMS.txt` sync to `/download/release-manifest.json`, npm, PyPI, crates.io, GHCR, and release assets).
4. Verify live production deployments across all three origins (`https://agent-os-protocol.com/`, `https://lobby.agent-os-protocol.com/`, `https://wallet.agent-os-protocol.com/`) match the exact release SHA and pass live Chromium/CSP checks.
5. Update `docs/phase-56/evidence-register.csv` with exact publication run IDs and live probe evidence before opening Phase 57 (`v8.2.0`).
