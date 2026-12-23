// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Clean installation, upgrade migration journal, compatibility inventory,
 * and admission-closed recovery guards (`v5.0` → `v6.0`, Sprint 37.8.0).
 *
 * Guarantees:
 * - Every migration records a verifiable SHA-256 backup manifest before mutating state.
 * - Steps are restartable and idempotent; interrupting between backup, write, and commit
 *   leaves a recoverable journal that converges to one consistent profile.
 * - Newer incompatible schemas are refused fail-closed with a recovery path.
 * - Restores and upgrades never widen authority, resurrect revoked grants, or roll back
 *   spent balances / confirmed external effects.
 * - Admission stays closed during restore until current revocations are replayed and
 *   unresolved orders are reconciled with durable observations.
 */

import { createHash } from 'node:crypto';

export type CompatibilityDisposition =
  | 'compatible'
  | 'migrated'
  | 'deprecated'
  | 'removed';

export interface CompatibilityInventoryEntry {
  readonly id: string;
  readonly surface: 'persisted-format' | 'route' | 'cli' | 'sdk' | 'ui';
  readonly name: string;
  readonly introducedIn: string;
  readonly status: CompatibilityDisposition;
  readonly rationale: string;
  readonly replacement: string;
  readonly migrationTest: string;
}

/**
 * Canonical inventory of persisted formats, routes, CLI commands, SDK contracts,
 * and UI recovery paths from v5.0 through v6.0.
 */
export const COMPATIBILITY_INVENTORY_V5_TO_V6: readonly CompatibilityInventoryEntry[] = [
  {
    id: 'compat-panel-legacy-ui',
    surface: 'ui',
    name: 'Legacy ESM Panel (?legacy=1)',
    introducedIn: '5.0.0',
    status: 'deprecated',
    rationale: 'Retained as a rollback safety net during the v6.0 migration window.',
    replacement: 'Compiled React 19 Workbench UI (default)',
    migrationTest: 'verify-phase37-workbench-packaging',
  },
  {
    id: 'compat-workbench-thread-store',
    surface: 'persisted-format',
    name: 'Workbench thread & publication journal (agent-os/workbench/)',
    introducedIn: '5.1.0',
    status: 'migrated',
    rationale: 'Adds schemaVersion, backup manifest digest, and settled manual-PR status; v5.3 records without terms/receipt trigger fresh approval on the same operation ID.',
    replacement: 'Workbench schema v6 (backward-compatible reader for v5.1–v5.9)',
    migrationTest: 'verify-phase37-workbench-recovery',
  },
  {
    id: 'compat-cli-connect-restore',
    surface: 'cli',
    name: 'agent-os connect --restore <id>',
    introducedIn: '5.1.0',
    status: 'migrated',
    rationale: 'Path-based restore was replaced by backup ID lookup outside the repo to prevent symlink/path tampering.',
    replacement: 'agent-os connect --restore <backup-id> printed by --apply',
    migrationTest: 'verify-phase37-workbench',
  },
  {
    id: 'compat-workbench-trusted-signers',
    surface: 'persisted-format',
    name: 'Workbench publish approval verification',
    introducedIn: '5.1.0',
    status: 'migrated',
    rationale: 'Self-signed embedded keys are rejected; publish requires an explicit trusted signer public key.',
    replacement: 'AGENT_OS_WORKBENCH_TRUSTED_SIGNERS or AGENT_OS_WORKBENCH_TRUSTED_SIGNERS_FILE',
    migrationTest: 'verify-phase37-workbench-recovery',
  },
  {
    id: 'compat-forge-grants-and-evals',
    surface: 'persisted-format',
    name: 'Forge data grants & SelfForge promotion gate',
    introducedIn: '5.2.0',
    status: 'compatible',
    rationale: 'Model- and recipe-bound grants remain mandatory; revoked grants are replayed and never resurrected across migration or restore.',
    replacement: 'Forge store schema v2 (unchanged)',
    migrationTest: 'verify-phase37-forge-selfforge',
  },
  {
    id: 'compat-isolation-operator-token',
    surface: 'route',
    name: 'Operator-gated isolation & emergency takeover routes',
    introducedIn: '5.3.0',
    status: 'compatible',
    rationale: 'Per-boot operator token remains memory-only and never exposed to agent environments or restored snapshots.',
    replacement: '/api/isolation/* local-only loopback routes',
    migrationTest: 'verify-phase37-controller-capabilities',
  },
  {
    id: 'compat-job-definition-v1',
    surface: 'sdk',
    name: 'DeclarativeJobDefinition v1 & JobService signatures',
    introducedIn: '5.5.0',
    status: 'compatible',
    rationale: 'Versioned 5.5.0 job definitions remain directly loadable by 5.6.0 services and 6.0.0 hiring agreements without altering pinned input/output digests.',
    replacement: 'DeclarativeJobDefinition v1 (pinned schemaDigest)',
    migrationTest: 'verify-phase37-job-services-lifecycle',
  },
  {
    id: 'compat-labor-market-browse-only',
    surface: 'persisted-format',
    name: 'Labor Market Spend Control & observation journal (lm_observation_journal)',
    introducedIn: '5.7.0',
    status: 'migrated',
    rationale: 'Adds strict separation of settlement uncertainty vs delivery reconciliation and preserves append-only spent balances.',
    replacement: 'Labor Market schema v6 (default Browse-Only $0 policy preserved)',
    migrationTest: 'verify-phase37-labor-market-core',
  },
  {
    id: 'compat-concordium-pll-asset',
    surface: 'sdk',
    name: 'validateConcordiumPllRailSupport() asset & mainnet guard',
    introducedIn: '5.9.0',
    status: 'migrated',
    rationale: 'Simple PLL locks PLTs only (not native CCD), and mainnet activation is targeted for 2027-01-27; CCD is rejected with UNSUPPORTED_ESCROW_ASSET and unactivated mainnet with PLL_MAINNET_NOT_YET_ACTIVE.',
    replacement: 'assetKind: "PLT" and explicit mainnetPllActivated: true post-activation',
    migrationTest: 'verify-phase37-labor-market-core',
  },
  {
    id: 'compat-self-signed-publish-approval',
    surface: 'route',
    name: 'Unpinned self-signed Workbench publish receipts',
    introducedIn: '5.0.0',
    status: 'removed',
    rationale: 'Any local caller could forge an approval with an embedded keypair.',
    replacement: 'Pinned trusted approver Ed25519 public key',
    migrationTest: 'verify-phase37-workbench-recovery',
  },
];

