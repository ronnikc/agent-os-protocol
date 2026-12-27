// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.1 — Isolated Pure-Data Desktop Profile Migration & Recovery Engine (`DEL-09`).
 *
 * Security & data-safety invariants:
 * - Strictly zero HTML, DOM, or classic `agent-os-panel/` UI imports.
 * - Copy-before-mutate: snapshots the original profile with SHA-256 checksums before any write.
 * - Closed work admission: migration and snapshot restore ALWAYS keep automated work closed
 *   and wallet authority locked until explicit verification and operator reopen.
 * - Zero vault decryption: encrypted wallet vault files and OS Keychain references are copied
 *   verbatim as opaque bytes without ever decrypting or re-keying them.
 * - Zero silent consent expansion: fresh profiles default to `learningEnabled: false`, and
 *   migrated profiles retain exact prior consent flags and scoped grants verbatim.
 * - Forward schema guard: refuses newer incompatible `profileSchemaVersion` profiles on downgrade
 *   (`MIGRATION_SCHEMA_NEWER_UNSUPPORTED`) without modifying the source directory.
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { normalizeLegacyOutboxRecord, type ProjectOutboxRecord } from '@agent-os-protocol/protocol-core';

export const CURRENT_PROFILE_SCHEMA_VERSION = 3;
export const MIGRATION_ERROR_CODE_NEWER_SCHEMA = 'MIGRATION_SCHEMA_NEWER_UNSUPPORTED';
export const MIGRATION_ERROR_CODE_CHECKSUM_MISMATCH = 'MIGRATION_SNAPSHOT_CHECKSUM_MISMATCH';

export type DetectedProfileLine =
  | '5.6.0'
  | '6.0.0'
  | '6.2.x'
  | `6.${number}.${number}`
  | `7.${number}.${number}`
  | 'newer_unsupported'
  | 'fresh';

export interface RestoredProfileReconciliationResult {
  ok: boolean;
  profileDir: string;
  projectsFileFound: boolean;
  normalizedCount: number;
  legacyVerifiedCount: number;
  reconciliationRequiredIds: string[];
  externalActionRollbackNote: string;
}

export interface ProfileCounts {
  agents: number;
  tasks: number;
  receipts: number;
  services: number;
  grants: number;
  vaultFiles: number;
}

export interface ProfileInspection {
  sourceDir: string;
  detectedLine: DetectedProfileLine;
  profileSchemaVersion: number;
  compatible: boolean;
  errorCode?: string;
  counts: ProfileCounts;
  learningEnabled: boolean;
  walletLocked: true;
  fileCount: number;
  manifestSha256: string;
}

export interface SnapshotManifest {
  schema: 'agent-os-profile-snapshot/v1';
  createdAt: string;
  sourceDir: string;
  sourceLine: DetectedProfileLine;
  sourceSchemaVersion: number;
  files: Record<string, string>;
  manifestSha256: string;
}

export interface MigrationResult {
  ok: boolean;
  status: 'completed' | 'interrupted' | 'refused_downgrade' | 'failed';
  errorCode?: string;
  message: string;
  workAdmission: 'closed';
  walletState: 'locked';
  newGrants: 'none';
  originalUntouched: boolean;
  snapshotDir?: string;
  targetDir?: string;
  verifiedCounts?: ProfileCounts;
  profileSchemaVersion?: number;
}

