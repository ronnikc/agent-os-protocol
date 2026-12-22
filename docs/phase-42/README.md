<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 42 | Functional Parity, Cross-Product Journeys & Final Review (`v6.5.0`)

**Start here** · [Release handoffs](release-handoffs.md) · [Execution Order](execution.md) · [Capability Register (`104` checks)](capability-register.md) · [Acceptance & Testing (`30` added cases + `X01`–`X12`)](acceptance-and-testing.md) · [Permissions & Recovery](permissions-and-recovery.md) · [Rollback Plan](rollback.md) · [Release Evidence Ledger (`116` IDs)](release-evidence-ledger.md) · CSVs: [Capability Review](capability-review.csv) · [Cross-Surface Journeys](cross-surface-journeys.csv) · [Evidence Template](evidence-template.csv)

**Target Release:** `v6.5.0` (Documentation-only planning PR; **STOP** after planning review and checks — no product code changes, version bumps, tagging, publishing, deployments, live pilots, credential operations, or external announcements are authorized here.)  
**Reviewed `origin/main` Baseline:** `c11376f1617cff448a551c358140b35d30858662` (reconciled against the handoff's immutable product snapshot `8f9e357fbe0d06e983e56ac3efd17634a2b682b8`, Phase 39 snapshot `e51492b780ae1395d50b889c86886cee87241e7e`, Phase 40 snapshot `edeca35c1093b14e9f4d761fe81659c03990f8fd`, and merged Phase 41 PR `#758` + root [`DESIGN.md`](../../DESIGN.md))  
**Interactive Design Reference (Offline Only — Not Committed as Product Code):** `Agent_OS_6.5.0_Experience_Lab.html` (offline review workbook with 4 interactive design simulations and searchable detail sheets for all 104 capability checks). Offline labs never access wallets, submit transactions, publish code, or connect to live services, and must never ship in production bundles.

**Preserved Invariants & Boundaries:**
- **Locked `6.1.0`–`6.4.0` plans unchanged:** `docs/phase-38/`, `docs/phase-39/`, `docs/phase-40/`, and `docs/phase-41/` (including their labs, acceptance gates, and release sequence) are preserved strictly without modification.
- **Permanent UX & Design Standards:** Three permanent UX principles in [`docs/ux-standard.md`](../ux-standard.md) (*Progressive disclosure*, *Confidence before commitment*, *Recovery by design*) and the revised root [`DESIGN.md`](../../DESIGN.md) (shared visual and interaction rules only).
- **License & Safety Defaults:** Apache-2.0 (`SPDX-License-Identifier: Apache-2.0`), BYO user-supplied models, opt-in learning, Browse-Only `$0` defaults, isolated wallet signer origin, and draft PR `#647` preserved untouched (`isDraft: true`).
- **Legacy Retirement Schedule Unchanged:** Desktop legacy retirement remains in `6.3.0` (Phase 40) and final cross-surface retirement remains in `6.4.0` (Phase 41). Zero old runtimes, legacy-only actions, or compatibility switches may ship in `6.5.0`.
- **Mandatory Review & Fix Gate:** Independent review and a dedicated fix sprint (`42.0.9`) are required before recommending `6.5.0`. **No supported functionality may disappear without an explicit, documented decision** — an unexplained disappearance is a release blocker.

---

## 1. Mission & Product Outcome

Phase 42 (`v6.5.0`) is the cross-product **functional parity, recovery, and final verification** release executed strictly **after** `6.1.0`, `6.2.0`, `6.3.0`, and `6.4.0` are implemented, independently reviewed, and verified sequentially. Its mission is to reconcile every supported user workflow against the actual shipped builds so that every feature either:

1. **Carries forward cleanly** through the modern interface (`Preserved`),
2. **Proves its modern successor works end-to-end** (`Replaced`),
3. **Cites an explicit, documented retirement decision and safe destination** (`Retired`), or
4. **Remains visibly gated behind separate evidence and authorization** (`Conditional`).

Any missing or broken workflow (`Gap`) is fixed in the current interface with a regression test and independent review before release; any required real-world or hardware check that cannot run remains visibly `Blocked`.

---

## 2. Review Baseline Summary (`104` Capability Checks)

| Earlier release | Workflows | Lab: Shown | Lab: Partial | Lab: Not shown | Plan: Explicit | Plan: Broader scope | Plan: Add a case |
|---|---:|---:|---:|---:|---:|---:|---:|
| `6.1.0` (`A01`–`A36`, Phase 38) | 36 | 5 | 19 | 12 | 13 | 9 | **14** |
| `6.2.0` (`B01`–`B25`, Phase 39) | 25 | 3 | 11 | 11 | 6 | 7 | **12** |
| `6.3.0` (`C01`–`C43`, Phase 40) | 43 | 3 | 22 | 18 | 12 | 27 | **4** |
| **Total** | **104** | **11** | **52** | **41** | **31** | **43** | **30** |

- Read the **Lab** columns and **Plan** columns independently: a prototype lab can omit a journey that a locked sprint already specifies, and these baseline classifications judge review coverage only — they say nothing about whether a candidate build has passed.
- **30 "Add a case" priority items** (included within the 104):
  - `6.1.0` (14): `A07`, `A08`, `A12`, `A13`, `A18`, `A19`, `A21`, `A23`, `A25`, `A26`, `A27`, `A28`, `A31`, `A35`
  - `6.2.0` (12): `B04`, `B05`, `B08`, `B10`, `B12`, `B13`, `B14`, `B18`, `B19`, `B20`, `B21`, `B22`
  - `6.3.0` (4): `C14`, `C21`, `C24`, `C25`
- **Primary source anchors:** 97 rows anchor directly to product files and 7 rows (`A34`, `B06`, `B23`, `B24`, `C01`, `C39`, `C41`) anchor to plan documents for conditional or release-gated behavior.
- **Website coverage cross-check:** Phase 41's separate 453-row [`docs/phase-41/website-coverage-ledger.csv`](../phase-41/website-coverage-ledger.csv) is reconciled in `42.0.0` and `42.0.8` (`X12`). It is byte-identical (`SHA-256: bab82992...`) to the handoff's `reference/Website_Coverage.csv`.

---

## 3. Baseline Reconciliation Against `origin/main` (`c11376f1`)

Reconciliation performed during Phase 42 planning against `origin/main` (`c11376f1617cff448a551c358140b35d30858662`):

1. **Zero product code drift since `8f9e357f`:** Only three documentation/design PRs landed between `8f9e357f` and `c11376f1`: Phase 39 (`#756`, `4ca78568`), Phase 40 (`#757`, `36cfda09`), and Phase 41 + root `DESIGN.md` (`#758`, `c11376f1`). Repo package version remains `6.0.0`.
2. **Exact snapshot match for locked plans:** `docs/phase-39/` matches `e51492b780ae1395d50b889c86886cee87241e7e` with zero diff; `docs/phase-40/` matches `edeca35c1093b14e9f4d761fe81659c03990f8fd` with zero diff; `docs/phase-41/website-coverage-ledger.csv` matches the handoff's `reference/Website_Coverage.csv` byte-for-byte.
3. **`Inventory.py` deterministic reproduction:** Running `Inventory.py` against both `8f9e357f` and `c11376f1` produced **1,819 UI source hints across 66 unique files** (within the 10 scanned roots) — **0 rows added, 0 removed, 0 changed** vs `UI_Source_Hints.csv`.
4. **Additional UI roots outside `Inventory.py` scope (discovered for Sprint `42.0.0` expansion):**
   - `apps/desktop/src/` (`index.html`, `bootstrap.js`, plus forthcoming `wallet.*` / `approval.*` views from `6.1.0`)
   - `apps/website/wallet-callback.html` (mobile/browser wallet return path for `A02`/`A11`/`X02`)
   - `apps/auditor-portal/` (`index.html`, `app.js`, `verifier.mjs`, `pq-browser-verifier.mjs`)
   - `apps/website/` public root (`index.html`, `app.js`, `verify/`, `try/`, `demo/persona-concordium/`, `news/` — tracked via Phase 41's 453-row ledger)
   - `apps/age-of-jarls-agent/` and `apps/website/apps/age-of-jarls/` (standalone app showcase — cross-check in `C27`/`C41`)
   - `packages/lobby-server/src/` (server-side RBAC, `/panel` redirect, and `DEL-07` retirement enforcement) and `bin/agent-os.mjs` (CLI paths for `X11`/`X12`).

---

## 4. Proposed Ten-Sprint Sequence & Review Checkpoints

| Sprint | Scope | Assigned Checks | Suggested Owner | Spec |
|---|---|---:|---|---|
| `42.0.0` | Reconcile shipped builds, inventories, route changes & retirement decisions | Baseline + all 104 + extra roots | UX lead & release QA | [sprint-42.0.0.md](sprint-42.0.0.md) |
| `42.0.1` | Wallet recovery and Launch (`A01`–`A18`, `A36`) | 19 | Wallet & Launch maintainers | [sprint-42.0.1.md](sprint-42.0.1.md) |
| `42.0.2` | Orders, Marketplace, Services & seller operations (`A19`–`A31`, `A34`–`A35`) | 15 | Commerce, marketplace & moderation maintainers | [sprint-42.0.2.md](sprint-42.0.2.md) |
| **Checkpoint 1** | *Review money, funding, order recovery & access boundary evidence* | `34` checks | Independent Reviewer + Owner | [execution.md](execution.md#checkpoint-1) |
| `42.0.3` | Hosted Lobby entry, six role states & room controls (`B01`–`B17`, `B25`) | 18 | Lobby, hosted Panel & server maintainers | [sprint-42.0.3.md](sprint-42.0.3.md) |
| `42.0.4` | Hosted collaboration, bids, companion, offline & Presenter Mode (`B18`–`B24`) | 7 | Collaboration, web shell & accessibility maintainers | [sprint-42.0.4.md](sprint-42.0.4.md) |
| **Checkpoint 2** | *Review public meeting, six-role server enforcement & Presenter privacy* | `25` checks | Independent Reviewer + Owner | [execution.md](execution.md#checkpoint-2) |
| `42.0.5` | Installed workspace, models, teams, work & learning (`C01`–`C18`, `C43`) | 19 | Desktop, model & workspace maintainers | [sprint-42.0.5.md](sprint-42.0.5.md) |
| `42.0.6` | User-created services, delegation, private access & contracts (`C19`–`C27`) | 9 | Service lifecycle & contract maintainers | [sprint-42.0.6.md](sprint-42.0.6.md) |
| `42.0.7` | Native wallet, tray, operator tools & six former shortcuts (`A32`–`A33`, `C28`–`C42`) | 17 | Desktop shell, wallet & operator tooling maintainers | [sprint-42.0.7.md](sprint-42.0.7.md) |
| **Checkpoint 3** | *Review cross-OS installed migration, operator controls & zero-legacy bundles* | `45` checks | Independent Reviewer + Owner | [execution.md](execution.md#checkpoint-3) |
| `42.0.8` | Connected journeys (`X01`–`X12`), Phase 41 content parity & final retirement audit | `12` journeys (all 104 reused) | Cross-product QA & design reviewers | [sprint-42.0.8.md](sprint-42.0.8.md) |
| `42.0.9` | Independent review, dedicated fix sprint, focused retests & release recommendation | Full candidate | Independent reviewer, owning engineers & Neon | [sprint-42.0.9.md](sprint-42.0.9.md) |

---

## 5. Owner Decisions Needed

1. **Phase 42 planning sign-off:** Confirm Phase 42 (`docs/phase-42/`) as the approved planning baseline for `v6.5.0` while execution remains held until `6.1.0`, `6.2.0`, `6.3.0`, and `6.4.0` ship and are verified sequentially.
2. **Additional UI roots in `42.0.0`:** Confirm expanding the automated source scan in Sprint `42.0.0` to include `apps/desktop/src/`, `apps/website/wallet-callback.html`, `apps/auditor-portal/`, `apps/age-of-jarls-agent/`, `apps/website/apps/age-of-jarls/`, `packages/lobby-server/src/` and `bin/agent-os.mjs` alongside the 10 existing `Inventory.py` roots and Phase 41's 453-row website ledger.
3. **Human, hardware & external-partner evidence gates:** Confirm scheduling/ownership for owner-gated checks that automated CI cannot close — specifically moderated `>= 9/10` first-time usability (`J01`–`J08`), human assistive technology (NVDA/VoiceOver), Windows Radeon 8060S 64 GB + macOS + Linux physical desktop runs (`D01`–`D14`), post-deployment read-only probes (`B24`), and any separate partner authorization for conditional Fizzl Pay / Forge / live escrow flows (`A34`, `C24`).
