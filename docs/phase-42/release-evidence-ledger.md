<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 42 | Release Evidence Ledger (`v6.5.0` Target)

Read the [independent findings, retests and release recommendation](independent-review.md) alongside this pre-review record. The original candidate evidence remains pinned to `d7e5535f`.

[Phase overview](README.md) · [Execution Order](execution.md) · [Capability Register](capability-register.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Evidence Template CSV (`116` IDs)](evidence-template.csv) · [Candidate Evidence CSV (`116` IDs)](candidate-evidence-116.csv) · [Astra Handover](codex-handover.md)

- **Target Release:** `v6.5.0` (Pre-review candidate ready for Astra independent review & fix sprint; **STOP** before version bump, tagging, publishing, live pilot, or external announcement until separate owner authorization.)
- **Candidate `origin/main` Code SHA:** `d7e5535f9cbe8c20e0309ad478e5657702546456` (planning baseline `c11376f1617cff448a551c358140b35d30858662` preserved)
- **Repo Package Version:** `6.4.0` (frozen — no `6.5.0` version bump or release tag created)
- **Locked Phase Plans Verified Unchanged:** `docs/phase-38/` (`6.1.0`), `docs/phase-39/` (`6.2.0`), `docs/phase-40/` (`6.3.0`), `docs/phase-41/` (`6.4.0`), and locked `docs/phase-42/` sprint specs & CSVs (`Check_Alignment.py` passing)
- **Draft PRs Untouched:** Draft PR `#647` (`isDraft: true`) and Draft PR `#781` (`isDraft: true`); Mainnet Fizzl Pay remains strictly quote-only
- **License:** Apache-2.0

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
| **Plan** | Phase 42 (`v6.5.0`) documentation-only planning suite | `104` + `12` = `116` IDs | Merged (`#760`) & aligned (`Check_Alignment.py` green) | Approved to execute Phase 42 PRs after `v6.4.0` release | Locked planning docs remain untouched |
| `42.0.0` | Reconcile shipped builds, inventories, routes & retirement | Baseline + `116` IDs + 18 roots | `ci_verified` (`#787` @ `0797b45b`, `verify-phase42-reconciliation`) | `v6.1.0`–`v6.4.0` tags verified | Additive [reconciliation-report.md](reconciliation-report.md) + negative control |
| `42.0.1` | Wallet recovery & Launch (`A01`–`A18`, `A36`) | `19` (`5` Add a case) | `ci_verified` (`#787` @ `0797b45b`, `verify-phase42-wallet-and-launch`) | `human_verified` (`J02`–`J05`) & physical mobile wallet return remain separate | Hardened `A07`/`A08` busy locks + debit/finality & `A36` rename spend reset |
| `42.0.2` | Orders, Marketplace, Services & seller ops (`A19`–`A31`, `A34`–`A35`) | `15` (`9` Add a case) | `ci_verified` (`#787` @ `0797b45b`, `verify-phase42-commerce-and-orders`) | Checkpoint 1 ready for Astra; `A34` visibly `Conditional` / `owner_gated` | Hardened `A19`, `A22`, `A23` (Hide vs Revoke), `A28`, `A31` sanitized receipt |
| `42.0.3` | Hosted Lobby entry, 6 roles & room controls (`B01`–`B17`, `B25`) | `18` (`7` Add a case) | `ci_verified + chromium_verified` (`#788` @ `a6ecb1ee`, `verify-phase42-hosted-rbac-and-rooms`) | Live field p75 `<= 2.5s` laptop check remains separate | Hardened `B05` 401/403 draft clear & `B17` `terms_digest` approval binding |
| `42.0.4` | Collaboration, bids, companion, offline & Presenter (`B18`–`B24`) | `7` (`5` Add a case) | `ci_verified + chromium_verified` (`#788` @ `a6ecb1ee`, `verify-phase42-hosted-collab-and-offline`) | Checkpoint 2 ready for Astra; `B24` requires separate post-deploy probe | Hardened `B21` companion timers & `B22` `sw.js` `SHELL_ALLOWLIST` v2 |
| `42.0.5` | Installed workspace, models, teams & learning (`C01`–`C18`, `C43`) | `19` (`1` Add a case) | `ci_verified + chromium_verified` (`#789` @ `be5be088` + `#790` @ `d7e5535f`, `verify-phase42-desktop-workspace-and-learning`) | Physical Windows (incl. Radeon 8060S 64 GB), macOS, Linux installs remain `installed_verified` pending | Implemented `C14` scoped attachment + fixed live `TeamsLobbyView` & `KnowledgeAndAppsViews` API contracts |
| `42.0.6` | Custom services, delegation, access & contracts (`C19`–`C27`) | `9` (`3` Add a case) | `ci_verified` (`#789` @ `be5be088`, `verify-phase42-services-and-contracts`) | 2-device physical access check remains separate; `C24` Mainnet PLL stays `Conditional` | Verified blank authoring, trials, revocable delegation, rollback & provenance |
| `42.0.7` | Native wallet, tray, operator tools & 6 shortcuts (`A32`–`A33`, `C28`–`C42`) | `17` | `ci_verified + chromium_verified` (`#789` @ `be5be088`, `verify-phase42-native-wallet-and-controls`) | Checkpoint 3 ready for Astra; physical per-OS tray/keychain/installer audit remains separate | Verified native tray/keychain/emergency-stop controls, 6 shortcuts, zero legacy |
| `42.0.8` | Connected journeys (`X01`–`X12`), Phase 41 parity & Website `6.5.0` refresh | `12` journeys (`104` reused) | `ci_verified + chromium_verified` (`#790` @ `d7e5535f`, `verify-phase42-connected-journeys` + `verify-phase41` + `verify-ui`) | Checkpoint 4 ready for Astra; moderated `>= 9/10`, NVDA/VoiceOver & post-deploy check remain separate | 20/20 unique retaken Visual Tour PNGs, `#local-ai-forge`, refreshed `#workflows`/`#supported-apps`, 0 stale metrics, `verify-phase42` in `verify-all` |
| `42.0.9` | Independent review, dedicated fix sprint & release recommendation | Full `116`-ID candidate | Pre-review ledger & [candidate-evidence-116.csv](candidate-evidence-116.csv) prepared (`PR 5`) | **Awaiting Astra independent review + fix PR + Owner release authorization** | Version stays `6.4.0`; zero version bump, tag, or publish performed |

---

## 4. Redaction & Sanitization Gate

Before attaching any candidate evidence URL or updating [`evidence-template.csv`](evidence-template.csv), verify zero secrets, wallet backups, passphrases, private keys, raw session tokens, payment signature payloads, live invite URLs, private rotation keys, raw customer data, or unredacted logs appear anywhere in the record.
