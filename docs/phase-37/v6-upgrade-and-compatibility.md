<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# v5.0 to v6.0 Upgrade, Compatibility Inventory and Safe Recovery

**Target Release:** v6.0.0 (Sprint 37.8.0 / AO-37H)  
**Repository License:** Apache-2.0  
**Legacy Fallback:** `?legacy=1` remains preserved during the v6.0 migration window.

## 1. Major-Version Decision

The move from `v5.9.0` to `v6.0.0` consolidates the Workbench, Forge, Isolation, Hybrid Lobbies, Job Trials, Reusable Agent Services, Labor Market, and Model Provenance releases behind one verified migration contract. Breaking or narrowed behaviors introduced between `5.0.0` and `5.9.0` are explicitly recorded below with their replacements and automated tests.

## 2. Compatibility Inventory (`5.0` → `6.0`)

Canonical machine-readable source: `COMPATIBILITY_INVENTORY_V5_TO_V6` in [`packages/protocol-core/src/upgrade-migration.ts`](../../packages/protocol-core/src/upgrade-migration.ts).

| ID | Surface | Contract | Since | Status | Replacement / Notes | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| `compat-panel-legacy-ui` | UI | Legacy ESM Panel (`?legacy=1`) | 5.0.0 | Deprecated | Compiled React 19 Workbench UI is default; `?legacy=1` retained for rollback. | `verify-phase37-workbench-packaging` |
| `compat-workbench-thread-store` | Persisted | Workbench thread & publication journal (`agent-os/workbench/`) | 5.1.0 | Migrated | Schema v6 reader handles v5.1–v5.9 records; missing terms/receipt require fresh approval on same operation ID. | `verify-phase37-workbench-recovery` |
| `compat-cli-connect-restore` | CLI | `agent-os connect --restore <id>` | 5.1.0 | Migrated | Accepts backup ID printed by `--apply` (outside repo, symlink-safe). | `verify-phase37-workbench` |
| `compat-workbench-trusted-signers` | Persisted | Workbench publish approval verification | 5.1.0 | Migrated | Requires `AGENT_OS_WORKBENCH_TRUSTED_SIGNERS` or `_FILE` (or `AGENT_OS_APPROVER_PUBKEY_PEM`). | `verify-phase37-workbench-recovery` |
| `compat-forge-grants-and-evals` | Persisted | Forge data grants & SelfForge promotion gate | 5.2.0 | Compatible | Revoked grants are replayed and never resurrected across restore. | `verify-phase37-forge-selfforge` |
| `compat-isolation-operator-token` | Route | Operator-gated isolation & emergency takeover routes | 5.3.0 | Compatible | Per-boot operator token remains memory-only and never exposed to agents. | `verify-phase37-controller-capabilities` |
| `compat-job-definition-v1` | SDK | `DeclarativeJobDefinition` v1 & `JobService` signatures | 5.5.0 | Compatible | Directly loadable by v5.6 services and v6.0 hiring agreements with pinned `schemaDigest`. | `verify-phase37-job-services-lifecycle` |
| `compat-labor-market-browse-only` | Persisted | Spend Control & `lm_observation_journal` | 5.7.0 | Migrated | Default Browse-Only `$0` preserved; monotonic spent balances enforced. | `verify-phase37-labor-market-core` |
| `compat-concordium-pll-asset` | SDK | `validateConcordiumPllRailSupport()` | 5.9.0 | Migrated | Simple PLL locks **`PLT` only** (`CCD` fails `UNSUPPORTED_ESCROW_ASSET`); live `ccd:mainnet` requires explicit `mainnetPllActivated: true` (otherwise `PLL_MAINNET_NOT_YET_ACTIVE`, Jan 27, 2027 target). | `verify-phase37-labor-market-core` |
| `compat-self-signed-publish-approval` | Route | Unpinned self-signed Workbench publish receipts | 5.0.0 | Removed | Replaced by pinned trusted approver Ed25519 public key. | `verify-phase37-workbench-recovery` |

