// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprints 51.0.1 / P10 & P11) — Paired Execution Node Registry,
 * Owner-Approved Ed25519 Pairing, Warm-Box Diff Gate & Fenced Remote Offload Controller.
 *
 * Non-negotiable security & honesty invariants:
 * 1. Out-of-checkout private state persistence (never trusts checkout files or caller actor fields).
 * 2. Digest-pinned runner images only (`repo@sha256:<64hex>` -> 400 UNPINNED_RUNNER_IMAGE).
 * 3. Zero long-lived credentials, wallet material, or secret-bearing diffs transferred
 *    (403 REMOTE_NODE_SECRET_FORBIDDEN / 403 UNREVIEWED_OR_SECRET_DIFF_BLOCKED, 0 outbound bytes).
 * 4. Hard `local_only` boundary (403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED, 0 outbound bytes).
 * 5. Atomic fencing (`assignmentRevision`, `leaseToken`, `nodeEpoch`): revoked/disconnected/reassigned
 *    attempts fail closed with 409 WORK_UNIT_FENCED and flag mandatory orphan workspace cleanup.
 * 6. Honest turnaround & laptop savings telemetry: absent local baselines are explicitly tagged
 *    `freshness: 'unavailable'` (never fabricated); heartbeats prove connectivity only.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { lstatSync, rmSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { redactSensitiveText } from './guardrails.js';
import type { VerificationVerdict } from './task-verifiers.js';

export type PairedNodeErrorCode =
  | 'INVALID_NODE_INPUT'
  | 'INVALID_TRANSPORT_ENDPOINT'
  | 'UNPINNED_RUNNER_IMAGE'
  | 'REMOTE_NODE_SECRET_FORBIDDEN'
  | 'STATE_DIR_INSIDE_WORKSPACE'
  | 'PAIRING_CHALLENGE_NOT_FOUND'
  | 'PAIRING_CHALLENGE_EXPIRED'
  | 'PAIRING_CHALLENGE_CONSUMED'
  | 'PAIRING_SIGNATURE_INVALID'
  | 'NODE_NOT_FOUND'
  | 'NODE_REVOKED'
  | 'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED'
  | 'REMOTE_OFFLOAD_POLICY_REQUIRED'
  | 'UNREVIEWED_OR_SECRET_DIFF_BLOCKED'
  | 'RESOURCE_CEILING_EXCEEDED'
  | 'ATTEMPT_NOT_FOUND'
  | 'WORK_UNIT_FENCED'
  | 'RESULT_SIGNATURE_INVALID';

export class PairedNodeError extends Error {
  constructor(
    public readonly code: PairedNodeErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PairedNodeError';
  }
}

export type PairedNodeTransport = 'direct_lan' | 'wireguard_mesh' | 'hosted_relay';
export type PairedNodeStatus = 'paired' | 'offline' | 'revoked';
export type TelemetryFreshness = 'reported' | 'estimated' | 'stale' | 'unavailable';

export interface NodeResourceCeilings {
  maxCpuCores: number;
  maxRamMb: number;
  maxDiskMb: number;
  maxWallTimeMs: number;
  egressPolicy: 'none' | 'loopback_only';
}

export interface PairedNodePairingChallenge {
  challengeId: string;
  nonce: string;
  ownerId: string;
  transport: PairedNodeTransport;
  displayNameHint: string;
  createdAt: string;
  expiresAt: string;
  consumed: boolean;
}

export interface PairedExecutionNodeRecord {
  nodeId: string;
  displayName: string;
  ownerId: string;
  platform: 'linux';
  transport: PairedNodeTransport;
  endpoint: string;
  publicKeyPem: string;
  keyFingerprintSha256: string;
  pinnedRunnerImages: string[];
  resourceCeilings: NodeResourceCeilings;
  status: PairedNodeStatus;
  nodeEpoch: number;
  pairedAt: string;
  lastHeartbeatAt: string | null;
  heartbeatFreshness: TelemetryFreshness;
  heartbeatProvesConnectivityOnly: true;
  revokedAt?: string;
  revokedBy?: string;
  revocationReason?: string;
  credentialsMounted: false;
  walletAccess: false;
}

export interface ProjectRemoteOffloadPolicy {
  projectId: string;
  workspaceDir: string;
  localOnly: boolean;
  remoteOffloadApproved: boolean;
  approvedNodeId: string;
  approvedEpoch: number;
  approvedKey: string;
  approvedRunnerImage: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  maxDiffBytes: number;
  requireReviewedDiffDigest: true;
}

export interface RemoteOffloadTurnaroundTelemetry {
  snapshotTransferMs: number;
  cacheHit: boolean;
  queueDelayMs: number;
  executionMs: number;
  teardownMs: number;
  totalWallMs: number;
  localBaselineWallMs: number | null;
  wallTimeDeltaMs: number | null;
  laptopCpuSavedPct: number | null;
  laptopRamSavedMb: number | null;
  remotePeakRssMb: number | null;
  freshness: TelemetryFreshness;
  source: string;
  observedAt: string;
}

export interface RemoteOffloadAttemptRecord {
  attemptId: string;
  projectId: string;
  operationId: string;
  workUnitId: string;
  assignmentRevision: number;
  leaseToken: string;
  executionTarget: 'paired_node' | 'local_desktop';
  nodeId: string | null;
  nodeEpoch: number;
  runnerImage: string | null;
  snapshotId: string;
  repoSha: string;
  sourceFingerprint: string;
  verifierId: string;
  reviewedDiffDigest: string | null;
  outboundBytes: number;
  status: 'dispatched' | 'completed' | 'failed' | 'fenced' | 'reassigned';
  dispatchedAt: string;
  completedAt?: string;
  fencedReason?: string;
  orphanedWorkspaceCleaned: boolean;
  verdict?: VerificationVerdict;
  telemetry?: RemoteOffloadTurnaroundTelemetry;
  reassignedFromAttemptId?: string;
}

export interface CompletePairingInput {
  challengeId: string;
  /** Must be supplied from authenticated server operator/RBAC identity, never untrusted body fields. */
  authenticatedOwnerId: string;
  nodeId: string;
  displayName: string;
  platform: 'linux';
  endpoint: string;
  publicKeyPem: string;
  pinnedRunnerImages: string[];
  resourceCeilings: NodeResourceCeilings;
  signatureBase64: string;
  metadata?: Record<string, unknown>;
}

export interface DispatchOffloadInput {
  projectId: string;
  workspaceDir: string;
  localOnly: boolean;
  operationId: string;
  workUnitId: string;
  assignmentRevision: number;
  leaseToken: string;
  nodeId: string;
  runnerImage: string;
  snapshotId: string;
  repoSha: string;
  sourceFingerprint: string;
  verifierId: string;
  snapshotBytes: number;
  diffText?: string;
  diffPaths?: string[];
  reviewedDiffDigest?: string;
  requestedWallTimeMs?: number;
  requestedRamMb?: number;
  requestedDiskMb?: number;
  extraEnv?: Record<string, unknown>;
}

export interface SignedOffloadResultSubmission {
  attemptId: string;
  operationId: string;
  assignmentRevision: number;
  leaseToken: string;
  nodeId: string;
  nodeEpoch: number;
  sourceFingerprint: string;
  reviewedDiffDigest: string;
  runnerImage: string;
  verdict: VerificationVerdict;
  telemetry: Omit<RemoteOffloadTurnaroundTelemetry, 'localBaselineWallMs' | 'wallTimeDeltaMs' | 'laptopCpuSavedPct' | 'laptopRamSavedMb' | 'freshness'> & {
    localBaselineWallMs?: number | null;
    localBaselineCpuPct?: number | null;
    localBaselineRamMb?: number | null;
    observedLaptopCpuPct?: number | null;
    observedLaptopRamMb?: number | null;
  };
  signatureBase64: string;
}

const PINNED_IMAGE_RE = /^[a-z0-9][a-z0-9._/-]{1,180}@sha256:[0-9a-f]{64}$/;
const NODE_ID_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/i;
const FORBIDDEN_SECRET_KEY_RE =
  /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|gh[_-]?token|github[_-]?token|mnemonic|seed[_-]?phrase|wallet|vault|bearer|authorization|\.env\b)/i;
