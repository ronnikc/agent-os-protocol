<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Final `6.x` Retirement Ledger & Cross-Release Gap Check (`v6.4.0`)

[Phase overview](README.md) · [Phase 40 Legacy Deletion Register](../phase-40/legacy-deletion-register.md) · [Phase 39 Baseline & Backlog](../phase-39/baseline-and-backlog.md)

## 1. `6.2.0` (Phase 39) Lobby & Panel Coverage Check

At Phase 41 planning time (`main` @ `8f9e357f`):
- **Merged on `main`:** Priority 1 hosted `/panel` entry canonicalization & startup recovery (PR `#754`, `b0ab0f97`).
- **Planned (awaiting `6.2.0` implementation):** Sprints `39.0.0`–`39.0.6` (Public Lobby 2×2 observation redesign, `apps/lobby-web/app.js` polling/cancellation fix, Guest/Member/Owner server-side RBAC, 5-chapter Presenter Mode, post-deploy browser probe).
- **Phase 41 Sprint `41.0.3` gate:** Verify what actually shipped in `v6.2.0` against `39.0.2`–`39.0.6`. Any still-open acceptance gap must be fixed in `6.2.0` if open, or logged explicitly as an owned `6.4.0` Sprint `41.0.3` item — never silently waived.

## 2. `6.3.0` (Phase 40) Legacy Deletion Carryover Register

Cross-checked directly against [`docs/phase-40/legacy-deletion-register.md`](../phase-40/legacy-deletion-register.md):

| Deletion ID | Item | Scheduled Gate | `6.4.0` (`41.0.8`) Action | Owner |
|---|---|---|---|---|
| `DEL-01`–`DEL-06` | Desktop classic Panel boot redirect, `tauri.conf.json` `agent-os-panel/` bundle, `LEGACY_SHORTCUTS`, local `/?legacy=1`, `x401/x402` legacy test HTML, old-default packaging assertions | `v6.3.0` (`40.0.9`) | **Audit & verify complete** across Windows/macOS/Linux packaged installers; if any item carried over, block `6.4.0` until deleted & independently retested | Release & Desktop Lead |
| `DEL-07` | Hosted `/panel/?legacy=1` transition route & classic hosted `agent-os-panel/` bundle in `packages/lobby-server/` | **`v6.4.0` (`41.0.8` Final Gate)** | Remove classic hosted bundle & `/panel/?legacy=1` serving; route old bookmarks safely to modern `/panel/` or migration notice without loading classic UI | Hosted Lobby Lead |
| `DEL-08` | Classic `agent-os-panel/` directory, retired website legacy screenshots (`panel-*.png` old UI), stale `lobby/#marketplace` & `/panel/x401-test.html` / `/panel/x402-merchant.html` links | **`v6.4.0` (`41.0.8` Final Gate)** | Remove retired classic UI code/assets after verifying canonical `agents-list.json` & `presets.json` data files are cleanly relocated to a non-UI canonical data directory (e.g., `agent-os/sub-agents/`), replace screenshots with current `6.x` captures, update all tests | Repo & Website Lead |
| `DEL-09` | Isolated pure-data upgrade reader (`migration-reader.ts`) | Retained isolated | Confirm zero HTML/UI imports and zero ability to mount classic UI | Desktop Runtime Lead |

## 3. Final `6.x` Zero-Legacy Exit Proof (`W64-14`)

Phase 41 (`v6.4.0`) cannot pass Checkpoint C or `41.0.9` until automated scans + independent audit prove:
1. **Zero reachable classic UI** across `agent-os-protocol.com`, `lobby.agent-os-protocol.com`, and local desktop `127.0.0.1`.
2. **Zero shipped classic assets** in website deploy, hosted Lobby container image, and Windows/macOS/Linux installers.
3. **Zero unmapped user workflows** and zero broken bookmarks (every legacy URL in `website-coverage-ledger.csv` resolves to its documented modern destination or honest migration page).
4. **Modern-only recovery proven** on both hosted and installed builds.
