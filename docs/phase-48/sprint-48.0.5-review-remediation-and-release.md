<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `48.0.5` — Independent Review, Remediation PR, Parallel Signing Verification & Separately Authorized `v7.1.0` Release

**Phase:** 48 (`v7.1.0`)  
**Prerequisites:** Sprints `48.0.0`–`48.0.4` merged to `main` with `package.json` still frozen at `7.0.0` (or `7.0.x` if an urgent hotfix shipped) and all composite `verify-phase48` + `verify-all` suites green.

---

## 1. Independent Audit & Consolidated Remediation

1. **Candidate Handover to Astra:**
   - Deliver exact candidate commit SHA, all `verify-phase48` + `verify-all` CI runs (Ubuntu, Windows, macOS, Chromium, security audits), Anchor Test A (`#827` forward/out-of-order/reversed) and Anchor Test B (real disposable-repo edit → AOS test → hunk retest → single draft PR → restart recovery) artifacts, `docs/phase-48/baseline-5-jobs.md`, and honestly populated `docs/phase-48/evidence-register.csv`.
   - Include at least one real bounded **"AOS uses AOS"** dogfooded improvement completed through the Phase 48 pipeline (clearly separated from synthetic CI fixtures).
2. **Consolidated Remediation PR:**
   - Resolve every release-blocking finding from Astra's independent audit in one focused remediation PR (or explicitly narrow any claim whose backing evidence cannot yet be established).
   - Add permanent failing-first regression coverage for every confirmed defect; re-run full CI + Chromium verification.

---

## 2. Parallel Release Engineering & Signing Channel Recheck

Verify each distribution and signing channel **independently**—never claiming signed status for a channel that has not passed real verification:

| Channel / Gate | Required Verification Before Claiming Active | Fallback If Still Pending External Approval |
|---|---|---|
| **Windows Authenticode (EXE/MSI)** | `scripts/release/sign-windows-authenticode.ps1 -VerifyOnlyTargets` + real Windows `Get-AuthenticodeSignature` valid trusted chain. | Keep honest disclosure in `CHANGELOG.md`, `/download/`, and `/proof-pack/`; never flip Windows required-signing flag prematurely. |
| **macOS Developer ID + Notarization + Stapling** | `scripts/release/verify-macos-signing.sh` + `spctl --assess` + `xcrun stapler validate` on both `arm64` and `x64` `.dmg`. | Disclose ad-hoc signing honestly until Apple Developer Program credentials & notarization pass live. |
| **Tauri Auto-Updater Keys & Rotation** | Detached signature check (`sign-updater-artifacts.mjs`) + documented key-rotation recovery drill. | Keep `autoUpdaterEnabled: false` in `release-manifest.json` until verified end-to-end. |
| **Homebrew / WinGet / Scoop / Store MSIX** | Actual install, upgrade over existing profile, and clean removal tested per channel. | Track each channel separately as `Pending` / `Verified` in `evidence-register.csv`. |
| **Production Deploy Host-Key Pinning** | Verify SSH host-key pinning in `.github/workflows/deploy.yml` with infrastructure owner. | Log exact status in `evidence-register.csv`. |

---

## 3. Separately Authorized `v7.1.0` Release Cut

**Hold version bump (`7.1.0`), `CHANGELOG.md` release entry, git tag `v7.1.0`, `publish-sdk.yml` publication, and `/download/` manifest sync until explicit separate Owner authorization is given after Astra clears the remediated candidate.**

Once authorized:
1. Sync versions, `CHANGELOG.md`, release news (using the concise editorial format from `#831`/`#832`), and release metadata in one PR; merge on green CI and tag `v7.1.0`.
2. Monitor `publish-sdk.yml` through `verify-publication` (6 desktop assets + `SHA256SUMS.txt` + signing reports + SDKs + images).
3. Sync `/download/release-manifest.json` to verified published `v7.1.0` `SHA256SUMS.txt`.
4. Verify all three live production origins (`https://agent-os-protocol.com/`, `https://lobby.agent-os-protocol.com/`, `https://wallet.agent-os-protocol.com/`) report the exact deployed SHA with zero console/CSP errors.
5. Record final release evidence in `docs/phase-48/evidence-register.csv` before starting Phase 49 (`v7.2.0`).