const FORBIDDEN_DIFF_PATH_RE =
  /(^|\/)(\.env(\..+)?|id_rsa|id_ed25519|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.aos-vault\.json|wallet\.json|credentials\.json|secrets?\.[a-z0-9]+)$/i;
const FORBIDDEN_SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
];

const SCHEMA_VERSION = 'agent-os-paired-nodes/v2';

interface PersistedPairedNodeState {
  schema: typeof SCHEMA_VERSION;
  challenges: PairedNodePairingChallenge[];
  nodes: PairedExecutionNodeRecord[];
  policies: ProjectRemoteOffloadPolicy[];
  attempts: RemoteOffloadAttemptRecord[];
}

export function pairedNodeSha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function computeKeyFingerprintSha256(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return pairedNodeSha256Hex(der);
}

export function canonicalPairingSignPayload(input: {
  challengeId: string;
  nonce: string;
  nodeId: string;
  transport: PairedNodeTransport;
  endpoint: string;
  publicKeyPem: string;
  pinnedRunnerImages: string[];
  resourceCeilings: NodeResourceCeilings;
}): string {
  const keyFp = computeKeyFingerprintSha256(input.publicKeyPem);
  const sortedImages = [...input.pinnedRunnerImages].sort();
  const c = input.resourceCeilings;
  return JSON.stringify(['agent-os-node-pair/v2', input.challengeId, input.nonce, input.nodeId,
    'linux', input.transport, input.endpoint, keyFp, sortedImages,
    c.maxCpuCores, c.maxRamMb, c.maxDiskMb, c.maxWallTimeMs, c.egressPolicy]);
}

export function signPairingChallengePayload(
  privateKeyPem: string,
  input: Parameters<typeof canonicalPairingSignPayload>[0],
): string {
  const payload = Buffer.from(canonicalPairingSignPayload(input), 'utf8');
  return cryptoSign(null, payload, createPrivateKey(privateKeyPem)).toString('base64');
}

export function canonicalResultSignPayload(input: {
  attemptId: string;
  operationId: string;
  assignmentRevision: number;
  leaseToken: string;
  nodeId: string;
  nodeEpoch: number;
  sourceFingerprint: string;
  reviewedDiffDigest: string;
  runnerImage: string;
  verdictDigest: string;
  telemetryDigest: string;
}): string {
  return JSON.stringify([
    'agent-os-node-result/v2',
    input.sourceFingerprint, input.reviewedDiffDigest, input.runnerImage,
    input.attemptId,
    input.operationId,
    String(input.assignmentRevision),
    input.leaseToken,
    input.nodeId,
    String(input.nodeEpoch),
    input.verdictDigest,
    input.telemetryDigest,
  ]);
}

export function signOffloadResultPayload(
  privateKeyPem: string,
  input: Parameters<typeof canonicalResultSignPayload>[0],
): string {
  const payload = Buffer.from(canonicalResultSignPayload(input), 'utf8');
  return cryptoSign(null, payload, createPrivateKey(privateKeyPem)).toString('base64');
}

export function assertPinnedRunnerImage(image: string): string {
  const trimmed = String(image ?? '').trim();
  if (!PINNED_IMAGE_RE.test(trimmed)) {
    throw new PairedNodeError(
      'UNPINNED_RUNNER_IMAGE',
      `Runner image "${trimmed || '<empty>'}" must be digest-pinned as "<repository>@sha256:<64-lowercase-hex>". Mutable tags are refused.`,
      400,
    );
  }
  return trimmed;
}

