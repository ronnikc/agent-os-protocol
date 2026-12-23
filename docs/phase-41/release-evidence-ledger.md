<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 | Release Evidence Ledger (`v6.4.0` Target)

[Phase overview](README.md) · [Testing Matrix](testing-matrix.md) · [Retirement Ledger](retirement-ledger.md) · [Rehearsal Evidence](rehearsal-evidence.md) · [Astra Handover](codex-handover.md)

- **Target Release:** `v6.4.0` (All five implementation PRs merged. The review fixes need post-merge verification and the release requires separate owner authorization)
- **Package Version:** `6.3.0` (frozen until owner authorizes `v6.4.0` cut)
- **Root `DESIGN.md`:** Replaced in full (100% token parity verified against `apps/website/shared/phase38-design-system.css`)
- **Draft PRs Untouched:** Draft PR `#647` (x402 delivery-recovery conformance) and Draft PR `#781` (Fizzl Testnet integration) remain untouched and outside `6.4.0` scope. Mainnet Fizzl Pay remains strictly quote-only.
- **License:** Apache-2.0 · Browse-Only `$0` default · BYO Models (zero bundled LLMs)

## 1. Evidence Status Taxonomy

`planned` · `simulated` · `ci_verified` · `deployed_verified` · `installed_verified` · `deferred` · `blocked`

> Automated CI checks, local Chromium runs, and workstation rehearsals are strictly separated from moderated human comprehension (`W64-01`), physical assistive technology (`W64-12`), physical OS installer execution (`W64-10`), live field RUM (`W64-13`), and live deployed verification (`deployed_verified`).

## 2. Sprint Execution Ledger (`41.0.0`–`41.0.9`)

