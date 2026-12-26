<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 5 Distribution, Code Signing & Zero-Cost Installer Strategy

This document lays out the exact, reality-checked packaging and signing plan for **Windows, macOS, and Linux** — explicitly designed to launch at **\$0 cost and zero mandatory corporate paperwork**, while being candid about OS gatekeeper behavior and leaving clean CI hooks if paid signing is ever enabled later.

---

## 1. Honest Reality Check: Avoiding Paid Programs & Paperwork

| OS | Can you ship installers for **\$0**? | What happens when a non-developer double-clicks a browser download? | Best **\$0 / zero-paperwork** path for smooth installs | Optional paid upgrade (only if/when needed) |
| --- | --- | --- | --- | --- |
| **Linux** | **Yes (100% frictionless)** | Opens cleanly with zero OS warnings | GitHub Releases (`.AppImage`, `.deb`, `.rpm`) + Flatpak / Flathub | None needed (always \$0) |
| **Windows** | **Yes** | Unsigned browser-downloaded `.exe`/`.msi` triggers **Microsoft Defender SmartScreen** ("Windows protected your PC — More info → Run anyway"). Even a newly provisioned public-trust certificate may accrue SmartScreen reputation over initial downloads. | 1. **Winget (`winget install RonniKC.AgentOSProtocol`)** & **Scoop** — free manifests.<br>2. **Microsoft Store Certified MSIX (Separate Track)** — optional Store channel (requires MSIX sidecar/worktree/sandbox validation; does not sign direct-download `.exe`/`.msi`). | **Single eligible public-trust Windows Authenticode publisher certificate** (HSM/KMS-backed, covering both projects; currently under evaluation without selecting or purchasing a CA yet). *Note: SignPath Foundation declined (closed; no reapplication pending); Microsoft Azure Artifact Signing is ineligible for non-US/EU maintainer jurisdictions.* |
| **macOS** | **Yes (with a real Gatekeeper caveat)** | On **macOS 15 Sequoia+**, Apple removed right-click → Open for unnotarized browser downloads. Browser-downloaded `.dmg` shows *"Apple could not verify [App] is free of malware"* and requires **System Settings → Privacy & Security → Open Anyway** (and ad-hoc signing is required on Apple Silicon so macOS doesn't say *"App is damaged"*). | 1. **Ad-hoc sign (`codesign --force --deep --sign -`)** in GitHub Actions (free) + visual 2-step System Settings guide on Download page.<br>2. **Personal Homebrew Tap** (`brew tap ronnikc/agent-os && brew install --cask agent-os --no-quarantine`, \$0, avoids browser quarantine completely).<br>3. **Hosted Lobby web app** (`lobby.agent-os-protocol.com`) requires zero install on macOS. | **Apple Developer Program (\$99/yr)** + automated GitHub Actions Notarization — the *only* way macOS allows zero-prompt double-click on a browser-downloaded `.dmg`. |

### Key Takeaway
- **Day 1 launch cost: \$0.** GitHub Actions builds signed/ad-hoc-signed artifacts for Windows, macOS (`arm64` + `x64`), and Linux automatically on every release tag (`vX.Y.Z`) on our public Apache-2.0 repository.
- **No lock-in (Phase 47 `E47-07` Pluggable Signing):** Our CI release workflow supports **optional release-only secrets** (`WINDOWS_SIGNING_PROVIDER=publisher-cert-signtool|custom-signtool` via `scripts/release/sign-windows-authenticode.ps1` and `APPLE_CERTIFICATE` / `APPLE_ID` / `APPLE_TEAM_ID` or App Store Connect API keys verified via `scripts/release/verify-macos-signing.sh`). On PRs and `dry_run=true` builds, signing secrets are intentionally omitted (`inputs.dry_run == false` gate) and builds honestly report unsigned / ad-hoc status + `SHA256SUMS.txt`. Once certificates are provisioned in GitHub release secrets (optionally scoped to a protected release environment when configured by the maintainer) and `AGENT_OS_REQUIRE_RELEASE_SIGNING=true` (or `AGENT_OS_REQUIRE_WINDOWS_SIGNING=true`) is enabled, preflight checks run before any registry publish, owned binaries (`agent-os-desktop.exe`, `agent-os-node-*.exe`, embedded Mach-Os) and final installers (`.msi`, `-setup.exe`, `.app`, `.dmg`) are signed and cryptographically verified (`signtool verify /pa /all /v /tw`, `Get-AuthenticodeSignature`, `codesign --verify --deep --strict`, Hardened Runtime, `xcrun stapler validate`, `spctl --assess`), and `SHA256SUMS.txt`, `latest.json`, SBOM, and SLSA attestations are derived strictly **after** signing. See [`docs/phase-47/signed-release-engineering.md`](../phase-47/signed-release-engineering.md).

---

## 2. Release Artifacts Matrix (GitHub Actions)

Triggered on `v*.*.*` tag push (or manual `workflow_dispatch` dry-run):

| Platform | Architecture | Artifact(s) | Channel(s) |
| --- | --- | --- | --- |
| **Windows** | `x64` (+ `arm64` follow-up) | `AgentOS_<ver>_x64.msi`, `AgentOS_<ver>_x64-setup.exe` | GitHub Releases, Winget manifest, Scoop bucket |
| **macOS** | `aarch64` (Apple Silicon) & `x64` (Intel) | `AgentOS_<ver>_aarch64.dmg`, `AgentOS_<ver>_x64.dmg` (ad-hoc signed; notarized when `APPLE_*` secrets present) | GitHub Releases, Homebrew Tap (`ronnikc/homebrew-agent-os`) |
| **Linux** | `x64` (+ `arm64`) | `AgentOS_<ver>_amd64.AppImage`, `AgentOS_<ver>_amd64.deb` | GitHub Releases, AppImageHub / Flathub follow-up |
| **Verification** | All | `SHA256SUMS.txt` + GitHub Artifact Attestation (SLSA provenance, free on public repos) | GitHub Releases |

---

## 3. Auto-Updater Strategy (Zero-Cost)

- Use **Tauri v2 Updater** pointed at GitHub Releases `latest.json` signed with a **free Ed25519 Tauri updater keypair** (generated locally, public key embedded in `tauri.conf.json`, private key stored in GitHub Actions secrets — completely independent of Apple/Microsoft paid certificates!).
- **macOS unsigned caveat:** Tauri's in-place auto-updater works seamlessly on Linux and Windows; on macOS without Apple Developer signing, the app checks `latest.json` and surfaces a clean **"Update Available — Download / Copy Homebrew upgrade command"** banner rather than failing silently on a code-signature verification mismatch. Once Apple signing is ever added, in-place macOS auto-update activates automatically.

---

## 4. Non-Developer Download UX (`apps/website/`)

To eliminate confusion for non-technical users on unsigned builds:
1. Auto-detect the visitor's OS (`Windows` / `macOS Apple Silicon` / `macOS Intel` / `Linux`) and highlight the primary download button.
2. Below the macOS `.dmg` button, show a concise, friendly 2-step expandable note (**"First launch on macOS: open System Settings → Privacy & Security → Open Anyway"**) plus the 1-line Homebrew alternative.
3. Below the Windows button (until public-trust Authenticode signing is provisioned), show a 1-line SmartScreen & `SHA256SUMS.txt` verification note plus the `winget install` alternative. (SignPath Foundation declined; evaluating a single eligible publisher certificate across both projects without selecting or purchasing a CA yet.)
4. Always offer **"Or launch instantly in browser (Hosted Swarm Lobby)"** right alongside the desktop download so anyone on a locked-down corporate laptop can start in 10 seconds with zero installation.