export function scanObjectForRemoteSecrets(value: unknown, path = 'payload'): string | null {
  if (typeof value === 'string') {
    for (const pat of FORBIDDEN_SECRET_VALUE_PATTERNS) {
      if (pat.test(value)) return `Secret token pattern detected at ${path}`;
    }
    const red = redactSensitiveText(value);
    if (red.redacted) return `Sensitive content (${red.categories.join(', ')}) detected at ${path}`;
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = scanObjectForRemoteSecrets(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
        return `Forbidden credential/secret key "${k}" at ${path}.${k}`;
      }
      const hit = scanObjectForRemoteSecrets(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

function isPrivateLanOrLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m172 = h.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (h.endsWith('.local') || h.endsWith('.lan')) return true;
  return false;
}

function isWireGuardMeshHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === '127.0.0.1' || h === '::1') return true; // loopback permitted for local WireGuard port-forward/CI
  const mCgnat = h.match(/^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (mCgnat && Number(mCgnat[1]) >= 64 && Number(mCgnat[1]) <= 127) return true;
  if (isIPv6(h) && /^f[cd]/.test(h)) return true;
  if (h.endsWith('.ts.net') || h.endsWith('.wg.internal') || h.endsWith('.mesh.internal')) return true;
  return false;
}

export function validateNodeTransportEndpoint(transport: PairedNodeTransport, endpoint: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(endpoint ?? '').trim());
  } catch {
    throw new PairedNodeError('INVALID_TRANSPORT_ENDPOINT', `Invalid endpoint URL "${endpoint}".`, 400);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new PairedNodeError('INVALID_TRANSPORT_ENDPOINT', `Unsupported protocol "${parsed.protocol}".`, 400);
  }
  if (parsed.username || parsed.password) {
    throw new PairedNodeError(
      'REMOTE_NODE_SECRET_FORBIDDEN',
      'Embedded URL credentials are forbidden on paired execution node endpoints.',
      403,
    );
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if ((parsed.protocol !== 'https:' && host !== '127.0.0.1' && host !== '::1')
      || parsed.pathname !== '/' || parsed.href.includes('?') || parsed.href.includes('#')) {
    throw new PairedNodeError('INVALID_TRANSPORT_ENDPOINT', 'Use an HTTPS origin or a numeric HTTP loopback tunnel.', 400);
  }
  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host.startsWith('169.254.')) {
    throw new PairedNodeError('INVALID_TRANSPORT_ENDPOINT', 'Cloud metadata endpoints are strictly forbidden.', 403);
  }
  if (transport === 'direct_lan') {
    if (!isPrivateLanOrLoopbackHost(host)) {
      throw new PairedNodeError(
        'INVALID_TRANSPORT_ENDPOINT',
        `direct_lan endpoint "${host}" must target an RFC1918 LAN or loopback address.`,
        400,
      );
    }
  } else if (transport === 'wireguard_mesh') {
    if (!isWireGuardMeshHost(host)) {
      throw new PairedNodeError(
        'INVALID_TRANSPORT_ENDPOINT',
        `wireguard_mesh endpoint "${host}" must target a WireGuard CGNAT (100.64.0.0/10), ULA IPv6, or mesh domain.`,
        400,
      );
    }
  } else if (transport === 'hosted_relay') {
    if (parsed.protocol !== 'https:' && host !== '127.0.0.1' && host !== 'localhost') {
      throw new PairedNodeError(
        'INVALID_TRANSPORT_ENDPOINT',
        'hosted_relay requires https:// (except explicit local test loopback).',
        400,
      );
    }
  } else {
    throw new PairedNodeError('INVALID_NODE_INPUT', `Unknown transport "${String(transport)}".`, 400);
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function assertStatePathOutsideWorkspace(stateFile: string, workspaceDir?: string): void {
  if (!isAbsolute(stateFile)) {
    throw new PairedNodeError('STATE_DIR_INSIDE_WORKSPACE', 'Paired node stateFile must be an absolute path.', 400);
  }
  // Validate existing ancestors as well as the file, even for first-use paths.
  for (let cur = stateFile; ; cur = dirname(cur)) {
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || (cur === stateFile && (!st.isFile() || st.nlink !== 1))
        || (cur !== stateFile && !st.isDirectory()))) {
      throw new PairedNodeError('STATE_DIR_INSIDE_WORKSPACE', 'Unsafe paired state path.', 403);
    }
    if (st && process.platform !== 'win32' && (cur === stateFile || cur === dirname(stateFile))
        && ((st.mode & 0o077) || st.uid !== process.getuid?.())) {
      throw new PairedNodeError('STATE_DIR_INSIDE_WORKSPACE', 'Private owner-only state directory and files required.', 403);
    }
    if (dirname(cur) === cur) break;
  }
  if (!workspaceDir) return;
  const resolvedWs = existsSync(workspaceDir) ? realpathSync(workspaceDir) : resolve(workspaceDir);
  const parentDir = dirname(stateFile);
  const resolvedStateParent = existsSync(parentDir) ? realpathSync(parentDir) : resolve(parentDir);
  const rel = relative(resolvedWs, resolvedStateParent);
  if (!isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel)) {
    throw new PairedNodeError(
      'STATE_DIR_INSIDE_WORKSPACE',
      'Paired node registry state must live in an operator-owned directory strictly outside the repository checkout.',
      403,
    );
  }
}

export function validateReviewedDiffForTransfer(input: {
  diffText?: string;
  diffPaths?: string[];
  reviewedDiffDigest?: string;
  maxDiffBytes: number;
}): { reviewedDiffDigest: string | null; diffBytes: number } {
  const diffText = input.diffText ?? '';
  const diffPaths = input.diffPaths ?? [];
  if (!diffText && diffPaths.length === 0) {
    return { reviewedDiffDigest: null, diffBytes: 0 };
  }
  const diffBytes = Buffer.byteLength(diffText, 'utf8');
  if (diffBytes > input.maxDiffBytes) {
    throw new PairedNodeError(
      'UNREVIEWED_OR_SECRET_DIFF_BLOCKED',
      `Dirty diff (${diffBytes} B) exceeds approved maxDiffBytes (${input.maxDiffBytes} B).`,
      403,
      { outboundBytes: 0 },
    );
  }
  const actualDigest = pairedNodeSha256Hex(diffText);
  const expected = String(input.reviewedDiffDigest ?? '').trim().toLowerCase();
  if (!expected || expected !== actualDigest) {
    throw new PairedNodeError(
      'UNREVIEWED_OR_SECRET_DIFF_BLOCKED',
      'Dirty workspace diff requires an exact human-reviewed reviewedDiffDigest SHA-256 before leaving the device.',
      403,
      { outboundBytes: 0, actualDigest },
    );
  }
  for (const rawPath of diffPaths) {
    const normalized = String(rawPath).replaceAll('\\', '/').trim();
    if (!normalized || normalized.startsWith('/') || normalized.includes('..') || FORBIDDEN_DIFF_PATH_RE.test(normalized)) {
      throw new PairedNodeError(
        'UNREVIEWED_OR_SECRET_DIFF_BLOCKED',
        `Diff touches forbidden or sensitive path "${rawPath}". Refused before transfer.`,
        403,
        { outboundBytes: 0, path: rawPath },
      );
    }
  }
  const secretHit = scanObjectForRemoteSecrets(diffText, 'diffText');
  if (secretHit) {
    throw new PairedNodeError(
      'UNREVIEWED_OR_SECRET_DIFF_BLOCKED',
      `Secret-bearing diff refused before transfer: ${secretHit}`,
      403,
      { outboundBytes: 0 },
    );
  }
  return { reviewedDiffDigest: actualDigest, diffBytes };
}

export interface PairedExecutionNodeRegistryOptions {
  stateFile?: string | null;
  workspaceDir?: string;
  heartbeatStaleMs?: number;
  now?: () => Date;
}

export class PairedExecutionNodeRegistry {
  private readonly challenges = new Map<string, PairedNodePairingChallenge>();
  private readonly nodes = new Map<string, PairedExecutionNodeRecord>();
  private readonly policies = new Map<string, ProjectRemoteOffloadPolicy>();
  private readonly attempts = new Map<string, RemoteOffloadAttemptRecord>();
  private readonly heartbeatStaleMs: number;
  private readonly now: () => Date;

  constructor(private readonly opts: PairedExecutionNodeRegistryOptions = {}) {
    if (opts.stateFile) {
      assertStatePathOutsideWorkspace(opts.stateFile, opts.workspaceDir);
    }
    this.heartbeatStaleMs = Math.max(5_000, opts.heartbeatStaleMs ?? 60_000);
    this.now = opts.now ?? (() => new Date());
    this.load();
  }

  private loadedBytes: string | undefined;
  private load(): void {
    const file = this.opts.stateFile;
    if (!file) return;
    assertStatePathOutsideWorkspace(file, this.opts.workspaceDir);
    this.loadedBytes = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    this.challenges.clear();
    this.nodes.clear();
    this.policies.clear();
    this.attempts.clear();
    if (this.loadedBytes === undefined) return;
    const raw = JSON.parse(this.loadedBytes) as PersistedPairedNodeState;
    if (raw.schema !== SCHEMA_VERSION) throw new Error('Unsupported paired state schema');
    for (const c of raw.challenges ?? []) this.challenges.set(c.challengeId, c);
    for (const n of raw.nodes ?? []) this.nodes.set(n.nodeId, n);
    for (const p of raw.policies ?? []) this.policies.set(p.projectId, p);
    for (const a of raw.attempts ?? []) this.attempts.set(a.attemptId, a);
  }

