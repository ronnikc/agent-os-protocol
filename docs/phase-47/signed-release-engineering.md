<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 47 Release Engineering Plan — Trusted Windows & macOS Signed Distribution

**Evidence ID:** `E47-07` · **Traceability:** `T19`  
**Delivery Track:** Implemented in **separate release-engineering PR(s)** decoupled from Sprint `47.0.0` Project feature PRs.  
**Inspected Baseline (`1ce52f48`):**
- [`.github/workflows/release-desktop.yml`](../../.github/workflows/release-desktop.yml)
- [`.github/workflows/publish-sdk.yml`](../../.github/workflows/publish-sdk.yml)
- [`apps/desktop/src-tauri/tauri.conf.json`](../../apps/desktop/src-tauri/tauri.conf.json)
- [`RELEASING.md`](../../RELEASING.md)
- [`docs/phase-5/distribution-and-signing.md`](../phase-5/distribution-and-signing.md)

**Specialist Reviewers:** `release`, `supply-chain-sbom-auditor`, `pqc-pki-and-tls-migration-architect`, `build-integrity`, `security`, `documentation`

---

## 1. Honest Gap Analysis at `1ce52f48`

Inspecting the actual workflows at `1ce52f484c40a9b6d0c39345351b5e29c84e23a9` confirms four concrete distribution-trust gaps that MUST be closed before a signed `v7.0.0` release:

1. **Windows EXE/MSI are currently unsigned:** `release-desktop.yml` passes `TAURI_SIGNING_PRIVATE_KEY` (Tauri Ed25519 auto-updater signature only), which does **NOT** provide Windows Authenticode signing. Neither `apps/desktop/src-tauri/tauri.conf.json` (`bundle.windows.signCommand`) nor `release-desktop.yml` signs owned Windows PE binaries (`agent-os-node.exe` sidecar / desktop executable) or final NSIS `setup.exe` / `.msi` installers.
2. **Release signing preflight omits Windows Authenticode:** `publish-sdk.yml` (`Check required desktop signing inputs before publication`, lines 92–107) checks only Apple, notarization, Tauri updater, and manifest keys when `AGENT_OS_REQUIRE_RELEASE_SIGNING == 'true'` — it never verifies Windows signing configuration or actual post-signing verification results.
3. **Secret presence ≠ verified signature:** `release-desktop.yml` (`Report release signing status`, lines 217–251) only checks boolean secret presence (`secrets.APPLE_CERTIFICATE != ''`) and never runs `signtool verify /pa /all /v /tw`, `Get-AuthenticodeSignature`, `codesign --verify --deep --strict`, `spctl --assess`, or `xcrun stapler validate` on the final packaged bytes.
4. **Release environment & action-pinning hardening needed for trusted signers:** Signing credentials must live strictly inside a protected GitHub Release Environment (tagged SHA only, zero access from PRs or untrusted agents), with full commit-SHA pinned GitHub Actions and post-signing re-derivation of every checksum, updater signature, manifest, and attestation.

---

## 2. Pluggable Release-Only Signing Architecture

**Core Principle:** Build PRs and dry runs require **zero** signing credentials. Release signing activates **only** on protected release runs for an explicitly tagged commit SHA, using a pluggable provider abstraction (`WINDOWS_SIGNING_PROVIDER`: `none` | `publisher-cert-signtool` | `custom-signtool`) so implementation is **not blocked** while evaluating a single eligible Windows publisher certificate across both projects and while Apple Developer Program enrollment is in review.

### 2.1 Windows Authenticode Signing & Verification
- **What Gets Signed (Build Once, Sign Exact Binaries):**
  1. Owned application PE binaries AND the bundled `agent-os-node` sidecar binary **before packaging** (via Tauri v2 `bundle.windows.signCommand` or dedicated pre-package signing hook).
  2. Final packaged NSIS installer (`AgentOS_<ver>_x64-setup.exe`) AND MSI installer (`AgentOS_<ver>_x64.msi`).
  3. All signatures use signer-approved **RFC 3161 SHA-256 timestamping** (`/fd SHA256 /td SHA256 /tr <rfc3161-url>` or provider-managed RFC 3161 timestamping).
- **Mandatory Post-Signing Verification Gate (Fatal When Required):**
  - Run `signtool.exe verify /pa /all /v /tw <file>` on EVERY signed owned PE binary, sidecar, `.exe`, and `.msi`.
  - Verify PowerShell `(Get-AuthenticodeSignature <file>).Status -eq 'Valid'`, expected publisher subject/thumbprint/chain, and valid RFC 3161 timestamp counter-signature.
  - Treat any missing signature, verification warning, timestamp error, or unexpected publisher identity as a **hard failure** whenever `AGENT_OS_REQUIRE_RELEASE_SIGNING=true` (or `AGENT_OS_REQUIRE_WINDOWS_SIGNING=true`).
