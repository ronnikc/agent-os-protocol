<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Execution Order & Checkpoints (`v6.3.0`)

[Phase overview](README.md) · [Architecture](architecture.md) · [Capability Migration Map](capability-migration-map.md) · [Legacy Deletion Register](legacy-deletion-register.md)

## 1. Release Schedule Alignment

- **Parallel planning, sequential delivery:** `v6.1.0` (Phase 38) and `v6.2.0` (Phase 39) keep their own implementation, independent review, fix sprint, and publication schedules. Phase 40 (`v6.3.0`) implementation begins only after this planning PR is reviewed and prerequisites from `6.1.0` (design tokens, wallet-only mode, Orders recovery) and `6.2.0` (readable task history, visibility rules, Presenter Mode patterns) are verified.
- **No premature cutover:** Do not switch the default desktop entry in `apps/desktop/src/bootstrap.js` or remove `agent-os-panel/` bundling in `tauri.conf.json` until migration, rollback, and independent review evidence pass.

## 2. Sprint Graph & Review Checkpoints

```text
40.0.0 Baseline & Design Review (current installers, full route/action map, migration sign-off)
  └─> 40.0.1 Startup, Migration & Rollback (10s stall help, DESK-03 repair, disposable upgrade test)
        └─> 40.0.2 Home & Navigation (11 workspaces, Ctrl/Cmd+K, themes, expert start preference)
              └─> [CHECKPOINT A]
                    └─> 40.0.3 Device & Model Selection (verified capabilities, shared memory honesty, BYO model)
                          └─> 40.0.4 My Agents, Teams & Work (custom job, takeover, restart reopen)
                                └─> 40.0.5 Learning Studio (off default, memory vs weights, A/B/C/D + blind repeat)
                                      └─> [CHECKPOINT B]
                                            ├─> 40.0.6 My Services & Marketplace (blank service, revision-bound trial, private default)
                                            ├─> 40.0.7 Wallet, Approvals & Native Controls (reuse 6.1.0 wallet-only, Win/macOS/Linux tray)
                                            └─> 40.0.8 Presentation & Advanced Workflows (60s Presenter, Worktree/MCP/PTY/Diagnostics)
                                                  └─> [CHECKPOINT C]
                                                        └─> 40.0.9 Installed Acceptance, Cutover PR, Deletion PR & Release Review
```

### Checkpoint A {#checkpoint-a}
**After Sprint `40.0.2`:** Confirm clean startup, `<= 10s` stall recovery, original profile preservation on interrupted upgrade, and unassisted discoverability on a fresh profile with **no model, no wallet, no account, and no network**.

### Checkpoint B {#checkpoint-b}
**After Sprint `40.0.5`:** Demonstrate real local inference on verified hardware/runtime, a user-authored custom job, an automatically rejected unsafe/approval-failing learning candidate, and safe recovery with **zero silent cloud fallback**.

### Checkpoint C {#checkpoint-c}
**After Sprint `40.0.8`:** Demonstrate a privacy-safe `< 60s` presentation (canary-free), a real private service journey (blank draft → revision-bound trial → private activation), separate native wallet approval & interrupted-order recovery, and complete expert workflow parity (Worktree review, MCP gateway, controller takeover/kill, terminal, diagnostics).

## 3. Cutover vs. Deletion PR Separation & Stop Gate

In Sprint `40.0.9`:
1. **Independent review & focused fix sprint:** UX, privacy, security boundaries, compatibility, regressions, and documentation reviewed independently; all findings resolved and retested on exact candidate builds.
2. **PR A — Default Cutover PR:** Switches `apps/desktop/src/bootstrap.js` and `agent-os-panel-server.ts` default entry to the unified desktop shell after migration and rollback evidence pass, keeping rollback verified.
3. **PR B — Legacy Code Deletion PR:** Removes legacy desktop HTML/scripts/routes/flags/`agent-os-panel/` bundle resources and replaces old-default assertions with positive current-shell + negative zero-legacy-shipped checks. Any cross-surface hosted carryover is explicitly gated on Phase 41 (`6.4.0`, Sprint `41.0.8`).
4. **Explicit Owner Decisions Required:** Separate owner sign-off required before (a) default cutover and (b) `v6.3.0` versioning, tagging, signing, and publication.
