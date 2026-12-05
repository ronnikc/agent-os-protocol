<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 5 Technical Specification — Desktop Shell & Tiered Local Sandbox Engine

This document freezes the architectural contracts for the cross-platform desktop application (`apps/desktop/`) and the built-in local agent sandbox (`packages/local-sandbox/`).

---

## 1. Desktop Shell Choice: Why Tauri v2 + Compiled Node 22 Sidecar

We evaluated three long-term architectures against Agent OS Protocol's requirements (always-on tray presence, multi-agent local orchestration, low resource overhead, strong security boundaries, and single core runtime shared with CLI/hosted):

| Criterion | **Tauri v2 + Compiled Node 22 Sidecar (Chosen)** | Electron (Embedded Chromium + Node) | Tray-Only + System Browser |
| --- | --- | --- | --- |
| **Idle RAM footprint** | **~50–90 MB** (stays open all day alongside browsers/IDEs) | ~280–450 MB | ~40–60 MB |
| **Installer size** | **~55–75 MB** (10 MB Tauri shell + ~45 MB Node 22 runtime) | ~115–145 MB | ~45–60 MB |
| **Security boundary** | Rust capability allowlists (`tauri.conf.json`) + process isolation between UI and Node engine | Single multi-process Chromium/Node bundle | Browser tab only |
| **Native OS integration** | Native tray, OS Keychain, folder picker, notifications, `agent-os://` deep links, standalone Dock/Taskbar app | Full native features | No standalone window or drag-and-drop app UX |
| **Core runtime reuse** | Runs the **exact same** compiled JS server/relay/lobby/MCP bundle as `agent-os` CLI | Runs same JS server | Runs same JS server |
| **Browser Wallet extensions** | Handled via clean **"Open in System Browser"** + `agent-os://` callback | Same handoff needed | Native in browser tab |

**Decision:** Build on **Tauri v2 + Compiled Node 22 Sidecar** from the start, keeping **90% of the logic inside shell-agnostic TypeScript packages** (`packages/local-sandbox/`, compiled panel/relay bundle). If a user prefers working in Chrome/Edge/Safari (e.g. during Concordium Browser Wallet signing), the tray menu also offers **"Open in Browser"** on the authenticated loopback URL at any time.

---

## 2. Three-Directory Runtime Separation

Installable desktop applications reside in **read-only OS directories** (`C:\Program Files\Agent OS`, `/Applications/Agent OS.app`, `/usr/lib/agent-os`). [agent-os-panel-server.ts](../../agent-os/scripts/agent-os-panel-server.ts) MUST be decoupled from its current single `REPO_ROOT` assumption into three explicit, injectable paths:

| Path Variable | Default (Desktop Mode) | Default (Repo Dev Mode) | Mutability | Contents |
| --- | --- | --- | --- | --- |
| `AGENT_OS_APP_RESOURCES_DIR` | Inside Tauri bundle resources | `<repo-root>` | **Read-only** | `agent-os-panel/` SPA assets, 68 bundled agents (`agent-os/sub-agents/agents/`), 79 bundled skills (`agent-os/sub-agents/skills/`), `presets.json`, `agents-list.json` |
| `AGENT_OS_USER_DATA_DIR` | Win: `%APPDATA%\AgentOS`<br>Mac: `~/Library/Application Support/AgentOS`<br>Linux: `~/.local/share/agent-os` | `<repo-root>/agent-os` | **Read-write (0700)** | SQLite WAL DB (`agent-os.sqlite`), user-created/forked skills, custom agents, workspace registry (`workspaces.json`), task journals, redacted logs, sandbox temp root |
| `AGENT_OS_ACTIVE_WORKSPACE_DIR` | Selected by user via folder picker (switchable at runtime) | `process.cwd()` | **Read-write (via sandbox diff)** | User's actual project repo, WordPress folder, or document folder — never mutated directly without sandbox diff approval (when sandbox mode is enabled) |

### Localhost Security Contract
- Bind strictly to `127.0.0.1` (never `0.0.0.0` in desktop mode).
- If default ports (`4800` / `4722`) are busy, automatically pick ephemeral free ports and pass them from the Node sidecar to the Tauri shell over stdout handshake JSON.
- Generate a 256-bit cryptographically random per-launch `AGENT_OS_SESSION_TOKEN`. Every `/api/*` and WebSocket upgrade request MUST present the token (`Authorization: Bearer` or HttpOnly `SameSite=Strict` cookie set via one-time boot URL) AND pass a strict `Origin` allowlist (`tauri://localhost`, `http://tauri.localhost`, `http://127.0.0.1:<port>`). Any external website attempting localhost CSRF is rejected with `403`.

---

## 3. Tiered Local Sandbox Engine (`@agent-os/local-sandbox`)

Non-developers and developers alike need agents to read, write, test, and iterate safely **without risking host files or leaking secrets**. `@agent-os/local-sandbox` implements the **same `WorkspaceAllocationRecovery` journal + cleanup lifecycle** already proven for cloud sandboxes (`packages/lobby-server/src/hosted/workspace-allocation.ts`).

### Tier 1 — Native OS & Snapshot Sandbox (Default, Zero Dependencies, \$0)

Works immediately after installing the desktop app on Windows, macOS, and Linux — **zero Docker or Git required**:

1. **Workspace Isolation (Git AND Non-Git):**
   - **Git repositories:** Uses existing per-task Git worktree isolation (`packages/relay/src/worktree-manager.ts`).
   - **Non-Git folders (Docs, WordPress, Client assets):** Creates a lightweight content-addressed **Task Snapshot Copy** inside `USER_DATA_DIR/sandboxes/<taskId>/work/` (skipping heavy ignored dirs like `node_modules`/`.git` or hardlinking read-only unchanged files where safe).
   - **Visual Diff → Apply / Discard:** Computes unified text diffs and binary change summaries (added/modified/deleted files) between the snapshot baseline and sandbox state. Nothing touches the user's real folder until the human clicks **Apply Selected Changes** (with automatic backup snapshot for 1-click Undo!).
