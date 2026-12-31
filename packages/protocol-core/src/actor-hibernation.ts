// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 58 / Sprint 58.0.1 (`V9-14`) — Signed, Encrypted, Secret-Scrubbed Actor Hibernation Bundles.
 *
 * Security & Integrity Invariants:
 * 1. Closed-schema envelope (`agent-os/actor-hibernation-bundle/v1`) encrypted with `AES-256-GCM`
 *    (AAD bound to tenant, project, actor, checkpointGeneration, baseRevision, sourceLeaseEpoch,
 *    assignmentRevision, policyDigest, localOnly, destinationEligibility, fileManifestSha256,
 *    plaintextSha256, plaintextBytes, signerKeyId, createdAt) and signed with `Ed25519` verified
 *    strictly against independently provisioned public keys (`trustedPublicKeysById`).
 * 2. Ordered deterministic file manifest (path, type, size, sha256, executable, binary, rowCount,
 *    rowDigestsSha256) plus explicit `deletions[]`. Restores verify exact bytes, exact per-row
 *    digests, zero missing files, and zero unexpected files — failing closed with
 *    `409 SNAPSHOT_ARTIFACT_MISMATCH` even when file counts or aggregate totals match.
 * 3. Secrets, credentials, access grants, signing material, and live process handles NEVER migrate
 *    (`403 HIBERNATION_SECRET_FORBIDDEN`). Unsafe paths, `.git`, symlinks, hardlinks (`nlink > 1`),
 *    and case-insensitive path collisions fail closed before persistence and on restore.
 * 4. `local_only: true` actors refuse migration to any non-`local_desktop` worker with 0 outbound
 *    bytes (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`).
 * 5. Out-of-checkout private atomic storage (`0o700`/`0o600`, temp + fsync + rename) refuses
 *    in-checkout / `.git` / symlink / hardlink paths, retains previous verified generations on
 *    mid-checkpoint crash, and enforces monotonic anti-replay generation floors.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalDecisionJson } from './decision-receipts.js';
import { redactSensitiveText } from './guardrails.js';
import type { CoordinatorNodeTransport } from './multi-machine-queue.js';

export const ACTOR_HIBERNATION_SCHEMA_VERSION = 'agent-os/actor-hibernation-bundle/v1' as const;

export const DEFAULT_MAX_HIBERNATION_BUNDLE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_MAX_HIBERNATION_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_MAX_HIBERNATION_FILE_COUNT = 1024;

export type ActorHibernationErrorCode =
  | 'HIBERNATION_INVALID_INPUT'
  | 'HIBERNATION_SECRET_FORBIDDEN'
  | 'HIBERNATION_UNSAFE_ENTRY'
  | 'HIBERNATION_LINK_FORBIDDEN'
  | 'HIBERNATION_PATH_COLLISION'
  | 'HIBERNATION_BUNDLE_TOO_LARGE'
  | 'HIBERNATION_UNTRUSTED_SIGNER'
  | 'HIBERNATION_TAMPERED'
  | 'HIBERNATION_REPLAY_DETECTED'
  | 'HIBERNATION_STALE_INPUT'
  | 'HIBERNATION_SCOPE_MISMATCH'
  | 'HIBERNATION_DESTINATION_INELIGIBLE'
  | 'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED'
  | 'SNAPSHOT_ARTIFACT_MISMATCH'
  | 'HIBERNATION_STORAGE_UNSAFE_PATH'
  | 'HIBERNATION_NOT_FOUND'
  | 'HIBERNATION_DISK_FULL';

export class ActorHibernationError extends Error {
  constructor(
    public readonly code: ActorHibernationErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(`${code}: ${message}`);
    this.name = 'ActorHibernationError';
  }
}

export interface DestinationEligibilityPolicy {
  allowedTransports: CoordinatorNodeTransport[];
  allowedNodeIds: string[];
  requiredPolicyDigest: string;
}

export interface HibernationManifestEntry {
  path: string;
  type: 'file';
  size: number;
  sha256: string;
  executable: boolean;
  binary: boolean;
  rowCount: number;
  rowDigestsSha256: string;
}

export interface HibernationPendingGate {
  gateId: string;
  kind: 'human_approval' | 'clarification' | 'reconciliation';
  requestId: string;
  revisionDigest: string;
  summary: string;
  blockedSince: string;
}

export interface HibernationUnresolvedExternalAttempt {
  attemptId: string;
  operationId: string;
  kind: string;
  status: 'in_flight' | 'ambiguous_timeout' | 'reconciliation_required';
  startedAt: string;
  externalRef?: string;
}

export interface HibernationBundlePlaintextPayload {
  schemaVersion: typeof ACTOR_HIBERNATION_SCHEMA_VERSION;
  manifest: HibernationManifestEntry[];
  deletions: string[];
  /** Map from normalized POSIX relative path -> base64 file bytes for all files in `manifest`. */
  filesBase64: Record<string, string>;
  threadCursor: string;
  pinnedContextDigest: string;
  assignmentRevision: number;
  pendingGate: HibernationPendingGate | null;
  unresolvedExternalAttempts: HibernationUnresolvedExternalAttempt[];
  metadata: Record<string, string | number | boolean | null>;
}

export interface ActorHibernationBundleEnvelope {
  schemaVersion: typeof ACTOR_HIBERNATION_SCHEMA_VERSION;
  bundleId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  checkpointGeneration: number;
  baseRevision: string;
  sourceLeaseEpoch: number;
  assignmentRevision: number;
  policyDigest: string;
  localOnly: boolean;
  destinationEligibility: DestinationEligibilityPolicy;
  threadCursor: string;
  pinnedContextDigest: string;
  fileManifestSha256: string;
  plaintextSha256: string;
  plaintextBytes: number;
  encryption: {
    algorithm: 'aes-256-gcm';
    ivBase64: string;
    authTagBase64: string;
    ciphertextBase64: string;
    aadSha256: string;
  };
  signerKeyId: string;
  signature: string;
  secretScanPassed: true;
  credentialsExcluded: true;
  createdAt: string;
}

export interface CreateActorHibernationBundleInput {
  bundleId?: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  checkpointGeneration: number;
  baseRevision: string;
  sourceLeaseEpoch: number;
  assignmentRevision: number;
  policyDigest: string;
  localOnly: boolean;
  destinationEligibility: DestinationEligibilityPolicy;
  threadCursor: string;
  pinnedContextDigest: string;
  /** Source workspace directory to snapshot cleanly. */
  workspaceDir: string;
  /** Lease-authorized HTTP artifacts are overlaid in memory, never written to the active checkout. */
  writeArtifacts?: readonly { relPath: string; content: string }[];
  /** Explicit deleted relative paths relative to `baseRevision`. */
  deletions?: readonly string[];
  pendingGate?: HibernationPendingGate | null;
  unresolvedExternalAttempts?: readonly HibernationUnresolvedExternalAttempt[];
  metadata?: Record<string, unknown>;
  /** 32-byte AES-256-GCM symmetric encryption key (provisioned out-of-band). */
  encryptionKey: Buffer;
  signerKeyId: string;
  signerPrivateKeyPem: string;
  limits?: {
    maxBundleBytes?: number;
    maxSingleFileBytes?: number;
    maxFileCount?: number;
  };
  nowMs?: number;
}

export interface VerifyAndRestoreBundleInput {
  bundle: ActorHibernationBundleEnvelope;
  /** Clean or base-revision target directory on destination worker. */
  targetWorkspaceDir: string;
  expectedTenantId: string;
  expectedProjectId: string;
  expectedActorId: string;
  expectedBaseRevision: string;
  expectedPolicyDigest: string;
  destinationNodeId: string;
  destinationTransport: CoordinatorNodeTransport;
  /** Strictly independent minimum generation (must be > lastConsumedGeneration unless allowSameGenerationReadOnly). */
  minCheckpointGeneration?: number;
  /** Independently provisioned trusted Ed25519 public keys keyed by `signerKeyId`. */
  trustedPublicKeysById: Readonly<Record<string, string>>;
  /** 32-byte AES-256-GCM key matching the bundle. */
  encryptionKey: Buffer;
  limits?: {
    maxBundleBytes?: number;
    maxSingleFileBytes?: number;
    maxFileCount?: number;
  };
}

export interface RestoredActorHibernationResult {
  bundleId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  checkpointGeneration: number;
  baseRevision: string;
  sourceLeaseEpoch: number;
  assignmentRevision: number;
  policyDigest: string;
  localOnly: boolean;
  threadCursor: string;
  pinnedContextDigest: string;
  fileManifestSha256: string;
  manifest: HibernationManifestEntry[];
  deletions: string[];
  pendingGate: HibernationPendingGate | null;
  unresolvedExternalAttempts: HibernationUnresolvedExternalAttempt[];
  metadata: Record<string, string | number | boolean | null>;
  restoredFileCount: number;
  verifiedByteCount: number;
  verifiedRowCount: number;
}

const VALID_TRANSPORTS = new Set<CoordinatorNodeTransport>([
  'local_desktop',
  'direct_lan',
  'wireguard_mesh',
  'remote_gpu_node',
  'hosted_relay',
]);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

const FORBIDDEN_AUTHORITY_KEYS = new Set([
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'leasetoken',
  'sessionsecret',
  'sessiontoken',
  'apikey',
  'privatekey',
  'signingkey',
  'signerprivatekey',
  'encryptionkey',
  'walletgrant',
  'walletprivatekey',
  'walletseed',
  'mnemonic',
  'envsecrets',
  'credentials',
  'cookie',
  'authorization',
  'processhandle',
  'processhandles',
  'fd',
  'sockethandle',
]);

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  /\bsltl_[0-9a-f]{32,}\b/i,
  /\baosop_[0-9a-f]{32,}\b/i,
  /\baos_agt_[A-Za-z0-9_-]{16,}\b/i,
  /\b(?:PRIVATE_KEY|API_KEY|ACCESS_TOKEN|WALLET_SEED|SESSION_SECRET)\s*[:=]\s*['"]?[A-Za-z0-9+/=_-]{12,}/i,
];

const ENVELOPE_ALLOWED_KEYS = new Set([
  'schemaVersion',
  'bundleId',
  'tenantId',
  'projectId',
  'actorId',
  'checkpointGeneration',
  'baseRevision',
  'sourceLeaseEpoch',
  'assignmentRevision',
  'policyDigest',
  'localOnly',
  'destinationEligibility',
  'threadCursor',
  'pinnedContextDigest',
  'fileManifestSha256',
  'plaintextSha256',
  'plaintextBytes',
  'encryption',
  'signerKeyId',
  'signature',
  'secretScanPassed',
  'credentialsExcluded',
  'createdAt',
]);

const DEST_ELIG_ALLOWED_KEYS = new Set(['allowedTransports', 'allowedNodeIds', 'requiredPolicyDigest']);
const ENCRYPTION_ALLOWED_KEYS = new Set(['algorithm', 'ivBase64', 'authTagBase64', 'ciphertextBase64', 'aadSha256']);

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function cmpCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function computeRowDigestsSha256(buf: Buffer, binary: boolean): { rowCount: number; rowDigestsSha256: string } {
  if (binary) {
    return {
      rowCount: buf.length > 0 ? 1 : 0,
      rowDigestsSha256: sha256Hex(Buffer.concat([Buffer.from('bin:', 'utf8'), buf])),
    };
  }
  const text = buf.toString('utf8');
  if (text.length === 0) {
    return { rowCount: 0, rowDigestsSha256: sha256Hex('rows:[]') };
  }
  const rows = text.split(/\r?\n/);
  const rowHashes = rows.map((line, idx) => sha256Hex(`${idx}:${line}`));
  return {
    rowCount: rows.length,
    rowDigestsSha256: sha256Hex(`rows:${JSON.stringify(rowHashes)}`),
  };
}

export function normalizeAndValidateRelativePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 512) {
    throw new ActorHibernationError('HIBERNATION_UNSAFE_ENTRY', 'Relative path must be a non-empty string <= 512 chars.', 403);
  }
  if (rawPath.includes('\0') || /[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new ActorHibernationError('HIBERNATION_UNSAFE_ENTRY', `Control or NUL character forbidden in path "${rawPath}".`, 403);
  }
  if (rawPath.includes('\\')) {
    throw new ActorHibernationError('HIBERNATION_UNSAFE_ENTRY', `Backslash forbidden in POSIX bundle path "${rawPath}".`, 403);
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath) || rawPath.includes(':')) {
    throw new ActorHibernationError('HIBERNATION_UNSAFE_ENTRY', `Absolute, drive-prefixed, or ADS path forbidden: "${rawPath}".`, 403);
  }
  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new ActorHibernationError('HIBERNATION_UNSAFE_ENTRY', `Unsafe path segment in "${rawPath}".`, 403);
    }
    if (seg.toLowerCase() === '.git') {
      throw new ActorHibernationError('HIBERNATION_UNSAFE_ENTRY', `Git metadata path ".git" is forbidden in hibernation bundles: "${rawPath}".`, 403);
    }
    if (seg.endsWith(' ') || seg.endsWith('.')) {
      throw new ActorHibernationError('HIBERNATION_UNSAFE_ENTRY', `Trailing space or dot forbidden in path segment "${rawPath}".`, 403);
    }
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) {
      throw new ActorHibernationError('HIBERNATION_UNSAFE_ENTRY', `Reserved Windows device name forbidden in path "${rawPath}".`, 403);
    }
  }
  return segments.join('/');
}

function isSensitiveSecretPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const segments = lower.split('/');
  const base = segments[segments.length - 1] ?? '';
  if (base === '.env.example' || base === '.env.template' || base === '.env.sample') {
    return false;
  }
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base === '.npmrc' || base === '.netrc' || base === 'credentials.json' || base === 'credentials.toml') return true;
  if (base === 'id_rsa' || base === 'id_ed25519' || base === 'id_ecdsa' || base === 'id_dsa') return true;
  if (/\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(base) && !base.endsWith('.pub.pem')) return true;
  if (base.endsWith('.aos-vault.json') || (base.includes('wallet') && base.includes('vault'))) return true;
  if (segments.includes('.ssh') || segments.includes('.aws') || segments.includes('.gnupg')) return true;
  return false;
}

function assertNoSecretContent(text: string, contextLabel: string): void {
  const result = redactSensitiveText(text);
  if (result.redacted) {
    throw new ActorHibernationError(
      'HIBERNATION_SECRET_FORBIDDEN',
      `Sensitive secret or credential detected in ${contextLabel} (${result.categories.join(', ')}); hibernation bundles must never contain secrets.`,
      403,
    );
  }
  for (const pat of EXTRA_SECRET_PATTERNS) {
    if (pat.test(text)) {
      throw new ActorHibernationError(
        'HIBERNATION_SECRET_FORBIDDEN',
        `Secret/token material matched pattern in ${contextLabel}; secrets never migrate in hibernation bundles.`,
        403,
      );
    }
  }
}

function assertNoForbiddenAuthorityValue(value: unknown, pathLabel: string, depth = 0): void {
  if (depth > 8) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Nested depth exceeded at ${pathLabel}.`, 400);
  }
  if (value === null || value === undefined) return;
  if (typeof value === 'function' || typeof value === 'symbol') {
    throw new ActorHibernationError('HIBERNATION_SECRET_FORBIDDEN', `Non-serializable handle forbidden at ${pathLabel}.`, 403);
  }
  if (typeof value === 'string') {
    assertNoSecretContent(value, pathLabel);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoForbiddenAuthorityValue(v, `${pathLabel}[${i}]`, depth + 1));
    return;
  }
  if (typeof value === 'object') {
    // Reject live process/stream/socket handles
    const ctorName = (value as { constructor?: { name?: string } }).constructor?.name ?? '';
    if (ctorName && ctorName !== 'Object') {
      throw new ActorHibernationError(
        'HIBERNATION_SECRET_FORBIDDEN',
        `Live object/handle (${ctorName}) cannot be serialized in hibernation bundle at ${pathLabel}.`,
        403,
      );
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = k.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      if (FORBIDDEN_AUTHORITY_KEYS.has(normalizedKey)) {
        throw new ActorHibernationError(
          'HIBERNATION_SECRET_FORBIDDEN',
          `Forbidden credential, access grant, or live handle field "${k}" at ${pathLabel}.`,
          403,
        );
      }
      assertNoForbiddenAuthorityValue(v, `${pathLabel}.${k}`, depth + 1);
    }
  }
}

function assertValidAesKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'AES-256-GCM encryptionKey must be a 32-byte Buffer.', 400);
  }
}

function assertClosedKeys(obj: Record<string, unknown>, allowed: Set<string>, label: string): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Unknown property "${k}" in ${label}.`, 400);
    }
  }
}

function buildAadObject(envelopeFields: {
  schemaVersion: typeof ACTOR_HIBERNATION_SCHEMA_VERSION;
  bundleId: string;
  tenantId: string;
  projectId: string;
  actorId: string;
  checkpointGeneration: number;
  baseRevision: string;
  sourceLeaseEpoch: number;
  assignmentRevision: number;
  policyDigest: string;
  localOnly: boolean;
  destinationEligibility: DestinationEligibilityPolicy;
  threadCursor: string;
  pinnedContextDigest: string;
  fileManifestSha256: string;
  plaintextSha256: string;
  plaintextBytes: number;
  signerKeyId: string;
  createdAt: string;
}): Record<string, unknown> {
  return {
    schemaVersion: envelopeFields.schemaVersion,
    bundleId: envelopeFields.bundleId,
    tenantId: envelopeFields.tenantId,
    projectId: envelopeFields.projectId,
    actorId: envelopeFields.actorId,
    checkpointGeneration: envelopeFields.checkpointGeneration,
    baseRevision: envelopeFields.baseRevision,
    sourceLeaseEpoch: envelopeFields.sourceLeaseEpoch,
    assignmentRevision: envelopeFields.assignmentRevision,
    policyDigest: envelopeFields.policyDigest,
    localOnly: envelopeFields.localOnly,
    destinationEligibility: {
      allowedTransports: [...envelopeFields.destinationEligibility.allowedTransports],
      allowedNodeIds: [...envelopeFields.destinationEligibility.allowedNodeIds],
      requiredPolicyDigest: envelopeFields.destinationEligibility.requiredPolicyDigest,
    },
    threadCursor: envelopeFields.threadCursor,
    pinnedContextDigest: envelopeFields.pinnedContextDigest,
    fileManifestSha256: envelopeFields.fileManifestSha256,
    plaintextSha256: envelopeFields.plaintextSha256,
    plaintextBytes: envelopeFields.plaintextBytes,
    signerKeyId: envelopeFields.signerKeyId,
    createdAt: envelopeFields.createdAt,
  };
}

function buildSignaturePayload(aadObj: Record<string, unknown>, enc: ActorHibernationBundleEnvelope['encryption']): Buffer {
  return Buffer.from(
    'agent-os/actor-hibernation-sig/v1:' +
      canonicalDecisionJson({
        ...aadObj,
        encryption: {
          algorithm: enc.algorithm,
          ivBase64: enc.ivBase64,
          authTagBase64: enc.authTagBase64,
          ciphertextSha256: sha256Hex(Buffer.from(enc.ciphertextBase64, 'base64')),
          aadSha256: enc.aadSha256,
        },
      }),
    'utf8',
  );
}

/**
 * Validates the closed-schema envelope shape before decryption or signature verification.
 */
export function validateHibernationBundleEnvelope(raw: unknown): ActorHibernationBundleEnvelope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'Hibernation bundle must be a JSON object.', 400);
  }
  const obj = raw as Record<string, unknown>;
  assertClosedKeys(obj, ENVELOPE_ALLOWED_KEYS, 'ActorHibernationBundleEnvelope');
  if (obj.schemaVersion !== ACTOR_HIBERNATION_SCHEMA_VERSION) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Unsupported hibernation schemaVersion "${String(obj.schemaVersion)}".`, 400);
  }
  for (const field of ['bundleId', 'tenantId', 'projectId', 'actorId', 'baseRevision', 'threadCursor', 'signerKeyId', 'signature', 'createdAt']) {
    if (typeof obj[field] !== 'string' || (obj[field] as string).trim().length === 0) {
      throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Missing or invalid string field "${field}".`, 400);
    }
  }
  for (const hexField of ['policyDigest', 'pinnedContextDigest', 'fileManifestSha256', 'plaintextSha256']) {
    if (typeof obj[hexField] !== 'string' || !SHA256_HEX_RE.test(obj[hexField] as string)) {
      throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Invalid SHA-256 hex field "${hexField}".`, 400);
    }
  }
  for (const intField of ['checkpointGeneration', 'sourceLeaseEpoch', 'assignmentRevision', 'plaintextBytes']) {
    if (typeof obj[intField] !== 'number' || !Number.isInteger(obj[intField]) || (obj[intField] as number) < 1) {
      throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Invalid positive integer field "${intField}".`, 400);
    }
  }
  if (typeof obj.localOnly !== 'boolean') {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'localOnly must be a boolean.', 400);
  }
  if (obj.secretScanPassed !== true || obj.credentialsExcluded !== true) {
    throw new ActorHibernationError('HIBERNATION_SECRET_FORBIDDEN', 'Bundle must explicitly attest secretScanPassed=true and credentialsExcluded=true.', 403);
  }
  const dest = obj.destinationEligibility as Record<string, unknown> | undefined;
  if (!dest || typeof dest !== 'object' || Array.isArray(dest)) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'destinationEligibility is required.', 400);
  }
  assertClosedKeys(dest, DEST_ELIG_ALLOWED_KEYS, 'destinationEligibility');
  if (!Array.isArray(dest.allowedTransports) || dest.allowedTransports.length === 0) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'destinationEligibility.allowedTransports must be non-empty.', 400);
  }
  for (const t of dest.allowedTransports) {
    if (typeof t !== 'string' || !VALID_TRANSPORTS.has(t as CoordinatorNodeTransport)) {
      throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Invalid destination transport "${String(t)}".`, 400);
    }
  }
  if (!Array.isArray(dest.allowedNodeIds) || dest.allowedNodeIds.some((n) => typeof n !== 'string' || !n.trim())) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'destinationEligibility.allowedNodeIds must be a string array.', 400);
  }
  if (typeof dest.requiredPolicyDigest !== 'string' || !SHA256_HEX_RE.test(dest.requiredPolicyDigest)) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'destinationEligibility.requiredPolicyDigest must be 64-hex SHA-256.', 400);
  }

  const enc = obj.encryption as Record<string, unknown> | undefined;
  if (!enc || typeof enc !== 'object' || Array.isArray(enc)) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'encryption metadata is required.', 400);
  }
  assertClosedKeys(enc, ENCRYPTION_ALLOWED_KEYS, 'encryption');
  if (enc.algorithm !== 'aes-256-gcm') {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Unsupported encryption algorithm "${String(enc.algorithm)}".`, 400);
  }
  for (const ef of ['ivBase64', 'authTagBase64', 'ciphertextBase64']) {
    if (typeof enc[ef] !== 'string' || (enc[ef] as string).length === 0) {
      throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Invalid encryption.${ef}.`, 400);
    }
  }
  if (typeof enc.aadSha256 !== 'string' || !SHA256_HEX_RE.test(enc.aadSha256)) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'Invalid encryption.aadSha256.', 400);
  }
  return raw as ActorHibernationBundleEnvelope;
}

