<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Architecture & Reconfirmed Repository Baseline (`v6.3.0`)

[Phase overview](README.md) · [Capability Migration Map](capability-migration-map.md) · [Legacy Deletion Register](legacy-deletion-register.md) · [Rollback Plan](rollback-plan.md)

## 1. Reconfirmed Repository Baseline (`main` @ `b0ab0f97`)

Every file cited in the `6.3.0` brief was directly inspected on `main` (`b0ab0f97`):

| Path | Observed Baseline Behavior | Phase 40 Architectural Impact |
|---|---|---|
| `apps/desktop/src/index.html` & `apps/desktop/src/bootstrap.js` | Shows static `"Starting local runtime & sandbox engine…"` with `bootstrap.js` polling `invoke('get_sidecar_info')` every `300ms` indefinitely. On success, redirects unconditionally to `http://127.0.0.1:${panelPort}/?token=...&desktop=1#operatorPair=...` (classic legacy Panel). No `10s` stall recovery, no retry button, no repair workspace. | Replaced in `40.0.1` with a staged boot controller (`first_install`, `upgrade`, `returning`, `offline`, `delayed`, `failed`, `repair`), `<=10s` actionable recovery (`DESK-03`), duplicate-runtime guard, and self-contained modern repair screen independent of classic UI. |
| `apps/desktop/src-tauri/tauri.conf.json` & `src/{lib.rs,tray.rs,keychain.rs}` | Window `1320×860` (`minWidth: 960`, `minHeight: 640`), strict `script-src 'self' http://127.0.0.1:*;`, targets `msi`, `nsis`, `app`, `dmg`, `appimage`, `deb`, deep-link scheme `agent-os`. Bundles `dist/sidecar/`, `dist/workbench-ui/`, **`agent-os-panel/`**, `agent-os/sub-agents/{agents,skills}/`. | Retains strict CSP and `960×640` floor; reuses `6.1.0` wallet-only mode (`38.0.8`/`38.0.9`) for tray/menu bar/status menu + ordinary window fallback on trayless Linux; removes `agent-os-panel/` resource bundling in the `40.0.9` deletion PR. |
| `agent-os/scripts/agent-os-panel-server.ts` & `verify-phase37-workbench-packaging.ts` | Deliberately serves classic Panel on `/` and Workbench on `/workbench/` or `/?workbench=1`, with local-only loopback isolation and `ThreadWorkbenchManager` / `WorkbenchPublicationCoordinator`. | Keeps hosted `/panel/` (Phase 39) strictly distinct from local `127.0.0.1` desktop routes. Retains temporary `/?legacy=1` transition path during migration until deleted in `40.0.9`; updates packaging tests to assert unified shell and zero shipped classic assets. |
| `apps/workbench-ui/src/App.tsx` | Opens directly on `section = 'threads'` (worktree threads) across 11 developer sections (`threads`, `trials`, `services`, `labor`, `forge`, `isolation`, `feast`, `gateway`, `pty`, `roster`, `tasks`) plus 6 `LEGACY_SHORTCUTS` (`agents`, `lobby`, `tasks`, `requests`, `memory`, `identity`) pointing back to classic Panel tabs. | Evolves into the unified 11-workspace desktop shell (`Home`, `My Agents`, `Teams`, `Work`, `Learning Studio`, `My Services`, `Marketplace`, `Wallet`, `Approvals`, `Advanced`, `Settings`), preserving every expert workflow under `Advanced` and `Ctrl/Cmd+K` while removing all 6 `LEGACY_SHORTCUTS`. |
| `agent-os-panel/` | Vanilla JS SPA with 27 tab modules (`tabs/*.js`), `index.html`, `main.js`, `styles.css`, `presets.json`, `x401-test.html`, `x402-merchant.html`. | Every active capability is mapped and ported to supported backend/UI modules before deleting `agent-os-panel/` from desktop bundles (see [capability-migration-map.md](capability-migration-map.md)). |

## 2. Unified Desktop Shell Architecture

- **11-Workspace Navigation Model (from `Agent_OS_6.3.0_Desktop_Experience_Lab.html`):**
  - **Workspace:** `Home`, `My Agents`, `Teams`, `Work`
  - **Create:** `Learning Studio`, `My Services`, `Marketplace`
  - **Control:** `Wallet`, `Approvals`
  - **System:** `Advanced` (`Worktree review`, `MCP gateway`, `Terminal & isolation`, `Model provenance`, `Diagnostics` + `Human control` pause/emergency stop), `Settings` (`Appearance and device`, OS controls, `Recovery`)
- **Persistent Global Controls:** OS-native status entry (`System tray` / `Menu bar` / `Status menu`), `Pause all work`, `Emergency stop` (`Ctrl/Cmd+Shift+T` / `Y` preserved from `IsolationControl`), `Command palette` (`Ctrl/Cmd+K`), `Theme` (`System`/`Dark`/`Light`), `Present`.
- **Expert Start Preference:** First-time profiles land on `Home` (guided first task); returning professionals can pin a preferred starting workspace (e.g., `Work` or `Advanced → Worktree review`).

## 3. Single Wallet & Approval Authority (Zero Duplication)

- Phase 40 **strictly reuses** the Phase 38 (`38.0.8` / `38.0.9`) native Agent Wallet architecture, OS Keychain integration (`keychain.rs`), `--wallet-only` lightweight mode, private approval review window, and `38.0.7` shared Orders recovery engine.
- **Zero second vault, zero second signing path, zero second approval queue.** Deep links (`agent-os://...`) open the private review view only and can never execute signing or payments on click.

## 4. Hardware & Runtime Capability Verification Boundary

- Hardware detection (`CPU`, `GPU`, `unified/shared RAM`, free disk) is strictly separated from **verified runtime capability** (confirmed backend driver, inference smoke check, training route eligibility).
- Shared/unified memory (e.g. AMD Ryzen AI Max+ / Radeon 8060S 64 GB, Apple Silicon 32 GB) is counted **once** — never double-counted as separate RAM + VRAM.
- Agent OS ships **zero LLMs**; model selection supports (1) offline guided sample, (2) user-provided local model (Ollama / Unsloth / LM Studio / local GGUF), and (3) opt-in connected BYOK provider with explicit data-egress review.

## 5. Self-Contained Modern Repair Mode (`DESK-03`)

If the bundled Node sidecar fails to start, crashes, or stalls past `10s`, `apps/desktop/src/` renders a self-contained modern repair screen directly inside the Tauri webview (zero dependency on `agent-os-panel/` or the local HTTP server) with:
- Work admission closed & wallet locked
- Original profile marked untouched
- Actions: `Retry startup` (guarded against duplicate sidecar processes), `Repair workspace` (config/snapshot check), `Export sanitized diagnostics` (secret-free), and `Restore snapshot`.