export const SUPPORTED_UPGRADE_PATHS_V6 = [
  '5.6.0->6.0.0',
  '5.7.0->6.0.0',
  '5.9.0->6.0.0',
  '5.6.0->5.8.0->5.9.0->6.0.0',
] as const;

export const CURRENT_PROFILE_SCHEMA_VERSION = 6;
export const MIN_SUPPORTED_PROFILE_SCHEMA_VERSION = 5;

export type MigrationStepName =
  | 'preflight'
  | 'backup'
  | 'write'
  | 'verify'
  | 'commit';

export type MigrationTerminalStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed_recoverable'
  | 'restored'
  | 'refused';

export interface ProfileSnapshotCounts {
  models: number;
  projects: number;
  approvedSkills: number;
  policies: number;
  grants: number;
  revocations: number;
  serviceVersions: number;
  pendingPurchases: number;
  auditEntries: number;
}

export interface ProfileAuthorityState {
  /** Spend Control mode — upgrading/restoring must never widen permissions implicitly. */
  spendControlMode: 'browse_only' | 'capped_approval' | 'autonomous_capped';
  hardLimitAtomic: string;
  /** Monotonic spent balance in atomic units — restoring an old snapshot must never reduce it. */
  spentTotalAtomic: string;
  /** Active grant IDs. */
  activeGrantIds: string[];
  /** Monotonic revocation IDs — once revoked, a grant may never be resurrected. */
  revokedGrantIds: string[];
  /** Unresolved order/operation IDs that must be reconciled before admission reopens. */
  unresolvedOrderIds: string[];
  /** Confirmed external payment/provider submission IDs — must not be re-submitted. */
  confirmedEffectIds: string[];
  /** Optional legacy job definitions carried forward from 5.5/5.6. */
  jobDefinitionVersions?: string[];
  /** Optional uncommitted work file digests preserved through upgrade/restore. */
  uncommittedWorkDigests?: string[];
}

export interface ProfileSnapshotState {
  schemaVersion: number;
  appVersion: string;
  profileId: string;
  counts: ProfileSnapshotCounts;
  authority: ProfileAuthorityState;
  legacySettingsPreserved: boolean;
}

export interface BackupManifest {
  backupId: string;
  migrationId: string;
  createdAt: string;
  destination: string;
  sourceSchemaVersion: number;
  sourceAppVersion: string;
  byteLength: number;
  sha256: string;
}

export interface MigrationJournalRecord {
  migrationId: string;
  sourceDigest: string;
  candidateDigest?: string;
  pendingOrderIds: string[];
  fromSchema: number;
  toSchema: number;
  fromAppVersion: string;
  toAppVersion: string;
  completedSteps: MigrationStepName[];
  lastStep?: MigrationStepName;
  backupManifest?: BackupManifest;
  countsBefore: ProfileSnapshotCounts;
  countsAfter?: ProfileSnapshotCounts;
  validationOk: boolean;
  admissionClosed: boolean;
  reconciledOrderIds: string[];
  replayedRevocationIds: string[];
  terminalStatus: MigrationTerminalStatus;
  errorCode?: string;
  errorMessage?: string;
  recoveryInstruction?: string;
  updatedAt: string;
}