2. **OS-Native Process & Filesystem Confinement:**
   - **macOS:** Wraps agent tool/command execution in `sandbox-exec` (Seatbelt profile): allows read/write strictly inside `<sandboxDir>` and `/tmp/<taskId>`, read-only system libs, **explicitly denies** `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/Library/Keychains`, browser profile dirs, and host `USER_DATA_DIR`.
   - **Linux:** Wraps execution in `bubblewrap` (`bwrap`) user namespaces (when available, with automatic fallback warning if unprivileged userns is restricted by kernel policy): `--ro-bind /usr /usr`, `--bind <sandboxDir> /workspace`, `--tmpfs /tmp`, `--unshare-pid`, `--die-with-parent`, and zero host `$HOME` mount.
   - **Windows:** Launches child processes inside a **Windows Restricted Job Object** (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, memory/CPU caps, zero runaway descendants), with scrubbed environment variables, restricted working directory, and optional AppContainer / low-integrity confinement for untrusted shell commands.
3. **Credential-Free Child Process Egress Proxy (All OSes):**
   - Sandboxed agent processes **NEVER** receive `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, Slack/Discord/Telegram/Supabase tokens, or OS Keychain access in their environment.
   - Instead, the child receives a short-lived, task-scoped loopback proxy URL (`http://127.0.0.1:<proxyPort>`) + per-task capability token.
   - The local Agent OS Host validates allowed model/MCP destinations, injects real credentials strictly outbound from the OS Keychain, enforces `FinOps` token/cost budgets, and redacts secret patterns on response ingress/egress.

### Tier 2 — Strict Local Container Sandbox (Opt-In, Auto-Detected)

When a user turns on **"Strict Code Sandbox"** (for running arbitrary `npm install`, Python scripts, builds, or untrusted repos), `@agent-os/local-sandbox` auto-detects installed container runtimes (**Docker Desktop**, **OrbStack**, **Podman**, **Lima**) and runs each task in an ephemeral container:
- `--read-only` root filesystem with size-capped `tmpfs` `/tmp`
- `--cap-drop=ALL --security-opt=no-new-privileges:true`
- Mounted copy of the task sandbox at `/workspace` (never the user's live folder directly)
- `--network=none` by default, or routed strictly through the host's allowlisted egress proxy
- Hard CPU, RAM, PID, and wall-clock timeout limits + `WorkspaceAllocationRecovery` guaranteed removal on exit or crash recovery.

### Tier 3 — Cloud Sandbox Burst (Already Shipped)

One-click escalation from the same Workspace selector to **Vercel Sandbox, Daytona, E2B, Modal, Agent37, or Upstash** when a task needs zero local CPU/RAM load or isolated cloud CI execution.

### Sandbox Tier Comparison

| Capability | Tier 1 (Default Native) | Tier 2 (Auto-Detected Container) | Tier 3 (Cloud Burst) |
| --- | --- | --- | --- |
| Extra software needed | **None** | Docker / Podman / OrbStack / Lima | Provider account |
| Works without Git | **Yes (Snapshot diff/undo)** | **Yes (Snapshot diff/undo)** | Git repo |
| Blocks host `~/.ssh`, `~/.aws`, Keychain | **Yes** | **Yes (full rootfs isolation)** | **Yes (remote VM)** |
| Hides BYOK API keys from child env | **Yes (egress proxy)** | **Yes (egress proxy)** | **Yes (hosted custody)** |
| Safe for arbitrary untrusted `npm`/`pip` scripts | Partial (OS-level) | **Yes (kernel/container boundary)** | **Yes (disposable cloud VM)** |

---

## 4. OS Keychain & Credential Custody

- **Storage:** Use native OS credential storage via Tauri (`keyring` / platform vault: Windows Credential Manager, macOS Keychain, Linux Secret Service / libsecret), with an encrypted local fallback (`secret-box.ts` backed by a device key) only on headless Linux environments lacking a keyring daemon.
- **Zero plaintext `.env`:** Non-developers never create or edit `.env`. Existing developer `.env` files continue to work in CLI/repo mode with real-env precedence unchanged.
- **Masked UI display:** Settings screens show only provider status + masked hint (`••••abcd`) and a 1-click **Test Connection** / **Revoke** control.

---

## 5. System Browser Handoff for Concordium Wallet & WebAuthn Passkeys

Concordium Browser Wallet runs as a Chromium extension, and WebAuthn Derived Passkeys (EUDI Wallet / Concordium ID) require a browser origin with access to platform authenticators and extensions.

- **Flow:**
  1. When the user clicks **Sign with Concordium Wallet**, **Mint CIS-8004 Agent ID**, or **Verify Derived Passkey** inside the desktop app, the local server mints a short-lived one-time `handoff_nonce` (TTL 5 minutes).
  2. Tauri opens the user's default system browser to `http://127.0.0.1:<port>/wallet-handoff?nonce=<nonce>` (or hosted lobby URL for remote lobbies).
  3. The user signs in their real browser using their Concordium Browser Wallet extension or WebAuthn passkey.
  4. The browser posts the signed non-secret proof/txHash back to `127.0.0.1:<port>/api/wallet-handoff/complete` and optionally triggers `agent-os://handoff-complete` to focus the desktop window.
  5. Private keys and wallet seeds **never** enter the desktop app or sidecar.