export interface RestoreSnapshotResult {
  ok: boolean;
  status: 'restored' | 'checksum_failed' | 'missing_manifest';
  workAdmission: 'closed';
  walletState: 'locked';
  restoredFiles: number;
  restoreDir: string;
  message: string;
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256String(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function computeFileChecksums(rootDir: string): { files: Record<string, string>; manifestSha256: string } {
  const absRoot = resolve(rootDir);
  const files: Record<string, string> = Object.create(null);
  for (const full of walkFiles(absRoot)) {
    const rel = relative(absRoot, full).replace(/\\/g, '/');
    files[rel] = sha256Buffer(readFileSync(full));
  }
  const canonical = JSON.stringify(
    Object.keys(files)
      .sort()
      .map((k) => [k, files[k]]),
  );
  return { files, manifestSha256: sha256String(canonical) };
}

function safeReadJson(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function countJsonlLines(filePath: string): number {
  if (!existsSync(filePath)) return 0;
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean).length;
}

/**
 * Pure read-only profile inspector. Never writes to `sourceDir` and never decrypts vault files.
 */
export function inspectProfileSource(sourceDir: string): ProfileInspection {
  const absDir = resolve(sourceDir);
  const { files, manifestSha256 } = computeFileChecksums(absDir);
  const filePaths = Object.keys(files);

  const meta = safeReadJson(join(absDir, 'profile-meta.json'));
  const workbench = safeReadJson(join(absDir, 'workbench', 'workbench.json'));
  const consent = safeReadJson(join(absDir, 'learning-consent.json'));
  const grantsJson = safeReadJson(join(absDir, 'grants.json'));
  const agentsJson = safeReadJson(join(absDir, 'agents.json'));
  const servicesJson = safeReadJson(join(absDir, 'services.json'));

  const explicitSchema = typeof meta?.profileSchemaVersion === 'number' ? meta.profileSchemaVersion : undefined;
  const appVersion = typeof meta?.appVersion === 'string' ? meta.appVersion : '';

  const recentLine = /^(?:6\.[3-9]\.\d+|7\.\d+\.\d+)$/.test(appVersion)
    ? (appVersion as DetectedProfileLine)
    : undefined;
  let profileSchemaVersion = explicitSchema ?? 0;
  let detectedLine: DetectedProfileLine = 'fresh';

  if (filePaths.length === 0) {
    detectedLine = 'fresh';
    profileSchemaVersion = CURRENT_PROFILE_SCHEMA_VERSION;
  } else if (explicitSchema !== undefined && explicitSchema > CURRENT_PROFILE_SCHEMA_VERSION) {
    detectedLine = 'newer_unsupported';
    profileSchemaVersion = explicitSchema;
  } else if (explicitSchema === CURRENT_PROFILE_SCHEMA_VERSION || (explicitSchema === undefined && recentLine)) {
    detectedLine = recentLine ?? '6.3.0';
    profileSchemaVersion = CURRENT_PROFILE_SCHEMA_VERSION;
  } else if (explicitSchema === 2 || appVersion.startsWith('6.2.') || appVersion.startsWith('6.1.')) {
    detectedLine = '6.2.x';
    profileSchemaVersion = 2;
  } else if (explicitSchema === 1 || appVersion.startsWith('6.0.')) {
    detectedLine = '6.0.0';
    profileSchemaVersion = 1;
  } else if (appVersion.startsWith('5.6.') || workbench || existsSync(join(absDir, 'tasks.jsonl'))) {
    detectedLine = '5.6.0';
    profileSchemaVersion = 0;
  } else {
    detectedLine = '6.2.x';
    profileSchemaVersion = 2;
  }

  const vaultFiles = filePaths.filter((p) => p.endsWith('.aos-vault.json') || p.includes('wallet-vault')).length;
  const counts: ProfileCounts = {
    agents: Array.isArray(agentsJson?.agents) ? agentsJson.agents.length : 0,
    tasks: countJsonlLines(join(absDir, 'tasks.jsonl'))
      + (Array.isArray(workbench?.threads) ? workbench.threads.length : 0),
    receipts: countJsonlLines(join(absDir, 'decision-receipts.jsonl')),
    services: Array.isArray(servicesJson?.services) ? servicesJson.services.length : 0,
    grants: Array.isArray(grantsJson?.grants) ? grantsJson.grants.length : 0,
    vaultFiles,
  };

  // Fresh profiles strictly start with learning OFF; existing profiles retain exact saved consent.
  const learningEnabled = detectedLine === 'fresh' ? false : Boolean(consent?.learningEnabled === true);
  const compatible = detectedLine !== 'newer_unsupported';

  return {
    sourceDir: absDir,
    detectedLine,
    profileSchemaVersion,
    compatible,
    errorCode: compatible ? undefined : MIGRATION_ERROR_CODE_NEWER_SCHEMA,
    counts,
    learningEnabled,
    walletLocked: true,
    fileCount: filePaths.length,
    manifestSha256,
  };
}

function insideSource(source: string, target: string): boolean {
  const rel = relative(resolve(source), resolve(target));
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

/**
 * Copy-before-mutate snapshot with full SHA-256 manifest verification.
 */
export function snapshotProfileBeforeUpgrade(
  sourceDir: string,
  backupRoot: string,
  timestampLabel = new Date().toISOString().replace(/[:.]/g, '-'),
): { snapshotDir: string; manifest: SnapshotManifest } {
  const inspection = inspectProfileSource(sourceDir);
  const safeName = basename(inspection.sourceDir).replace(/[^A-Za-z0-9._-]/g, '_') || 'profile';
  if (insideSource(inspection.sourceDir, backupRoot)) throw new Error('Choose a backup directory outside the source profile.');
  mkdirSync(backupRoot, { recursive: true });
  const safeLabel = timestampLabel.replace(/[^A-Za-z0-9._-]/g, '_');
  // Never reuse a snapshot, including two retries in the same clock tick.
  const snapshotDir = mkdtempSync(join(resolve(backupRoot), `${safeName}-backup-${safeLabel}-`));
  const payloadDir = join(snapshotDir, 'files');
  mkdirSync(payloadDir, { recursive: true });

  const { files, manifestSha256 } = computeFileChecksums(inspection.sourceDir);
  for (const rel of Object.keys(files)) {
    const src = join(inspection.sourceDir, rel);
    const dst = join(payloadDir, rel);
    mkdirSync(resolve(dst, '..'), { recursive: true });
    copyFileSync(src, dst);
  }

  // Verify copied snapshot matches source checksums byte-for-byte
  const verified = computeFileChecksums(payloadDir);
  if (verified.manifestSha256 !== manifestSha256) {
    throw new Error(`${MIGRATION_ERROR_CODE_CHECKSUM_MISMATCH}: Snapshot checksum verification failed`);
  }

  const manifest: SnapshotManifest = {
    schema: 'agent-os-profile-snapshot/v1',
    createdAt: new Date().toISOString(),
    sourceDir: inspection.sourceDir,
    sourceLine: inspection.detectedLine,
    sourceSchemaVersion: inspection.profileSchemaVersion,
    files: verified.files,
    manifestSha256: verified.manifestSha256,
  };
  writeFileSync(join(snapshotDir, 'snapshot-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { snapshotDir, manifest };
}

/**
 * Non-destructive copy-before-mutate upgrade of supported profiles to schema v3.
 * Never modifies `sourceDir`; writes to a staging copy first and only activates after verification.
 */
export function migrateProfileCopyBeforeMutate(opts: {
  sourceDir: string;
  targetDir: string;
  backupRoot: string;
  simulateInterruptAfterFiles?: number;
}): MigrationResult {
  const inspection = inspectProfileSource(opts.sourceDir);
  if (!inspection.compatible) {
    return {
      ok: false,
      status: 'refused_downgrade',
      errorCode: MIGRATION_ERROR_CODE_NEWER_SCHEMA,
      message: `Profile schema v${inspection.profileSchemaVersion} is newer than supported v${CURRENT_PROFILE_SCHEMA_VERSION}. Upgrade the application or restore a compatible snapshot into an isolated directory.`,
      workAdmission: 'closed',
      walletState: 'locked',
      newGrants: 'none',
      originalUntouched: true,
    };
  }

  const targetAbs = resolve(opts.targetDir);
  const stagingDir = `${targetAbs}.staging`;
  if (insideSource(opts.sourceDir, targetAbs) || insideSource(opts.sourceDir, stagingDir)
      || insideSource(opts.sourceDir, opts.backupRoot) || existsSync(stagingDir) || existsSync(targetAbs)) {
    return {
      ok: false, status: 'interrupted', message: 'Keep the existing copy. Choose an unused destination.',
      workAdmission: 'closed', walletState: 'locked', newGrants: 'none', originalUntouched: true,
    };
  }
  const { snapshotDir, manifest } = snapshotProfileBeforeUpgrade(opts.sourceDir, opts.backupRoot);
  mkdirSync(resolve(stagingDir, '..'), { recursive: true });
  mkdirSync(stagingDir);

  const relFiles = Object.keys(manifest.files).sort();
  let copiedCount = 0;

  for (const rel of relFiles) {
    if (
      typeof opts.simulateInterruptAfterFiles === 'number'
      && copiedCount >= opts.simulateInterruptAfterFiles
    ) {
      writeFileSync(
        join(stagingDir, '.migration-state.json'),
        JSON.stringify(
          {
            status: 'interrupted',
            active: false,
            workAdmission: 'closed',
            walletState: 'locked',
            originalUntouched: true,
            snapshotDir,
            copiedFiles: copiedCount,
            totalFiles: relFiles.length,
          },
          null,
          2,
        ),
        'utf8',
      );
      const afterSource = computeFileChecksums(opts.sourceDir);
      return {
        ok: false,
        status: 'interrupted',
        message: 'Upgrade was interrupted before completion. Your original profile is untouched. Recheck copy or restore snapshot while work stays paused.',
        workAdmission: 'closed',
        walletState: 'locked',
        newGrants: 'none',
        originalUntouched: afterSource.manifestSha256 === inspection.manifestSha256,
        snapshotDir,
        targetDir: stagingDir,
      };
    }

    const src = join(snapshotDir, 'files', rel);
    const dst = join(stagingDir, rel);
    mkdirSync(resolve(dst, '..'), { recursive: true });
    // Vault files are copied verbatim — never decrypted or mutated.
    copyFileSync(src, dst);
    copiedCount++;
  }

  // Write forward-checked schema descriptor & preserve exact prior learning consent (zero silent expansion)
  const existingConsent = safeReadJson(join(stagingDir, 'learning-consent.json'));
  const migratedConsent = {
    // Preserve scoped opt-ins, revocations and other restrictions added after v6.3.
    ...existingConsent,
    learningEnabled: inspection.detectedLine === 'fresh' ? false : Boolean(existingConsent?.learningEnabled === true),
    memoryCaptureEnabled: inspection.detectedLine === 'fresh' ? false : Boolean(existingConsent?.memoryCaptureEnabled === true),
    weightTrainingEnabled: inspection.detectedLine === 'fresh' ? false : Boolean(existingConsent?.weightTrainingEnabled === true),
    exclusions: Array.isArray(existingConsent?.exclusions)
      ? existingConsent.exclusions
      : ['private-work', 'keys', 'passphrases', 'receipts', 'unapproved-files'],
    migratedFromLine: inspection.detectedLine,
    silentExpansion: false,
  };
  writeFileSync(join(stagingDir, 'learning-consent.json'), JSON.stringify(migratedConsent, null, 2), 'utf8');

  const sourceMeta = safeReadJson(join(stagingDir, 'profile-meta.json'));
  const migratedMeta = {
    ...(typeof sourceMeta?.appVersion === 'string' ? { appVersion: sourceMeta.appVersion } : {}),
    profileSchemaVersion: CURRENT_PROFILE_SCHEMA_VERSION,
    migratedFromLine: inspection.detectedLine,
    migratedFromSchemaVersion: inspection.profileSchemaVersion,
    migratedAt: new Date().toISOString(),
    snapshotDir,
    workAdmission: 'closed',
    walletLocked: true,
    active: true,
  };
  writeFileSync(join(stagingDir, 'profile-meta.json'), JSON.stringify(migratedMeta, null, 2), 'utf8');

  // Publish the verified directory with one rename. Partial copies must never be active targets.
  const targetInspection = inspectProfileSource(stagingDir);
  const originalUntouched = computeFileChecksums(opts.sourceDir).manifestSha256 === inspection.manifestSha256;
  const staged = computeFileChecksums(stagingDir);
  const unchanged = relFiles.every(rel => rel === 'learning-consent.json' || rel === 'profile-meta.json'
    || manifest.files[rel] === staged.files[rel]);
  if (!originalUntouched || !unchanged || targetInspection.profileSchemaVersion !== CURRENT_PROFILE_SCHEMA_VERSION
      || JSON.stringify(inspection.counts) !== JSON.stringify(targetInspection.counts) || existsSync(targetAbs)) {
    return {
      ok: false, status: 'failed', errorCode: MIGRATION_ERROR_CODE_CHECKSUM_MISMATCH,
      message: 'Profile verification failed. The staging copy is inactive.',
      workAdmission: 'closed', walletState: 'locked', newGrants: 'none', originalUntouched, snapshotDir,
    };
  }
  if (!reconcileRestoredProfileOutbox(stagingDir).ok) {
    return {
      ok: false, status: 'failed', message: 'Project evidence is unreadable. The upgrade copy remains inactive.',
      workAdmission: 'closed', walletState: 'locked', newGrants: 'none', originalUntouched, snapshotDir,
    };
  }
  renameSync(stagingDir, targetAbs);

  return {
    ok: true,
    status: 'completed',
    message: `Profile upgraded cleanly from ${inspection.detectedLine} to schema v${CURRENT_PROFILE_SCHEMA_VERSION}. Work admission remains closed until verified.`,
    workAdmission: 'closed',
    walletState: 'locked',
    newGrants: 'none',
    originalUntouched,
    snapshotDir,
    targetDir: targetAbs,
    verifiedCounts: targetInspection.counts,
    profileSchemaVersion: CURRENT_PROFILE_SCHEMA_VERSION,
  };
}

/**
 * Restore a pre-upgrade snapshot into an isolated recovery directory with checksum verification
 * and work admission closed.
 */
export function restoreProfileSnapshot(opts: {
  snapshotDir: string;
  restoreDir: string;
}): RestoreSnapshotResult {
  const snapAbs = resolve(opts.snapshotDir);
  const restoreAbs = resolve(opts.restoreDir);
  const manifestPath = join(snapAbs, 'snapshot-manifest.json');
  const payloadDir = join(snapAbs, 'files');

  if (!existsSync(manifestPath) || !existsSync(payloadDir)) {
    return {
      ok: false,
      status: 'missing_manifest',
      workAdmission: 'closed',
      walletState: 'locked',
      restoredFiles: 0,
      restoreDir: restoreAbs,
      message: 'Snapshot manifest is missing or unreadable.',
    };
  }

  const manifest = safeReadJson(manifestPath) as unknown as SnapshotManifest | null;
  if (!manifest || manifest.schema !== 'agent-os-profile-snapshot/v1' || !manifest.files
      || !Number.isInteger(manifest.sourceSchemaVersion) || manifest.sourceSchemaVersion > CURRENT_PROFILE_SCHEMA_VERSION
      || typeof manifest.manifestSha256 !== 'string') {
    return {
      ok: false,
      status: 'missing_manifest',
      workAdmission: 'closed',
      walletState: 'locked',
      restoredFiles: 0,
      restoreDir: restoreAbs,
      message: 'Snapshot manifest format is invalid.',
    };
  }

  const verified = computeFileChecksums(payloadDir);
  const files = Object.keys(verified.files);
  const stage = restoreAbs + '.staging';
  const failure = (message: string): RestoreSnapshotResult => ({
    ok: false, status: 'checksum_failed', workAdmission: 'closed', walletState: 'locked',
    restoredFiles: 0, restoreDir: restoreAbs, message,
  });
  if (verified.manifestSha256 !== manifest.manifestSha256 || files.length !== Object.keys(manifest.files).length
      || files.some(rel => manifest.files[rel] !== verified.files[rel])) {
    return failure('Snapshot files and checksums must match the complete manifest.');
  }
  if (existsSync(restoreAbs) || existsSync(stage)) return failure('Select an unused recovery directory.');
  mkdirSync(resolve(stage, '..'), { recursive: true });
  mkdirSync(stage);
  for (const rel of files) {
    const dst = join(stage, rel);
    mkdirSync(resolve(dst, '..'), { recursive: true });
    copyFileSync(join(payloadDir, rel), dst);
  }
  if (computeFileChecksums(stage).manifestSha256 !== manifest.manifestSha256 || existsSync(restoreAbs)) {
    return failure('Recovery copy verification failed. The copy is inactive.');
  }
  if (!reconcileRestoredProfileOutbox(stage).ok) {
    return failure('Project evidence is unreadable. The recovery copy remains inactive.');
  }
  renameSync(stage, restoreAbs);
  const restoredFiles = files.length;

  return {
    ok: true,
    status: 'restored',
    workAdmission: 'closed',
    walletState: 'locked',
    restoredFiles,
    restoreDir: restoreAbs,
    message: `Restored ${restoredFiles} verified file(s) from snapshot with work admission closed and wallet locked. Database restore never reverses external payments or public GitHub PRs.`,
  };
}

/**
 * Phase 48 Sprint 48.0.4 — Reconciles a migrated or snapshot-restored Desktop profile's
 * `desktop-projects.json` store:
 * - Preserves legacy `verified_tests_passed: true` records strictly as `legacy_worker_reported`
 *   (never `aos_verified`).
 * - Flags any in-flight work unit (active runtime session or pending publish intent) with
 *   `reconciliation_required: true`.
 * - Explicitly discloses that local database rollback never reverses completed payments or
 *   public GitHub PRs.
 */
export function reconcileRestoredProfileOutbox(profileDir: string): RestoredProfileReconciliationResult {
  const absDir = resolve(profileDir);
  const candidates = [
    join(absDir, 'workbench', 'desktop-projects.json'),
    join(absDir, 'desktop-projects.json'),
  ];
  const projectsPath = candidates.find((p) => existsSync(p));
  const externalActionRollbackNote =
    'Database snapshot restore preserves local profile state only and never reverses external actions such as completed payments or public GitHub PRs.';

  if (!projectsPath) {
    return {
      ok: true,
      profileDir: absDir,
      projectsFileFound: false,
      normalizedCount: 0,
      legacyVerifiedCount: 0,
      reconciliationRequiredIds: [],
      externalActionRollbackNote,
    };
  }

  const parsed = safeReadJson(projectsPath);
  if (!parsed || (parsed.outbox !== undefined && (!Array.isArray(parsed.outbox)
      || parsed.outbox.some(o => !o || typeof o.operation_id !== 'string')))) {
    return {
      ok: false,
      profileDir: absDir,
      projectsFileFound: true,
      normalizedCount: 0,
      legacyVerifiedCount: 0,
      reconciliationRequiredIds: [],
      externalActionRollbackNote,
    };
  }

  let normalizedCount = 0;
  let legacyVerifiedCount = 0;
  const reconciliationRequiredIds: string[] = [];

  const updatedOutbox = ((parsed.outbox ?? []) as ProjectOutboxRecord[]).map((raw) => {
    const normalized = normalizeLegacyOutboxRecord(raw);
    normalizedCount++;
    if (normalized.evidence?.verification_provenance === 'legacy_worker_reported') {
      legacyVerifiedCount++;
    }
    const hasInFlightExternal = Boolean(
      normalized.reconciliation_required ||
      (normalized.workbench_publish_op_id && !normalized.pr_url) ||
      (normalized.status === 'active' && normalized.runtime_session_id),
    );
    if (hasInFlightExternal) {
      reconciliationRequiredIds.push(normalized.operation_id);
      return {
        ...normalized,
        reconciliation_required: true,
      };
    }
    return normalized;
  });

  const tmpPath = `${projectsPath}.reconcile.tmp`;
  if (normalizedCount && JSON.stringify(parsed.outbox) !== JSON.stringify(updatedOutbox)) {
    writeFileSync(tmpPath, JSON.stringify({ ...parsed, outbox: updatedOutbox }, null, 2),
      { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmpPath, projectsPath);
  }

  return {
    ok: true,
    profileDir: absDir,
    projectsFileFound: true,
    normalizedCount,
    legacyVerifiedCount,
    reconciliationRequiredIds,
    externalActionRollbackNote,
  };
}

/**
 * Redact secrets, tokens, passphrases, keys, and local private paths from DESK-03 diagnostic exports.
 */
export function sanitizeDiagnosticsText(raw: string): string {
  return String(raw ?? '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(aosop_|aos_|sk-|ghp_|gho_|xai-)[A-Za-z0-9_-]{6,}\b/gi, '[REDACTED_TOKEN]')
    .replace(/((?:passphrase|password|secret|privateKey|signingKey|seed|mnemonic|apiKey|token)\s*[:=]\s*["']?)([^"'\s,}]+)/gi, '$1[REDACTED]')
    .replace(/([A-Za-z]:\\Users\\[^\\\s]+|\/Users\/[^/\s]+|\/home\/[^/\s]+)/g, '[REDACTED_HOME]');
}

export function buildSanitizedDiagnostics(input: {
  reference?: string;
  platform: string;
  bootPhase: string;
  sidecarAttempts: number;
  profileState: string;
  rawError?: string;
}): Record<string, unknown> {
  return {
    schema: 'agent-os-sanitized-diagnostics/v1',
    reference: input.reference ?? 'DESK-03',
    generatedAt: new Date().toISOString(),
    platform: input.platform,
    bootPhase: input.bootPhase,
    sidecarAttempts: input.sidecarAttempts,
    profileState: input.profileState,
    workAdmission: 'closed',
    walletState: 'locked',
    sanitizedError: sanitizeDiagnosticsText(input.rawError ?? ''),
    secretsIncluded: false,
  };
}