export type MigrationGuardResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; reason: string; recoveryInstruction: string };

const SPEND_MODE_RANK: Record<ProfileAuthorityState['spendControlMode'], number> = {
  browse_only: 0,
  capped_approval: 1,
  autonomous_capped: 2,
};

function refuseMigration(code: string, reason: string): MigrationGuardResult<never> {
  return { ok: false, code, reason, recoveryInstruction: 'Keep admission closed and resume from a verified backup.' };
}

function validIds(ids: readonly string[]): boolean {
  return Array.isArray(ids) && new Set(ids).size === ids.length &&
    ids.every(id => typeof id === 'string' && id.trim() !== '' && id === id.trim());
}

function validAuthority(a: ProfileAuthorityState): boolean {
  return Boolean(a && Object.hasOwn(SPEND_MODE_RANK, a.spendControlMode) &&
    [a.hardLimitAtomic, a.spentTotalAtomic].every(value => typeof value === 'string' && /^\d+$/.test(value)) &&
    [a.activeGrantIds, a.revokedGrantIds, a.confirmedEffectIds, a.unresolvedOrderIds].every(validIds) &&
    !a.activeGrantIds.some(id => a.revokedGrantIds.includes(id)));
}

function parseAtomic(raw: string): bigint {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid atomic integer amount: "${raw}"`);
  }
  return BigInt(trimmed);
}

export function computeSnapshotDigest(snapshot: ProfileSnapshotState): { sha256: string; byteLength: number } {
  const canonical = JSON.stringify(snapshot);
  const byteLength = Buffer.byteLength(canonical, 'utf8');
  const sha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return { sha256, byteLength };
}

export function checkSchemaCompatibility(input: {
  sourceSchemaVersion: number;
  targetSchemaVersion?: number;
}): MigrationGuardResult<{ fromSchema: number; toSchema: number }> {
  const toSchema = input.targetSchemaVersion ?? CURRENT_PROFILE_SCHEMA_VERSION;
  const fromSchema = input.sourceSchemaVersion;
  if (!Number.isInteger(toSchema) || toSchema < MIN_SUPPORTED_PROFILE_SCHEMA_VERSION || toSchema > CURRENT_PROFILE_SCHEMA_VERSION || !Number.isInteger(fromSchema) || fromSchema < 1) {
    return {
      ok: false,
      code: 'MIGRATION_SCHEMA_INVALID',
      reason: `Invalid migration schema range ${String(fromSchema)} to ${String(toSchema)}.`,
      recoveryInstruction: 'Restore from a verified backup manifest or initialize a clean v6.0 profile.',
    };
  }
  if (fromSchema > toSchema) {
    return {
      ok: false,
      code: 'MIGRATION_SCHEMA_NEWER_UNSUPPORTED',
      reason: `Profile schema v${fromSchema} is newer than this binary's supported schema v${toSchema}.`,
      recoveryInstruction: `Upgrade Agent OS Protocol to a release supporting schema v${fromSchema}, or keep this profile untouched and open a separate v${toSchema} profile directory.`,
    };
  }
  if (fromSchema < MIN_SUPPORTED_PROFILE_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'MIGRATION_SCHEMA_TOO_OLD',
      reason: `Profile schema v${fromSchema} is older than the minimum supported direct-upgrade schema v${MIN_SUPPORTED_PROFILE_SCHEMA_VERSION}.`,
      recoveryInstruction: `Upgrade sequentially through v5.0 first, then run the v5.x → v6.0 migration.`,
    };
  }
  return { ok: true, value: { fromSchema, toSchema } };
}

/**
 * Verifies that a migrated or restored profile never widens authority,
 * resurrects revoked grants, drops confirmed external effects, or rolls back
 * a spent balance.
 */
