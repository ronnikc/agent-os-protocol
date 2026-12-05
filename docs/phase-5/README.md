<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 5 — Cross-Platform Desktop App, Local Agent Sandboxes & Zero-Friction Onboarding

**Status** — **Delivered & Verified across Sprints `5.0.0`–`5.5.0`** (`#346`–`#351`, green dual-OS Node + Rust Tauri v2 CI). Clean-VM installer rehearsal checklist is tracked in [release-evidence.md](release-evidence.md) for the upcoming `v1.3.0` desktop release tag.

### Delivery progress snapshot

| Sprint / Work Package | Status | Evidence |
| --- | --- | --- |
| **5.0.0 — Runtime decoupling & compiled Node 22 sidecar (`AO-5A`)** | **Merged** (`#346`) | `runtime-paths.ts`, `build-desktop-sidecar.mjs`, localhost token + Origin guard, `npm run verify-desktop-runtime` (8/8 pass) |
| **5.1.0 — Tiered Local Sandbox Engine (`AO-5B`)** | **Merged** (`#347`) | `@agent-os/local-sandbox` (snapshot diff/apply/undo, Seatbelt/bwrap/Job Object, egress proxy, Tier 2 containers, `npm run verify-local-sandbox` 9/9 pass) |
| **5.2.0 — Tauri v2 Desktop Shell, OS Keychain & Browser Handoff (`AO-5C`)** | **Merged** (`#348`) | `apps/desktop/` Tauri v2 Rust crate (`cargo test` green on Ubuntu & Windows), `DesktopSecretVault`, `WalletHandoffManager` (`npm run verify-desktop-shell` 3/3 pass) |
| **5.3.0 — Non-Developer Onboarding Wizard & Workspace Mode UX (`AO-5D`)** | **Merged** (`#349`) | `agent-os-panel/tabs/desktop-ux.js` (3-step wizard, Workspace Mode toggle, Sandbox Diff/Undo drawer, MCP preview; `npm run verify-ui` 17/17 pass) |
| **5.4.0 — Zero-Cost Multi-OS Packaging, Releases & Updater (`AO-5E`)** | **Merged** (`#350`) | `.github/workflows/release-desktop.yml`, `generate-desktop-release-manifests.mjs` (Homebrew/Winget/Scoop/Ed25519 `latest.json`, SLSA), `npm run verify-desktop-packaging` (4/4 pass) |
| **5.5.0 — Sandbox Red-Team, Evidence Ledger & Website Download Hub (`AO-5F`)** | **Delivered** | `npm run verify-local-sandbox-security` (6/6 red-team checks pass), OS-aware `#desktop-download` hub on `apps/website/`, [release-evidence.md](release-evidence.md) |

[Desktop & Local Sandbox Spec](desktop-and-sandbox-spec.md) · [Distribution, Signing & Zero-Cost Installers](distribution-and-signing.md) · [Release Evidence](release-evidence.md) · [Risk and Gaps Register](risk-and-gaps-register.md) · [Phase 4 status](../phase-4/README.md)

---

## Release objective

Agent OS Protocol already delivers a local-first browser control plane, 68 specialists (nearly half serving non-developers across privacy/CMP, product, UX, content, SEO, proposals/RFPs, marketing, and WordPress), 79 bundled skills, Concordium/EUDI identity, x402 commerce, and AesirX CMP MCP tooling. Today, however, running Local Mode still requires Git, Node `>=22.19`, `npm install`, `.env` editing, and a terminal.

**Phase 5 turns Agent OS Protocol into the best long-term cross-platform desktop application for Windows, macOS, and Linux — with built-in local agent sandboxing and zero developer prerequisites:**

