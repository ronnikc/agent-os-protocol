<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 42 | Execution Order & Release Gates (`v6.5.0`)

[Phase overview](README.md) · [Capability Register](capability-register.md) · [Acceptance & Testing](acceptance-and-testing.md) · [Rollback Plan](rollback.md) · [Release Evidence Ledger](release-evidence-ledger.md)

## 1. Sequential Release & Prerequisite Discipline

Use the [handoff checklist](release-handoffs.md) for deployment timing, installed cutover, retirement, rollback and shared journey evidence.

- **Release order is locked:** `6.1.0` (Phase 38) -> `6.2.0` (Phase 39) -> `6.3.0` (Phase 40) -> `6.4.0` (Phase 41) -> `6.5.0` (Phase 42).
- **Fix current blockers in their own release:** A release currently in flight (`6.1.0`–`6.4.0`) must resolve its own known blockers before it ships rather than deferring known breakages to `6.5.0`.
- **Reconciliation against actual implementations:** Phase 42 begins execution **only** after `6.4.0` is published and verified and explicit implementation authorization is granted. Each release records its own evidence as it ships. After entry approval, Sprint `42.0.0` reconciles the 104 capability rows, 30 "Add a case" items, 12 cross-product journeys, and expanded source roots against the actual release commits, tags, installed packages, and deployed endpoints.
- **No silent disappearance:** Every supported workflow from the baseline or `6.1.0`–`6.4.0` must end with a verified disposition (`Preserved`, `Replaced`, `Retired` with explicit decision, or visibly `Conditional`).
- **Root `DESIGN.md` rule:** Root [`DESIGN.md`](../../DESIGN.md) remains strictly for shared visual and interaction rules. Keep inventories, permissions, schedules, rollback procedures, evidence ledgers, and release decisions in their proper phase documents.

---

## 2. Ten-Sprint Dependency Graph & Checkpoints

```text
42.0.0 Reconcile Shipped Builds, Inventories, Routes & Retirement Decisions
  └─> 42.0.1 Wallet Recovery & Launch (A01–A18, A36 — 19 checks)
        └─> 42.0.2 Orders, Marketplace, Services & Seller Ops (A19–A31, A34–A35 — 15 checks)
              └─> [CHECKPOINT 1: Money, Funding & Order-Recovery Evidence]
                    └─> 42.0.3 Hosted Lobby Entry, 6 Roles & Room Controls (B01–B17, B25 — 18 checks)
                          └─> 42.0.4 Hosted Collaboration, Bids, Companion & Presenter (B18–B24 — 7 checks)
                                └─> [CHECKPOINT 2: Meeting, 6-Role Server Auth & Presenter Privacy]
                                      └─> 42.0.5 Installed Workspace, Models, Teams & Learning (C01–C18, C43 — 19 checks)
                                            └─> 42.0.6 Custom Services, Delegation & Contracts (C19–C27 — 9 checks)
                                                  └─> 42.0.7 Native Wallet, Tray, Operator Tools & 6 Shortcuts (A32–A33, C28–C42 — 17 checks)
                                                        └─> [CHECKPOINT 3: Installed Migration, Controls & Zero-Legacy Bundles]
                                                              └─> 42.0.8 Connected Journeys (X01–X12), Phase 41 Parity & Retirement Audit
                                                                    └─> [CHECKPOINT 4: Full-Product Parity & A11y Audit]
                                                                          └─> 42.0.9 Independent Review, Dedicated Fix Sprint & Release Recommendation
                                                                                └─> [HARD STOP: Owner Authorization Before Versioning/Release/Deploy/Announcement]
```

The seven scoped verification sprints (`42.0.1`–`42.0.7`) assign each of the **104 capability checks** exactly once (`19 + 15 + 18 + 7 + 19 + 9 + 17 = 104`). Sprint `42.0.8` deliberately reuses all 104 checks across the **12 connected cross-product journeys (`X01`–`X12`)**.

Do not wait until the release candidate to report a credible regression: surface blockers immediately at the checkpoint where they appear.