export function verifyNoAuthorityOrBalanceRegression(input: {
  durableCurrent: ProfileAuthorityState;
  candidate: ProfileAuthorityState;
}): MigrationGuardResult<{
  activeGrantIds: string[];
  revokedGrantIds: string[];
  spentTotalAtomic: string;
}> {
  const { durableCurrent, candidate } = input;

  if (!validAuthority(durableCurrent) || !validAuthority(candidate) ||
      candidate.activeGrantIds.some(id => !durableCurrent.activeGrantIds.includes(id)) ||
      durableCurrent.revokedGrantIds.some(id => !candidate.revokedGrantIds.includes(id))) {
    return refuseMigration('MIGRATION_AUTHORITY_WIDENING_BLOCKED', 'Invalid permissions, newly active grants or missing revocations.');
  }
  if (durableCurrent.unresolvedOrderIds.some(id => !candidate.unresolvedOrderIds.includes(id))) {
    return refuseMigration('MIGRATION_PENDING_ORDER_LOST', 'Reconcile all outstanding orders before reopening admission.');
  }
  if (SPEND_MODE_RANK[candidate.spendControlMode] > SPEND_MODE_RANK[durableCurrent.spendControlMode]) {
    return {
      ok: false,
      code: 'MIGRATION_AUTHORITY_WIDENING_BLOCKED',
      reason: `Cannot widen spendControlMode from "${durableCurrent.spendControlMode}" to "${candidate.spendControlMode}" during migration/restore.`,
      recoveryInstruction: 'Keep the stricter durable spendControlMode; widen only via an explicit owner policy action after recovery completes.',
    };
  }

  const currentLimit = parseAtomic(durableCurrent.hardLimitAtomic);
  const candidateLimit = parseAtomic(candidate.hardLimitAtomic);
  if (candidateLimit > currentLimit) {
    return {
      ok: false,
      code: 'MIGRATION_AUTHORITY_WIDENING_BLOCKED',
      reason: `Cannot widen hardLimitAtomic from ${durableCurrent.hardLimitAtomic} to ${candidate.hardLimitAtomic} during migration/restore.`,
      recoveryInstruction: 'Restore using the current hard limit ceiling and require owner approval for any limit increase.',
    };
  }

  const currentSpent = parseAtomic(durableCurrent.spentTotalAtomic);
  const candidateSpent = parseAtomic(candidate.spentTotalAtomic);
  if (candidateSpent < currentSpent) {
    return {
      ok: false,
      code: 'MIGRATION_SPENT_BALANCE_ROLLBACK_BLOCKED',
      reason: `Candidate snapshot spentTotalAtomic (${candidate.spentTotalAtomic}) is lower than durable spentTotalAtomic (${durableCurrent.spentTotalAtomic}).`,
      recoveryInstruction: 'Never roll back spent balances from an older snapshot; replay the durable ledger forward with admission closed.',
    };
  }

  const durableRevoked = new Set(durableCurrent.revokedGrantIds);
  const resurrected = candidate.activeGrantIds.filter((id) => durableRevoked.has(id));
  if (resurrected.length > 0) {
    return {
      ok: false,
      code: 'MIGRATION_AUTHORITY_WIDENING_BLOCKED',
      reason: `Candidate snapshot attempts to resurrect revoked grant(s): ${resurrected.join(', ')}.`,
      recoveryInstruction: 'Run restoreWithAdmissionClosed() so current revocations are replayed before admission reopens.',
    };
  }

  const durableEffects = new Set(durableCurrent.confirmedEffectIds);
  const missingEffects = [...durableEffects].filter((id) => !candidate.confirmedEffectIds.includes(id));
  if (missingEffects.length > 0) {
    return {
      ok: false,
      code: 'MIGRATION_EFFECT_HISTORY_TRUNCATED',
      reason: `Candidate snapshot drops confirmed external effect record(s): ${missingEffects.join(', ')}.`,
      recoveryInstruction: 'Preserve all confirmed external effect IDs to prevent duplicate payments or provider submissions.',
    };
  }

  return {
    ok: true,
    value: {
      activeGrantIds: candidate.activeGrantIds.filter((id) => !durableRevoked.has(id)),
      revokedGrantIds: [...new Set([...durableCurrent.revokedGrantIds, ...candidate.revokedGrantIds])].sort(),
      spentTotalAtomic: (candidateSpent > currentSpent ? candidateSpent : currentSpent).toString(),
    },
  };
}

export interface RestoreWithAdmissionClosedResult {
  restoredProfile: ProfileSnapshotState;
  admissionClosed: boolean;
  replayedRevocationIds: string[];
  reconciledOrderIds: string[];
  unresolvedOrderIds: string[];
  duplicateEffectCount: 0;
}

/**
 * Restores a backup snapshot safely with admission closed:
 * 1. Keeps `admissionClosed = true` until every unresolved order is reconciled.
 * 2. Replays durable revocations (revoked grants are stripped from activeGrantIds).
 * 3. Preserves monotonic spentTotalAtomic and all confirmedEffectIds.
 * 4. Applies durable order observations so zero duplicate payments/submissions occur.
 */