## 3. Supported Upgrade Matrix

Supported paths checked by `SUPPORTED_UPGRADE_PATHS_V6`:

- Direct: `5.6.0 → 6.0.0`, `5.7.0 → 6.0.0`, `5.9.0 → 6.0.0`
- Sequential: `5.6.0 → 5.8.0 → 5.9.0 → 6.0.0`

## 4. Platform Fixture & Evidence Status

| Platform / Architecture | Automated Fixture Status | Installed Manual Rehearsal (`W01–W13`) |
| --- | --- | --- |
| Windows x64 | Covered by `verify-phase37-workbench-recovery` and GitHub CI (`windows-latest`) | Deferred post-`v6.0.0` per owner decision (`#727`) |
| Linux x64 | Covered by `verify-phase37-workbench-recovery` and GitHub CI (`ubuntu-latest`) | Deferred post-`v6.0.0` per owner decision (`#727`) |
| macOS Apple Silicon (arm64) | Packaging checks covered by `verify-phase37-workbench-packaging` | Deferred post-`v6.0.0` per owner decision (`#727`) |
| macOS Intel (x64) | Packaging checks covered by `verify-phase37-workbench-packaging` | Deferred post-`v6.0.0` per owner decision (`#727`) |

## 5. Recoverable Migration Journal & Safe Restore Guarantees

Every profile migration executed through `ProfileMigrationJournal` follows five restartable steps: `preflight → backup → write → verify → commit`.

1. **Verified backup before mutation**: Computes canonical `byteLength` and `sha256`, failing closed with `MIGRATION_DISK_EXHAUSTED` if free space is insufficient.
2. **Newer schema refusal**: Profiles with `schemaVersion > 6` fail closed with `MIGRATION_SCHEMA_NEWER_UNSUPPORTED` and preserve the profile untouched.
3. **No authority widening**: `verifyNoAuthorityOrBalanceRegression()` blocks any upgrade/restore that widens `spendControlMode`, raises `hardLimitAtomic`, or resurrects revoked grants (`MIGRATION_AUTHORITY_WIDENING_BLOCKED`).
4. **No spent-balance rollback or effect loss**: Rejects `spentTotalAtomic` decreases (`MIGRATION_SPENT_BALANCE_ROLLBACK_BLOCKED`) and dropped `confirmedEffectIds` (`MIGRATION_EFFECT_HISTORY_TRUNCATED`).
5. **Admission-closed restore**: `restoreWithAdmissionClosed()` validates the backup manifest SHA-256, keeps `admissionClosed = true` while any order remains unresolved, replays durable revocations, preserves monotonic spent totals, and ensures zero duplicate external effects.
6. **Legacy fallback**: Starting the Panel with `?legacy=1` continues to render the legacy ESM UI while inspecting or recovering a Workbench profile.

### Node PLL adapter migration for the major candidate

A lock submission returns `prepared`. Call `verifyLockFinality` and supply an observed commitment through the adapter before attempting settlement. A release or arbitration adapter must confirm finality and return the exact `commitmentHex` with the transaction hash. A submission alone yields `PLL_SETTLEMENT_UNCONFIRMED`. Reconcile the original transaction with the node. Never resubmit on an unknown outcome. Duplicate protection in this transport is process-local. Use a durable operation journal in the host across restarts.

Configure `arbitratorKeys` from trusted operator records keyed by the addresses in the lock. The signed arbitration terms include the original commitment, escrow ID, dispute audit digest and exact split. For RFQs, supply the named PLT, the buyer's pinned `trustedBuyerPublicKeyPem`, matching payee and network, and a fresh approval over `computeRfqAwardTermsDigest`. Legacy price-only approvals cannot authorize a lock. Ordinary native CCD transfers and sponsored payments remain separate from PLL escrow.