- **Clean Windows VM Verification (Candidate Gate):**
  - Install and uninstall the final signed `.exe`/`.msi` on a clean Windows runner/VM and verify Authenticode signatures on the **installed** app executable and bundled sidecar binary inside the target install directory.
- **Honest SmartScreen Disclosure:** Public-trust Authenticode signing establishes verifiable publisher identity and tamper integrity, but **does not guarantee immediate Microsoft Defender SmartScreen reputation** on newly issued publisher certificates until download reputation accrues.

### 2.2 macOS Developer ID Signing, Notarization & Stapling
- **Apple Developer Program Enrollment:** Owner has initiated enrollment; enrollment alone does **not** mean signing prerequisites are configured until the Developer ID Application certificate (`.p12`), signing identity, Team ID, and App-Specific Password / App Store Connect API key are provisioned in the protected GitHub Release Environment (never in prompts, logs, or repo files).
- **Inside-Out Signing & Hardened Runtime:**
  - Sign every nested Mach-O binary (`Contents/MacOS/agent-os-node`, native `.node` addons, `.dylib`s, helper executables) with `--options runtime` (Hardened Runtime) and explicit minimal `entitlements.plist`, then sign the outer `.app` bundle, then package and sign the `.dmg` for **both** `aarch64-apple-darwin` and `x86_64-apple-darwin`.
  - Submit for Apple Notarization (`xcrun notarytool submit --wait`), staple the notarization ticket (`xcrun stapler staple`), and validate on the runner with:
    - `codesign --verify --deep --strict --verbose=2 <app>`
    - `xcrun stapler validate <app-and-dmg>`
    - `spctl --assess --type execute --verbose=4 <app>` (and `--type open --context context:primary-signature <dmg>`)
  - Keep **Tauri Ed25519 updater signatures** (`TAURI_SIGNING_PRIVATE_KEY` / `latest.json`) strictly independent from Apple Developer ID and Windows Authenticode signatures.

### 2.3 Security Controls & Exact Post-Signing Artifact Ordering

```mermaid
flowchart LR
    P["1. Preflight (plan job): Validate tag SHA & required signer config BEFORE any registry publish"]
    B["2. Build Once: Compile sidecar, Workbench UI, Tauri bundles (Win/Mac/Linux)"]
    S["3. Protected Release Sign: Sign Windows PE+sidecar+EXE/MSI & macOS Mach-O+.app+.dmg (notarize+staple)"]
    V["4. Cryptographic Verify: SignTool /pa /all /v /tw + Authenticode Valid + codesign/spctl/stapler + clean install check"]
    M["5. Post-Signing Metadata: Re-derive SHA256SUMS.txt, Tauri updater sigs & latest.json, Winget/Scoop/Homebrew, SBOM & SLSA attestations from FINAL signed bytes"]
    R["6. Publish & Verify: Attach to GitHub Release, publish registries, verify downloaded hashes & live website manifest sync"]

    P --> B --> S --> V --> M --> R
```

- **Zero Partial Registry Publication:** Preflight (`plan` job in `publish-sdk.yml`) MUST verify all required signing inputs before `publish-sdks`, `publish-python`, `publish-rust`, or container jobs run — preventing partial npm/PyPI/crates.io publication when desktop signing is misconfigured.
- **Protected Release Environment & Least Privilege:**
  - Signing jobs run inside a dedicated protected GitHub Environment (e.g., `release-signing`) restricted to `v*.*.*` tags on protected branches with required human approval.
  - Minimal `permissions:` per job; pin third-party GitHub Actions to full 40-character commit SHAs; prefer OIDC / HSM / cloud KMS non-exportable signing over raw exportable certificates wherever supported.
  - Untrusted PR workflows, Dependabot, and Project agents NEVER receive access to release signing secrets. Zero private keys in artifacts, logs, diagnostics, or Forge datasets.
- **Digest Matching & Strict Post-Signing Re-Derivation:**
  - Record pre-signing & post-signing SHA-256 digests in the signing audit log.
  - Generate `SHA256SUMS.txt`, Tauri updater `.sig` + `latest.json`, Homebrew Cask, Winget, Scoop, CycloneDX SBOM, SLSA provenance attestations (`actions/attest-build-provenance`), and `apps/website/download/release-manifest.json` **ONLY AFTER final signed & notarized bytes are produced and verified**.
  - `verify-publication` downloads final GitHub Release assets and verifies every SHA-256 checksum matches `SHA256SUMS.txt`.
- **Zero Silent Downgrade / Honest Reporting:**
  - Signing status summaries and `apps/website/download/` badges report **verified post-signing check results**, NEVER merely the presence of secrets, and NEVER label an unsigned or ad-hoc build as signed.
  - If an external certificate authority review is not ready at release time, surface an explicit **Owner release decision** rather than silently downgrading `AGENT_OS_REQUIRE_RELEASE_SIGNING=true`.

---

## 3. Windows Signing Route Analysis (Non-US / Non-EU Maintainer Jurisdiction) (§8.1)