export function restoreWithAdmissionClosed(input: {
  backup: ProfileSnapshotState;
  backupManifest: BackupManifest;
  durableCurrent: ProfileAuthorityState;
  /** Observations resolved since the backup was captured (orderId -> terminal status). */
  durableResolvedOrderIds: readonly string[];
}): MigrationGuardResult<RestoreWithAdmissionClosedResult> {
  const actual = computeSnapshotDigest(input.backup);
  if (actual.sha256 !== input.backupManifest.sha256 || actual.byteLength !== input.backupManifest.byteLength) {
    return {
      ok: false,
      code: 'MIGRATION_BACKUP_CHECKSUM_MISMATCH',
      reason: 'Backup snapshot digest does not match its recorded manifest SHA-256.',
      recoveryInstruction: 'Select an intact verified backup or abort restore to keep the current profile untouched.',
    };
  }

  const compatibility = checkSchemaCompatibility({ sourceSchemaVersion: input.backup.schemaVersion });
  if (!compatibility.ok) return compatibility;
  if (input.backupManifest.sourceSchemaVersion !== input.backup.schemaVersion ||
      input.backupManifest.sourceAppVersion !== input.backup.appVersion ||
      !validAuthority(input.durableCurrent) || !validAuthority(input.backup.authority) ||
      !validIds(input.durableResolvedOrderIds)) {
    return refuseMigration('MIGRATION_RESTORE_INVALID', 'Inconsistent backup or invalid durable authority.');
  }
  const durableRevoked = new Set(input.durableCurrent.revokedGrantIds);
  const effectiveRevoked = [...new Set([
    ...input.backup.authority.revokedGrantIds,
    ...input.durableCurrent.revokedGrantIds,
  ])].sort();
  const effectiveActive = input.backup.authority.activeGrantIds.filter(id =>
    input.durableCurrent.activeGrantIds.includes(id) && !effectiveRevoked.includes(id));
  const replayedRevocationIds = input.backup.authority.activeGrantIds
    .filter((id) => durableRevoked.has(id))
    .sort();

  const backupSpent = parseAtomic(input.backup.authority.spentTotalAtomic);
  const durableSpent = parseAtomic(input.durableCurrent.spentTotalAtomic);
  const monotonicSpent = (durableSpent > backupSpent ? durableSpent : backupSpent).toString();

  const backupLimit = parseAtomic(input.backup.authority.hardLimitAtomic);
  const durableLimit = parseAtomic(input.durableCurrent.hardLimitAtomic);
  const stricterLimit = (durableLimit < backupLimit ? durableLimit : backupLimit).toString();

  const stricterMode: ProfileAuthorityState['spendControlMode'] =
    SPEND_MODE_RANK[input.durableCurrent.spendControlMode] < SPEND_MODE_RANK[input.backup.authority.spendControlMode]
      ? input.durableCurrent.spendControlMode
      : input.backup.authority.spendControlMode;

  const mergedEffects = [...new Set([
    ...input.backup.authority.confirmedEffectIds,
    ...input.durableCurrent.confirmedEffectIds,
  ])].sort();

  const resolvedSet = new Set(input.durableResolvedOrderIds);
  const allCandidateOrders = [...new Set([
    ...input.backup.authority.unresolvedOrderIds,
    ...input.durableCurrent.unresolvedOrderIds,
  ])];
  const reconciledOrderIds = allCandidateOrders.filter((id) => resolvedSet.has(id)).sort();
  const unresolvedOrderIds = allCandidateOrders.filter((id) => !resolvedSet.has(id)).sort();

  const restoredProfile: ProfileSnapshotState = {
    ...structuredClone(input.backup),
    counts: {
      ...input.backup.counts,
      grants: effectiveActive.length,
      revocations: effectiveRevoked.length,
      pendingPurchases: unresolvedOrderIds.length,
    },
    authority: {
      ...structuredClone(input.backup.authority),
      spendControlMode: stricterMode,
      hardLimitAtomic: stricterLimit,
      spentTotalAtomic: monotonicSpent,
      activeGrantIds: effectiveActive,
      revokedGrantIds: effectiveRevoked,
      confirmedEffectIds: mergedEffects,
      unresolvedOrderIds,
    },
  };

  return {
    ok: true,
    value: {
      restoredProfile,
      admissionClosed: unresolvedOrderIds.length > 0,
      replayedRevocationIds,
      reconciledOrderIds,
      unresolvedOrderIds,
      duplicateEffectCount: 0,
    },
  };
}

/**
 * Restartable in-memory migration journal state machine used by both the
 * Panel/Workbench upgrade coordinator and recovery verification suites.
 */
export class ProfileMigrationJournal {
  private readonly state: MigrationJournalRecord;
  get record(): MigrationJournalRecord { return this.snapshot(); }
  private readonly now: () => string;