function collectWorkspaceFiles(
  workspaceDir: string,
  artifacts: CreateActorHibernationBundleInput['writeArtifacts'],
  limits: { maxBundleBytes: number; maxSingleFileBytes: number; maxFileCount: number },
): { manifest: HibernationManifestEntry[]; filesBase64: Record<string, string>; totalBytes: number } {
  if (!existsSync(workspaceDir)) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Workspace directory does not exist: ${workspaceDir}`, 400);
  }
  const rootStat = lstatSync(workspaceDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', 'Workspace root must be a real directory (symlinks forbidden).', 403);
  }

  const seenLowerPaths = new Map<string, string>();
  const collected: Array<{ entry: HibernationManifestEntry; base64: string }> = [];
  let totalBytes = 0;

  const overlay = new Map<string, Buffer>();
  if (artifacts !== undefined && !Array.isArray(artifacts)) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'Expected a list of artifacts.', 400);
  }
  let overlaySize = 0;
  for (const item of artifacts ?? []) {
    const path = normalizeAndValidateRelativePath(item?.relPath);
    if (typeof item.content !== 'string' || overlay.has(path)) {
      throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'Artifacts require unique paths and text content.', 400);
    }
    const size = Buffer.byteLength(item.content, 'utf8');
    overlaySize += size;
    if (size > limits.maxSingleFileBytes || overlaySize > limits.maxBundleBytes || overlay.size >= limits.maxFileCount) {
      throw new ActorHibernationError('HIBERNATION_BUNDLE_TOO_LARGE', 'Artifact limit exceeded.', 413);
    }
    overlay.set(path, Buffer.from(item.content, 'utf8'));
  }
  const add = (relRaw: string, buf: Buffer, executable: boolean): void => {
    const relPath = normalizeAndValidateRelativePath(relRaw);
    const lowerKey = relPath.toLowerCase();
    const prior = seenLowerPaths.get(lowerKey);
    if (prior && prior !== relPath) {
      throw new ActorHibernationError(
        'HIBERNATION_PATH_COLLISION',
        `Case-insensitive path collision detected between "${prior}" and "${relPath}".`,
        403,
      );
    }
    seenLowerPaths.set(lowerKey, relPath);

    if (isSensitiveSecretPath(relPath)) {
      throw new ActorHibernationError(
        'HIBERNATION_SECRET_FORBIDDEN',
        `Secret/credential file "${relPath}" is forbidden in Actor Hibernation Bundles.`,
        403,
      );
    }

    if (collected.length + 1 > limits.maxFileCount) {
      throw new ActorHibernationError(
        'HIBERNATION_BUNDLE_TOO_LARGE',
        `Workspace file count exceeds limit (${limits.maxFileCount}).`,
        413,
      );
    }
    if (buf.length > limits.maxSingleFileBytes) {
      throw new ActorHibernationError(
        'HIBERNATION_BUNDLE_TOO_LARGE',
        `File "${relPath}" (${buf.length} bytes) exceeds single-file cap (${limits.maxSingleFileBytes} bytes).`,
        413,
      );
    }
    totalBytes += buf.length;
    if (totalBytes > limits.maxBundleBytes) {
      throw new ActorHibernationError(
        'HIBERNATION_BUNDLE_TOO_LARGE',
        `Total workspace bytes (${totalBytes}) exceed bundle cap (${limits.maxBundleBytes}).`,
        413,
      );
    }

    const binary = isBinaryBuffer(buf);
    assertNoSecretContent(buf.toString('utf8'), `file "${relPath}"`);
    const { rowCount, rowDigestsSha256 } = computeRowDigestsSha256(buf, binary);

    collected.push({
      entry: {
        path: relPath,
        type: 'file',
        size: buf.length,
        sha256: sha256Hex(buf),
        executable,
        binary,
        rowCount,
        rowDigestsSha256,
      },
      base64: buf.toString('base64'),
    });
  };
  const walk = (absDir: string, relPrefix: string): void => {
    const dirents = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => cmpCodePoint(a.name, b.name));
    for (const d of dirents) {
      const relRaw = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      const absPath = join(absDir, d.name);
      const st = lstatSync(absPath);

      if (st.isSymbolicLink()) {
        throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', `Symlink forbidden in hibernation workspace: "${relRaw}".`, 403);
      }
      if (d.name === '.git') {
        throw new ActorHibernationError('HIBERNATION_UNSAFE_ENTRY', `".git" directory is forbidden inside actor hibernation workspace: "${relRaw}".`, 403);
      }

      if (st.isDirectory()) {
        walk(absPath, relRaw);
        continue;
      }

      if (!st.isFile()) {
        throw new ActorHibernationError('HIBERNATION_UNSAFE_ENTRY', `Special non-regular filesystem entry forbidden: "${relRaw}".`, 403);
      }
      if (st.nlink > 1) {
        throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', `Hardlinked file (nlink=${st.nlink}) forbidden in hibernation workspace: "${relRaw}".`, 403);
      }

      if (st.size > limits.maxSingleFileBytes) {
        throw new ActorHibernationError('HIBERNATION_BUNDLE_TOO_LARGE', 'Workspace file exceeds single-file limit.', 413);
      }
      const replacement = overlay.get(relRaw);
      const buf = replacement ?? readFileSync(absPath);
      if (!replacement && buf.length !== st.size) {
        throw new ActorHibernationError('HIBERNATION_STALE_INPUT', `Concurrent mutation while reading "${relRaw}".`, 409);
      }
      overlay.delete(relRaw);
      add(relRaw, buf, process.platform !== 'win32' && (st.mode & 0o111) !== 0);
    }
  };

  walk(workspaceDir, '');
  for (const [path, buf] of overlay) add(path, buf, false);
  for (const path of seenLowerPaths.keys()) {
    const parts = path.split('/');
    while (parts.length > 1) {
      parts.pop();
      if (seenLowerPaths.has(parts.join('/'))) {
        throw new ActorHibernationError('HIBERNATION_PATH_COLLISION', 'Artifact path has a file as its parent.', 403);
      }
    }
  }
  collected.sort((a, b) => cmpCodePoint(a.entry.path, b.entry.path));

  const manifest: HibernationManifestEntry[] = [];
  const filesBase64: Record<string, string> = Object.create(null);
  for (const item of collected) {
    manifest.push(item.entry);
    filesBase64[item.entry.path] = item.base64;
  }
  return { manifest, filesBase64, totalBytes };
}

/**
 * Creates an encrypted (`AES-256-GCM`) and signed (`Ed25519`), secret-scrubbed
 * **Actor Hibernation Bundle** (`V9-14`).
 */
export function createActorHibernationBundle(input: CreateActorHibernationBundleInput): ActorHibernationBundleEnvelope {
  assertValidAesKey(input.encryptionKey);
  if (!input.tenantId.trim() || !input.projectId.trim() || !input.actorId.trim() || !input.baseRevision.trim()) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'tenantId, projectId, actorId, and baseRevision are required.', 400);
  }
  if (!Number.isInteger(input.checkpointGeneration) || input.checkpointGeneration < 1) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'checkpointGeneration must be a positive integer.', 400);
  }
  if (!Number.isInteger(input.sourceLeaseEpoch) || input.sourceLeaseEpoch < 1) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'sourceLeaseEpoch must be a positive integer.', 400);
  }
  if (!Number.isInteger(input.assignmentRevision) || input.assignmentRevision < 1) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'assignmentRevision must be a positive integer.', 400);
  }
  if (!SHA256_HEX_RE.test(input.policyDigest) || !SHA256_HEX_RE.test(input.pinnedContextDigest)) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'policyDigest and pinnedContextDigest must be 64-hex SHA-256 digests.', 400);
  }
  if (!input.threadCursor.trim()) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'threadCursor is required.', 400);
  }
  assertNoSecretContent(input.threadCursor, 'threadCursor');

  // Enforce local_only destination eligibility strictly BEFORE reading or packaging bytes!
  const allowedTransports = [...new Set(input.destinationEligibility.allowedTransports)];
  if (allowedTransports.length === 0 || allowedTransports.some((t) => !VALID_TRANSPORTS.has(t))) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'destinationEligibility.allowedTransports contains an invalid transport.', 400);
  }
  if (input.localOnly && allowedTransports.some((t) => t !== 'local_desktop')) {
    throw new ActorHibernationError(
      'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
      'local_only actors cannot list non-local transports in destinationEligibility (0 bytes packaged).',
      403,
    );
  }
  if (!SHA256_HEX_RE.test(input.destinationEligibility.requiredPolicyDigest)) {
    throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'destinationEligibility.requiredPolicyDigest must be 64-hex SHA-256.', 400);
  }
  const destPolicy: DestinationEligibilityPolicy = {
    allowedTransports: allowedTransports.sort(cmpCodePoint),
    allowedNodeIds: [...new Set(input.destinationEligibility.allowedNodeIds.map((s) => s.trim()).filter(Boolean))].sort(cmpCodePoint),
    requiredPolicyDigest: input.destinationEligibility.requiredPolicyDigest,
  };

  // Validate pendingGate, unresolvedExternalAttempts, and metadata for secrets & handles
  if (input.pendingGate) {
    const gate = input.pendingGate;
    if (typeof gate.gateId !== 'string' || !gate.gateId.trim() || typeof gate.requestId !== 'string' ||
        !gate.requestId.trim() || !SHA256_HEX_RE.test(gate.revisionDigest) ||
        !['clarification', 'human_approval', 'reconciliation'].includes(gate.kind) ||
        !Number.isFinite(Date.parse(gate.blockedSince)) || typeof gate.summary !== 'string') {
      throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'Incomplete gate or invalid gate revision.', 400);
    }
    assertNoForbiddenAuthorityValue(input.pendingGate, 'pendingGate');
  }
  const unresolvedAttempts = (input.unresolvedExternalAttempts ?? []).map((u) => {
    if (!u || typeof u.attemptId !== 'string' || !u.attemptId.trim() || typeof u.operationId !== 'string' ||
        !u.operationId.trim() || !['in_flight', 'ambiguous_timeout', 'reconciliation_required'].includes(u.status)) {
      throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', 'Incomplete unresolved attempt.', 400);
    }
    assertNoForbiddenAuthorityValue(u, `unresolvedExternalAttempts[${u.attemptId}]`);
    return {
      attemptId: String(u.attemptId),
      operationId: String(u.operationId),
      kind: String(u.kind),
      status: u.status,
      startedAt: String(u.startedAt),
      ...(u.externalRef ? { externalRef: String(u.externalRef) } : {}),
    };
  });

  const cleanMetadata: Record<string, string | number | boolean | null> = {};
  if (input.metadata) {
    assertNoForbiddenAuthorityValue(input.metadata, 'metadata');
    for (const [k, v] of Object.entries(input.metadata)) {
      if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        cleanMetadata[k] = v;
      } else {
        throw new ActorHibernationError('HIBERNATION_INVALID_INPUT', `Metadata field "${k}" must be a primitive value.`, 400);
      }
    }
  }

  const limits = {
    maxBundleBytes: input.limits?.maxBundleBytes ?? DEFAULT_MAX_HIBERNATION_BUNDLE_BYTES,
    maxSingleFileBytes: input.limits?.maxSingleFileBytes ?? DEFAULT_MAX_HIBERNATION_FILE_BYTES,
    maxFileCount: input.limits?.maxFileCount ?? DEFAULT_MAX_HIBERNATION_FILE_COUNT,
  };

  const { manifest, filesBase64 } = collectWorkspaceFiles(input.workspaceDir, input.writeArtifacts, limits);

  // Normalize & validate explicit deletions (must not collide with manifest paths)
  const manifestPathsLower = new Set(manifest.map((m) => m.path.toLowerCase()));
  const deletionsSet = new Set<string>();
  const deletionsLower = new Set<string>();
  for (const rawDel of input.deletions ?? []) {
    const norm = normalizeAndValidateRelativePath(rawDel);
    const low = norm.toLowerCase();
    if (manifestPathsLower.has(low)) {
      throw new ActorHibernationError(
        'HIBERNATION_INVALID_INPUT',
        `Path "${norm}" cannot appear in both manifest and deletions.`,
        400,
      );
    }
    if (deletionsLower.has(low) && !deletionsSet.has(norm)) {
      throw new ActorHibernationError('HIBERNATION_PATH_COLLISION', `Case-insensitive deletion collision for "${norm}".`, 403);
    }
    deletionsLower.add(low);
    deletionsSet.add(norm);
  }
  const deletions = [...deletionsSet].sort(cmpCodePoint);

  const fileManifestSha256 = sha256Hex(canonicalDecisionJson({ manifest, deletions }));

  const payload: HibernationBundlePlaintextPayload = {
    schemaVersion: ACTOR_HIBERNATION_SCHEMA_VERSION,
    manifest,
    deletions,
    filesBase64,
    threadCursor: input.threadCursor,
    pinnedContextDigest: input.pinnedContextDigest,
    assignmentRevision: input.assignmentRevision,
    pendingGate: input.pendingGate ? structuredClone(input.pendingGate) : null,
    unresolvedExternalAttempts: unresolvedAttempts,
    metadata: cleanMetadata,
  };

  const plaintextBuf = Buffer.from(canonicalDecisionJson(payload), 'utf8');
  if (plaintextBuf.byteLength > limits.maxBundleBytes) {
    throw new ActorHibernationError(
      'HIBERNATION_BUNDLE_TOO_LARGE',
      `Serialized hibernation payload (${plaintextBuf.byteLength} bytes) exceeds cap (${limits.maxBundleBytes}).`,
      413,
    );
  }
  const plaintextSha256 = sha256Hex(plaintextBuf);
  const bundleId = input.bundleId?.trim() || `hib_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const createdAt = new Date(input.nowMs ?? Date.now()).toISOString();

  const aadObj = buildAadObject({
    schemaVersion: ACTOR_HIBERNATION_SCHEMA_VERSION,
    bundleId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    actorId: input.actorId,
    checkpointGeneration: input.checkpointGeneration,
    baseRevision: input.baseRevision,
    sourceLeaseEpoch: input.sourceLeaseEpoch,
    assignmentRevision: input.assignmentRevision,
    policyDigest: input.policyDigest,
    localOnly: input.localOnly,
    destinationEligibility: destPolicy,
    threadCursor: input.threadCursor,
    pinnedContextDigest: input.pinnedContextDigest,
    fileManifestSha256,
    plaintextSha256,
    plaintextBytes: plaintextBuf.byteLength,
    signerKeyId: input.signerKeyId,
    createdAt,
  });
  const aadBuf = Buffer.from('agent-os/actor-hibernation-aad/v1:' + canonicalDecisionJson(aadObj), 'utf8');
  const aadSha256 = sha256Hex(aadBuf);

  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', input.encryptionKey, iv);
  cipher.setAAD(aadBuf);
  const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const encryption: ActorHibernationBundleEnvelope['encryption'] = {
    algorithm: 'aes-256-gcm',
    ivBase64: iv.toString('base64'),
    authTagBase64: authTag.toString('base64'),
    ciphertextBase64: ciphertext.toString('base64'),
    aadSha256,
  };

  const privateKey = createPrivateKey(input.signerPrivateKeyPem);
  const sigPayload = buildSignaturePayload(aadObj, encryption);
  const signature = cryptoSign(null, sigPayload, privateKey).toString('base64');

  return {
    schemaVersion: ACTOR_HIBERNATION_SCHEMA_VERSION,
    bundleId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    actorId: input.actorId,
    checkpointGeneration: input.checkpointGeneration,
    baseRevision: input.baseRevision,
    sourceLeaseEpoch: input.sourceLeaseEpoch,
    assignmentRevision: input.assignmentRevision,
    policyDigest: input.policyDigest,
    localOnly: input.localOnly,
    destinationEligibility: destPolicy,
    threadCursor: input.threadCursor,
    pinnedContextDigest: input.pinnedContextDigest,
    fileManifestSha256,
    plaintextSha256,
    plaintextBytes: plaintextBuf.byteLength,
    encryption,
    signerKeyId: input.signerKeyId,
    signature,
    secretScanPassed: true,
    credentialsExcluded: true,
    createdAt,
  };
}