  private save(): void {
    const file = this.opts.stateFile;
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const payload: PersistedPairedNodeState = {
      schema: SCHEMA_VERSION,
      challenges: [...this.challenges.values()],
      nodes: [...this.nodes.values()],
      policies: [...this.policies.values()],
      attempts: [...this.attempts.values()],
    };
    const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
    assertStatePathOutsideWorkspace(file, this.opts.workspaceDir);
    const lock = file + '.lock';
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch { throw new PairedNodeError('WORK_UNIT_FENCED', 'Concurrent state update. Reload before retrying.', 409); }
    try {
      if ((existsSync(file) ? readFileSync(file, 'utf8') : undefined) !== this.loadedBytes) {
        throw new PairedNodeError('WORK_UNIT_FENCED', 'State changed. Reload before retrying.', 409);
      }
      writeFileSync(tmp, JSON.stringify(payload), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
      rmSync(lock, { recursive: true, force: true });
    }
  }

  private computeHeartbeatFreshness(node: PairedExecutionNodeRecord): TelemetryFreshness {
    if (node.status !== 'paired' || !node.lastHeartbeatAt) return 'unavailable';
    const ageMs = this.now().getTime() - new Date(node.lastHeartbeatAt).getTime();
    if (!Number.isFinite(ageMs) || ageMs < 0) return 'unavailable';
    return ageMs <= this.heartbeatStaleMs ? 'reported' : 'stale';
  }

  createPairingChallenge(input: {
    authenticatedOwnerId: string;
    transport: PairedNodeTransport;
    displayNameHint?: string;
    ttlMs?: number;
  }): PairedNodePairingChallenge {
    this.load();
    const ownerId = String(input.authenticatedOwnerId ?? '').trim();
    if (!ownerId) {
      throw new PairedNodeError('INVALID_NODE_INPUT', 'Authenticated ownerId is required for pairing.', 401);
    }
    if (!['direct_lan', 'wireguard_mesh', 'hosted_relay'].includes(input.transport)) {
      throw new PairedNodeError('INVALID_NODE_INPUT', `Unsupported transport "${String(input.transport)}".`, 400);
    }
    const ttlMs = Math.max(10_000, Math.min(60_000, Math.round(input.ttlMs ?? 60_000)));
    const createdAt = this.now();
    for (const [id, pending] of this.challenges) {
      if (Date.parse(pending.expiresAt) <= createdAt.getTime()) this.challenges.delete(id);
    }
    if (!Number.isFinite(ttlMs) || this.challenges.size >= 128) {
      throw new PairedNodeError('INVALID_NODE_INPUT', 'Invalid TTL or too many challenges.', 400);
    }
    const challenge: PairedNodePairingChallenge = {
      challengeId: `pair_${randomUUID().slice(0, 12)}`,
      nonce: randomBytes(24).toString('base64url'),
      ownerId,
      transport: input.transport,
      displayNameHint: String(input.displayNameHint ?? 'Linux Execution Node').trim().slice(0, 80),
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + ttlMs).toISOString(),
      consumed: false,
    };
    this.challenges.set(challenge.challengeId, challenge);
    this.save();
    return structuredClone(challenge);
  }

  completePairingChallenge(input: CompletePairingInput): PairedExecutionNodeRecord {
    this.load();
    const challenge = this.challenges.get(input.challengeId);
    if (!challenge) {
      throw new PairedNodeError('PAIRING_CHALLENGE_NOT_FOUND', `Pairing challenge "${input.challengeId}" not found.`, 404);
    }
    if (challenge.consumed) {
      throw new PairedNodeError('PAIRING_CHALLENGE_CONSUMED', 'Pairing challenge was already used.', 409);
    }
    if (this.now().getTime() >= new Date(challenge.expiresAt).getTime()) {
      throw new PairedNodeError('PAIRING_CHALLENGE_EXPIRED', 'Pairing challenge expired; start a fresh 60-second challenge.', 410);
    }
    if (challenge.ownerId !== input.authenticatedOwnerId) {
      throw new PairedNodeError('PAIRING_SIGNATURE_INVALID', 'Authenticated operator does not match challenge owner.', 403);
    }
    const nodeId = String(input.nodeId ?? '').trim();
    if (!NODE_ID_RE.test(nodeId)) {
      throw new PairedNodeError('INVALID_NODE_INPUT', `Invalid nodeId "${nodeId}".`, 400);
    }
    if (input.platform !== 'linux') {
      throw new PairedNodeError('INVALID_NODE_INPUT', 'Phase 51 paired offload nodes must run Linux.', 400);
    }
    const endpoint = validateNodeTransportEndpoint(challenge.transport, input.endpoint);
    if (!Array.isArray(input.pinnedRunnerImages) || input.pinnedRunnerImages.length === 0) {
      throw new PairedNodeError('UNPINNED_RUNNER_IMAGE', 'At least one digest-pinned runner image is required.', 400);
    }
    const pinnedRunnerImages = [...new Set(input.pinnedRunnerImages.map(assertPinnedRunnerImage))];
    const secretHit = scanObjectForRemoteSecrets(
      { displayName: input.displayName, endpoint, metadata: input.metadata ?? {} },
      'pairing',
    );
    if (secretHit) {
      throw new PairedNodeError('REMOTE_NODE_SECRET_FORBIDDEN', secretHit, 403);
    }
    const ceilings = input.resourceCeilings;
    if (
      !ceilings || Object.keys(ceilings).length !== 5 ||
      !Number.isSafeInteger(ceilings.maxCpuCores) || ceilings.maxCpuCores < 1 || ceilings.maxCpuCores > 256 ||
      !Number.isSafeInteger(ceilings.maxRamMb) || ceilings.maxRamMb < 256 || ceilings.maxRamMb > 1_048_576 ||
      !Number.isSafeInteger(ceilings.maxDiskMb) || ceilings.maxDiskMb < 256 || ceilings.maxDiskMb > 10_485_760 ||
      !Number.isSafeInteger(ceilings.maxWallTimeMs) || ceilings.maxWallTimeMs < 5_000 || ceilings.maxWallTimeMs > 3_600_000 ||
      (ceilings.egressPolicy !== 'none' && ceilings.egressPolicy !== 'loopback_only')
    ) {
      throw new PairedNodeError('INVALID_NODE_INPUT', 'Valid bounded resourceCeilings (CPU/RAM/disk/wallTime/egressPolicy) are required.', 400);
    }

    let publicKey;
    try {
      if (typeof input.publicKeyPem !== 'string' || input.publicKeyPem.length > 256) throw new Error('Invalid public key');
      publicKey = createPublicKey(input.publicKeyPem);
      if (publicKey.export({ format: 'pem', type: 'spki' }).toString().trim() !== input.publicKeyPem.replaceAll('\r', '').trim()) {
        throw new Error('Canonical public key required');
      }
      if (publicKey.asymmetricKeyType !== 'ed25519') {
        throw new Error('Expected Ed25519 public key');
      }
    } catch (err) {
      throw new PairedNodeError(
        'PAIRING_SIGNATURE_INVALID',
        `Invalid Ed25519 public key: ${err instanceof Error ? err.message : String(err)}`,
        400,
      );
    }
    const expectedPayload = Buffer.from(
      canonicalPairingSignPayload({
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        nodeId,
        transport: challenge.transport,
        endpoint,
        publicKeyPem: input.publicKeyPem,
        pinnedRunnerImages,
        resourceCeilings: ceilings,
      }),
      'utf8',
    );
    const sigBuf = Buffer.from(String(input.signatureBase64 ?? ''), 'base64');
    const valid = sigBuf.length > 0 && cryptoVerify(null, expectedPayload, publicKey, sigBuf);
    if (!valid) {
      throw new PairedNodeError('PAIRING_SIGNATURE_INVALID', 'Node Ed25519 pairing signature verification failed.', 403);
    }

    const prev = this.nodes.get(nodeId);
    if (prev && (prev.status !== 'revoked' || prev.ownerId !== challenge.ownerId)) {
      throw new PairedNodeError('INVALID_NODE_INPUT', 'Revoke the previous pairing first.', 409);
    }
    challenge.consumed = true;
    const nowIso = this.now().toISOString();
    const record: PairedExecutionNodeRecord = {
      nodeId,
      displayName: String(input.displayName ?? challenge.displayNameHint).trim().slice(0, 80) || nodeId,
      ownerId: input.authenticatedOwnerId,
      platform: 'linux',
      transport: challenge.transport,
      endpoint,
      publicKeyPem: input.publicKeyPem,
      keyFingerprintSha256: computeKeyFingerprintSha256(input.publicKeyPem),
      pinnedRunnerImages,
      resourceCeilings: { ...ceilings },
      status: 'paired',
      nodeEpoch: (prev?.nodeEpoch ?? 0) + 1,
      pairedAt: nowIso,
      lastHeartbeatAt: null,
      heartbeatFreshness: 'unavailable',
      heartbeatProvesConnectivityOnly: true,
      credentialsMounted: false,
      walletAccess: false,
    };
    this.nodes.set(nodeId, record);
    this.save();
    return structuredClone(record);
  }