1. **Best long-term desktop architecture (Tauri v2 + Compiled Node 22 Sidecar).** Ship a lightweight native desktop app (~5x lower idle RAM than Electron, Rust capability-enforced IPC boundary, native OS tray, OS notifications, native OS Keychain, native folder picker, and `agent-os://` deep links) driving the exact same compiled TypeScript Panel + Relay + Lobby engine used by the CLI.
2. **Clean 3-directory runtime separation.** Decouple read-only bundled app assets (`APP_RESOURCES_DIR`), persistent per-user state (`USER_DATA_DIR`), and user-selected project/document folders (`ACTIVE_WORKSPACE_DIR`) so Agent OS installs cleanly into read-only OS app directories and switches across unlimited Git or non-Git workspaces.
3. **Built-in Tiered Local Sandbox Engine (`@agent-os/local-sandbox`).** Give agents a safe local workspace to execute in out of the box — combining copy-on-write / snapshot isolation (supporting both Git repos and non-Git document folders with visual diff → Apply / Discard), OS-native process & filesystem confinement (`sandbox-exec` on macOS, `bubblewrap` on Linux, Restricted Job Objects + scrubbed environment on Windows), a credential-free egress proxy, optional Tier 2 auto-detected rootless container isolation (Docker / Podman / OrbStack / Lima), and seamless Tier 3 cloud sandbox burst (Vercel Sandbox, Daytona, E2B, Modal, Agent37, Upstash).
4. **Zero-terminal non-developer onboarding & Workspace Mode.** Replace `.env` setup with a 3-step GUI onboarding wizard backed by the native OS Keychain, a simplified **Workspace Mode** (with one-click toggle to **Developer Mode**), drag-and-drop Knowledge Engine / `/train` ingestion, and automatic MCP server registration (`aesirx-cmp-mcp`, `lobby-mcp-server`).
5. **Seamless System Browser handoff for Concordium Wallet & WebAuthn Passkeys.** Preserve full Phase 2–4 compatibility: because browser wallet extensions (Concordium Browser Wallet) and browser-origin WebAuthn passkeys live in the user's system browser rather than an embedded WebView, wallet signing and CIS-8004/EUDI flows hand off cleanly to the default browser and return via authenticated `agent-os://` / localhost callback.
6. **Zero-cost, zero-paperwork distribution Day 1 — with drop-in signing hooks.** Ship free multi-OS installers via GitHub Releases (`.msi`/`.exe`, ad-hoc signed `.dmg`, `.AppImage`/`.deb`), Winget, Scoop, and a personal Homebrew Cask tap (`--no-quarantine`), plus zero-code-change CI hooks for free open-source Windows signing (SignPath Foundation) and optional future Apple Developer ID notarization.

---

## Architecture overview

```mermaid
flowchart TB
    subgraph Shell["Native Desktop Shell (Tauri v2 · Win / Mac / Linux)"]
        UI["Agent OS Panel SPA\n(Workspace Mode + Developer Mode)"]
        Tray["Native System Tray\n& Start-at-Login"]
        Vault["OS Keychain Adapter\n(Win CredMgr / macOS Keychain / libsecret)"]
        Deep["agent-os:// Deep Link\n& System Browser Handoff"]
    end

    subgraph Runtime["Compiled Node 22 Sidecar (No external Node / tsx)"]
        Auth["127.0.0.1 Per-Launch Token\n+ Strict Origin Guard + Dynamic Port"]
        Server["Panel HTTP/WS Server\n+ Local Lobby + SQLite WAL"]
        Proxy["Credential-Free Egress Proxy\n(Injects BYOK / MCP keys outside sandbox)"]
        Paths["3-Path Isolation\nAPP_RESOURCES (ro) · USER_DATA (rw) · ACTIVE_WORKSPACE"]
    end

    subgraph Sandbox["Tiered Local Sandbox Engine (@agent-os/local-sandbox)"]
        T1["Tier 1 Default (Zero Deps)\nGit Worktree or Non-Git Snapshot Copy\n+ macOS Seatbelt / Linux bwrap / Win Job Object"]
        T2["Tier 2 Strict (Auto-Detected)\nRootless Docker / Podman / OrbStack Container\n(--read-only, --cap-drop=ALL, --network=none)"]
        T3["Tier 3 Cloud Burst (Existing)\nVercel Sandbox · Daytona · E2B · Modal · Agent37 · Upstash"]
    end

    UI <-->|Authenticated loopback| Auth --> Server
    Tray --> Server
    Vault --> Proxy
    Deep <-->|Concordium Browser Wallet / EUDI / Passkeys| Browser["User's Default Browser"]
    Server --> Paths
    Server --> T1
    Server -.->|Strict mode opt-in| T2
    Server -.->|Cloud burst| T3
    T1 -->|Model & MCP calls only| Proxy
    T2 -->|Allowlisted proxy only| Proxy
```

---

## User validation targets

| Persona | Job to complete | Acceptance evidence |
| --- | --- | --- |
| **Non-developer (Founder / DPO / Marketer / Agency lead)** | Download, install, connect an API key, pick a folder of docs or a website, and run a Privacy & CMP or Proposal team without opening a terminal | Clean Windows/macOS/Linux machine (zero Node/Git installed) boots installer → 3-step onboarding wizard saves key in OS Keychain → selects folder → runs Starter Team → reviews diff → applies or discards changes cleanly. |
| **Security-conscious operator** | Let autonomous agents edit files and run commands locally without exposing `~/.ssh`, `~/.aws`, browser cookies, or raw BYOK API keys | Negative sandbox tests confirm child agent process cannot read host home secrets, cannot write outside the task sandbox, receives zero raw API keys in `process.env`, and terminates cleanly on timeout/cancel with zero orphan processes. |
| **WordPress / Web3 / Phase 3–4 user** | Mint a CIS-8004 Agent ID, sign with Concordium Browser Wallet, verify EUDI Derived Passkey, or run `aesirx-cmp-mcp` against a local site | Desktop app hands off wallet/passkey signing to default browser and returns seamlessly via authenticated callback; `aesirx-cmp-mcp` installs fail-closed CMP with preview-first diff and rollback. |
| **Developer power user** | Switch between multiple Git repos, inspect worktree diffs, toggle Developer Mode, and burst heavy builds to cloud sandboxes or a remote Swarm Lobby | Multi-workspace switcher preserves per-repo worktrees and Task DAG history; Developer Mode reveals full 15-tab surface; existing `npm run agent-os-panel` and `agent-os` CLI workflows remain 100% intact. |