| Sprint | Deliverable | PR / Commit on `main` | Status | Evidence Level | Notes |
|---|---|---|---|---|---|
| **Plan** | Phase 41 (`v6.4.0`) plan, root `DESIGN.md`, 453-row `website-coverage-ledger.csv` | Locked planning baseline | Merged | `ci_verified` | `10/10` sprint specs aligned (`Check_Alignment.py`) |
| `41.0.0` | Route inventory & baseline report (`docs/phase-41/baseline-report.md`) | PR `#778` (`3bbfc9bc`) | Merged | `ci_verified` | 7/7 CI green |
| `41.0.1` | Foundations & navigation (`DESIGN.md`, `site-shell.{css,js}`, `404.html`, `server.ts`) | PR `#778` (`3bbfc9bc`) + `.sr-only` fix in PR `#782` (`b9c4427b`) | Merged | `ci_verified` + local Chromium (`320`–`1440px`) | 11-item nav, `320px` GitHub visible, real `.p38-skip-link`, focus-trapped `<dialog>` |
| `41.0.2` | Homepage & canonical 315-page catalog (`142`/`142`/`31`) + `/features/` — Checkpoint A | PR `#778` (`3bbfc9bc`) | Merged | `ci_verified` + local Chromium | `verify-phase41-catalog-parity`; `create-loop`/`train`/`compliance` resolved with 0 broken links |
| `41.0.3` | Public Lobby `← Home` continuity, safe `returnTo` allowlist & provenance labels | PR `#779` (`97a0df6c`) | Merged | `ci_verified` + local Chromium | `validateSafeReturnUrl()`, `formatSnapshotProvenance()` |
| `41.0.4` | Meeting & demonstration experience (`visibilitychange` Presenter pause + client-side What-If calculator) | PR `#779` (`97a0df6c`) | Merged | `ci_verified` + local Chromium | `verify-phase41-whatif-calculator`; all 4 `W64-06` cases verified with 0 network calls |
| `41.0.5` | Creation & commerce continuity (`/launch/`, `/services/`, `/marketplace/`, `/wallet/`) — Checkpoint B | PR `#779` (`97a0df6c`) + Wallet OG card in PR `#783` | Merged | `ci_verified` + local Chromium | `verify-phase41-commerce-continuity`; zero secret inputs on `/wallet/`; custom `og-wallet.png` added |
| `41.0.6` | Concordium & evidence (`/trust/`, fail-closed WebCrypto `/verify/`, `/mainnet-proof/`, strict-CSP demos) | PR `#780` (`1c30ffcc`) | Merged | `ci_verified` + local Chromium | `verify-phase41-trust-evidence` (8/8 fail-closed vectors); live Chromium verified valid/tampered/unsigned rejection |
| `41.0.7` | Desktop downloads (`/download/`), Quickstart (`Node 22.19.0+`, `npm ci`, 4 tracks), `/resources/` (45 items), 56 News posts | PR `#780` (`1c30ffcc`) | Merged | `ci_verified` + local Chromium + workstation rehearsal | `verify-phase41-downloads-and-news`; `docs/phase-41/rehearsal-evidence.md` |
| `41.0.8` | 453-row SEO parity, refreshed 18 dark-mode `6.x` Visual Tour PNGs, standalone Hosted Panel & final `6.x` legacy deletion (`DEL-07`, `DEL-08`) — Checkpoint C | PR `#782` (`b9c4427b`) | Merged | `ci_verified` (8/8 incl. `container` & Windows/Ubuntu) + local Chromium | `-20,935` classic lines removed; `verify-phase41` wired into `verify-all`; `verify-phase41-content-parity` & `verify-phase41-zero-legacy` |
| `41.0.9` | Real Chromium viewport/journey sweep, Wallet OG metadata (`wallet.agent-os-protocol.com`), evidence ledger & Astra handover | PR [#783](https://github.com/ronnikc/agent-os-protocol/pull/783) (`024b68dc`) | Merged | `ci_verified` + `deployed_verified` for the [baseline checks below](#independent-review) | Stops before version bump, tag, or release publish |

## 3. Acceptance Journey Tracking (`W64-01`–`W64-20`) {#w64}

| Journeys | Automated / CI / Local Chromium Status | Human / Real-Device / Deployed Status | Remaining External / Physical Requirements |
|---|---|---|---|
| `W64-01`, `W64-02` | `ci_verified` (`verify-phase41-foundations`, `verify-phase41-catalog-parity`) + local Chromium (`320`–`1440px`, 0 overflow) | Baseline pages served. Moderated `>=9/10` pilot pending | First-time non-crypto participants, physical meeting laptop (`1366×768`), physical phone (`390×844`) |
| `W64-03`, `W64-04`, `W64-05`, `W64-06` | `ci_verified` (`verify-phase41-whatif-calculator`, `verify-phase39`) + local Chromium (0 network calls on What-If, Presenter Escape/pause verified) | Live Lobby probe passed 14/14 at `024b68dc`. Cold-cache journey pending | Deployed `lobby.agent-os-protocol.com` + physical meeting display |
| `W64-07`, `W64-08`, `W64-09` | `ci_verified` (`verify-phase41-commerce-continuity`, `verify-phase41-trust-evidence`, `verify-phase38`) + local Chromium (WebCrypto `/verify/` valid/tamper/unsigned, 0 secret inputs on `/wallet/`) | Baseline routes and Wallet metadata verified. Mobile wallet return pending | Controlled test fixtures + real mobile wallet return where available |
| `W64-10`, `W64-16`, `W64-17` | `ci_verified` (`verify-phase41-downloads-and-news`, CI `container` job `pass` 1m50s) + workstation rehearsal (`Node v24.14.0`, `doctor`, `4800`/`5000`/`4730`/`4802`) | Pending physical OS installers & live Docker host volume restart (`127.0.0.1:4810`) | Windows, macOS (Apple Silicon + Intel), Linux (`AppImage` & `.deb`), Docker-enabled host |
| `W64-11`, `W64-18`, `W64-19`, `W64-20` | `ci_verified` (`verify-phase41-content-parity`: all 453 ledger rows reconciled, 315 catalog pages, 56 news posts, 18 refreshed `6.x` tour PNGs) + local Chromium (`walet`/`quikstart`/`No matches`, `#showcase/card`, catalog Back) | Sampled live routes matched `024b68dc`. Full production inventory pending | Live deployed candidate + external link check |
| `W64-12`, `W64-13` | Local Chromium verified across `320×844`, `390×844`, `768×1024`, `1024×768`, `1366×768`, `1440×900` (0 overflow, keyboard `<dialog>` focus trap + Escape return, 0 console/CSP errors) | Pending physical AT (NVDA / VoiceOver / TalkBack) & field RUM metrics | Real phone (`320`/`390px`), meeting laptop, desktop, real human AT testing |
| `W64-14`, `W64-15` | `ci_verified` (`verify-phase41-zero-legacy`, `verify-phase40-packaging-and-deletion`, `DEL-01`..`DEL-09` complete) + local Chromium (`/panel/` & `/panel/?legacy=1` dismissible migration notice, 0 classic UI) | Live `/panel/?legacy=1` served the modern shell. Signed package audit pending | Deployed website & Lobby + packaged desktop builds |

## Independent review

### Production baseline on 23 December 2026

[Deploy sites](https://github.com/ronnikc/agent-os-protocol/actions/runs/51294938311) deployed [`024b68dc`](https://github.com/ronnikc/agent-os-protocol/commit/024b68dc20f48e67436be352eec112ecd6d33d60). The website, Lobby and Wallet health endpoints reported that revision. These observations cover the five merged PRs only.

- 28 sampled website responses and `/panel/main.js` matched the corresponding Git blobs byte for byte. The sample included the public pages changed below, their scripts, the stylesheet and the download manifest.
- The live Lobby probe passed 14/14 checks. Both Panel entry URLs returned 200. The legacy query served the modern shell, and the three retired utility URLs returned 301 to their intended destinations.
- The Wallet homepage referenced its own social card and the PNG returned 200.

### Reproducing the local fixes

Run `npm run verify-phase41`, `npm run verify-hosted-panel-parity`, `npm run typecheck-scripts` and `npx tsc -b`. The eight Phase 41 checks, Hosted Panel parity and both TypeScript checks passed locally. The catalog, verifier and download suites now cover regressions in the following journeys.

| Journey | Baseline behavior | Expected result verified in local Chromium |
|---|---|---|
| Offline verification | An edited input could retain a successful verdict. | Verify the valid sample, then edit the artifact or pinned key. The result changes to `NOT_CHECKED`. Editing while a file read is pending prevents the late result from replacing the edit. |
| Catalog | Typing a space collapsed two words. A slow response could replace a newer tab. | Type `accessibility specialist` one character at a time. Five agents match. Switch tabs while the first request is delayed, then fail that request. The selected tab stays visible. Retry, keyboard navigation, page clamping and Back restore the expected state. |
| Desktop downloads | An empty or missing Linux record could show Windows links. Stale data could leave commands visible. | Select Linux and simulate an empty manifest, a missing Linux record or an older version. Only the release history fallback remains in the installer list. No install or verification command remains active. Restore the manifest and check all four platform tabs. |
| Hosted Panel | Without the configuration script, startup lost its recovery controls. | Block `/panel/__hosted-config.js`, restore it and use Reload Panel. The guest shell loads. Blocking `/panel/main.js` separately still triggers the watchdog. Dismissing the legacy notice preserves the Tasks deep link. |
| Responsive layout | At 320 px, Agents overflowed by 57 px, News by 89 px and Linux downloads by 34 px. | All 24 sampled routes fit at 320×844, 390×844, 768×1024, 1024×768, 1366×768 and 1440×900. |

After merge, check the deployed revision on all three hosts, repeat the live Lobby probe and repeat these journeys against the deployed files. Keep the physical installer, assistive technology, comprehension, mobile wallet, field performance and Docker volume-restart checks separate.

### Published installer evidence

All six installer names and SHA-256 values in the manifest matched the [published checksum file](https://github.com/ronnikc/agent-os-protocol/releases/download/v6.3.0/SHA256SUMS.txt) and the asset digests on [v6.3.0](https://github.com/ronnikc/agent-os-protocol/releases/tag/v6.3.0). CI compares the manifest with a [local copy](evidence/v6.3.0-SHA256SUMS.txt). This check compares metadata only. It does not execute the installers.

A source version bump can precede release publication. Keep the download page and manifest on the last published release until the next assets are available. Then update the page, manifest and versioned checksum file together, verify the corresponding Quickstart image tag, and rerun the download checks. Never use placeholder digests.