/**
 * Verifies a workspace directory on disk against an expected ordered hibernation manifest + deletions.
 * Fails closed (`409 SNAPSHOT_ARTIFACT_MISMATCH`) on ANY missing file, extra file, byte difference,
 * or per-row digest difference — even when aggregate file counts and byte/line totals match!
 */
export function verifyRestoredWorkspaceIntegrity(
  workspaceDir: string,
  expectedManifest: readonly HibernationManifestEntry[],
  expectedDeletions: readonly string[] = [],
): { verifiedFiles: number; verifiedBytes: number; verifiedRows: number } {
  if (!existsSync(workspaceDir) || lstatSync(workspaceDir).isSymbolicLink() || !lstatSync(workspaceDir).isDirectory()) {
    throw new ActorHibernationError('SNAPSHOT_ARTIFACT_MISMATCH', 'Restored workspace directory missing or unsafe.', 409);
  }

  // Ensure deleted files are truly absent
  for (const delRel of expectedDeletions) {
    const norm = normalizeAndValidateRelativePath(delRel);
    const absDel = join(workspaceDir, ...norm.split('/'));
    if (existsSync(absDel)) {
      throw new ActorHibernationError(
        'SNAPSHOT_ARTIFACT_MISMATCH',
        `Deleted file "${norm}" still exists in restored workspace.`,
        409,
      );
    }
  }

  // Walk entire restored workspace and compare exact set + bytes + row digests
  const actualPaths = new Map<string, string>();
  const walk = (absDir: string, relPrefix: string): void => {
    const dirents = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => cmpCodePoint(a.name, b.name));
    for (const d of dirents) {
      const relRaw = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      const absPath = join(absDir, d.name);
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', `Symlink detected in restored workspace: "${relRaw}".`, 403);
      }
      if (st.isDirectory()) {
        walk(absPath, relRaw);
        continue;
      }
      if (!st.isFile() || st.nlink > 1) {
        throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', `Unsafe entry or hardlink in restored workspace: "${relRaw}".`, 403);
      }
      const norm = normalizeAndValidateRelativePath(relRaw);
      actualPaths.set(norm, absPath);
    }
  };
  walk(workspaceDir, '');

  const expectedByPath = new Map(expectedManifest.map((e) => [e.path, e]));

  for (const actualPath of actualPaths.keys()) {
    if (!expectedByPath.has(actualPath)) {
      throw new ActorHibernationError(
        'SNAPSHOT_ARTIFACT_MISMATCH',
        `Unexpected extra file "${actualPath}" found in restored workspace.`,
        409,
      );
    }
  }

  let verifiedBytes = 0;
  let verifiedRows = 0;
  for (const expected of expectedManifest) {
    const absPath = actualPaths.get(expected.path);
    if (!absPath) {
      throw new ActorHibernationError(
        'SNAPSHOT_ARTIFACT_MISMATCH',
        `Expected restored file "${expected.path}" is missing.`,
        409,
      );
    }
    const buf = readFileSync(absPath);
    if (process.platform !== 'win32' && Boolean(lstatSync(absPath).mode & 0o111) !== expected.executable) {
      throw new ActorHibernationError('SNAPSHOT_ARTIFACT_MISMATCH', 'Executable flag differs from checkpoint.', 409);
    }
    if (buf.length !== expected.size) {
      throw new ActorHibernationError(
        'SNAPSHOT_ARTIFACT_MISMATCH',
        `File "${expected.path}" byte size mismatch: expected ${expected.size}, got ${buf.length}.`,
        409,
      );
    }
    const actualSha = sha256Hex(buf);
    if (actualSha !== expected.sha256) {
      throw new ActorHibernationError(
        'SNAPSHOT_ARTIFACT_MISMATCH',
        `File "${expected.path}" SHA-256 mismatch: expected ${expected.sha256}, got ${actualSha}.`,
        409,
      );
    }
    const actualRows = computeRowDigestsSha256(buf, expected.binary);
    if (actualRows.rowCount !== expected.rowCount || actualRows.rowDigestsSha256 !== expected.rowDigestsSha256) {
      throw new ActorHibernationError(
        'SNAPSHOT_ARTIFACT_MISMATCH',
        `File "${expected.path}" row-digest mismatch: expected ${expected.rowDigestsSha256}, got ${actualRows.rowDigestsSha256}.`,
        409,
      );
    }
    verifiedBytes += buf.length;
    verifiedRows += actualRows.rowCount;
  }

  return { verifiedFiles: expectedManifest.length, verifiedBytes, verifiedRows };
}