---

## Sprints and dependencies

| Sprint | Reviewable result | Depends on |
| --- | --- | --- |
| [5.0.0 — Runtime decoupling, compiled sidecar & localhost security (`AO-5A`)](sprint-5.0.0.md) | 3-directory path model (`APP_RESOURCES_DIR`, `USER_DATA_DIR`, `ACTIVE_WORKSPACE_DIR`), multi-workspace switcher API, compiled JS bundle (zero `tsx` dependency), per-launch localhost session token + strict `Origin` check, dynamic port fallback, and tray path fix | Phase 1–4 `main` (`v1.2.0`) |
| [5.1.0 — Tiered Local Sandbox Engine (`@agent-os/local-sandbox`, `AO-5B`)](sprint-5.1.0.md) | `@agent-os/local-sandbox` package implementing `WorkspaceAllocationRecovery`: non-Git workspace snapshot & visual diff/apply/discard, OS-native confinement (macOS `sandbox-exec`, Linux `bwrap`, Windows Job Object + env scrub), credential-free egress proxy, optional Tier 2 Docker/Podman/OrbStack strict container driver, and `npm run verify-local-sandbox` | 5.0.0 |
| [5.2.0 — Tauri v2 Desktop Shell, OS Keychain & Browser Handoff (`AO-5C`)](sprint-5.2.0.md) | `apps/desktop/` Tauri v2 shell bundling the compiled Node 22 sidecar, native tray + start-at-login, OS Keychain credential vault, native folder picker, OS notifications, and `agent-os://` deep link + System Browser handoff for Concordium Wallet & WebAuthn Passkeys | 5.0.0, 5.1.0 |
| [5.3.0 — Non-Developer Onboarding Wizard & Workspace Mode UX (`AO-5D`)](sprint-5.3.0.md) | 3-step first-run onboarding wizard (zero `.env` editing), Workspace Mode vs Developer Mode toggle, drag-and-drop Knowledge Engine / `/train` ingestion, goal-oriented Starter Teams, visual diff/apply UI for non-Git folders, and one-click MCP registration for external IDEs | 5.0.0, 5.1.0, 5.2.0 |
| [5.4.0 — Zero-Cost Multi-OS Packaging, Releases & Auto-Updater (`AO-5E`)](sprint-5.4.0.md) | GitHub Actions release pipeline building Windows (`.msi`/`.exe`), macOS (`arm64` + `x64` ad-hoc signed `.dmg`), and Linux (`.AppImage`/`.deb`), Winget/Scoop + personal Homebrew Cask tap (`--no-quarantine`), optional drop-in SignPath OSS & Apple Notarization signing hooks, and in-app update checks | 5.2.0, 5.3.0 |
| [5.5.0 — Clean-Machine Verification, Sandbox Red-Team & Website Download Hub (`AO-5F`)](sprint-5.5.0.md) | Clean-VM boot verification (no Node/Git installed), automated sandbox escape & secret-exfiltration negative suite, updated `verify-launch` / `verify-ui` gates, and OS-aware Download Hub on `apps/website/` with transparent install guidance | 5.4.0 |

---

## Release gates

1. **Zero-prerequisite clean-machine gate (5.0.0 / 5.2.0 / 5.5.0).** Fresh Windows, macOS, and Linux machines with no Node.js, Git, or npm installed boot the desktop app cleanly, run the compiled sidecar without `tsx`, and survive port collisions on `4800`/`4722`.
2. **Local sandbox security gate (5.1.0 / 5.5.0).** `npm run verify-local-sandbox` passes 100% of positive and negative vectors: host files outside `ACTIVE_WORKSPACE_DIR` cannot be modified, host home secret paths are blocked, raw API keys never enter sandboxed child `process.env`, non-Git snapshot diff/apply/discard is lossless, and `destroy()` leaves zero orphan child processes or containers.
3. **Localhost & credential security gate (5.0.0 / 5.2.0).** Unauthenticated or cross-origin browser requests to `127.0.0.1:<port>/api/*` are rejected (`401`/`403`); BYOK keys live in the OS Keychain (never plaintext `.env` by default).
4. **CLI & hosted parity gate (all sprints).** Existing `npm run agent-os-panel`, `agent-os` CLI, and hosted Swarm Lobby workflows continue passing `npm run verify-all` on dual-OS CI with zero regressions.
