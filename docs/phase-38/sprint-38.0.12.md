<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 38.0.12 | Security Hardening, Migration, Documentation & Release Readiness

**Phase:** 38 · **Target Release:** `v6.1.0` (repo version frozen at `6.0.0`) · **Status:** Planned

## Objectives

Perform final Phase 38 security hardening, end-to-end `v6.0.0` upgrade/migration verification, documentation synchronization, final before-and-after desktop and mobile screenshot archival, and produce the comprehensive **Codex independent review handover package**. **STOP strictly before versioning, tagging, publishing, or announcing `v6.1.0`.**

## Dependencies

- [Sprint 38.0.11](sprint-38.0.11.md) full cross-platform, mobile, accessibility, and interrupted-payment matrix green.

## Existing Implementation Assessment

- `docs/phase-38/` tracks every sprint, threat, test, and external dependency.
- `package.json`, workspace packages, and `apps/desktop/src-tauri/tauri.conf.json` remain at `6.0.0` until after Codex review and explicit owner release authorization.

## Affected Components

- `docs/phase-38/release-evidence-ledger.md` (finalized Phase 38 inventory)
- `docs/phase-38/codex-handover.md` (new comprehensive handover document for Codex's independent review & final fix sprint)
- `docs/phase-38/README.md` & affected user-facing docs (updated for accuracy)
- Any minimal targeted security/hardening fixes uncovered during the audit

## Technical Requirements

1. **Security hardening audit:** Re-verify CSP headers across all 4 surfaces, zero third-party scripts in Wallet Signer, zero raw keys in WebView/agent env/logs, no-redirect/allowlist guards in external x402 adapter, `tx.oncomplete` atomic commit checks, and clean secret scanning across all Phase 38 diffs.
2. **`v6.0.0` → Phase 38 migration check:** Verify clean upgrade with disposable `v6.0.0` fixtures covering `.aos-vault.json` (including legacy `backupVerified: false`), IndexedDB `primary_v1` → v2 multi-wallet migration, existing `orders` records, and `v6.0.0` API backward compatibility.
3. **Documentation & invariant verification:** Confirm Apache-2.0 headers on all new files, root version strictly `6.0.0`, Draft PR `#647` untouched, zero private operational runbook material inside the public repo, and `agent-os/shared-memory/bus.jsonl` untracked/ignored.
4. **Before-and-after visual archival:** Pair final "after" screenshots (`1280×900` desktop + `390×844` mobile) for Wallet, Launch, Marketplace, Services, Shared Orders, and Desktop Wallet with the "before" baseline and Experience Lab reference.
5. **Codex handover package (`docs/phase-38/codex-handover.md`):**
   - Complete sprint and PR inventory (`docs/phase-38-plan` + `38.0.0`–`38.0.12`).
   - Final exact-head CI results and commit references.
   - Before-and-after desktop & mobile screenshots inventory.
   - Security and migration assessment.
   - Remaining external dependencies (Fizzl Pay items for Frits, Windows signing, Apple Developer enrollment, macOS notarization, signed updater credentials, `W01–W15` status).
   - Updated release-readiness evidence ledger.
   - Explicit statement halting before `v6.1.0` versioning, tagging, publishing, or announcing.

### C.1 API Contract Trace

N/A — hardening, migration verification, and handover sprint; introduces no new API endpoints. Verifies backward compatibility of existing `v6.0.0` APIs, `R-23` pagination envelopes, and safe `error.message` parsing across all modified surfaces.

## UX Requirements

- Confirm consistent typography, navigation (`Launch | Marketplace | Services | Wallet`), `Browse only` `$0` badge, and calm Experience Lab visual polish across every surface at desktop and mobile.

### C.2 Form Completeness Gate

- Spot-verify final critical forms (Unlock, Restore, Launch Pairing, Marketplace Creator, Services Checkout, Shared Orders Recovery, Desktop Approval) for disabled-while-busy button states, draft retention on error, and clean inline errors.

### Accessibility (WCAG 2.1 AA)

- Confirm zero open automated WCAG 2.1 AA regressions from Sprint `38.0.11`; keep human AT and physical device observations accurately labeled in the handover.

## Security Controls

- Verify zero credentials, private paths, or private operational runbook details exist in git history or handover docs.
- Confirm Draft PR `#647` remains frozen and untouched (`isDraft: true`, unchanged commit `d6fddc2e`).
- Confirm zero Mainnet expenditure and zero unapproved external communications occurred.

## Regression Coverage

- Full `npm run verify-all`, `npm run typecheck-scripts`, `npx tsc -b`, `cargo test` (`apps/desktop/src-tauri`), `npm run verify-prompt-and-readme`, and GitHub dependency audits green on final commit.

## Acceptance Criteria

1. Full security hardening and `v6.0.0` migration verification pass cleanly with zero regressions.
2. Complete before-and-after desktop (`1280×900`) and mobile (`390×844`) screenshot sets are archived and indexed.
3. `docs/phase-38/codex-handover.md` and `release-evidence-ledger.md` cover every required item honestly.
4. Root version remains `6.0.0`; **no** `v6.1.0` tag, release PR, publication, or announcement created.

## Definition of Done

- All 13 sprint PRs merged cleanly with green CI.
- Handover presented to user for Codex independent review and final fix sprint.
- Stopped cleanly at the pre-release boundary.

## Agent Assignment

| Role | Accountable Work |
|---|---|
| Release Readiness Lead | Inventory, migration check, `codex-handover.md`, final evidence ledger |
| Security Engineer | Final hardening & secret/boundary audit |
| Accessibility Specialist | Final WCAG regression sign-off & honest AT gap table |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Bumping version to `6.1.0`, tagging, or publishing | Explicitly prohibited | Stop and await Codex review + owner approval |
| Public announcement of `v6.1.0` | Explicitly prohibited | Held until Gate 3 owner authorization |
| Merging or modifying Draft PR `#647` | Frozen | Preserve `#647` untouched |