  recordHeartbeat(nodeId: string, online = true): PairedExecutionNodeRecord {
    this.load();
    const node = this.nodes.get(nodeId);
    if (!node) throw new PairedNodeError('NODE_NOT_FOUND', `Paired node "${nodeId}" not found.`, 404);
    if (node.status === 'revoked') {
      throw new PairedNodeError('NODE_REVOKED', `Paired node "${nodeId}" has been revoked.`, 403);
    }
    if (!online) {
      for (const a of this.attempts.values()) {
        if (a.nodeId === nodeId && a.status === 'dispatched') {
          a.status = 'fenced';
          a.fencedReason = 'disconnected';
        }
      }
    }
    node.status = online ? 'paired' : 'offline';
    if (online) {
      node.lastHeartbeatAt = this.now().toISOString();
    }
    node.heartbeatFreshness = online ? 'reported' : 'unavailable';
    this.save();
    return structuredClone(node);
  }

  listNodes(): PairedExecutionNodeRecord[] {
    this.load();
    return [...this.nodes.values()].map((n) => ({
      ...structuredClone(n),
      heartbeatFreshness: this.computeHeartbeatFreshness(n),
    }));
  }

  getNode(nodeId: string): PairedExecutionNodeRecord | null {
    this.load();
    const n = this.nodes.get(nodeId);
    if (!n) return null;
    return {
      ...structuredClone(n),
      heartbeatFreshness: this.computeHeartbeatFreshness(n),
    };
  }

  approveProjectOffloadPolicy(input: {
    projectId: string;
    workspaceDir: string;
    localOnly: boolean;
    nodeId: string;
    runnerImage: string;
    authenticatedOwnerId: string;
    maxDiffBytes?: number;
  }): ProjectRemoteOffloadPolicy {
    this.load();
    if (input.localOnly) {
      throw new PairedNodeError(
        'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
        `Project "${input.projectId}" is marked local_only and cannot be approved for remote node offload.`,
        403,
        { outboundBytes: 0 },
      );
    }
    const node = this.nodes.get(input.nodeId);
    if (!node) throw new PairedNodeError('NODE_NOT_FOUND', `Paired node "${input.nodeId}" not found.`, 404);
    if (node.status === 'revoked') {
      throw new PairedNodeError('NODE_REVOKED', `Cannot approve revoked node "${input.nodeId}".`, 403);
    }
    if (!input.authenticatedOwnerId || node.ownerId !== input.authenticatedOwnerId
        || !input.projectId?.trim() || input.localOnly !== false || !isAbsolute(input.workspaceDir)
        || !Number.isSafeInteger(input.maxDiffBytes ?? 1)) {
      throw new PairedNodeError('REMOTE_OFFLOAD_POLICY_REQUIRED', 'Project owner and valid policy required.', 403);
    }
    const image = assertPinnedRunnerImage(input.runnerImage);
    if (!node.pinnedRunnerImages.includes(image)) {
      throw new PairedNodeError(
        'UNPINNED_RUNNER_IMAGE',
        `Runner image "${image}" is not in paired node "${input.nodeId}" pinned allowlist.`,
        403,
      );
    }
    const policy: ProjectRemoteOffloadPolicy = {
      projectId: input.projectId,
      workspaceDir: realpathSync(input.workspaceDir),
      localOnly: false,
      remoteOffloadApproved: true,
      approvedNodeId: node.nodeId,
      approvedEpoch: node.nodeEpoch,
      approvedKey: node.keyFingerprintSha256,
      approvedRunnerImage: image,
      approvedBy: input.authenticatedOwnerId,
      approvedAt: this.now().toISOString(),
      maxDiffBytes: Math.max(1024, Math.min(4 * 1024 * 1024, Math.round(input.maxDiffBytes ?? 512 * 1024))),
      requireReviewedDiffDigest: true,
    };
    for (const a of this.attempts.values()) {
      if (a.projectId === input.projectId && a.status === 'dispatched' && a.executionTarget === 'paired_node') {
        a.status = 'fenced';
        a.fencedReason = 'policy_replaced';
      }
    }
    this.policies.set(input.projectId, policy);
    this.save();
    return structuredClone(policy);
  }

  getProjectOffloadPolicy(projectId: string): ProjectRemoteOffloadPolicy | null {
    this.load();
    const p = this.policies.get(projectId);
    return p ? structuredClone(p) : null;
  }

  listProjectOffloadPolicies(): ProjectRemoteOffloadPolicy[] {
    this.load();
    return [...this.policies.values()].map((p) => structuredClone(p));
  }