---

## 3. Mandatory Review Checkpoints

<a name="checkpoint-1"></a>

### Checkpoint 1 — Money, Funding, Order Recovery & Moderation (`After 42.0.2`)
- Review all 34 `6.1.0` wallet/launch/commerce checks (`A01`–`A31`, `A34`–`A36`), prioritizing the 14 "Add a case" items.
- Confirm: single-passphrase unlock, verified backup restoration of the exact downloaded file, zero duplicate orders/charges on interrupted checkout (`A29`), buyer-only artifact retrieval (`A30`, sponsor denied), distinct refund request vs confirmed credit (`A31`), and moderator vs visitor separation (`A23`, `A35`).
- Close Checkpoint 1 only when zero unresolved money, funding, vault-integrity, or access regressions remain.

<a name="checkpoint-2"></a>

### Checkpoint 2 — Hosted Entry, Six Roles & Public Meeting Privacy (`After 42.0.4`)
- Review all 25 `6.2.0` hosted Lobby/Panel checks (`B01`–`B25`), prioritizing the 12 "Add a case" items.
- Confirm: all six server-enforced access states (`B06`), `#754` `/panel` vs `/panel/` canonical entry & late-roster response protection (`B01`, `B02`), `<= 2.5s` p75 cold first meaningful content & `< 10s` stall recovery, `< 60s` meeting task-to-result trace (`B03`), companion disconnect & offline cache hygiene (`B21`, `B22`), and zero private data in Presenter Mode or exit frames (`B23`).
- Keep post-deployment live probes (`B24`) explicitly separated from pre-release controlled-environment evidence.

<a name="checkpoint-3"></a>

### Checkpoint 3 — Cross-OS Installed Migration, Operator Controls & Zero-Legacy Bundles (`After 42.0.7`)
- Review all 45 desktop/native checks (`A32`–`A33`, `C01`–`C43`), prioritizing the 4 "Add a case" items (`C14`, `C21`, `C24`, `C25`) and the 27 broader desktop rows (especially the 5 advanced explanatory sheets in the lab: Worktree review `C32`, MCP gateway `C33`, Terminal `C34`, Model provenance `C26`, and Diagnostics `C38`).
- Confirm: clean & upgraded Windows/macOS/Linux profiles, interrupted migration recovery (`C01`), revocation surviving restart (`C21`, `C22`, `C35`), native replacements for all six former shortcuts (`C40`) with classic assets absent, and zero legacy bundle remnants in packaged installers.

<a name="checkpoint-4"></a>

### Checkpoint 4 — Full-Product Connected Journeys & Retirement Audit (`After 42.0.8`)
- Complete the candidate portions of all 12 connected journeys (`X01`–`X12`) on a single pinned build. Retain distinct pending deployment observations for `B24`, `X06` and `X12` until the authorized deployed revision is verified. Close the deployed checks before declaring rollout complete.
- Reconcile the original 453 Phase 41 website coverage rows plus all subsequent changes (`X12`), verify zero legacy runtime/query switches across web, hosted Lobby/Panel, and installed desktop, and attach responsive (`320`/`390`/`768`/`1366`/`1440px` + native minimums), keyboard, 200% zoom, reduced motion, and human screen-reader evidence.

---

## 4. Independent Review, Fix Sprint & Hard Stop (`42.0.9`)

1. Freeze the candidate, regenerate the source inventory, and compare it against `42.0.0`.
2. Conduct an **independent review** covering user-facing workflows, changed code, defensive test suites, installed packages, and permissions/recovery boundaries.
3. Execute a **dedicated fix sprint** in `42.0.9` for every confirmed loss or defect — fixing inside the current modern interface, adding a regression test, and retesting all impacted capability IDs and connected journeys.
4. Recheck CI on the exact final head SHA, inspect the merged tree, and deliver a transparent `Go` / `Hold` recommendation to the owner.
5. **Hard stop:** Neon owns release preparation, versioning, tagging, publication, deployment verification, and announcement readiness **only** with separate, explicit owner authorization.
