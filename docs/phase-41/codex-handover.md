<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 41 (`v6.4.0` Target) | Independent Review & Fix Sprint Handover (for Astra)

- **Prepared:** `2026-12-23`
- **Target Release:** `v6.4.0` (Package version remains frozen at **`6.3.0`** — NO version bump, tag, or release publish performed)
- **License & Permanent Principles:** `Apache-2.0`, Browse-Only `$0` default, BYO Models (zero bundled LLMs), zero Mainnet spend, zero OS-bypass advice, zero external partner outreach.
- **Draft PRs Left Untouched:** Draft PR `#647` (x402 delivery-recovery conformance) and Draft PR `#781` (Fizzl Testnet integration) were left completely untouched and excluded from `6.4.0` scope. Mainnet Fizzl Pay remains strictly quote-only.

## 1. Delivered Phase 41 PRs (`41.0.0`–`41.0.9`)

| PR | Scope | Merged `main` SHA | CI Result |
|---|---|---|---|
| **PR 1 — `#778`** | Sprints `41.0.0`–`41.0.2` (Checkpoint A): baseline report, `DESIGN.md` shared `site-shell.{css,js}`, `404.html`, `server.ts`, 315 generated canonical catalog pages (`142`/`142`/`31`) + 4 hubs, `/features/`, `verify-phase41-foundations` & `verify-phase41-catalog-parity` | `3bbfc9bc` | 7/7 green |
| **PR 2 — `#779`** | Sprints `41.0.3`–`41.0.5` (Checkpoint B): Lobby `← Home` continuity, `validateSafeReturnUrl()`, `formatSnapshotProvenance()`, `visibilitychange` Presenter auto-pause, client-side What-If calculator (`W64-06`, 0 network calls), standalone `/wallet/` (0 secret inputs), `/launch/`/`/services/`/`/marketplace/` continuity, `verify-phase41-whatif-calculator` & `verify-phase41-commerce-continuity` | `97a0df6c` | 7/7 green |
| **PR 3 — `#780`** | Sprints `41.0.6`–`41.0.7`: `/trust/` 9-dimension tablist, fail-closed WebCrypto `/verify/` (Ed25519/ES256/FIPS-204/205 pinned keys), `/mainnet-proof/` (`301` replacing retired `/panel/mainnet-proof.html`), strict-CSP demos, `/download/` (`v6.3.0` SHA-256 manifest + fail-closed withhold), `/quickstart/` (`Node 22.19.0+`, `npm ci`, 4 tracks), `/resources/` (45 items + typo search), 56 refreshed News articles + RSS/sitemap, `docs/phase-41/rehearsal-evidence.md`, `verify-phase41-trust-evidence` & `verify-phase41-downloads-and-news` | `1c30ffcc` | 7/7 green |
| **PR 4 — `#782`** | Sprint `41.0.8` (Checkpoint C): complete deletion of classic `agent-os-panel/` (`DEL-08`, `-20,935` lines), canonical data relocation (`agent-os/sub-agents/{agents-list,presets}.json`, `packages/ui-assist-embed/ui-assist-widget.js`), standalone strict-CSP modern Hosted Panel (`apps/lobby-web/panel/`) with zero `/panel/?legacy=1` escape links (`DEL-07`, dismissible migration notice, `301` redirects on retired `/panel/{x401-test,x402-merchant,mainnet-proof}.html`), `.sr-only` fix in `site-shell.css`, 18 refreshed dark-mode `6.x` Visual Tour PNGs (zero local workstation paths), `scripts/ensure-workbench-ui.mjs` + CI `build-workbench-ui`, `verify-phase41-content-parity` (453-row ledger), `verify-phase41-zero-legacy`, and composite `verify-phase41` wired into `verify-all` | `b9c4427b` | 8/8 green (incl. `container` 1m50s, Ubuntu 11m09s, Windows 24m42s) |
| **PR 5 — `#783`** | Sprint `41.0.9`: real Chromium viewport & journey verification (`320×844`–`1440×900`), custom `1200×630` Agent Wallet Open Graph card (`apps/wallet-signer/public/og-wallet.png` & `apps/website/images/og-wallet.png`) + complete OG/Twitter/canonical tags on `wallet.agent-os-protocol.com` and `agent-os-protocol.com/wallet/`, fixed remaining `/#docs-detail` link on `/try/index.html` -> GitHub `docs/README.md`, updated evidence ledgers & this handover | `024b68dc` | Passed CI and [deployment](https://github.com/ronnikc/agent-os-protocol/actions/runs/51294938311) |

## 2. Final `6.x` Zero-Legacy Retirement Verification (`DEL-01`–`DEL-09`, `W64-14`)

- `agent-os-panel/` directory completely deleted from the repository (`DEL-08`).
- `apps/lobby-web/panel/` serves the standalone modern strict-CSP (`script-src 'self'`, `script-src-attr 'none'`) Hosted Panel with `legacyRetired: true`, `legacyEscapePath: null`, and zero `Open legacy view` links (`DEL-07`).
- Bookmarked `/panel/?legacy=1` URLs serve HTTP `200` modern Hosted Panel with an honest, dismissible migration notice without replaying writes.
- Retired utility routes `/panel/x401-test.html`, `/panel/x402-merchant.html`, and `/panel/mainnet-proof.html` return permanent `301` redirects to `/trust/#proof-identity`, `/services/`, and `/mainnet-proof/`.
- `.github/workflows/deploy.yml` no longer references `agent-os-panel/**`; `deploy/Dockerfile.lobby-all-in-one` copies `agent-os/sub-agents/agents-list.json` and passed the CI `container` build job; `packages/relay/src/migration-reader.ts` remains pure data (`DEL-09`).

## 3. Real Chromium Verification Summary (`2026-12-23`)

Verified against live local Website (`http://127.0.0.1:4802`) and Lobby + Modern Hosted Panel (`http://127.0.0.1:4730`) with **zero console errors and zero CSP violations**:

- **Responsive viewports (`320×844`, `390×844`, `768×1024`, `1024×768`, `1366×768`, `1440×900`):** `0px` horizontal overflow at every breakpoint; GitHub link visible at `320px` (`x=103.93`, `right=165.18 <= 320`); `#p41-site-menu-dialog` opens as a modal, closes on `Escape`, and returns focus to `#p41-site-menu-btn`.
- **Catalog & Feature Discovery:** `/catalog/` filtered `"security"` (`62` matching agents), opened `/agents/adversarial-red-teamer/`, and restored `/?q=security` on browser Back; `/features/#showcase/card` restored the `Agent ID Card` tab (`live-identity.png`) with `ArrowRight` keyboard wrap.
- **Quickstart, Download & Resources:** `/quickstart/` confirmed `Node.js 22.19.0`, `npm ci`, zero `Node 20+`, and live clipboard announcement; `/download/` platform tabs verified SHA-256 & honest signing disclosures with zero OS-bypass instructions; `/resources/` matched `"walet"` -> `Agent Wallet`, `"quikstart"` -> `Quickstart`, `"zzzzzz999"` -> `"No matches"`, and `Clear` restored all 45 destinations.
- **Trust, Offline Verifier, Wallet & 404:** `/trust/` switched cleanly across the 9-dimension tablist; `/verify/` verified live WebCrypto Ed25519 sample (`VERIFIED_OFFLINE`), rejected tampered payload (`SIGNATURE_INVALID`), and rejected unsigned JSON (`UNSIGNED_ARTIFACT`) fail-closed; `/wallet/` confirmed `0` secret/passphrase inputs; `/does-not-exist-phase41` returned HTTP `404` with 7 recovery links.
- **Public Lobby & Modern Hosted Panel:** Confirmed `← Home` link, Presenter overlay + `Escape` exit, What-If calculator (`0` network calls across presets & reset), `/panel/` Guest read-only 4-tab view (`0` legacy links), and `/panel/?legacy=1` dismissible migration notice (`0` classic `tab-requests` UI).

## 4. Honest Open Limitations & Separate Release Gates (Do Not Conflate)

The following gates remain honestly separate from automated CI and local Chromium runs:
1. **Moderated first-time human comprehension (`W64-01`, `>=9/10` target)** and **physical assistive-technology checks (`W64-12`, NVDA / VoiceOver / TalkBack)**.
2. **Physical OS installer runs (`W64-10`)** across Windows, macOS (Apple Silicon & Intel — still ad-hoc signed / unnotarized), and Linux (`AppImage` / `.deb`), plus **live field RUM measurements (`W64-13`)**.
3. **Interactive local Docker volume-restart rehearsal (`W64-17` on `127.0.0.1:4810`)**: `deploy/Dockerfile.lobby-all-in-one` passed the Linux CI `container` job (`1m50s`), while local Windows workstation lacked Docker Engine.
4. **Live production deployment verification (`deployed_verified`)**: Verified for `024b68dc` on all three hosts. Repeat after the independent fixes merge. See the [review results](release-evidence-ledger.md#independent-review).
5. **Parallel drafts outside `6.4.0`:** Draft `#647` and Draft `#781` stay in draft; Mainnet Fizzl Pay remains strictly quote-only.

## 5. Tracked Owner Follow-Ups for `6.5.0` (Phase 42)

Captured explicitly from Ronni during Phase 41 execution so they are executed thoroughly in the upcoming `6.5.0` PRs:
1. **Homepage screenshots refresh:** Retake and fully update the homepage screenshots with richer, populated live states.
2. **"What can you do today?" & "Supported Apps" updates:** Refresh `#workflows` and `#supported-apps` on the homepage to cover the full shipped `6.x` surface.
3. **Local LLMs & Opt-in Training visibility:** Add clear, prominent website coverage of **Local LLMs** (Ollama, LM Studio, Unsloth, llama.cpp, BYO models) and **Opt-in Local Training & Agent OS Forge** (LoRA/GRPO, baseline-vs-candidate evaluation, rollback, memory vs. weight separation).

## 6. Next Steps (Release Sequence Agreed with Ronni)

1. PR #783 merged and deployed as `024b68dc`. The package stays at `6.3.0`.
2. Review the consolidated fixes and CI results. After merge, verify the new `main` revision on each host and repeat the affected journeys in the [release ledger](release-evidence-ledger.md#independent-review).
3. Ronni separately authorizes Neon to cut and publish `v6.4.0`. Update the public download information once the published assets and checksums exist. Phase 42 follows the release.