  prepareAndDispatchOffload(input: DispatchOffloadInput): RemoteOffloadAttemptRecord {
    this.load();
    if (input.localOnly) {
      throw new PairedNodeError(
        'LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED',
        `Work unit "${input.workUnitId}" belongs to a local_only Project; remote offload refused with 0 bytes transferred.`,
        403,
        { outboundBytes: 0 },
      );
    }
    const policy = this.policies.get(input.projectId);
    if (!policy || !policy.remoteOffloadApproved || policy.localOnly) {
      throw new PairedNodeError(
        'REMOTE_OFFLOAD_POLICY_REQUIRED',
        `Project "${input.projectId}" does not have explicit owner-approved remote offload policy.`,
        403,
        { outboundBytes: 0 },
      );
    }
    const node = this.nodes.get(input.nodeId);
    if (!node) throw new PairedNodeError('NODE_NOT_FOUND', `Paired node "${input.nodeId}" not found.`, 404);
    if (node.status === 'revoked') {
      throw new PairedNodeError('NODE_REVOKED', `Paired node "${input.nodeId}" is revoked; dispatch refused.`, 403, {
        outboundBytes: 0,
      });
    }
    if (input.localOnly !== false || policy.workspaceDir !== realpathSync(input.workspaceDir)
        || policy.approvedNodeId !== node.nodeId || policy.approvedEpoch !== node.nodeEpoch
        || policy.approvedKey !== node.keyFingerprintSha256 || policy.approvedRunnerImage !== input.runnerImage) {
      throw new PairedNodeError(
        'REMOTE_OFFLOAD_POLICY_REQUIRED',
        `Project "${input.projectId}" is only approved for node "${policy.approvedNodeId}", not "${node.nodeId}".`,
        403,
        { outboundBytes: 0 },
      );
    }
    const runnerImage = assertPinnedRunnerImage(input.runnerImage);
    if (!node.pinnedRunnerImages.includes(runnerImage)) {
      throw new PairedNodeError(
        'UNPINNED_RUNNER_IMAGE',
        `Runner image "${runnerImage}" is not pinned on node "${node.nodeId}".`,
        403,
        { outboundBytes: 0 },
      );
    }
    if (input.extraEnv) {
      throw new PairedNodeError('REMOTE_NODE_SECRET_FORBIDDEN', 'Environment forwarding is disabled.', 403, { outboundBytes: 0 });
    }
    if (this.computeHeartbeatFreshness(node) !== 'reported') {
      throw new PairedNodeError('WORK_UNIT_FENCED', 'Fresh signed connectivity proof required.', 409);
    }
    for (const [requested, max] of [[input.requestedWallTimeMs, node.resourceCeilings.maxWallTimeMs],
      [input.requestedRamMb, node.resourceCeilings.maxRamMb], [input.requestedDiskMb, node.resourceCeilings.maxDiskMb]] as const) {
      if (requested !== undefined && (!Number.isSafeInteger(requested) || requested <= 0 || requested > max)) {
        throw new PairedNodeError('RESOURCE_CEILING_EXCEEDED', 'Invalid resource budget.', 400, { outboundBytes: 0 });
      }
    }
    const diffCheck = validateReviewedDiffForTransfer({
      diffText: input.diffText,
      diffPaths: input.diffPaths,
      reviewedDiffDigest: input.reviewedDiffDigest,
      maxDiffBytes: policy.maxDiffBytes,
    });

    // Fence any older active attempt on the same operationId
    if (!Number.isSafeInteger(input.assignmentRevision) || input.assignmentRevision < 1
        || !input.operationId || !input.workUnitId || !input.leaseToken?.trim() || !input.verifierId
        || !/^[a-f0-9]{64}$/.test(input.sourceFingerprint) || !diffCheck.reviewedDiffDigest
        || !Number.isSafeInteger(input.snapshotBytes) || input.snapshotBytes <= 0
        || [...this.attempts.values()].some(a => a.leaseToken === input.leaseToken ||
          (a.operationId === input.operationId && (a.assignmentRevision >= input.assignmentRevision ||
            a.projectId !== input.projectId || a.workUnitId !== input.workUnitId || a.status === 'completed')))) {
      throw new PairedNodeError('WORK_UNIT_FENCED', 'Invalid or stale assignment, lease or review.', 409);
    }
    for (const prev of this.attempts.values()) {
      if (prev.operationId === input.operationId && prev.status === 'dispatched') {
        prev.status = 'fenced';
        prev.fencedReason = 'superseded_by_new_dispatch';
      }
    }
    const attempt: RemoteOffloadAttemptRecord = {
      attemptId: `offload_${randomUUID().slice(0, 12)}`,
      projectId: input.projectId,
      operationId: input.operationId,
      workUnitId: input.workUnitId,
      assignmentRevision: input.assignmentRevision,
      leaseToken: input.leaseToken,
      executionTarget: 'paired_node',
      nodeId: node.nodeId,
      nodeEpoch: node.nodeEpoch,
      runnerImage,
      snapshotId: input.snapshotId,
      repoSha: input.repoSha,
      sourceFingerprint: input.sourceFingerprint,
      verifierId: input.verifierId,
      reviewedDiffDigest: diffCheck.reviewedDiffDigest,
      outboundBytes: Math.max(0, Math.round(input.snapshotBytes)) + diffCheck.diffBytes,
      status: 'dispatched',
      dispatchedAt: this.now().toISOString(),
      orphanedWorkspaceCleaned: false,
    };
    this.attempts.set(attempt.attemptId, attempt);
    this.save();
    return structuredClone(attempt);
  }

  revokeNode(input: {
    nodeId: string;
    authenticatedRevokerId: string;
    reason: string;
  }): { node: PairedExecutionNodeRecord; fencedAttemptIds: string[] } {
    this.load();
    const node = this.nodes.get(input.nodeId);
    if (!node) throw new PairedNodeError('NODE_NOT_FOUND', `Paired node "${input.nodeId}" not found.`, 404);
    const nowIso = this.now().toISOString();
    if (!input.authenticatedRevokerId?.trim()) throw new PairedNodeError('INVALID_NODE_INPUT', 'Authenticated revoker required.', 403);
    if (node.status === 'revoked') throw new PairedNodeError('NODE_REVOKED', 'Already revoked.', 409);
    node.status = 'revoked';
    node.nodeEpoch += 1;
    node.revokedAt = nowIso;
    node.revokedBy = input.authenticatedRevokerId;
    node.revocationReason = String(input.reason ?? 'operator_revoked').trim() || 'operator_revoked';
    node.heartbeatFreshness = 'unavailable';

    const fencedAttemptIds: string[] = [];
    for (const a of this.attempts.values()) {
      if (a.nodeId === node.nodeId && a.status === 'dispatched') {
        a.status = 'fenced';
        a.fencedReason = `node_revoked:${node.revocationReason}`;
        fencedAttemptIds.push(a.attemptId);
      }
    }
    for (const p of this.policies.values()) {
      if (p.approvedNodeId === node.nodeId) {
        p.remoteOffloadApproved = false;
      }
    }
    this.save();
    return { node: structuredClone(node), fencedAttemptIds };
  }

