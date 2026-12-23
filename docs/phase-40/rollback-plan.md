<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Migration, Recovery & Rollback Plan (`v6.3.0`)

[Phase overview](README.md) · [Architecture](architecture.md) · [Legacy Deletion Register](legacy-deletion-register.md) · [Installed Acceptance Matrix](installed-acceptance-matrix.md)

## 1. Non-Destructive Copy-Before-Mutate Migration

1. **Snapshot before upgrade:** Before touching any profile from `6.2.x`, `6.0.0`, or `5.6.0` (`D13`/`W15`), copy the profile directory to a versioned snapshot (`<profile>-backup-pre-6.3.0-<timestamp>`) and verify checksums.
2. **Closed work admission:** During migration and verification, automated loops, scheduled tasks, background agents, and spending authority stay **closed / locked**.
3. **Preserved invariants:** Keep Agent IDs, existing grants **strictly within their original scope** (zero silent consent expansion), `DecisionReceipt`s, user-defined services/jobs, and model bindings intact.
4. **Atomic verification gate:** Mark the migrated profile active only after schema checks, task/receipt counts, and vault reference integrity pass.
5. **Interrupted & repeated migration safety:** Killing the app mid-migration leaves the original profile untouched and marks the partial copy inactive. On next launch, offer `Recheck copy` or `Restore snapshot` (with work paused) rather than silently retrying or corrupting state.

## 2. Downgrade Protection (Strict Profile-Version Boundary)

- **Never feed a newer incompatible profile to an older binary.** Each profile writes a forward-checked `profileSchemaVersion`.
- If an operator must roll back to a prior release binary (`v6.2.x` or `v6.0.0`), the documented restore procedure restores the pre-upgrade snapshot into an isolated profile directory and verifies it with work admission closed before explicitly reopening.
- Prior published installers (`v6.0.0`–`v6.2.x`) and provenance remain preserved on GitHub Releases outside the `6.3.0` bundle for disaster recovery.

## 3. Modern Self-Contained Startup Repair (`DESK-03`)

Even if the local Node sidecar fails to spawn, crashes repeatedly, or stalls beyond `10s`:
- The Tauri bootstrap shell renders a self-contained modern repair screen (zero dependency on `agent-os-panel/`).
- Displays `New work: Blocked`, `Profile: Untouched`, `Wallet: Locked in repair mode`, and reference `DESK-03`.
- Provides `Retry startup` (single-instance lock prevents duplicate sidecars), `Restore snapshot`, and `Export sanitized diagnostics` (redacted of secrets/keys/private files).

## 4. Phased Cutover vs. Deletion Rollback

- **During Sprint `40.0.1`–`40.0.8`:** Unified shell develops behind verified feature/entry controls while rollback rehearsals run against disposable snapshots.
- **Cutover PR (`40.0.9` PR A):** Switches default entry to unified desktop only after independent review accepts migration and rollback evidence.
- **Deletion PR (`40.0.9` PR B):** Removes `agent-os-panel/` bundling and `/?legacy=1` after cutover verification passes; proves repair and restore operate using modern components exclusively.
