<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 5.4.0 — Zero-Cost Multi-OS Packaging, Releases & Auto-Updater (`AO-5E`)

**Goal:** Automate building and publishing installable Windows, macOS, and Linux binaries via GitHub Actions on public runners at **\$0 cost**, with package-manager channels (Winget, Scoop, Homebrew Cask tap), signed in-app update metadata, and optional drop-in signing secrets for future paid or free-OSS certificates.

**Depends on:** Sprints `5.2.0`, `5.3.0`

---

## Scope

1. **GitHub Actions Multi-OS Desktop Release Workflow (`.github/workflows/release-desktop.yml`):**
   - Runs on `v*.*.*` release tags and manual `workflow_dispatch` (path-filtered build check on PRs touching `apps/desktop/**` so normal PR CI stays fast).
   - Matrix:
     - `windows-latest` → `AgentOS_<ver>_x64.msi` + `AgentOS_<ver>_x64-setup.exe`
     - `macos-latest` (`aarch64-apple-darwin` + `x86_64-apple-darwin`) → ad-hoc signed `AgentOS_<ver>_aarch64.dmg` + `AgentOS_<ver>_x64.dmg`
     - `ubuntu-latest` → `AgentOS_<ver>_amd64.AppImage` + `AgentOS_<ver>_amd64.deb`
   - Generates `SHA256SUMS.txt` and attaches GitHub SLSA Artifact Attestation (free for public repositories).
2. **Optional Drop-In Signing Hooks (Zero Code Changes When Enabled):**
   - **Windows:** If `SIGNPATH_API_TOKEN` (free for Apache-2.0 OSS via SignPath Foundation) or `WINDOWS_CERT_PFX` is configured in repo secrets, signs `.msi`/`.exe`; otherwise builds cleanly without blocking.
   - **macOS:** Always performs free ad-hoc signing (`codesign --force --deep --sign -`) so Apple Silicon never throws *"App is damaged"*. If optional `APPLE_CERTIFICATE` + `APPLE_ID` + `APPLE_TEAM_ID` + `APPLE_APP_PASSWORD` secrets are present, automatically signs with Developer ID and runs `xcrun notarytool` + `stapler`.
3. **Zero-Cost Package Manager Channels:**
   - **Homebrew Personal Tap (`ronnikc/homebrew-agent-os`):** Automated cask formula update on release so macOS users can run `brew tap ronnikc/agent-os && brew install --cask agent-os --no-quarantine` (\$0, avoids browser Gatekeeper quarantine).
   - **Windows Winget & Scoop:** Generate ready-to-submit `winget` manifest + Scoop bucket JSON on every release (free, skips browser Mark-of-the-Web SmartScreen).
4. **Free Ed25519 Signed In-App Update Feed:**
   - Generate `latest.json` signed with a self-hosted Ed25519 Tauri updater keypair (no paid CA needed).
   - In-place auto-update on Linux & Windows; on unsigned macOS builds, display a crisp **"Update Available"** banner with direct download + 1-click copy of the `brew upgrade` command (automatically upgrades to in-place macOS update if Apple Developer signing is ever enabled).

## Verification Gate

- Dry-run `workflow_dispatch` builds all 4 target installers (`win-x64`, `mac-arm64`, `mac-x64`, `linux-x64`) cleanly with zero paid secrets set.
- Verify `SHA256SUMS.txt` and Ed25519 `latest.json` signature verify cleanly against the embedded public key.
- Verify bundled sidecar binary starts and passes `/api/health` inside each packaged artifact.