  reassignAttempt(input: {
    previousAttemptId: string;
    newAssignmentRevision: number;
    newLeaseToken: string;
    target: 'local_desktop' | 'paired_node';
    nextNodeId?: string;
    nextRunnerImage?: string;
  }): RemoteOffloadAttemptRecord {
    this.load();
    const prev = this.attempts.get(input.previousAttemptId);
    if (!prev) {
      throw new PairedNodeError('ATTEMPT_NOT_FOUND', `Offload attempt "${input.previousAttemptId}" not found.`, 404);
    }
    if (!['local_desktop', 'paired_node'].includes(input.target) || !['fenced', 'dispatched', 'failed'].includes(prev.status)
        || !Number.isSafeInteger(input.newAssignmentRevision) || input.newAssignmentRevision <= prev.assignmentRevision
        || !input.newLeaseToken?.trim() || [...this.attempts.values()].some(a =>
          a.leaseToken === input.newLeaseToken || (a.operationId === prev.operationId && a.assignmentRevision > prev.assignmentRevision))) {
      throw new PairedNodeError(
        'WORK_UNIT_FENCED',
        'Reassignment must strictly increment assignmentRevision.',
        409,
      );
    }
    let nextNodeEpoch = 0;
    let resolvedNodeId: string | null = null;
    let resolvedRunnerImage: string | null = null;
    if (input.target === 'paired_node') {
      if (!input.nextNodeId) {
        throw new PairedNodeError('INVALID_NODE_INPUT', 'nextNodeId is required for paired_node reassignment.', 400);
      }
      const nextNode = this.nodes.get(input.nextNodeId);
      if (!nextNode) throw new PairedNodeError('NODE_NOT_FOUND', `Paired node "${input.nextNodeId}" not found.`, 404);
      if (nextNode.status === 'revoked') {
        throw new PairedNodeError('NODE_REVOKED', `Target node "${input.nextNodeId}" is revoked.`, 403);
      }
      resolvedRunnerImage = assertPinnedRunnerImage(input.nextRunnerImage ?? nextNode.pinnedRunnerImages[0] ?? '');
      if (!nextNode.pinnedRunnerImages.includes(resolvedRunnerImage)) {
        throw new PairedNodeError('UNPINNED_RUNNER_IMAGE', `Runner image "${resolvedRunnerImage}" not pinned on "${nextNode.nodeId}".`, 403);
      }
      const policy = this.policies.get(prev.projectId);
      if (!policy?.remoteOffloadApproved || policy.localOnly || policy.approvedNodeId !== nextNode.nodeId
          || prev.runnerImage !== resolvedRunnerImage || policy.approvedRunnerImage !== resolvedRunnerImage || policy.approvedEpoch !== nextNode.nodeEpoch
          || policy.approvedKey !== nextNode.keyFingerprintSha256 || this.computeHeartbeatFreshness(nextNode) !== 'reported') {
        throw new PairedNodeError('REMOTE_OFFLOAD_POLICY_REQUIRED', 'Fresh destination approval required.', 403);
      }
      resolvedNodeId = nextNode.nodeId;
      nextNodeEpoch = nextNode.nodeEpoch;
    }

    prev.status = 'reassigned';
    prev.fencedReason ??= 'reassigned_mid_job';
    const nextAttempt: RemoteOffloadAttemptRecord = {
      attemptId: `offload_${randomUUID().slice(0, 12)}`,
      projectId: prev.projectId,
      operationId: prev.operationId,
      workUnitId: prev.workUnitId,
      assignmentRevision: input.newAssignmentRevision,
      leaseToken: input.newLeaseToken,
      executionTarget: input.target,
      nodeId: resolvedNodeId,
      nodeEpoch: nextNodeEpoch,
      runnerImage: resolvedRunnerImage,
      snapshotId: prev.snapshotId,
      repoSha: prev.repoSha,
      sourceFingerprint: prev.sourceFingerprint,
      verifierId: prev.verifierId,
      reviewedDiffDigest: prev.reviewedDiffDigest,
      outboundBytes: input.target === 'local_desktop' ? 0 : prev.outboundBytes,
      status: 'dispatched',
      dispatchedAt: this.now().toISOString(),
      orphanedWorkspaceCleaned: false,
      reassignedFromAttemptId: prev.attemptId,
    };
    this.attempts.set(nextAttempt.attemptId, nextAttempt);
    this.save();
    return structuredClone(nextAttempt);
  }

  fenceAttempt(attemptId: string, reason: string): void {
    this.load();
    const a = this.attempts.get(attemptId);
    if (a?.status !== 'dispatched') return;
    a.status = 'fenced';
    a.fencedReason = reason;
    this.save();
  }

  disableProjectOffload(projectId: string): void {
    this.load();
    this.policies.delete(projectId);
    for (const a of this.attempts.values()) {
      if (a.projectId === projectId && a.executionTarget === 'paired_node' && a.status === 'dispatched') {
        a.status = 'fenced';
        a.fencedReason = 'owner_disabled';
      }
    }
    this.save();
  }

  markOrphanWorkspaceCleaned(attemptId: string): RemoteOffloadAttemptRecord {
    this.load();
    const attempt = this.attempts.get(attemptId);
    if (!attempt) {
      throw new PairedNodeError('ATTEMPT_NOT_FOUND', `Offload attempt "${attemptId}" not found.`, 404);
    }
    if (attempt.status === 'dispatched') throw new PairedNodeError('INVALID_NODE_INPUT', 'Attempt is active.', 409);
    attempt.orphanedWorkspaceCleaned = true;
    this.save();
    return structuredClone(attempt);
  }

