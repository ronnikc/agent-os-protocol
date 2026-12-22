<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 42 | Release Evidence Ledger (`v6.5.0` Target)

[Phase overview](README.md) · [Execution Order](execution.md) · [Capability Register](capability-register.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Evidence Template CSV (`116` IDs)](evidence-template.csv)

**Target Release:** `v6.5.0` (Documentation-only planning PR; **STOP** after planning review and checks — zero implementation, version bump, tagging, publishing, deployment, live pilot, credential operation, or external announcement authorized.)  
**Reviewed `origin/main` Base SHA:** `c11376f1617cff448a551c358140b35d30858662`  
**Repo Package Version:** `6.0.0` (unchanged)  
**Locked Phase Plans Verified Unchanged:** `docs/phase-38/` (`6.1.0`), `docs/phase-39/` (`6.2.0`), `docs/phase-40/` (`6.3.0`), `docs/phase-41/` (`6.4.0`)  
**Draft PR `#647`:** Open, `isDraft: true`, HEAD `2ca28e50e833e7956f7e2db7bd60dcdbc6c5ddf5` (untouched)  
**License:** Apache-2.0

---

## 1. Evidence Separation Rules (Automated/Simulated vs Physical/Human/Owner-Gated)

Every entry in [`evidence-template.csv`](evidence-template.csv) (`116` total IDs = `104` capability checks + `12` cross-product journeys `X01`–`X12`) keeps **Disposition** and **Test status** strictly separate:

- **Dispositions:** `Unassessed` · `Preserved` · `Replaced` · `Retired` (requires documented decision reference + passing retirement check) · `Conditional` (requires proof unavailable path stays closed) · `Gap` (confirmed missing/broken behavior -> fix in modern UI + regression test) · `Blocked` (required real-world/hardware/deployed evidence unavailable).
- **Evidence tiers (never conflate):**
  1. `prototype_lab` — Offline HTML prototype checks (`3,852` viewport/assertion checks in `Review_Validation.txt`; measures prototype only, never closes a product check).
  2. `simulated` / `ci_verified` — Automated repository CI, mock providers/chains, synthetic wallet/passkey fixtures, headless browser & DOM a11y checks.
  3. `installed_verified` — Measured native desktop installer & clean/upgraded runs on physical or dedicated Windows, macOS, and Linux machines (recording exact OS, installer digest, date, and hardware, including the owner's Windows Radeon 8060S with 64 GB when tested).
  4. `human_verified` — Moderated first-time participant sessions (`>= 9/10` target for `J01`–`J08`), independent reviewer walkthroughs, and actual human screen-reader verification (NVDA / VoiceOver).
  5. `deployed_verified` — Separate post-deployment read-only clean-browser probes (`B24`, `X06`, `X12`) recorded **after** authorized deployment with exact deployed revision and UTC timestamps.
  6. `owner_gated` — Separate owner authorization for versioning, tagging, publication, live deployment, external partner trials (`A34`, `C24`), and public announcements.

Follow the [release handoffs](release-handoffs.md). Duplicate rows in `evidence-template.csv` per role, stage, artifact and environment/OS, keep original IDs when reusing valid passing tests on the same candidate SHA, and append subcase IDs or new IDs for later discoveries without dropping any row.

---

## 2. Baseline Inventory Reconciliation (`8f9e357f` -> `c11376f1`)

| Metric | Handoff Reference (`8f9e357f` + PR `#756`/`#757`) | Current `origin/main` (`c11376f1`) | Delta / Notes |
|---|---:|---:|---|
| Product code files changed (`non-docs`) | Baseline | Identical | **0 product code files changed** (only Phase 39 `#756`, Phase 40 `#757`, Phase 41 + root `DESIGN.md` `#758` merged) |
| `Inventory.py` UI source hints (10 scanned roots) | `1,819` rows / `66` files | `1,819` rows / `66` files | **0 added, 0 removed, 0 changed** |
| Static HTML controls (`Control_Index.csv`) | `453` controls / `10` HTML docs | `453` controls / `10` HTML docs | **0 delta** |
| Locked `docs/phase-39/` vs `e51492b7` | `15` files | `15` files | **0 diff** |
| Locked `docs/phase-40/` vs `edeca35c` | `19` files | `19` files | **0 diff** |
| Phase 41 `website-coverage-ledger.csv` vs `reference/Website_Coverage.csv` | `453` rows | `453` rows | **Byte-identical** (`SHA-256: bab82992...`) |
| Root `DESIGN.md` | Revised visual/interaction standard | Merged via `#758` | Present on `main`; visual/interaction rules only |
| Additional UI roots outside `Inventory.py` 10 roots | Noted as manual expansion in `Review_Validation.txt` | **6 additional root groups identified** | `apps/desktop/src/`, `apps/website/wallet-callback.html`, `apps/auditor-portal/`, `apps/website/` public root (453-row ledger), `apps/age-of-jarls-agent/`, `packages/lobby-server/src/` & `bin/agent-os.mjs` — scheduled for Sprint `42.0.0` scan expansion |

---

## 3. Sprint Verification Ledger (`42.0.0`–`42.0.9`)

| Sprint | Scope | Checks | Automated / Simulated Status | Physical / Human / Deployed / Owner-Gated Status | Notes |
|---|---|---:|---|---|---|
| **Plan** | Phase 42 (`v6.5.0`) documentation-only planning suite | `104` + `12` = `116` IDs | Ready for CI lint (`10/10` specs Gate -2 linted) | Pending owner planning review | **Hard stop before implementation** |
| `42.0.0` | Reconcile shipped builds, inventories, routes & retirement | Baseline + `116` IDs + extra roots | `Awaiting candidate` | Requires verified `6.1.0`–`6.4.0` releases & tags | Expands `Inventory.py` roots + runtime enumeration |
| `42.0.1` | Wallet recovery & Launch (`A01`–`A18`, `A36`) | `19` (`5` Add a case) | `Awaiting candidate` | Requires human `J02`–`J05` + mobile wallet return where available | Single passphrase, exact backup verify, `A07`/`A08`/`A12`/`A13`/`A18` |
| `42.0.2` | Orders, Marketplace, Services & seller ops (`A19`–`A31`, `A34`–`A35`) | `15` (`9` Add a case) | `Awaiting candidate` | **Checkpoint 1** independent review; `A34` external partner separately gated | Interrupted order recovery (`A29`), buyer-only (`A30`), `A35` inbox |
| `42.0.3` | Hosted Lobby entry, 6 roles & room controls (`B01`–`B17`, `B25`) | `18` (`7` Add a case) | `Awaiting candidate` | Requires 6-role server capability verification & p75 `<= 2.5s` laptop check | `#754` `/panel` entry, late-roster race, live revocation (`B05`) |
| `42.0.4` | Collaboration, bids, companion, offline & Presenter (`B18`–`B24`) | `7` (`5` Add a case) | `Awaiting candidate` | **Checkpoint 2** independent review; `B24` requires separate post-deploy probe | `< 60s` demo, companion disconnect (`B21`), `sw.js` cache (`B22`) |
| `42.0.5` | Installed workspace, models, teams & learning (`C01`–`C18`, `C43`) | `19` (`1` Add a case) | `Awaiting candidate` | Requires physical Windows (incl. Radeon 8060S 64 GB), macOS, Linux installs | Clean & upgraded profiles (`C01`), BYO models, opt-in learning, `C14` |
| `42.0.6` | Custom services, delegation, access & contracts (`C19`–`C27`) | `9` (`3` Add a case) | `Awaiting candidate` | Requires 2-device private access test (`C22`); live escrow stays `Conditional` | `C21` revocation surviving restart, `C24`/`C25` contracts & disputes |
| `42.0.7` | Native wallet, tray, operator tools & 6 shortcuts (`A32`–`A33`, `C28`–`C42`) | `17` | `Awaiting candidate` | **Checkpoint 3** independent review; per-OS native tray/keychain/installer audit | Real controls for `C26`/`C32`–`C38`, 6 shortcuts (`C40`), zero legacy |
| `42.0.8` | Connected journeys (`X01`–`X12`), Phase 41 parity & retirement | `12` journeys (`104` reused) | `Awaiting candidate` | **Checkpoint 4**; moderated `>= 9/10`, NVDA/VoiceOver, 453-row website check | Full-product parity across `320`–`1440px` + native minimums |
| `42.0.9` | Independent review, dedicated fix sprint & release recommendation | Full candidate | `Awaiting candidate` | Independent reviewer sign-off + **Owner authorization gate** before release | Modern-only rollback rehearsal; stops before version/publish/announce |

---

## 4. Redaction & Sanitization Gate

Before attaching any candidate evidence URL or updating [`evidence-template.csv`](evidence-template.csv), verify zero secrets, wallet backups, passphrases, private keys, raw session tokens, payment signature payloads, live invite URLs, private rotation keys, raw customer data, or unredacted logs appear anywhere in the record.