/**
 * Verifies Ed25519 signature against independently provisioned keys, checks scope/generation/
 * eligibility/local_only policy, decrypts `AES-256-GCM` with AAD, validates manifest & secrets,
 * materializes files + deletions cleanly into `targetWorkspaceDir`, and verifies exact byte &
 * per-row digests on disk.
 */
function verifyCheckpoint(input: Omit<VerifyAndRestoreBundleInput, 'targetWorkspaceDir'>) {
  assertValidAesKey(input.encryptionKey);
  const env = validateHibernationBundleEnvelope(input.bundle);

  const limits = {
    maxBundleBytes: input.limits?.maxBundleBytes ?? DEFAULT_MAX_HIBERNATION_BUNDLE_BYTES,
    maxSingleFileBytes: input.limits?.maxSingleFileBytes ?? DEFAULT_MAX_HIBERNATION_FILE_BYTES,
    maxFileCount: input.limits?.maxFileCount ?? DEFAULT_MAX_HIBERNATION_FILE_COUNT,
  };
  if (env.plaintextBytes > limits.maxBundleBytes) {
    throw new ActorHibernationError(
      'HIBERNATION_BUNDLE_TOO_LARGE',
      `Bundle plaintextBytes (${env.plaintextBytes}) exceeds cap (${limits.maxBundleBytes}).`,
      413,
    );
  }

  // 1. Verify local_only & destination eligibility BEFORE decrypting or writing a single byte!
  if (env.localOnly && input.destinationTransport !== 'local_desktop') {
    throw new ActorHibernationError(
      'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
      `local_only actor "${env.actorId}" refused migration to transport "${input.destinationTransport}" (0 bytes materialized).`,
      403,
    );
  }
  if (!env.destinationEligibility.allowedTransports.includes(input.destinationTransport)) {
    throw new ActorHibernationError(
      'HIBERNATION_DESTINATION_INELIGIBLE',
      `Destination transport "${input.destinationTransport}" is not in bundle allowedTransports.`,
      403,
    );
  }
  if (
    env.destinationEligibility.allowedNodeIds.length > 0 &&
    !env.destinationEligibility.allowedNodeIds.includes(input.destinationNodeId)
  ) {
    throw new ActorHibernationError(
      'HIBERNATION_DESTINATION_INELIGIBLE',
      `Destination node "${input.destinationNodeId}" is not in bundle allowedNodeIds.`,
      403,
    );
  }

  // 2. Verify scope, revision, policy, and anti-replay floor
  if (env.tenantId !== input.expectedTenantId || env.projectId !== input.expectedProjectId || env.actorId !== input.expectedActorId) {
    throw new ActorHibernationError(
      'HIBERNATION_SCOPE_MISMATCH',
      `Bundle scope (${env.tenantId}/${env.projectId}/${env.actorId}) does not match expected target.`,
      403,
    );
  }
  if (env.baseRevision !== input.expectedBaseRevision) {
    throw new ActorHibernationError(
      'HIBERNATION_STALE_INPUT',
      `Bundle baseRevision "${env.baseRevision}" does not match expected "${input.expectedBaseRevision}".`,
      409,
    );
  }
  if (env.policyDigest !== input.expectedPolicyDigest || env.destinationEligibility.requiredPolicyDigest !== input.expectedPolicyDigest) {
    throw new ActorHibernationError(
      'HIBERNATION_STALE_INPUT',
      'Bundle policyDigest does not match live active project policy.',
      409,
    );
  }
  if (typeof input.minCheckpointGeneration === 'number' && env.checkpointGeneration < input.minCheckpointGeneration) {
    throw new ActorHibernationError(
      'HIBERNATION_REPLAY_DETECTED',
      `Bundle checkpointGeneration ${env.checkpointGeneration} is older than required floor ${input.minCheckpointGeneration}.`,
      409,
    );
  }

  // 3. Verify Ed25519 signature strictly against independently provisioned trusted key
  const trustedPem = input.trustedPublicKeysById[env.signerKeyId];
  if (!trustedPem) {
    throw new ActorHibernationError(
      'HIBERNATION_UNTRUSTED_SIGNER',
      `Signer key "${env.signerKeyId}" is not in independently provisioned trustedPublicKeysById.`,
      403,
    );
  }
  const aadObj = buildAadObject({
    schemaVersion: env.schemaVersion,
    bundleId: env.bundleId,
    tenantId: env.tenantId,
    projectId: env.projectId,
    actorId: env.actorId,
    checkpointGeneration: env.checkpointGeneration,
    baseRevision: env.baseRevision,
    sourceLeaseEpoch: env.sourceLeaseEpoch,
    assignmentRevision: env.assignmentRevision,
    policyDigest: env.policyDigest,
    localOnly: env.localOnly,
    destinationEligibility: env.destinationEligibility,
    threadCursor: env.threadCursor,
    pinnedContextDigest: env.pinnedContextDigest,
    fileManifestSha256: env.fileManifestSha256,
    plaintextSha256: env.plaintextSha256,
    plaintextBytes: env.plaintextBytes,
    signerKeyId: env.signerKeyId,
    createdAt: env.createdAt,
  });
  const aadBuf = Buffer.from('agent-os/actor-hibernation-aad/v1:' + canonicalDecisionJson(aadObj), 'utf8');
  if (sha256Hex(aadBuf) !== env.encryption.aadSha256) {
    throw new ActorHibernationError('HIBERNATION_TAMPERED', 'Bundle AAD SHA-256 mismatch.', 409);
  }
  const sigPayload = buildSignaturePayload(aadObj, env.encryption);
  let sigOk = false;
  try {
    sigOk = cryptoVerify(null, sigPayload, createPublicKey(trustedPem), Buffer.from(env.signature, 'base64'));
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    throw new ActorHibernationError('HIBERNATION_TAMPERED', 'Ed25519 signature verification failed on hibernation bundle.', 409);
  }

  // 4. Decrypt AES-256-GCM with AAD and verify exact plaintext digest & byte length
  let plaintextBuf: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', input.encryptionKey, Buffer.from(env.encryption.ivBase64, 'base64'));
    decipher.setAAD(aadBuf);
    decipher.setAuthTag(Buffer.from(env.encryption.authTagBase64, 'base64'));
    plaintextBuf = Buffer.concat([decipher.update(Buffer.from(env.encryption.ciphertextBase64, 'base64')), decipher.final()]);
  } catch {
    throw new ActorHibernationError('HIBERNATION_TAMPERED', 'AES-256-GCM decryption or authentication tag verification failed.', 409);
  }
  if (plaintextBuf.byteLength !== env.plaintextBytes || sha256Hex(plaintextBuf) !== env.plaintextSha256) {
    throw new ActorHibernationError('HIBERNATION_TAMPERED', 'Decrypted plaintext digest or length mismatch.', 409);
  }

  const payload = JSON.parse(plaintextBuf.toString('utf8')) as HibernationBundlePlaintextPayload;
  if (
    payload.schemaVersion !== ACTOR_HIBERNATION_SCHEMA_VERSION ||
    !Array.isArray(payload.manifest) ||
    !Array.isArray(payload.deletions) ||
    !payload.filesBase64 ||
    typeof payload.filesBase64 !== 'object'
  ) {
    throw new ActorHibernationError('HIBERNATION_TAMPERED', 'Decrypted bundle payload structure is malformed.', 409);
  }
  if (payload.manifest.length > limits.maxFileCount) {
    throw new ActorHibernationError('HIBERNATION_BUNDLE_TOO_LARGE', `Manifest file count (${payload.manifest.length}) exceeds cap (${limits.maxFileCount}).`, 413);
  }

  // Verify manifest digest, ordering, paths, collisions, deletions, and absence of secrets
  const recomputedManifestSha = sha256Hex(canonicalDecisionJson({ manifest: payload.manifest, deletions: payload.deletions }));
  if (recomputedManifestSha !== env.fileManifestSha256) {
    throw new ActorHibernationError('SNAPSHOT_ARTIFACT_MISMATCH', 'Decrypted fileManifestSha256 disagrees with signed envelope.', 409);
  }
  if (
    payload.threadCursor !== env.threadCursor ||
    payload.pinnedContextDigest !== env.pinnedContextDigest ||
    payload.assignmentRevision !== env.assignmentRevision
  ) {
    throw new ActorHibernationError('HIBERNATION_TAMPERED', 'Decrypted cursor/context/revision disagrees with signed envelope.', 409);
  }

  assertNoSecretContent(payload.threadCursor, 'restored threadCursor');
  if (payload.pendingGate) assertNoForbiddenAuthorityValue(payload.pendingGate, 'restored pendingGate');
  assertNoForbiddenAuthorityValue(payload.metadata, 'restored metadata');
  assertNoForbiddenAuthorityValue(payload.unresolvedExternalAttempts, 'restored attempts');

  const seenLower = new Set<string>();
  let prevPath = '';
  const decodedFiles = new Map<string, Buffer>();
  for (const entry of payload.manifest) {
    const norm = normalizeAndValidateRelativePath(entry.path);
    if (norm !== entry.path || (prevPath && cmpCodePoint(prevPath, norm) >= 0)) {
      throw new ActorHibernationError('HIBERNATION_TAMPERED', `Manifest entry "${entry.path}" is unsorted or non-canonical.`, 409);
    }
    prevPath = norm;
    const low = norm.toLowerCase();
    if (seenLower.has(low)) {
      throw new ActorHibernationError('HIBERNATION_PATH_COLLISION', `Case-insensitive collision on restore for "${norm}".`, 403);
    }
    seenLower.add(low);
    if (isSensitiveSecretPath(norm)) {
      throw new ActorHibernationError('HIBERNATION_SECRET_FORBIDDEN', `Secret file "${norm}" refused on restore.`, 403);
    }
    const b64 = payload.filesBase64[norm];
    if (typeof b64 !== 'string') {
      throw new ActorHibernationError('SNAPSHOT_ARTIFACT_MISMATCH', `Missing file bytes for manifest entry "${norm}".`, 409);
    }
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > limits.maxSingleFileBytes) {
      throw new ActorHibernationError('HIBERNATION_BUNDLE_TOO_LARGE', `Restored file "${norm}" exceeds single-file cap.`, 413);
    }
    if (buf.length !== entry.size || sha256Hex(buf) !== entry.sha256) {
      throw new ActorHibernationError('SNAPSHOT_ARTIFACT_MISMATCH', `Payload bytes for "${norm}" disagree with signed manifest digest.`, 409);
    }
    const rowCheck = computeRowDigestsSha256(buf, entry.binary);
    if (rowCheck.rowCount !== entry.rowCount || rowCheck.rowDigestsSha256 !== entry.rowDigestsSha256) {
      throw new ActorHibernationError('SNAPSHOT_ARTIFACT_MISMATCH', `Payload rows for "${norm}" disagree with signed manifest row digest.`, 409);
    }
    assertNoSecretContent(buf.toString('utf8'), `restored file "${norm}"`);
    decodedFiles.set(norm, buf);
  }
  if (Object.keys(payload.filesBase64).length !== payload.manifest.length) {
    throw new ActorHibernationError('SNAPSHOT_ARTIFACT_MISMATCH', 'Extra undeclared files present in bundle filesBase64.', 409);
  }
  for (const delPath of payload.deletions) {
    const norm = normalizeAndValidateRelativePath(delPath);
    if (seenLower.has(norm.toLowerCase())) {
      throw new ActorHibernationError('HIBERNATION_TAMPERED', `Deletion "${norm}" conflicts with manifest file.`, 409);
    }
  }

  return { env, payload, decodedFiles };
}