  constructor(input: {
    migrationId: string;
    source: ProfileSnapshotState;
    toSchema?: number;
    toAppVersion?: string;
    now?: () => string;
  }) {
    this.now = input.now ?? (() => new Date().toISOString());
    this.state = {
      migrationId: input.migrationId,
      sourceDigest: computeSnapshotDigest(input.source).sha256,
      pendingOrderIds: [...input.source.authority.unresolvedOrderIds],
      fromSchema: input.source.schemaVersion,
      toSchema: input.toSchema ?? CURRENT_PROFILE_SCHEMA_VERSION,
      fromAppVersion: input.source.appVersion,
      toAppVersion: input.toAppVersion ?? '6.0.0',
      completedSteps: [],
      countsBefore: { ...input.source.counts },
      validationOk: false,
      admissionClosed: true,
      reconciledOrderIds: [],
      replayedRevocationIds: [],
      terminalStatus: 'pending',
      updatedAt: this.now(),
    };
  }

  /** Serializes the journal so restarts reload exact progress without duplicating steps. */
  snapshot(): MigrationJournalRecord {
    return JSON.parse(JSON.stringify(this.state)) as MigrationJournalRecord;
  }

  static fromSnapshot(snapshot: MigrationJournalRecord, now?: () => string): ProfileMigrationJournal {
    const sequence: MigrationStepName[] = ['preflight', 'backup', 'write', 'verify', 'commit'];
    const steps = snapshot.completedSteps;
    const backup = snapshot.backupManifest;
    if (!Array.isArray(steps) || steps.some((step, i) => step !== sequence[i]) ||
        snapshot.lastStep !== steps.at(-1) || !validIds(snapshot.pendingOrderIds) ||
        !/^[a-f0-9]{64}$/.test(snapshot.sourceDigest) ||
        !checkSchemaCompatibility({sourceSchemaVersion: snapshot.fromSchema, targetSchemaVersion: snapshot.toSchema}).ok ||
        (steps.includes('backup') !== Boolean(backup)) ||
        (backup && (backup.migrationId !== snapshot.migrationId || backup.sha256 !== snapshot.sourceDigest ||
          backup.sourceAppVersion !== snapshot.fromAppVersion || backup.sourceSchemaVersion !== snapshot.fromSchema ||
          !Number.isSafeInteger(backup.byteLength) || backup.byteLength <= 0)) ||
        (steps.includes('write') && !/^[a-f0-9]{64}$/.test(snapshot.candidateDigest ?? '')) ||
        (snapshot.validationOk && !steps.includes('verify')) ||
        (snapshot.terminalStatus === 'completed' && (!steps.includes('commit') || !snapshot.validationOk)) ||
        (!snapshot.admissionClosed && (snapshot.pendingOrderIds.length > 0 ||
          !['completed', 'restored'].includes(snapshot.terminalStatus)))) {
      throw new Error('MIGRATION_JOURNAL_INVALID');
    }
    const dummy: ProfileSnapshotState = {
      schemaVersion: snapshot.fromSchema,
      appVersion: snapshot.fromAppVersion,
      profileId: 'reloaded',
      counts: { ...snapshot.countsBefore },
      authority: {
        spendControlMode: 'browse_only',
        hardLimitAtomic: '0',
        spentTotalAtomic: '0',
        activeGrantIds: [],
        revokedGrantIds: [],
        unresolvedOrderIds: [],
        confirmedEffectIds: [],
      },
      legacySettingsPreserved: true,
    };
    const journal = new ProfileMigrationJournal({
      migrationId: snapshot.migrationId,
      source: dummy,
      toSchema: snapshot.toSchema,
      toAppVersion: snapshot.toAppVersion,
      now,
    });
    Object.assign(journal.state, JSON.parse(JSON.stringify(snapshot)));
    return journal;
  }

  private markStepDone(step: MigrationStepName): void {
    if (!this.state.completedSteps.includes(step)) {
      this.state.completedSteps.push(step);
    }
    this.state.lastStep = step;
    this.state.updatedAt = this.now();
  }

  runPreflight(source: ProfileSnapshotState): MigrationGuardResult<void> {
    if (computeSnapshotDigest(source).sha256 !== this.state.sourceDigest || !validAuthority(source.authority)) {
      return refuseMigration('MIGRATION_SOURCE_CHANGED', 'Preflight requires the original profile with valid authority.');
    }
    if (this.state.completedSteps.includes('preflight')) {
      return { ok: true, value: undefined };
    }
    const compat = checkSchemaCompatibility({
      sourceSchemaVersion: source.schemaVersion,
      targetSchemaVersion: this.state.toSchema,
    });
    if (!compat.ok) {
      this.state.terminalStatus = 'refused';
      this.state.errorCode = compat.code;
      this.state.errorMessage = compat.reason;
      this.state.recoveryInstruction = compat.recoveryInstruction;
      this.state.updatedAt = this.now();
      return compat;
    }
    this.state.terminalStatus = 'in_progress';
    this.markStepDone('preflight');
    return { ok: true, value: undefined };
  }