  submitSignedOffloadResult(submission: SignedOffloadResultSubmission, observed?: {
    bytes: number; transferMs: number; wallMs: number;
    localBaselineWallMs?: number; localBaselineCpuPct?: number; localBaselineRamMb?: number;
    observedLaptopCpuPct?: number; observedLaptopRamMb?: number;
  }): RemoteOffloadAttemptRecord {
    this.load();
    const attempt = this.attempts.get(submission.attemptId);
    if (!attempt) {
      throw new PairedNodeError('ATTEMPT_NOT_FOUND', `Offload attempt "${submission.attemptId}" not found.`, 404);
    }
    const node = this.nodes.get(submission.nodeId);
    if (!node) {
      throw new PairedNodeError('NODE_NOT_FOUND', `Paired node "${submission.nodeId}" not found.`, 404);
    }

    // Verify Ed25519 signature first (prevents spoofed results)
    if (attempt.status !== 'dispatched' || node.status === 'revoked' || node.nodeEpoch !== attempt.nodeEpoch) {
      throw new PairedNodeError('WORK_UNIT_FENCED', 'This assignment has ended.', 409, {
        cleanupRequired: !attempt.orphanedWorkspaceCleaned,
      });
    }
    const verdictDigest = pairedNodeSha256Hex(JSON.stringify(submission.verdict));
    const telemetryDigest = pairedNodeSha256Hex(JSON.stringify(submission.telemetry));
    const signedPayload = Buffer.from(
      canonicalResultSignPayload({
        attemptId: submission.attemptId,
        operationId: submission.operationId,
        assignmentRevision: submission.assignmentRevision,
        leaseToken: submission.leaseToken,
        nodeId: submission.nodeId,
        nodeEpoch: submission.nodeEpoch,
        sourceFingerprint: submission.sourceFingerprint,
        reviewedDiffDigest: submission.reviewedDiffDigest,
        runnerImage: submission.runnerImage,
        verdictDigest,
        telemetryDigest,
      }),
      'utf8',
    );
    const sigBuf = Buffer.from(String(submission.signatureBase64 ?? ''), 'base64');
    const validSig = sigBuf.length > 0 && cryptoVerify(null, signedPayload, createPublicKey(node.publicKeyPem), sigBuf);
    if (!validSig) {
      throw new PairedNodeError('RESULT_SIGNATURE_INVALID', 'Remote offload result Ed25519 signature invalid.', 403);
    }

    // Fail-closed fencing checks (revoked node, reassigned/fenced attempt, stale revision/lease/epoch)
    const hasNewerAttempt = [...this.attempts.values()].some(
      (a) => a.operationId === attempt.operationId && a.assignmentRevision > attempt.assignmentRevision,
    );
    if (
      node.status !== 'paired' ||
      attempt.reviewedDiffDigest !== submission.reviewedDiffDigest ||
      attempt.sourceFingerprint !== submission.sourceFingerprint ||
      attempt.runnerImage !== submission.runnerImage ||
      hasNewerAttempt ||
      attempt.operationId !== submission.operationId ||
      attempt.assignmentRevision !== submission.assignmentRevision ||
      attempt.leaseToken !== submission.leaseToken ||
      attempt.nodeId !== submission.nodeId ||
      attempt.nodeEpoch !== submission.nodeEpoch ||
      node.nodeEpoch !== submission.nodeEpoch
    ) {
      throw new PairedNodeError(
        'WORK_UNIT_FENCED',
        `Late or revoked offload result for attempt "${submission.attemptId}" (node "${submission.nodeId}") rejected (409 WORK_UNIT_FENCED). Orphan cleanup required.`,
        409,
        {
          cleanupRequired: true,
          attemptStatus: attempt.status,
          nodeStatus: node.status,
          hasNewerAttempt,
        },
      );
    }

    // A node cannot attest to measurements on the owner's laptop.
    const t = { ...submission.telemetry, localBaselineWallMs: observed?.localBaselineWallMs,
      localBaselineCpuPct: observed?.localBaselineCpuPct, localBaselineRamMb: observed?.localBaselineRamMb,
      observedLaptopCpuPct: observed?.observedLaptopCpuPct, observedLaptopRamMb: observed?.observedLaptopRamMb };
    if (observed) {
      t.snapshotTransferMs = observed.transferMs;
      t.totalWallMs = observed.wallMs;
    }
    const v = submission.verdict;
    if (!v || v.taskId !== attempt.operationId || v.command !== 'node ./' + attempt.verifierId || v.verifierId !== attempt.verifierId || v.kind !== 'command'
        || v.required !== true || v.passed !== (v.exitCode === 0) || !Number.isInteger(v.exitCode)
        || v.artifactSha256 !== attempt.reviewedDiffDigest || !/^[a-f0-9]{64}$/.test(v.outputDigest ?? '')
        || !t || typeof t.cacheHit !== 'boolean'
        || ![t.snapshotTransferMs, t.queueDelayMs, t.executionMs, t.teardownMs, t.totalWallMs, v.durationMs]
          .every(n => Number.isFinite(n) && n >= 0) || v.durationMs !== t.executionMs
        || t.totalWallMs !== t.snapshotTransferMs + t.queueDelayMs + t.executionMs + t.teardownMs
        || scanObjectForRemoteSecrets(v.summary)) {
      throw new PairedNodeError('RESULT_SIGNATURE_INVALID', 'Inconsistent verifier result or metrics.', 403);
    }
    const hasLocalBaseline = typeof t.localBaselineWallMs === 'number' && Number.isFinite(t.localBaselineWallMs) && t.localBaselineWallMs > 0;
    const wallTimeDeltaMs = hasLocalBaseline ? Math.round((t.localBaselineWallMs as number) - t.totalWallMs) : null;
    const laptopCpuSavedPct =
      hasLocalBaseline && typeof t.localBaselineCpuPct === 'number' && typeof t.observedLaptopCpuPct === 'number'
        ? Math.round((t.localBaselineCpuPct - t.observedLaptopCpuPct) * 10) / 10
        : null;
    const laptopRamSavedMb =
      hasLocalBaseline && typeof t.localBaselineRamMb === 'number' && typeof t.observedLaptopRamMb === 'number'
        ? Math.round(t.localBaselineRamMb - t.observedLaptopRamMb)
        : null;

    const telemetry: RemoteOffloadTurnaroundTelemetry = {
      snapshotTransferMs: Math.max(0, Math.round(t.snapshotTransferMs)),
      cacheHit: Boolean(t.cacheHit),
      queueDelayMs: Math.max(0, Math.round(t.queueDelayMs)),
      executionMs: Math.max(0, Math.round(t.executionMs)),
      teardownMs: Math.max(0, Math.round(t.teardownMs)),
      totalWallMs: Math.max(0, Math.round(t.totalWallMs)),
      localBaselineWallMs: hasLocalBaseline ? Math.round(t.localBaselineWallMs as number) : null,
      wallTimeDeltaMs,
      laptopCpuSavedPct,
      laptopRamSavedMb,
      remotePeakRssMb: typeof t.remotePeakRssMb === 'number' && Number.isFinite(t.remotePeakRssMb) ? Math.round(t.remotePeakRssMb * 10) / 10 : null,
      freshness: hasLocalBaseline ? 'reported' : 'unavailable',
      source: `paired-node:${node.nodeId}`,
      observedAt: this.now().toISOString(),
    };

    if (observed) attempt.outboundBytes = observed.bytes;
    attempt.orphanedWorkspaceCleaned = true;
    attempt.verdict = structuredClone(submission.verdict);
    attempt.telemetry = telemetry;
    attempt.status = submission.verdict.passed ? 'completed' : 'failed';
    attempt.completedAt = this.now().toISOString();
    this.save();
    return structuredClone(attempt);
  }

  listAttempts(filter?: { projectId?: string; nodeId?: string }): RemoteOffloadAttemptRecord[] {
    this.load();
    return [...this.attempts.values()]
      .filter((a) => (!filter?.projectId || a.projectId === filter.projectId) && (!filter?.nodeId || a.nodeId === filter.nodeId))
      .map((a) => structuredClone(a));
  }

  getAttempt(attemptId: string): RemoteOffloadAttemptRecord | null {
    this.load();
    const a = this.attempts.get(attemptId);
    return a ? structuredClone(a) : null;
  }
}