/** Verify a stored checkpoint without granting a lease or materializing workspace bytes. */
export function inspectActorCheckpoint(input: Omit<VerifyAndRestoreBundleInput,
    'destinationTransport' | 'destinationNodeId' | 'targetWorkspaceDir'>) {
  const { payload } = verifyCheckpoint({
    ...input,
    destinationTransport: input.bundle.destinationEligibility.allowedTransports[0]!,
    destinationNodeId: input.bundle.destinationEligibility.allowedNodeIds[0] ?? '',
  });
  return { pendingGate: payload.pendingGate, unresolvedExternalAttempts: payload.unresolvedExternalAttempts,
    metadata: payload.metadata };
}

export function verifyAndRestoreActorHibernationBundle(input: VerifyAndRestoreBundleInput): RestoredActorHibernationResult {
  const { env, payload, decodedFiles } = verifyCheckpoint(input);
  // 5. Materialize deletions + files cleanly into targetWorkspaceDir, refusing symlinks/hardlinks
  mkdirSync(input.targetWorkspaceDir, { recursive: true, mode: 0o700 });
  const targetStat = lstatSync(input.targetWorkspaceDir);
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', 'targetWorkspaceDir must be a real directory.', 403);
  }
  const canonicalTargetRoot = realpathSync(input.targetWorkspaceDir);

  for (const delPath of payload.deletions) {
    const absDel = join(canonicalTargetRoot, ...delPath.split('/'));
    let parent = canonicalTargetRoot;
    for (const part of delPath.split('/').slice(0, -1)) {
      parent = join(parent, part);
      const stat = lstatSync(parent, { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', 'Unsafe parent of deletion target.', 403);
      }
    }
    if (existsSync(absDel)) {
      if (lstatSync(absDel).isSymbolicLink()) {
        throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', `Symlink encountered at deletion target "${delPath}".`, 403);
      }
      rmSync(absDel, { force: true });
    }
  }

  for (const entry of payload.manifest) {
    const buf = decodedFiles.get(entry.path)!;
    const segments = entry.path.split('/');
    let cur = canonicalTargetRoot;
    for (let i = 0; i < segments.length - 1; i++) {
      cur = join(cur, segments[i]!);
      if (existsSync(cur)) {
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', `Unsafe directory component at "${segments.slice(0, i + 1).join('/')}".`, 403);
        }
      } else {
        mkdirSync(cur, { mode: 0o700 });
      }
    }
    const finalPath = join(canonicalTargetRoot, ...segments);
    if (existsSync(finalPath)) {
      const existing = lstatSync(finalPath);
      if (existing.isSymbolicLink() || existing.nlink > 1) {
        throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', `Refusing to overwrite symlink/hardlink at "${entry.path}".`, 403);
      }
    }
    const tmpPath = `${finalPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const fd = openSync(tmpPath, 'wx', entry.executable ? 0o700 : 0o600);
    try {
      writeFileSync(fd, buf);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, finalPath);
    if (process.platform !== 'win32') {
      chmodSync(finalPath, entry.executable ? 0o700 : 0o600);
    }
  }

  // 6. Post-write exact disk verification (bytes, SHA-256, row digests, zero missing/extra files)
  const verified = verifyRestoredWorkspaceIntegrity(canonicalTargetRoot, payload.manifest, payload.deletions);

  return {
    bundleId: env.bundleId,
    tenantId: env.tenantId,
    projectId: env.projectId,
    actorId: env.actorId,
    checkpointGeneration: env.checkpointGeneration,
    baseRevision: env.baseRevision,
    sourceLeaseEpoch: env.sourceLeaseEpoch,
    assignmentRevision: env.assignmentRevision,
    policyDigest: env.policyDigest,
    localOnly: env.localOnly,
    threadCursor: payload.threadCursor,
    pinnedContextDigest: payload.pinnedContextDigest,
    fileManifestSha256: env.fileManifestSha256,
    manifest: payload.manifest,
    deletions: payload.deletions,
    pendingGate: payload.pendingGate,
    unresolvedExternalAttempts: payload.unresolvedExternalAttempts,
    metadata: payload.metadata,
    restoredFileCount: verified.verifiedFiles,
    verifiedByteCount: verified.verifiedBytes,
    verifiedRowCount: verified.verifiedRows,
  };
}

function isPathInsideOrEqual(candidatePath: string, parentDir: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function assertSafeOutOfCheckoutStoreDir(storeDir: string, forbiddenCheckoutDirs: readonly string[]): string {
  if (!storeDir || !isAbsolute(storeDir)) {
    throw new ActorHibernationError('HIBERNATION_STORAGE_UNSAFE_PATH', 'Hibernation storeDir must be an absolute path.', 403);
  }
  const resolvedStore = resolve(storeDir);
  if (resolvedStore.split(sep).some(part => part.toLowerCase() === '.git')) {
    throw new ActorHibernationError('HIBERNATION_STORAGE_UNSAFE_PATH', 'Hibernation storeDir cannot be inside .git.', 403);
  }
  for (const rawCheckout of forbiddenCheckoutDirs) {
    if (!rawCheckout) continue;
    const resolvedCheckout = resolve(rawCheckout);
    if (isPathInsideOrEqual(resolvedStore, resolvedCheckout)) {
      throw new ActorHibernationError(
        'HIBERNATION_STORAGE_UNSAFE_PATH',
        `Hibernation storeDir "${resolvedStore}" must live outside workspace/git checkout "${resolvedCheckout}".`,
        403,
      );
    }
    if (existsSync(resolvedCheckout)) {
      const realCheckout = realpathSync(resolvedCheckout);
      if (existsSync(resolvedStore) && isPathInsideOrEqual(realpathSync(resolvedStore), realCheckout)) {
        throw new ActorHibernationError(
          'HIBERNATION_STORAGE_UNSAFE_PATH',
          'Hibernation storeDir resolves inside workspace checkout.',
          403,
        );
      }
    }
  }

  // Reject checkout metadata and linked components even when the final directory is absent.
  let check = resolvedStore;
  while (true) {
    if (existsSync(check)) {
      const st = lstatSync(check);
      if (st.isSymbolicLink() && !(process.platform === 'darwin' && ['/tmp', '/var', '/etc'].includes(check))) {
        throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', `Symlink forbidden in hibernation store path: "${check}".`, 403);
      }
      if (!st.isDirectory() && !st.isSymbolicLink()) {
        throw new ActorHibernationError('HIBERNATION_STORAGE_UNSAFE_PATH', `Non-directory component in store path: "${check}".`, 403);
      }
      if (existsSync(join(check, '.git'))) {
        throw new ActorHibernationError('HIBERNATION_STORAGE_UNSAFE_PATH', 'Store must be outside repository checkouts.', 403);
      }
    }
    const parent = dirname(check);
    if (parent === check) break;
    check = parent;
  }

  mkdirSync(resolvedStore, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    chmodSync(resolvedStore, 0o700);
  }
  return realpathSync(resolvedStore);
}

/** Runtime storage is ephemeral unless the operator supplies both durable storage and private keys. */
export function hibernationRuntimeStorage(scope: string, ephemeralRoot: string, forbidden: string[]) {
  const durable = process.env.AGENT_OS_HIBERNATION_STORE_DIR?.trim();
  const keyFile = process.env.AGENT_OS_HIBERNATION_KEYS_FILE?.trim();
  const runtimeId = randomUUID();
  if (!durable && !keyFile) {
    const root = join(process.env.AGENT_OS_PHASE58_STATE_DIR?.trim() || ephemeralRoot, scope, runtimeId);
    return { hibernationStoreDir: join(root, 'bundles'), slotRootDir: join(root, 'slots') };
  }
  const refuse = () => new ActorHibernationError('HIBERNATION_STORAGE_UNSAFE_PATH',
    'Provide a private operator key file outside all checkouts and a separate absolute hibernation directory.', 403);
  if (!durable || !keyFile || !isAbsolute(durable) || !isAbsolute(keyFile)) throw refuse();
  const keyStat = lstatSync(keyFile);
  const path = realpathSync(keyFile);
  if (!keyStat.isFile() || keyStat.nlink !== 1 || keyStat.size > 65536 ||
      (process.platform !== 'win32' && (keyStat.mode & 0o077) !== 0) ||
      [...forbidden, durable].some(dir => isPathInsideOrEqual(path, existsSync(dir) ? realpathSync(dir) : resolve(dir)))) throw refuse();
  for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    if (existsSync(join(parent, '.git'))) throw refuse();
  }
  const keys = JSON.parse(readFileSync(keyFile, 'utf8'));
  if (!keys || typeof keys.encryptionKeyBase64 !== 'string' || !keys.signerKeyId ||
      typeof keys.signerPrivateKeyPem !== 'string' || typeof keys.trustedPublicKeysById?.[keys.signerKeyId] !== 'string') throw refuse();
  const encryptionKey = Buffer.from(keys.encryptionKeyBase64, 'base64');
  assertValidAesKey(encryptionKey);
  return {
    hibernationStoreDir: join(durable, scope, 'bundles'), slotRootDir: join(durable, scope, 'slots', runtimeId),
    encryptionKey, signerKeyId: String(keys.signerKeyId), signerPrivateKeyPem: String(keys.signerPrivateKeyPem),
    trustedPublicKeysById: keys.trustedPublicKeysById as Record<string, string>,
  };
}

function atomicWritePrivateJson(filePath: string, data: unknown, faultInject?: 'mid_write_crash' | 'enospc'): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(filePath)) {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || st.nlink > 1) {
      throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', `Refusing to write symlink/hardlink store file "${filePath}".`, 403);
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const serialized = JSON.stringify(data, null, 2);
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    if (faultInject === 'enospc') {
      throw new ActorHibernationError('HIBERNATION_DISK_FULL', 'Simulated ENOSPC while persisting hibernation bundle.', 507);
    }
    if (faultInject === 'mid_write_crash') {
      writeSync(fd, serialized.slice(0, Math.max(1, Math.floor(serialized.length / 3))));
      throw new Error('INJECTED_MID_WRITE_CRASH');
    }
    writeFileSync(fd, serialized, 'utf8');
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  closeSync(fd);
  renameSync(tmpPath, filePath);
  if (process.platform !== 'win32') {
    const dirFd = openSync(dir, 'r');
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    chmodSync(filePath, 0o600);
  }
}

interface ReplayJournalState {
  schemaVersion: 'agent-os/hibernation-replay-journal/v1';
  /** JSON-encoded [tenantId, projectId, actorId] -> committed generation. */
  consumedGenerationByActor?: Record<string, number>;
  bundleByActor?: Record<string, string>;
  highestGenerationByActor: Record<string, number>;
  /** Most recent consumed IDs per scope. */
  consumedBundleIds: Record<string, string[]>;
}

/**
 * Atomic, out-of-checkout private store for Actor Hibernation Bundles with prior-generation
 * retention (mid-checkpoint crash safety) and persistent anti-replay generation tracking.
 */
export class ActorHibernationStore {
  public readonly storeDir: string;
  private readonly journalPath: string;

  constructor(opts: { storeDir: string; forbiddenCheckoutDirs?: readonly string[] }) {
    this.storeDir = assertSafeOutOfCheckoutStoreDir(opts.storeDir, opts.forbiddenCheckoutDirs ?? []);
    this.journalPath = join(this.storeDir, 'replay-journal.json');
  }

  private actorKey(tenantId: string, projectId: string, actorId: string): string {
    return JSON.stringify([tenantId, projectId, actorId]);
  }

  private actorDir(tenantId: string, projectId: string, actorId: string): string {
    const hash = sha256Hex(this.actorKey(tenantId, projectId, actorId)).slice(0, 24);
    const dir = join(this.storeDir, 'actors', hash);
    for (const path of [this.storeDir, dirname(dir), dir]) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
        throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', 'Unsafe actor store directory.', 403);
      }
    }
    return dir;
  }

  private exclusive<T>(operation: () => T): T {
    const path = this.journalPath + '.lock';
    let fd: number;
    try { fd = openSync(path, 'wx', 0o600); }
    catch (error: any) {
      if (error.code !== 'EEXIST') throw error;
      throw new ActorHibernationError('HIBERNATION_REPLAY_DETECTED', 'Another process is committing a checkpoint or wake.', 409);
    }
    try { return operation(); }
    finally { closeSync(fd); unlinkSync(path); }
  }

  private readJournal(): ReplayJournalState {
    if (!existsSync(this.journalPath)) {
      const actors = join(this.storeDir, 'actors');
      if (existsSync(actors) && readdirSync(actors).some(name => existsSync(join(actors, name, 'latest.json')))) {
        throw new ActorHibernationError('HIBERNATION_REPLAY_DETECTED', 'Missing checkpoint generation journal.', 409);
      }
      return {
        schemaVersion: 'agent-os/hibernation-replay-journal/v1',
        highestGenerationByActor: {},
        consumedBundleIds: {},
      };
    }
    const st = lstatSync(this.journalPath);
    if (st.isSymbolicLink() || st.nlink > 1) {
      throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', 'Replay journal file is a symlink or hardlink.', 403);
    }
    return JSON.parse(readFileSync(this.journalPath, 'utf8')) as ReplayJournalState;
  }

  getHighestGeneration(tenantId: string, projectId: string, actorId: string): number {
    const j = this.readJournal();
    return j.highestGenerationByActor[this.actorKey(tenantId, projectId, actorId)] ?? 0;
  }

  /**
   * Persists a verified bundle atomically, retaining prior generations so a crash mid-write
   * leaves the previously verified `latest` pointer completely intact!
   */
  saveBundle(
    bundle: ActorHibernationBundleEnvelope,
    opts?: { faultInject?: 'mid_write_crash' | 'enospc' },
  ): { generationPath: string; retainedGenerations: number[] } {
    return this.exclusive(() => this.commitBundle(bundle, opts));
  }

  private commitBundle(bundle: ActorHibernationBundleEnvelope, opts?: { faultInject?: 'mid_write_crash' | 'enospc' }) {
    const valid = validateHibernationBundleEnvelope(bundle);
    const key = this.actorKey(valid.tenantId, valid.projectId, valid.actorId);
    const journal = this.readJournal();
    const currentHigh = journal.highestGenerationByActor[key] ?? 0;
    if (valid.checkpointGeneration <= currentHigh) {
      throw new ActorHibernationError(
        'HIBERNATION_REPLAY_DETECTED',
        `Checkpoint generation ${valid.checkpointGeneration} must exceed stored generation ${currentHigh}.`,
        409,
      );
    }

    const dir = this.actorDir(valid.tenantId, valid.projectId, valid.actorId);
    const genPath = join(dir, `gen-${valid.checkpointGeneration}.bundle.json`);
    const latestPath = join(dir, 'latest.json');

    // Step 1: write generation file (if crash/ENOSPC occurs here, latest.json still points to prior verified generation!)
    atomicWritePrivateJson(genPath, valid, opts?.faultInject);

    if (readFileSync(genPath, 'utf8') !== JSON.stringify(valid, null, 2)) {
      throw new ActorHibernationError('HIBERNATION_TAMPERED', 'Durable checkpoint read-back failed.', 409);
    }
    // The journal is the commit point. A crash after this pointer write leaves the prior generation usable.
    atomicWritePrivateJson(latestPath, {
      bundleId: valid.bundleId,
      checkpointGeneration: valid.checkpointGeneration,
      fileName: `gen-${valid.checkpointGeneration}.bundle.json`,
      updatedAt: valid.createdAt,
    });

    // Step 3: advance replay journal floor
    journal.highestGenerationByActor[key] = valid.checkpointGeneration;
    (journal.bundleByActor ??= {})[key] = valid.bundleId;
    atomicWritePrivateJson(this.journalPath, journal);

    const retainedGenerations = this.listGenerations(valid.tenantId, valid.projectId, valid.actorId);
    return { generationPath: genPath, retainedGenerations };
  }

  listGenerations(tenantId: string, projectId: string, actorId: string): number[] {
    const dir = this.actorDir(tenantId, projectId, actorId);
    if (!existsSync(dir)) return [];
    const gens: number[] = [];
    for (const f of readdirSync(dir)) {
      const m = f.match(/^gen-(\d+)\.bundle\.json$/);
      if (m) gens.push(Number(m[1]));
    }
    return gens.sort((a, b) => a - b);
  }

  loadLatestBundle(tenantId: string, projectId: string, actorId: string): ActorHibernationBundleEnvelope | null {
    const dir = this.actorDir(tenantId, projectId, actorId);
    const latestPath = join(dir, 'latest.json');
    if (!existsSync(latestPath)) {
      if (this.getHighestGeneration(tenantId, projectId, actorId) > 0) {
        throw new ActorHibernationError('HIBERNATION_TAMPERED', 'Missing latest checkpoint pointer.', 409);
      }
      return null;
    }
    const st = lstatSync(latestPath);
    if (st.isSymbolicLink() || st.nlink > 1) {
      throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', 'latest.json is a symlink or hardlink.', 403);
    }
    const ptr = JSON.parse(readFileSync(latestPath, 'utf8')) as { fileName?: string };
    if (!ptr.fileName || ptr.fileName.includes('/') || ptr.fileName.includes('\\') || ptr.fileName.includes('..')) {
      throw new ActorHibernationError('HIBERNATION_TAMPERED', 'Corrupt latest.json pointer.', 409);
    }
    const journal = this.readJournal();
    const key = this.actorKey(tenantId, projectId, actorId);
    const generation = journal.highestGenerationByActor[key];
    if (!generation) throw new ActorHibernationError('HIBERNATION_REPLAY_DETECTED', 'Uncommitted generation.', 409);
    const bundlePath = join(dir, `gen-${generation}.bundle.json`);
    if (!existsSync(bundlePath)) throw new ActorHibernationError('HIBERNATION_TAMPERED', 'Committed generation is missing.', 409);
    const bst = lstatSync(bundlePath);
    if (bst.isSymbolicLink() || bst.nlink > 1) {
      throw new ActorHibernationError('HIBERNATION_LINK_FORBIDDEN', 'Bundle file is a symlink or hardlink.', 403);
    }
    const saved = validateHibernationBundleEnvelope(JSON.parse(readFileSync(bundlePath, 'utf8')));
    if (saved.bundleId !== journal.bundleByActor?.[key] || saved.checkpointGeneration !== generation ||
        saved.tenantId !== tenantId || saved.projectId !== projectId || saved.actorId !== actorId) {
      throw new ActorHibernationError('HIBERNATION_TAMPERED', 'Stored checkpoint disagrees with committed scope or generation.', 409);
    }
    return saved;
  }

  /**
   * Marks a restored bundleId consumed so identical bundle replay fails closed (`409 HIBERNATION_REPLAY_DETECTED`).
   */
  markBundleConsumed(tenantId: string, projectId: string, actorId: string, bundleId: string, generation: number): void {
    this.exclusive(() => this.consume(tenantId, projectId, actorId, bundleId, generation));
  }

  private consume(tenantId: string, projectId: string, actorId: string, bundleId: string, generation: number): void {
    const key = this.actorKey(tenantId, projectId, actorId);
    const journal = this.readJournal();
    const list = journal.consumedBundleIds[key] ?? [];
    const high = journal.highestGenerationByActor[key] ?? 0;
    if (!Number.isSafeInteger(generation) || generation <= (journal.consumedGenerationByActor?.[key] ?? 0) ||
        generation < high || (generation === high && journal.bundleByActor?.[key] !== bundleId) || list.includes(bundleId)) {
      throw new ActorHibernationError(
        'HIBERNATION_REPLAY_DETECTED',
        `Hibernation bundle "${bundleId}" was already consumed.`,
        409,
      );
    }
    (journal.consumedGenerationByActor ??= {})[key] = generation;
    list.push(bundleId);
    journal.consumedBundleIds[key] = list.slice(-64);
    journal.highestGenerationByActor[key] = Math.max(journal.highestGenerationByActor[key] ?? 0, generation);
    atomicWritePrivateJson(this.journalPath, journal);
  }

  isBundleConsumed(tenantId: string, projectId: string, actorId: string, bundleId: string): boolean {
    const key = this.actorKey(tenantId, projectId, actorId);
    const journal = this.readJournal();
    return (journal.consumedBundleIds[key] ?? []).includes(bundleId);
  }
}

/**
 * High-level coordinator pairing cryptographic bundle creation/restoration with durable
 * out-of-checkout storage and anti-replay protection.
 */
export class ActorHibernationManager {
  public readonly store: ActorHibernationStore;

  constructor(opts: { storeDir: string; forbiddenCheckoutDirs?: readonly string[] }) {
    this.store = new ActorHibernationStore(opts);
  }

  hibernateActor(
    input: Omit<CreateActorHibernationBundleInput, 'checkpointGeneration'> & {
      checkpointGeneration?: number;
      trustedPublicKeysById?: Readonly<Record<string, string>>;
      faultInject?: 'mid_write_crash' | 'enospc';
    },
  ): { bundle: ActorHibernationBundleEnvelope; generationPath: string; retainedGenerations: number[] } {
    const nextGen =
      input.checkpointGeneration ?? this.store.getHighestGeneration(input.tenantId, input.projectId, input.actorId) + 1;
    const bundle = createActorHibernationBundle({
      ...input,
      checkpointGeneration: nextGen,
    });
    inspectActorCheckpoint({ bundle, expectedTenantId: input.tenantId, expectedProjectId: input.projectId,
      expectedActorId: input.actorId, expectedBaseRevision: input.baseRevision, expectedPolicyDigest: input.policyDigest,
      encryptionKey: input.encryptionKey, limits: input.limits,
      trustedPublicKeysById: input.trustedPublicKeysById ?? { [input.signerKeyId]: createPublicKey(input.signerPrivateKeyPem)
        .export({ type: 'spki', format: 'pem' }).toString() } });
    const saved = this.store.saveBundle(bundle, { faultInject: input.faultInject });
    return { bundle, ...saved };
  }

  resumeActor(
    input: Omit<VerifyAndRestoreBundleInput, 'bundle' | 'minCheckpointGeneration'> & {
      bundle?: ActorHibernationBundleEnvelope;
      consumeReplayToken?: boolean;
    },
  ): RestoredActorHibernationResult {
    const bundle =
      input.bundle ?? this.store.loadLatestBundle(input.expectedTenantId, input.expectedProjectId, input.expectedActorId);
    if (!bundle) {
      throw new ActorHibernationError(
        'HIBERNATION_NOT_FOUND',
        `No hibernation checkpoint found for actor "${input.expectedActorId}".`,
        404,
      );
    }
    if (this.store.isBundleConsumed(input.expectedTenantId, input.expectedProjectId, input.expectedActorId, bundle.bundleId)) {
      throw new ActorHibernationError(
        'HIBERNATION_REPLAY_DETECTED',
        `Hibernation bundle "${bundle.bundleId}" has already been consumed.`,
        409,
      );
    }
    const minGen = this.store.getHighestGeneration(input.expectedTenantId, input.expectedProjectId, input.expectedActorId);
    const result = verifyAndRestoreActorHibernationBundle({
      ...input,
      bundle,
      minCheckpointGeneration: minGen > 0 ? minGen : 1,
    });
    if (input.consumeReplayToken !== false) {
      this.store.markBundleConsumed(
        input.expectedTenantId,
        input.expectedProjectId,
        input.expectedActorId,
        result.bundleId,
        result.checkpointGeneration,
      );
    }
    return result;
  }
}