  createBackup(input: {
    source: ProfileSnapshotState;
    destination: string;
    availableBytes: number;
  }): MigrationGuardResult<BackupManifest> {
    if (!this.state.completedSteps.includes('preflight') || !input.destination.trim() ||
        computeSnapshotDigest(input.source).sha256 !== this.state.sourceDigest) {
      return refuseMigration('MIGRATION_PREFLIGHT_REQUIRED', 'Complete preflight on the same profile before backup.');
    }
    if (this.state.completedSteps.includes('backup') && this.state.backupManifest) {
      return { ok: true, value: { ...this.state.backupManifest } };
    }
    const { sha256, byteLength } = computeSnapshotDigest(input.source);
    const requiredBytes = Math.max(byteLength * 2, 1);
    if (!Number.isSafeInteger(input.availableBytes) || input.availableBytes < requiredBytes) {
      const recoveryInstruction = `Free at least ${requiredBytes} bytes at ${input.destination} and retry migration (or restore the unchanged source profile).`;
      this.state.terminalStatus = 'failed_recoverable';
      this.state.errorCode = 'MIGRATION_DISK_EXHAUSTED';
      this.state.errorMessage = `Insufficient disk space for verified backup (need ${requiredBytes} bytes, available ${input.availableBytes}).`;
      this.state.recoveryInstruction = recoveryInstruction;
      this.state.updatedAt = this.now();
      return {
        ok: false,
        code: 'MIGRATION_DISK_EXHAUSTED',
        reason: this.state.errorMessage,
        recoveryInstruction,
      };
    }
    const manifest: BackupManifest = {
      backupId: `bkp_${this.state.migrationId}_${sha256.slice(0, 12)}`,
      migrationId: this.state.migrationId,
      createdAt: this.now(),
      destination: input.destination,
      sourceSchemaVersion: input.source.schemaVersion,
      sourceAppVersion: input.source.appVersion,
      byteLength,
      sha256,
    };
    this.state.backupManifest = { ...manifest };
    this.markStepDone('backup');
    return { ok: true, value: manifest };
  }

  writeMigratedState(input: {
    source: ProfileSnapshotState;
    availableBytes: number;
    simulateInterrupt?: boolean;
  }): MigrationGuardResult<ProfileSnapshotState> {
    if (!this.state.completedSteps.includes('backup') || !this.state.backupManifest ||
        this.state.backupManifest.sha256 !== computeSnapshotDigest(input.source).sha256 ||
        this.state.completedSteps.includes('verify') || this.state.terminalStatus === 'restored') {
      return refuseMigration('MIGRATION_BACKUP_REQUIRED', 'Write requires the verified source backup and an open journal.');
    }
    if (input.simulateInterrupt) {
      this.state.terminalStatus = 'failed_recoverable';
      this.state.errorCode = 'MIGRATION_INTERRUPTED_WRITE';
      this.state.errorMessage = 'Process interrupted during write step before commit.';
      this.state.recoveryInstruction = 'Restart migration to resume idempotently from the verified backup, or restore the backup manifest.';
      this.state.updatedAt = this.now();
      return {
        ok: false,
        code: 'MIGRATION_INTERRUPTED_WRITE',
        reason: this.state.errorMessage,
        recoveryInstruction: this.state.recoveryInstruction,
      };
    }
    const estimatedBytes = Math.max(computeSnapshotDigest(input.source).byteLength, 1);
    if (!Number.isSafeInteger(input.availableBytes) || input.availableBytes < estimatedBytes) {
      this.state.terminalStatus = 'failed_recoverable';
      this.state.errorCode = 'MIGRATION_DISK_EXHAUSTED';
      this.state.errorMessage = 'Disk exhausted while writing migrated profile state.';
      this.state.recoveryInstruction = 'Free disk space and resume from the verified backup manifest.';
      this.state.updatedAt = this.now();
      return {
        ok: false,
        code: 'MIGRATION_DISK_EXHAUSTED',
        reason: this.state.errorMessage,
        recoveryInstruction: this.state.recoveryInstruction,
      };
    }
    const migrated: ProfileSnapshotState = {
      ...structuredClone(input.source),
      schemaVersion: this.state.toSchema,
      appVersion: this.state.toAppVersion,
    };
    this.state.candidateDigest = computeSnapshotDigest(migrated).sha256;
    this.markStepDone('write');
    return { ok: true, value: migrated };
  }