### 3.1 SignPath Foundation Status — Declined (Closed; No Reapplication Pending)
- **Status Update:** SignPath Foundation **declined** the application; **no reapplication is pending**.
- Do **not** depend on SignPath Foundation in Phase 47 release engineering, workflows, or public download disclosures.

### 3.2 Primary Direct-Download Evaluation Track: Single Eligible Publisher Certificate (Both Projects)
- **Evaluation Scope (No Purchase or Provider Selection Yet):** Evaluate a **single eligible public-trust Windows Authenticode publisher certificate** (HSM/token or cloud-KMS-backed per CA/B Forum requirements) that can legally and cleanly sign direct-download Windows installers for **both projects** under the same publisher identity — **without purchasing a certificate or locking in a specific CA/provider at this stage**.
- **Selection Criteria to Verify Before Owner Decision:**
  1. Jurisdiction eligibility for the maintainer's operating legal entity/jurisdiction (no US/EU entity assumption).
  2. Multi-project publisher coverage (single verified publisher entity authorized to sign releases for both projects).
  3. Non-exportable key storage & CI compatibility (cloud HSM / KMS / hardware-backed signing compatible with protected GitHub Actions release environments and RFC 3161 SHA-256 timestamping, with zero raw private keys in repo or PR runs).
  4. Honest SmartScreen reputation expectation: standard OV/publisher Authenticode certificates establish verified publisher identity and tamper integrity but still accrue SmartScreen reputation over downloads.
  5. Transparent annual cost and renewal terms presented to the Owner for a **separate human approval/purchase decision** — zero automatic enrollment, legal acceptance, or spend is performed by Neon.
- **Technical Integration Ready Regardless of Provider:** The pluggable `signCommand` / post-build Authenticode pipeline (`WINDOWS_SIGNING_PROVIDER=publisher-cert-signtool`) supports any standards-compliant `signtool.exe` / cloud-KMS signer once the Owner selects and provisions a certificate in the protected `release-signing` environment, followed by mandatory `signtool verify /pa /all /v /tw` and post-signing re-derivation of `SHA256SUMS.txt`, `latest.json`, SBOM, and SLSA attestations.

### 3.3 Separate Track 1: Apple Developer ID & Notarization (macOS)
- **Preserved Separately:** macOS Developer ID Application signing, hardened runtime, Apple notarization (`xcrun notarytool`), and stapling (`xcrun stapler`) remain an independent track (see §2.2), completely decoupled from Windows signing provider decisions.

### 3.4 Separate Track 2: Microsoft Store Certified MSIX (Windows Store Channel)
- **Preserved Separately:** Microsoft Store (`https://storedeveloper.microsoft.com/`) free individual/company onboarding and Store-signed **MSIX** distribution remain a separate optional distribution track.
- **Explicit Distinction:** Microsoft Store signing does **NOT** sign direct-download GitHub Release or website `.exe`/`.msi` installers; it complements rather than replaces direct-download Authenticode signing.
- **Required Compatibility Validation Before Any Store Submission:** Test MSIX virtualized filesystem/registry packaging compatibility with Tauri v2, bundled `agent-os-node` sidecar subprocess spawning, git worktrees, Windows AppContainer sandbox launches, local loopback daemon binding, and Store-managed updates (disabling conflicting in-app self-updater inside Store builds).

### 3.5 Insufficient / Ineligible Paths
- **Self-signed certificates & Sigstore/SLSA attestations alone** provide cryptographic provenance but do **NOT** deliver publicly trusted Windows Authenticode or clear SmartScreen.
- **Microsoft Azure Artifact Signing** restricts organization identity validation to a limited set of supported countries and does **not** currently support the maintainer's operating jurisdiction (and no EU or US legal entity is assumed).

---

## 4. Verification & Acceptance Criteria (`E47-07`)
1. `verify-release-workflows.ts` extended to validate:
   - `publish-sdk.yml` signing preflight enforces Windows + macOS signing inputs when `AGENT_OS_REQUIRE_RELEASE_SIGNING=true` before any registry publish job runs.
   - `release-desktop.yml` runs post-signing verification (`SignTool` + Authenticode on Windows; `codesign` + `notarytool` + `stapler` + `spctl` on macOS) and derives `SHA256SUMS.txt`, `latest.json`, package-manager manifests, SBOM, and SLSA attestations strictly **after** signing.
   - PR / `dry_run=true` builds pass with zero signing secrets and explicitly mark artifacts unsigned / ad-hoc (never claiming signed status).
   - No workflow exposes signing secrets to PR events or untrusted steps.
2. Clean Windows VM / runner install+uninstall test confirming installed app + sidecar Authenticode signatures (once signer is configured) and clean macOS Gatekeeper + notarization validation on arm64 & x64 (once Apple secrets are configured).
3. No `v7.0.0` signing or tagging until separate Owner release authorization.
