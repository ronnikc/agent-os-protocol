<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Legacy Deletion Register (`6.x` Owner Directive)

[Phase overview](README.md) · [Capability Migration Map](capability-migration-map.md) · [Rollback Plan](rollback-plan.md) · [Installed Acceptance Matrix](installed-acceptance-matrix.md)

**Owner Directive:** Complete removal of the legacy desktop landing page, classic Panel UI, parallel navigation/startup modes, compatibility switches, legacy assets, and legacy-only operator journeys **within `6.x`**. No perpetual second interface, no deferral to `7.0`, and no retiring an unverified workflow just to meet a version target. No early removal in `6.1.0` or `6.2.0`.

## 1. Exact `6.x` Deletion Schedule & Gates

| Gate Release | Scope | Mandatory Entry Criteria |
|---|---|---|
| **`v6.3.0` (Phase 40, Sprint `40.0.9`)** | Unified desktop cutover PR + desktop legacy deletion PR (removing `agent-os-panel/` from desktop bundles, `/?legacy=1`, `LEGACY_SHORTCUTS`, classic boot redirect, and old-default assertions). | Independent migration, rollback, and `D01`–`D14` acceptance review passed across Windows, macOS, and Linux. |
| **`v6.4.0` (Phase 41, Sprint `41.0.8`)** | Final `6.x` cross-surface retirement gate: remove hosted `/panel/?legacy=1` escape hatch, retire remaining legacy website/panel assets, and verify zero reachable classic UI across **website, hosted Lobby/Panel, and packaged desktop** builds. | All `6.2.0` hosted journeys, `6.3.0` desktop builds, and `6.4.0` route ledger replacements verified; independent retirement audit passed. |

## 2. Itemized Legacy Deletion Register

| ID | Legacy Asset / Route / Flag | Surface | Replacement | Exact `6.x` Removal Gate | Owner | Negative Proof Test |
|---|---|---|---|---|---|---|
| `DEL-01` | `apps/desktop/src/bootstrap.js` redirect to classic Panel `/` | Desktop | Unified desktop shell entry on `/` | `6.3.0` (`40.0.9` Cutover PR) | Desktop Runtime Lead | Boot test asserts unified shell loads by default; zero classic DOM |
| `DEL-02` | `apps/desktop/src-tauri/tauri.conf.json` resource `"../../../agent-os-panel/": "agent-os-panel/"` | Desktop installers (`msi`/`nsis`/`app`/`dmg`/`appimage`/`deb`) | `dist/workbench-ui/` (unified desktop build) | `6.3.0` (`40.0.9` Deletion PR) | Release & Tauri Lead | `verify-phase40-packaging` inspects unpacked installers & asserts `agent-os-panel/` absent |
| `DEL-03` | `apps/workbench-ui/src/App.tsx` `LEGACY_SHORTCUTS` (6 jump links) | Desktop UI | Native unified sidebar (`My Agents`, `Teams`, `Work`, `Approvals`, `Learning Studio`, `Wallet`) | `6.3.0` (`40.0.2` / `40.0.9`) | Desktop Frontend Lead | Static & DOM test asserts zero `/?legacy=1` or classic tab jump links |
| `DEL-04` | Local `/?legacy=1` & `/?workbench=1` parallel startup flags in `agent-os-panel-server.ts` | Local Desktop | Single canonical `/` unified shell + old-bookmark safe redirect/message | `6.3.0` (`40.0.9` Deletion PR) | Desktop Runtime Lead | HTTP test asserts `/?legacy=1` never serves classic HTML and never replays writes |
| `DEL-05` | Legacy `agent-os-panel/x401-test.html` & `x402-merchant.html` | Desktop & Hosted | Automated commerce verification fixtures & `/services/` preview | `6.3.0` (`40.0.9`) / verified `6.4.0` | Commerce Lead | Package & route audit confirms files excluded from shipping bundles |
| `DEL-06` | Old-default assertions in `verify-phase37-workbench-packaging.ts` & legacy Panel smoke checks | CI / Tests | Positive unified-shell checks + negative zero-legacy-shipped checks | `6.3.0` (`40.0.9` Deletion PR) | QA Lead | `npm run verify-all` passes with positive current-shell + negative zero-legacy checks |
| `DEL-07` | Hosted `/panel/?legacy=1` transition route & classic hosted `agent-os-panel/` bundle | Hosted Lobby (`packages/lobby-server/`) | `6.2.0` role-aware Hosted Panel (`/panel/`) | `6.4.0` (`41.0.8` Final Gate) | Hosted Lobby Lead | Deployed browser & HTTP check asserts `/panel/?legacy=1` resolves cleanly to modern `/panel/` or migration notice without loading classic UI |
| `DEL-08` | Classic `agent-os-panel/` directory & unused legacy CSS/JS/screenshots | Repository & Website | Unified desktop shell (`apps/workbench-ui/`), `6.2.0` Hosted Panel, `6.4.0` Website | `6.4.0` (`41.0.8` Final Gate) | Repo & Release Lead | Repo + bundle + deployed scan proves zero classic assets shipped or loaded |
| `DEL-09` | Isolated upgrade-only profile reader (`v5.6.0`/`v6.0.0`/`v6.2.x` migration) | Desktop Migration | Isolated pure-data reader module (`migration-reader.ts`) | Retained isolated (never loads old UI) | Desktop Runtime Lead | Unit test proves reader has zero HTML/UI imports and cannot mount classic views |

## 3. Exit Evidence Criteria (Section 03-D)

The `6.x` legacy retirement objective is **NOT complete** until all of the following are verified across Windows, macOS, Linux, and hosted surfaces:
1. **Zero reachable classic UI** across local desktop, hosted `/panel/`, and public website routes.
2. **Zero bundled classic assets** inside any `.msi`, `.exe`, `.dmg`, `.app`, `.AppImage`, `.deb`, or hosted Docker/static artifact.
3. **Zero legacy runtime dependencies** (any isolated upgrade-only data reader is strictly documented and incapable of loading classic UI).
4. **Zero unmapped user workflows** (every item in [capability-migration-map.md](capability-migration-map.md) verified).
5. **Modern-only repair proven:** `DESK-03` startup recovery and interrupted-upgrade restore operate with work admission closed using only current components, then explicitly reopen after verification.
6. **Old bookmarks handled safely:** Redirect to equivalent modern location or show clear migration guidance — never forwarding sensitive URL data, replaying writes, or silently elevating authority.
7. **Disaster recovery preserved outside bundle:** Prior published release artifacts (`v6.0.0`–`v6.2.x`) and provenance remain archived on GitHub Releases outside the `6.3.0`/`6.4.0` bundles.
8. **Independent migration & deletion review** signed off before declaring completion.