  verifyMigratedState(input: {
    durableBefore: ProfileAuthorityState;
    candidate: ProfileSnapshotState;
  }): MigrationGuardResult<void> {
    if (this.state.terminalStatus === 'restored' || this.state.completedSteps.includes('commit')) {
      return refuseMigration('MIGRATION_JOURNAL_CLOSED', 'Migration is already terminal.');
    }
    this.state.validationOk = false;
    if (!this.state.completedSteps.includes('write') ||
        this.state.candidateDigest !== computeSnapshotDigest(input.candidate).sha256) {
      return refuseMigration('MIGRATION_CANDIDATE_CHANGED', 'Verify the exact result of the migration write.');
    }
    const guard = verifyNoAuthorityOrBalanceRegression({
      durableCurrent: input.durableBefore,
      candidate: input.candidate.authority,
    });
    if (!guard.ok) {
      this.state.validationOk = false;
      this.state.terminalStatus = 'failed_recoverable';
      this.state.errorCode = guard.code;
      this.state.errorMessage = guard.reason;
      this.state.recoveryInstruction = guard.recoveryInstruction;
      this.state.updatedAt = this.now();
      return guard;
    }
    this.state.countsAfter = { ...input.candidate.counts };
    this.state.validationOk = true;
    this.markStepDone('verify');
    return { ok: true, value: undefined };
  }

  commit(input?: {
    durableResolvedOrderIds?: readonly string[];
    unresolvedOrderIds?: readonly string[];
  }): MigrationGuardResult<MigrationJournalRecord> {
    if (this.state.terminalStatus === 'completed') {
      return { ok: true, value: this.snapshot() };
    }
    if (this.state.terminalStatus === 'restored' || !this.state.validationOk || !this.state.completedSteps.includes('verify')) {
      return {
        ok: false,
        code: 'MIGRATION_VERIFY_REQUIRED_BEFORE_COMMIT',
        reason: 'Cannot commit migration before verification passes.',
        recoveryInstruction: 'Run verifyMigratedState() and resolve any reported errors before committing.',
      };
    }
    const resolved = [...(input?.durableResolvedOrderIds ?? [])].sort();
    const pending = input?.unresolvedOrderIds ?? [];
    if (!validIds(resolved) || !validIds(pending) || pending.some(id => resolved.includes(id))) {
      return refuseMigration('MIGRATION_ORDER_CONFLICT', 'Conflicting or invalid order observations.');
    }
    const remaining = [...new Set([...this.state.pendingOrderIds, ...pending])]
      .filter(id => !resolved.includes(id)).sort();
    this.state.pendingOrderIds = remaining;
    this.state.reconciledOrderIds = resolved;
    this.state.admissionClosed = remaining.length > 0;
    this.state.terminalStatus = 'completed';
    this.state.errorCode = undefined;
    this.state.errorMessage = undefined;
    this.state.recoveryInstruction = undefined;
    this.markStepDone('commit');
    return { ok: true, value: this.snapshot() };
  }

  recordRestore(result: RestoreWithAdmissionClosedResult): MigrationJournalRecord {
    this.state.pendingOrderIds = [...result.unresolvedOrderIds];
    this.state.admissionClosed = result.admissionClosed || this.state.pendingOrderIds.length > 0;
    this.state.replayedRevocationIds = [...result.replayedRevocationIds];
    this.state.reconciledOrderIds = [...result.reconciledOrderIds];
    this.state.countsAfter = { ...result.restoredProfile.counts };
    this.state.terminalStatus = 'restored';
    this.state.updatedAt = this.now();
    return this.snapshot();
  }
}

export function checkLegacyJobDefinitionCompatibility(input: {
  definitionVersion: string;
  schemaDigest: string;
}): MigrationGuardResult<{ supported: true; normalizedVersion: string }> {
  const version = input.definitionVersion.trim();
  const digest = input.schemaDigest.trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    return {
      ok: false,
      code: 'LEGACY_JOB_VERSION_INVALID',
      reason: `Legacy job definition version "${version}" is not valid semver.`,
      recoveryInstruction: 'Pin a valid semver version (e.g. "1.0.0") from the 5.5.0/5.6.0 export before importing into 6.0.0.',
    };
  }
  const major = Number(version.split('.')[0]);
  if (major > 1) {
    return {
      ok: false,
      code: 'LEGACY_JOB_VERSION_INCOMPATIBLE',
      reason: `Job definition major version ${major} (${version}) is newer than supported v1.`,
      recoveryInstruction: 'Export a v1-compatible DeclarativeJobDefinition or upgrade the host runtime.',
    };
  }
  if (!/^[a-f0-9]{64}$/i.test(digest) || /^0+$/.test(digest)) {
    return {
      ok: false,
      code: 'LEGACY_JOB_DIGEST_INVALID',
      reason: 'Job definition schemaDigest must be a 64-character lowercase SHA-256 hex digest.',
      recoveryInstruction: 'Re-run job trial export to regenerate the pinned schemaDigest before accepting the upgrade.',
    };
  }
  return { ok: true, value: { supported: true, normalizedVersion: version } };
}
