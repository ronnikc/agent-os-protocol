// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Teacher-Student Distillation Capture (`@agent-os/forge`, Phase 37 / Sprint 37.4.0 / AO-37D).
 *
 * Turns a verified frontier "rescue" of a failed local attempt into a redacted DPO / SFT pair —
 * ONLY when every condition holds at capture time (AC2):
 *   1. background capture is enabled for the workspace (`capture.json`, reused from
 *      `ForgeBackgroundCaptureQueue`) AND an active `background-capture` grant exists;
 *   2. the workspace expressly permits training reuse (live lookup);
 *   3. the provider + model terms expressly permit training (`ProviderTermsRegistry`;
 *      unknown → denied);
 *   4. the source lineage is verified against a real record (the router's dispatch ledger):
 *      the record exists, completed, and the prompt / response / local-attempt content hashes
 *      match what the caller submits — the workspace, provider and model come from the record,
 *      never from the caller.
 * Held-out evaluation content is excluded (registered held-out text + every dataset's held-out
 * hashes) and pairs are size-capped and quota-limited per workspace.
 *
 * Integrity (Sprint 37.4.0 fix wave, R2 bug 2):
 * - Pairs are persisted ONLY under the Panel's user-data dir (`stateDir`, e.g.
 *   `<userData>/forge/distillation/`), never in the workspace. Each workspace store is
 *   HMAC-SHA256'd with a Panel-held secret key file (`distillation.key`, 0600) and carries the
 *   distiller's lineage ledger (the verified lineage record, stored-content hashes, capture grant
 *   and verification evidence of every pair) under the same MAC. A store whose MAC does not verify
 *   is set aside and nothing in it is trusted. A legacy `<ws>/.agent-os/forge/distillation-pairs.json`
 *   is never read.
 * - On load and in every `assessPair`, the stored content is re-hashed against the ledger and the
 *   pair's identity is compared with it; a pair without a matching ledger entry is ineligible with
 *   reason `lineage_unverifiable`. The pair's `captureGrantId` must name a live
 *   `background-capture` grant of the same workspace.
 * - Verification is evidence, not a flag: `tests-passed` / `verifier` need
 *   `evidence: { verifierId, resultDigest }` that resolves through the configured
 *   `verificationEvidence` source to a passed result bound to the same lineage; `human-review` is
 *   accepted only when the distiller is configured for owner review (`acceptOwnerHumanReview`, the
 *   loopback Panel) and records a digest binding the reviewer to the exact lineage hashes.
 *
 * Training / export rechecks build the context from the STORED pair plus live permission lookups
 * (a caller cannot supply an identity). Revoking workspace training, the capture grant, or
 * disabling capture purges the workspace's pairs; revoking provider terms quarantines that
 * provider's pairs. Materialised datasets start with `permittedUses: ['background-capture']`
 * only — training / export rights need the separate `permitForgeDatasetUses` approval.
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FORGE_CAPTURE_DEFAULT_MAX_EVENT_BYTES } from './background-capture.js';
import { compileForgeDataset, type CompiledForgeDataset, type ForgeDatasetFormat } from './dataset-compiler.js';
import { collectWorkspaceHeldOutHashes, forgeContentHash } from './dataset-store.js';
import { ForgeError } from './forge-errors.js';
import { atomicWriteFile, normalizeWorkspaceKey, readFileCapped } from './forge-paths.js';
import { forgeRedactText } from './forge-redaction.js';
import type { ForgePermissionStore } from './permissions-and-lineage.js';

export const DISTILLATION_PERMISSION_DENIED_CODE = 'DISTILLATION_PERMISSION_DENIED' as const;
/** Legacy (pre-37.4.0 fix wave) workspace store name. It is never read: pairs live in the Panel's user-data dir. */
export const DISTILLATION_PAIRS_FILENAME = 'distillation-pairs.json';
/** Panel-held HMAC key file under the distiller's `stateDir` (0600). */
export const DISTILLATION_KEY_FILENAME = 'distillation.key';
/** Store schema of the MAC'd user-data store. */
export const DISTILLATION_STORE_SCHEMA = 'agent-os-distillation-store/2' as const;
/** Eligibility reason of a pair whose lineage ledger entry is missing or does not match its content. */
export const DISTILLATION_LINEAGE_UNVERIFIABLE = 'lineage_unverifiable' as const;
/** Provider id used for deterministic local tools (scanners, verifiers) — no third-party terms. */
export const LOCAL_DETERMINISTIC_PROVIDER_ID = 'agent-os-local' as const;

export type DistillationPermission = boolean | 'unknown';

export interface DistillationLineageRecord {
  participantIds?: readonly string[];
  lineageId: string;
  workspaceId: string;
  providerId: string;
  modelId: string;
  status: 'running' | 'completed' | 'failed';
  promptSha256?: string;
  responseSha256?: string;
  localAttemptSha256?: string;
}

export interface DistillationLineageSource {
  getLineage(lineageId: string): DistillationLineageRecord | null | undefined;
}

export interface WorkspaceDistillationPermissions {
  trainingReuse: DistillationPermission;
  export: DistillationPermission;
}

export interface ProviderTermsAttestation {
  providerId: string;
  /** Exact model id, or `*` for every model of the provider (an exact entry wins). */
  modelId: string;
  training: DistillationPermission;
  export: DistillationPermission;
  attestedBy: string;
  attestedAt: string;
}

export type ProviderTermsListener = (change: { providerId: string; modelId: string; revoked: boolean }) => void;

/** Owner attestations of provider / model terms. No attestation → `unknown` → denied. */
export class ProviderTermsRegistry {
  private readonly entries = new Map<string, ProviderTermsAttestation>();
  private readonly listeners = new Set<ProviderTermsListener>();

  constructor(seed: ReadonlyArray<Omit<ProviderTermsAttestation, 'attestedAt'> & { attestedAt?: string }> = []) {
    for (const s of seed) this.attest(s);
  }

  private key(providerId: string, modelId: string): string {
    return `${providerId.trim().toLowerCase()}\u0000${modelId.trim()}`;
  }

  attest(a: Omit<ProviderTermsAttestation, 'attestedAt'> & { attestedAt?: string }): ProviderTermsAttestation {
    const providerId = typeof a?.providerId === 'string' ? a.providerId.trim().toLowerCase() : '';
    const modelId = typeof a?.modelId === 'string' ? a.modelId.trim() : '';
    const by = typeof a?.attestedBy === 'string' ? a.attestedBy.trim().slice(0, 200) : '';
    const okPerm = (p: unknown): p is DistillationPermission => p === true || p === false || p === 'unknown';
    if (!providerId || !modelId || !by || !okPerm(a.training) || !okPerm(a.export)) {
      throw new ForgeError('DISTILLATION_INVALID_TERMS', 'Provider terms need providerId, modelId (or "*"), attestedBy and training/export permissions.', 400);
    }
    const entry: ProviderTermsAttestation = {
      providerId,
      modelId,
      training: a.training,
      export: a.export,
      attestedBy: by,
      attestedAt: a.attestedAt ?? new Date().toISOString(),
    };
    this.entries.set(this.key(providerId, modelId), entry);
    if (entry.training !== true || entry.export !== true) this.notify({ providerId, modelId, revoked: true });
    return { ...entry };
  }

  /** Revokes the attestation for a model (or all of the provider's models when omitted). */
  revoke(providerId: string, modelId?: string): number {
    const p = providerId.trim().toLowerCase();
    let n = 0;
    for (const [k, v] of [...this.entries]) {
      if (v.providerId === p && (modelId === undefined || v.modelId === modelId.trim())) {
        this.entries.delete(k);
        n++;
      }
    }
    this.notify({ providerId: p, modelId: modelId?.trim() ?? '*', revoked: true });
    return n;
  }

  resolve(providerId: string, modelId: string): { training: DistillationPermission; export: DistillationPermission } {
    const exact = this.entries.get(this.key(providerId, modelId));
    const wild = this.entries.get(this.key(providerId, '*'));
    const e = exact ?? wild;
    return e ? { training: e.training, export: e.export } : { training: 'unknown', export: 'unknown' };
  }

  list(): ProviderTermsAttestation[] {
    return [...this.entries.values()].map((e) => ({ ...e }));
  }

  onChange(listener: ProviderTermsListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(change: { providerId: string; modelId: string; revoked: boolean }): void {
    for (const l of this.listeners) {
      try {
        l(change);
      } catch {
        /* listeners never break revocation */
      }
    }
  }
}

/**
 * Default registry: only the deterministic local tools are attested (their output is derived from
 * the owner's own workspace, so no third-party terms apply). Every frontier provider is `unknown`
 * until the owner attests its terms.
 */
export function createDefaultProviderTermsRegistry(): ProviderTermsRegistry {
  return new ProviderTermsRegistry([
    {
      providerId: LOCAL_DETERMINISTIC_PROVIDER_ID,
      modelId: '*',
      training: true,
      export: true,
      attestedBy: 'agent-os (deterministic local tools; output derived from the owner workspace)',
    },
  ]);
}

export type DistillationVerificationMethod = 'human-review' | 'tests-passed' | 'verifier';

/** Reference to a recorded verification result (a verifier run, a test run). */
export interface DistillationVerificationEvidence {
  verifierId: string;
  /** sha256 hex of the verifier's result / outcome. */
  resultDigest: string;
}

/** A verification result as recorded by the system that ran it (never as claimed by the caller). */
export interface DistillationVerificationRecord {
  verifierId: string;
  resultDigest: string;
  passed: boolean;
  /** The lineage (dispatch) the result verified. Required: a result is bound to one rescue. */
  lineageId: string;
  workspaceId?: string;
}

export interface DistillationVerificationEvidenceSource {
  getVerification(verifierId: string, resultDigest: string): DistillationVerificationRecord | null | undefined;
}

export interface DistillationCaptureInput {
  /** Dispatch / run-trace id of the frontier rescue (verified against the lineage source). */
  lineageId: string;
  format: 'dpo' | 'sft';
  prompt: string;
  /** Required for DPO (the rejected local attempt). */
  localAttempt?: string;
  frontierRescue: string;
  /**
   * `tests-passed` / `verifier` need `evidence` resolvable through `verificationEvidence`;
   * `human-review` needs `acceptOwnerHumanReview` and carries no caller evidence (the distiller
   * records a digest binding the reviewer to the lineage hashes).
   */
  verification: { verified: boolean; method: DistillationVerificationMethod; verifiedBy: string; evidence?: DistillationVerificationEvidence };
}

export interface StoredDistillationPair {
  pairId: string;
  workspaceId: string;
  providerId: string;
  modelId: string;
  sourceLineageId: string;
  lineage: { promptSha256: string; responseSha256: string; localAttemptSha256?: string };
  format: 'dpo' | 'sft';
  prompt: string;
  chosen: string;
  rejected?: string;
  verification: { method: DistillationVerificationMethod; verifiedBy: string; evidence: DistillationVerificationEvidence };
  captureGrantId: string;
  status: 'active' | 'quarantined';
  quarantineReason?: string;
  createdAt: string;
}

export interface DistillationCaptureResult {
  captured: boolean;
  pair?: StoredDistillationPair;
  code?: typeof DISTILLATION_PERMISSION_DENIED_CODE | 'DISTILLATION_INVALID_INPUT';
  reason?: string;
}

export interface DistillationEligibility {
  eligible: boolean;
  reasons: string[];
}

export interface TeacherStudentDistillerOptions {
  /** Capture toggle (reuses `ForgeBackgroundCaptureQueue.isEnabled`, i.e. `capture.json`). */
  captureQueue: { isEnabled(workspaceDir: string): boolean };
  /** Active `background-capture` grant required; revoking it purges the workspace's pairs. */
  permissionStore: ForgePermissionStore;
  /** Live workspace permissions (e.g. the routing policy's independent training / export flags). */
  workspacePermissions: (workspaceDir: string) => WorkspaceDistillationPermissions;
  providerTerms: ProviderTermsRegistry;
  lineage: DistillationLineageSource;
  maxPairsPerWorkspace?: number;
  maxPairBytes?: number;
  /**
   * Panel user-data directory for the MAC'd pair stores and the `distillation.key` secret
   * (e.g. `<userData>/forge/distillation`). Without it pairs are kept in memory only — they are
   * never written to (or read from) the workspace.
   */
  stateDir?: string;
  /** Persist to `stateDir` (default true; `false` keeps pairs in memory only). */
  persist?: boolean;
  /** Resolves `tests-passed` / `verifier` evidence. Without it those methods are refused. */
  verificationEvidence?: DistillationVerificationEvidenceSource;
  /**
   * Accept `human-review` verification from the caller (only for an owner-only surface such as
   * the loopback Panel). Default false: human review is refused as unverifiable.
   */
  acceptOwnerHumanReview?: boolean;
  now?: () => number;
  warn?: (message: string) => void;
}

/** The distiller's own record of what was verified when a pair was captured (persisted under the store MAC). */
export interface DistillationLedgerEntry {
  pairId: string;
  lineageId: string;
  workspaceId: string;
  providerId: string;
  modelId: string;
  /** Hashes of the raw content, as recorded by the lineage source. */
  promptSha256: string;
  responseSha256: string;
  localAttemptSha256?: string;
  /** Hashes of the stored (redacted) content. */
  stored: { prompt: string; chosen: string; rejected?: string };
  captureGrantId: string;
  evidence: DistillationVerificationEvidence;
  recordedAt: string;
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

function copyPair(p: StoredDistillationPair): StoredDistillationPair {
  return structuredClone(p);
}

const HEX64 = /^[0-9a-f]{64}$/;
const isHex64 = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);

function isEvidence(v: unknown): v is DistillationVerificationEvidence {
  if (!v || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  return typeof e.verifierId === 'string' && !!e.verifierId.trim() && e.verifierId.length <= 200 && isHex64(e.resultDigest);
}

function isStoredPair(v: unknown): v is StoredDistillationPair {
  if (!v || typeof v !== 'object') return false;
  const p = v as Record<string, unknown>;
  const lin = p.lineage as Record<string, unknown> | undefined;
  const ver = p.verification as Record<string, unknown> | undefined;
  return (
    typeof p.pairId === 'string' &&
    typeof p.workspaceId === 'string' &&
    typeof p.providerId === 'string' &&
    typeof p.modelId === 'string' &&
    typeof p.sourceLineageId === 'string' &&
    (p.format === 'dpo' || p.format === 'sft') &&
    typeof p.prompt === 'string' &&
    typeof p.chosen === 'string' &&
    (p.rejected === undefined || typeof p.rejected === 'string') &&
    (p.status === 'active' || p.status === 'quarantined') &&
    typeof p.captureGrantId === 'string' &&
    !!lin &&
    typeof lin === 'object' &&
    isHex64(lin.promptSha256) &&
    isHex64(lin.responseSha256) &&
    !!ver &&
    typeof ver === 'object' &&
    typeof ver.method === 'string' &&
    typeof ver.verifiedBy === 'string' &&
    isEvidence(ver.evidence)
  );
}

function isLedgerEntry(v: unknown): v is DistillationLedgerEntry {
  if (!v || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  const st = e.stored as Record<string, unknown> | undefined;
  return (
    typeof e.pairId === 'string' &&
    typeof e.lineageId === 'string' &&
    typeof e.workspaceId === 'string' &&
    typeof e.providerId === 'string' &&
    typeof e.modelId === 'string' &&
    isHex64(e.promptSha256) &&
    isHex64(e.responseSha256) &&
    (e.localAttemptSha256 === undefined || isHex64(e.localAttemptSha256)) &&
    !!st &&
    typeof st === 'object' &&
    isHex64(st.prompt) &&
    isHex64(st.chosen) &&
    (st.rejected === undefined || isHex64(st.rejected)) &&
    typeof e.captureGrantId === 'string' &&
    isEvidence(e.evidence)
  );
}

/** Digest a `human-review` verification records: the reviewer bound to the exact lineage hashes. */
export function distillationHumanReviewDigest(params: {
  lineageId: string;
  verifiedBy: string;
  promptSha256: string;
  responseSha256: string;
  localAttemptSha256?: string;
}): string {
  return sha256(
    JSON.stringify([
      'agent-os-distillation-human-review/1',
      params.lineageId,
      params.verifiedBy,
      params.promptSha256,
      params.responseSha256,
      params.localAttemptSha256 ?? '',
    ]),
  );
}

/**
 * Sprint 37.6.8: refuses self-approval where the claiming participant and reviewer are the same identity.
 */
export function assertIndependentDistillationReviewer(params: {
  participantId: string;
  reviewerId: string;
}): void {
  const participant = params.participantId.trim().toLowerCase();
  const reviewer = params.reviewerId.trim().toLowerCase();
  if (!participant || !reviewer) {
    throw new ForgeError('DISTILLATION_REVIEWER_REQUIRED', 'Both participantId and reviewerId are required.', 400);
  }
  if (participant === reviewer) {
    throw new ForgeError(
      'DISTILLATION_SELF_APPROVAL_REFUSED',
      `Participant '${params.participantId}' cannot approve its own claimed success.`,
      403,
    );
  }
}

/** Integrity of a stored pair against its ledger entry: [] when it verifies. */
function pairIntegrityReasons(pair: StoredDistillationPair, entry: DistillationLedgerEntry | undefined): string[] {
  if (!entry) return [DISTILLATION_LINEAGE_UNVERIFIABLE];
  const ok =
    entry.pairId === pair.pairId &&
    entry.lineageId === pair.sourceLineageId &&
    normalizeWorkspaceKey(entry.workspaceId) === normalizeWorkspaceKey(pair.workspaceId) &&
    entry.providerId === pair.providerId &&
    entry.modelId === pair.modelId &&
    entry.promptSha256 === pair.lineage.promptSha256 &&
    entry.responseSha256 === pair.lineage.responseSha256 &&
    (entry.localAttemptSha256 ?? '') === (pair.lineage.localAttemptSha256 ?? '') &&
    entry.stored.prompt === sha256(pair.prompt) &&
    entry.stored.chosen === sha256(pair.chosen) &&
    (entry.stored.rejected ?? '') === (pair.rejected !== undefined ? sha256(pair.rejected) : '') &&
    (pair.format === 'dpo') === (pair.rejected !== undefined) &&
    entry.captureGrantId === pair.captureGrantId &&
    !!pair.verification?.evidence &&
    entry.evidence.verifierId === pair.verification.evidence.verifierId &&
    entry.evidence.resultDigest === pair.verification.evidence.resultDigest &&
    (pair.verification.method !== 'human-review' ||
      (entry.evidence.verifierId === 'human-review' &&
        entry.evidence.resultDigest ===
          distillationHumanReviewDigest({
            lineageId: entry.lineageId,
            verifiedBy: pair.verification.verifiedBy,
            promptSha256: entry.promptSha256,
            responseSha256: entry.responseSha256,
            ...(entry.localAttemptSha256 ? { localAttemptSha256: entry.localAttemptSha256 } : {}),
          })));
  return ok ? [] : [DISTILLATION_LINEAGE_UNVERIFIABLE];
}

interface WorkspaceStore {
  pairs: Map<string, StoredDistillationPair>;
  ledger: Map<string, DistillationLedgerEntry>;
}

export class TeacherStudentDistiller {
  private readonly byWorkspace = new Map<string, WorkspaceStore>();
  private key: Buffer | null | undefined;
  private readonly heldOut = new Map<string, Set<string>>();
  private readonly opts: TeacherStudentDistillerOptions;

  constructor(opts: TeacherStudentDistillerOptions) {
    if (!opts?.captureQueue || !opts.permissionStore || !opts.workspacePermissions || !opts.providerTerms || !opts.lineage) {
      throw new ForgeError('DISTILLATION_INVALID_INPUT', 'TeacherStudentDistiller needs captureQueue, permissionStore, workspacePermissions, providerTerms and lineage.', 500);
    }
    this.opts = opts;
    opts.permissionStore.onRevoke((grant) => {
      if (grant.purpose === 'background-capture') this.purgeWorkspace(grant.workspaceDir, 'capture_grant_revoked');
    });
    opts.providerTerms.onChange((change) => this.quarantineProvider(change.providerId, change.modelId === '*' ? undefined : change.modelId));
  }

  private get maxPairs(): number {
    return Math.max(1, this.opts.maxPairsPerWorkspace ?? 500);
  }

  private get maxBytes(): number {
    return Math.max(1, this.opts.maxPairBytes ?? FORGE_CAPTURE_DEFAULT_MAX_EVENT_BYTES);
  }

  private nowIso(): string {
    return new Date(this.opts.now ? this.opts.now() : Date.now()).toISOString();
  }

  private get persistent(): boolean {
    return this.opts.persist !== false && typeof this.opts.stateDir === 'string' && !!this.opts.stateDir.trim();
  }

  private warn(message: string): void {
    try {
      (this.opts.warn ?? ((m: string) => console.warn(m)))(message);
    } catch {
      /* never break on logging */
    }
  }

  /** The Panel-held HMAC key (created 0600 on first use). `null` → persistence unavailable (fail closed). */
  private storeKey(): Buffer | null {
    if (this.key !== undefined) return this.key;
    this.key = null;
    if (!this.persistent) return null;
    const dir = resolve(this.opts.stateDir!);
    const file = join(dir, DISTILLATION_KEY_FILENAME);
    const read = (): Buffer | null => {
      const st = lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) throw new Error('key file is not a regular file');
      if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) throw new Error('key file is readable by group/other (expected 0600)');
      const hex = readFileSync(file, 'utf8').trim();
      if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('key file is malformed');
      return Buffer.from(hex, 'hex');
    };
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!existsSync(file)) {
        try {
          writeFileSync(file, `${randomBytes(32).toString('hex')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
      }
      this.key = read();
    } catch (err) {
      this.warn(`[forge] distillation store disabled: ${DISTILLATION_KEY_FILENAME} unusable (${err instanceof Error ? err.message : String(err)}); pairs are kept in memory only.`);
      this.key = null;
    }
    return this.key;
  }

  private storePath(workspaceKey: string): string {
    return join(resolve(this.opts.stateDir!), 'pairs', `${sha256(workspaceKey).slice(0, 32)}.json`);
  }

  private mac(key: Buffer, body: string): string {
    return createHmac('sha256', key).update(`${DISTILLATION_STORE_SCHEMA}\u0000${body}`, 'utf8').digest('hex');
  }

  private load(workspaceDir: string): WorkspaceStore {
    const key = normalizeWorkspaceKey(workspaceDir);
    let st = this.byWorkspace.get(key);
    if (st) return st;
    st = { pairs: new Map(), ledger: new Map() };
    this.byWorkspace.set(key, st);
    const hmacKey = this.persistent ? this.storeKey() : null;
    if (!hmacKey) return st;
    const p = this.storePath(key);
    if (!existsSync(p)) return st;
    const reject = (why: string): WorkspaceStore => {
      // Nothing in an unverifiable store is trusted; keep it aside for inspection.
      try {
        renameSync(p, `${p}.rejected-${Date.now()}`);
      } catch {
        /* best effort */
      }
      this.warn(`[forge] distillation store for ${workspaceDir} rejected (${why}); no pair from it is trusted.`);
      return st!;
    };
    const res = readFileCapped(p, 64 * 1024 * 1024);
    if (!res.ok) return reject(res.reason);
    let envelope: { schema?: unknown; mac?: unknown; body?: unknown };
    try {
      envelope = JSON.parse(res.data.toString('utf8')) as typeof envelope;
    } catch {
      return reject('invalid JSON');
    }
    if (envelope?.schema !== DISTILLATION_STORE_SCHEMA || typeof envelope.body !== 'string' || typeof envelope.mac !== 'string' || !HEX64.test(envelope.mac)) {
      return reject('unknown schema');
    }
    const expected = Buffer.from(this.mac(hmacKey, envelope.body), 'hex');
    if (!timingSafeEqual(expected, Buffer.from(envelope.mac, 'hex'))) return reject('MAC mismatch');
    let body: { workspaceKey?: unknown; pairs?: unknown; ledger?: unknown };
    try {
      body = JSON.parse(envelope.body) as typeof body;
    } catch {
      return reject('invalid body');
    }
    if (body.workspaceKey !== key || !Array.isArray(body.pairs) || !Array.isArray(body.ledger)) return reject('workspace mismatch');
    for (const raw of body.ledger) if (isLedgerEntry(raw)) st.ledger.set(raw.pairId, raw);
    for (const raw of body.pairs) {
      if (!isStoredPair(raw) || normalizeWorkspaceKey(raw.workspaceId) !== key) continue;
      // Re-hash on load: a pair that no longer matches its ledger entry is never active.
      if (pairIntegrityReasons(raw, st.ledger.get(raw.pairId)).length && raw.status === 'active') {
        raw.status = 'quarantined';
        raw.quarantineReason = DISTILLATION_LINEAGE_UNVERIFIABLE;
      }
      st.pairs.set(raw.pairId, raw);
    }
    return st;
  }

  private save(workspaceDir: string): void {
    if (!this.persistent) return;
    const hmacKey = this.storeKey();
    if (!hmacKey) return;
    const key = normalizeWorkspaceKey(workspaceDir);
    const st = this.load(workspaceDir);
    const body = JSON.stringify({ workspaceKey: key, pairs: [...st.pairs.values()], ledger: [...st.ledger.values()] });
    const p = this.storePath(key);
    mkdirSync(join(resolve(this.opts.stateDir!), 'pairs'), { recursive: true, mode: 0o700 });
    atomicWriteFile(p, JSON.stringify({ schema: DISTILLATION_STORE_SCHEMA, mac: this.mac(hmacKey, body), body }));
  }

  /** Registers held-out evaluation text for a workspace (excluded from capture, raw or redacted). */
  registerHeldOutContent(workspaceDir: string, texts: Iterable<string>): void {
    const key = normalizeWorkspaceKey(workspaceDir);
    const set = this.heldOut.get(key) ?? new Set<string>();
    for (const t of texts) {
      if (typeof t !== 'string' || !t.trim()) continue;
      set.add(forgeContentHash(t));
      set.add(forgeContentHash(forgeRedactText(t).text));
    }
    this.heldOut.set(key, set);
  }

  /** Live eligibility for training (and, for `export`, export) from stored identity only. */
  private evaluate(ctx: { workspaceId: string; providerId: string; modelId: string }, intent: 'capture' | 'training' | 'export'): string[] {
    const reasons: string[] = [];
    const ws = ctx.workspaceId;
    let captureOn = false;
    try {
      captureOn = this.opts.captureQueue.isEnabled(ws) === true;
    } catch {
      captureOn = false;
    }
    if (!captureOn) reasons.push('capture_disabled');
    if (!this.opts.permissionStore.findActiveGrant(ws, 'background-capture')) reasons.push('capture_grant_required');
    let wsPerm: WorkspaceDistillationPermissions = { trainingReuse: 'unknown', export: 'unknown' };
    try {
      wsPerm = this.opts.workspacePermissions(ws) ?? wsPerm;
    } catch {
      /* unknown → denied */
    }
    if (wsPerm.trainingReuse !== true) reasons.push(`workspace_training_reuse_${String(wsPerm.trainingReuse)}`);
    const terms = this.opts.providerTerms.resolve(ctx.providerId, ctx.modelId);
    if (terms.training !== true) reasons.push(`provider_terms_training_${String(terms.training)}`);
    if (intent === 'export') {
      if (wsPerm.export !== true) reasons.push(`workspace_export_${String(wsPerm.export)}`);
      if (terms.export !== true) reasons.push(`provider_terms_export_${String(terms.export)}`);
    }
    return reasons;
  }

  /**
   * Same capture / training / export rules for an example that is not a frontier pair (e.g. a
   * human-approved Red/Blue finding produced by a deterministic local tool).
   */
  assessContext(
    ctx: { workspaceId: string; providerId: string; modelId: string },
    intent: 'capture' | 'training' | 'export',
  ): DistillationEligibility {
    const reasons = this.evaluate({ ...ctx, workspaceId: resolve(ctx.workspaceId) }, intent);
    return { eligible: reasons.length === 0, reasons };
  }

  private isHeldOut(workspaceDir: string, texts: string[]): boolean {
    const set = new Set<string>([...(this.heldOut.get(normalizeWorkspaceKey(workspaceDir)) ?? []), ...collectWorkspaceHeldOutHashes(workspaceDir)]);
    if (set.size === 0) return false;
    return texts.some((t) => t.trim() && (set.has(forgeContentHash(t)) || set.has(forgeContentHash(forgeRedactText(t).text))));
  }

  /**
   * Captures a redacted DPO/SFT pair ONLY when every eligibility condition passes. Returns
   * `{ captured: false, code, reason }` without storing anything otherwise.
   */
  captureDistillationPair(input: DistillationCaptureInput): DistillationCaptureResult {
    const deny = (reason: string, code: DistillationCaptureResult['code'] = DISTILLATION_PERMISSION_DENIED_CODE): DistillationCaptureResult => ({
      captured: false,
      code,
      reason,
    });
    if (!input || typeof input !== 'object') return deny('invalid_input', 'DISTILLATION_INVALID_INPUT');
    if (input.format !== 'dpo' && input.format !== 'sft') return deny('invalid_format', 'DISTILLATION_INVALID_INPUT');
    if (typeof input.prompt !== 'string' || !input.prompt.trim() || typeof input.frontierRescue !== 'string' || !input.frontierRescue.trim()) {
      return deny('empty_payload', 'DISTILLATION_INVALID_INPUT');
    }
    if (input.localAttempt !== undefined && typeof input.localAttempt !== 'string') return deny('invalid_local_attempt', 'DISTILLATION_INVALID_INPUT');
    if (input.format === 'dpo' && !input.localAttempt?.trim()) return deny('unpaired_negative_rejected', 'DISTILLATION_INVALID_INPUT');
    const bytes = Buffer.byteLength(input.prompt) + Buffer.byteLength(input.frontierRescue) + Buffer.byteLength(input.localAttempt ?? '');
    if (bytes > this.maxBytes) return deny('pair_too_large', 'DISTILLATION_INVALID_INPUT');
    const v = input.verification;
    if (
      !v ||
      v.verified !== true ||
      !['human-review', 'tests-passed', 'verifier'].includes(v.method) ||
      typeof v.verifiedBy !== 'string' ||
      !v.verifiedBy.trim()
    ) {
      return deny('unverified_outcome');
    }
    if (v.method === 'human-review') {
      if (v.evidence !== undefined) return deny('verification_evidence_not_applicable', 'DISTILLATION_INVALID_INPUT');
      if (this.opts.acceptOwnerHumanReview !== true) return deny('human_review_unverifiable');
    } else if (v.evidence === undefined) {
      return deny('verification_evidence_required');
    } else if (!isEvidence(v.evidence)) {
      return deny('invalid_verification_evidence', 'DISTILLATION_INVALID_INPUT');
    }

    // Lineage: a real, completed record whose content hashes match the submitted content.
    if (typeof input.lineageId !== 'string' || !input.lineageId.trim()) return deny('lineage_required');
    const lin = this.opts.lineage.getLineage(input.lineageId.trim());
    if (!lin || lin.lineageId !== input.lineageId.trim()) return deny('lineage_not_found');
    for (const participantId of lin.participantIds ?? []) {
      try {
        assertIndependentDistillationReviewer({ participantId, reviewerId: v.verifiedBy });
      } catch {
        return deny('independent_reviewer_required');
      }
    }
    if (lin.status !== 'completed') return deny(`lineage_${lin.status}`);
    if (!lin.promptSha256 || !lin.responseSha256) return deny('lineage_unverifiable');
    if (sha256(input.prompt) !== lin.promptSha256) return deny('lineage_prompt_mismatch');
    if (sha256(input.frontierRescue) !== lin.responseSha256) return deny('lineage_response_mismatch');
    if (input.format === 'dpo') {
      if (!lin.localAttemptSha256) return deny('lineage_local_attempt_missing');
      if (sha256(input.localAttempt!) !== lin.localAttemptSha256) return deny('lineage_local_attempt_mismatch');
    }
    if (!isHex64(lin.promptSha256) || !isHex64(lin.responseSha256) || (lin.localAttemptSha256 !== undefined && !isHex64(lin.localAttemptSha256))) {
      return deny(DISTILLATION_LINEAGE_UNVERIFIABLE);
    }
    const ws = resolve(lin.workspaceId);
    const verifiedBy = v.verifiedBy.trim().slice(0, 200);
    let evidence: DistillationVerificationEvidence;
    if (v.method === 'human-review') {
      evidence = {
        verifierId: 'human-review',
        resultDigest: distillationHumanReviewDigest({
          lineageId: lin.lineageId,
          verifiedBy,
          promptSha256: lin.promptSha256,
          responseSha256: lin.responseSha256,
          ...(lin.localAttemptSha256 ? { localAttemptSha256: lin.localAttemptSha256 } : {}),
        }),
      };
    } else {
      // Machine verification: the recorded result (never the caller's claim) must exist, have
      // passed, and be bound to this very lineage.
      const ev = v.evidence!;
      const source = this.opts.verificationEvidence;
      if (!source) return deny('verification_evidence_unverifiable');
      let rec: DistillationVerificationRecord | null | undefined;
      try {
        rec = source.getVerification(ev.verifierId, ev.resultDigest);
      } catch {
        rec = null;
      }
      if (!rec || rec.verifierId !== ev.verifierId || rec.resultDigest !== ev.resultDigest) return deny('verification_evidence_unverifiable');
      if (rec.passed !== true) return deny('verification_evidence_failed');
      if (rec.lineageId !== lin.lineageId || (rec.workspaceId !== undefined && normalizeWorkspaceKey(rec.workspaceId) !== normalizeWorkspaceKey(ws))) {
        return deny('verification_evidence_mismatch');
      }
      evidence = { verifierId: ev.verifierId, resultDigest: ev.resultDigest };
    }
    const ctx = { workspaceId: ws, providerId: lin.providerId, modelId: lin.modelId };
    const reasons = this.evaluate(ctx, 'capture');
    if (reasons.length) return deny(reasons.join(','));
    if (this.isHeldOut(ws, [input.prompt, input.frontierRescue, ...(input.localAttempt ? [input.localAttempt] : [])])) {
      return deny('held_out_excluded');
    }
    const store = this.load(ws);
    const active = [...store.pairs.values()].filter((p) => p.status === 'active');
    if (active.some((p) => p.sourceLineageId === lin.lineageId)) return deny('duplicate_lineage');
    if (active.length >= this.maxPairs) return deny('quota_exceeded');
    const grant = this.opts.permissionStore.findActiveGrant(ws, 'background-capture')!;

    const pair: StoredDistillationPair = {
      pairId: `dp_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      workspaceId: ws,
      providerId: lin.providerId,
      modelId: lin.modelId,
      sourceLineageId: lin.lineageId,
      lineage: {
        promptSha256: lin.promptSha256,
        responseSha256: lin.responseSha256,
        ...(lin.localAttemptSha256 ? { localAttemptSha256: lin.localAttemptSha256 } : {}),
      },
      format: input.format,
      prompt: forgeRedactText(input.prompt).text,
      chosen: forgeRedactText(input.frontierRescue).text,
      ...(input.format === 'dpo' ? { rejected: forgeRedactText(input.localAttempt!).text } : {}),
      verification: { method: v.method, verifiedBy, evidence },
      captureGrantId: grant.grantId,
      status: 'active',
      createdAt: this.nowIso(),
    };
    const entry: DistillationLedgerEntry = {
      pairId: pair.pairId,
      lineageId: lin.lineageId,
      workspaceId: ws,
      providerId: lin.providerId,
      modelId: lin.modelId,
      promptSha256: lin.promptSha256,
      responseSha256: lin.responseSha256,
      ...(lin.localAttemptSha256 ? { localAttemptSha256: lin.localAttemptSha256 } : {}),
      stored: {
        prompt: sha256(pair.prompt),
        chosen: sha256(pair.chosen),
        ...(pair.rejected !== undefined ? { rejected: sha256(pair.rejected) } : {}),
      },
      captureGrantId: grant.grantId,
      evidence: { ...evidence },
      recordedAt: pair.createdAt,
    };
    store.pairs.set(pair.pairId, pair);
    store.ledger.set(pair.pairId, entry);
    this.save(ws);
    return { captured: true, pair: copyPair(pair) };
  }

  private findPair(pairId: string): { pair: StoredDistillationPair; store: WorkspaceStore } | undefined {
    for (const store of this.byWorkspace.values()) {
      const pair = store.pairs.get(pairId);
      if (pair) return { pair, store };
    }
    return undefined;
  }

  /** The capture grant recorded on the pair must be a live background-capture grant of the same workspace. */
  private captureGrantReasons(pair: StoredDistillationPair): string[] {
    const g = this.opts.permissionStore.getGrant(pair.captureGrantId);
    if (!g || g.purpose !== 'background-capture' || g.revokedAt) return ['capture_grant_mismatch'];
    const exp = Date.parse(g.expiresAt);
    if (!Number.isFinite(exp) || exp <= (this.opts.now ? this.opts.now() : Date.now())) return ['capture_grant_mismatch'];
    if (normalizeWorkspaceKey(g.workspaceDir) !== normalizeWorkspaceKey(pair.workspaceId)) return ['capture_grant_mismatch'];
    return [];
  }

  /**
   * Live eligibility of a stored pair. Identity (workspace / provider / model / lineage) comes
   * from the stored pair; permissions are looked up live. If the lineage source still holds the
   * record it must still match the hashes recorded at capture.
   */
  assessPair(pairId: string, intent: 'training' | 'export', workspaceDir?: string): DistillationEligibility {
    if (workspaceDir) this.load(workspaceDir);
    const found = this.findPair(pairId);
    if (!found) return { eligible: false, reasons: ['pair_not_found'] };
    const { pair, store } = found;
    const reasons: string[] = [];
    if (pair.status !== 'active') reasons.push(`pair_${pair.status}`);
    // Stored content re-hashed against the distiller's own (MAC'd) lineage ledger.
    reasons.push(...pairIntegrityReasons(pair, store.ledger.get(pair.pairId)));
    reasons.push(...this.captureGrantReasons(pair));
    let lin: DistillationLineageRecord | null | undefined;
    try {
      lin = this.opts.lineage.getLineage(pair.sourceLineageId);
    } catch {
      lin = null;
    }
    if (
      lin &&
      (lin.status !== 'completed' ||
        lin.promptSha256 !== pair.lineage.promptSha256 ||
        lin.responseSha256 !== pair.lineage.responseSha256 ||
        normalizeWorkspaceKey(lin.workspaceId) !== normalizeWorkspaceKey(pair.workspaceId) ||
        lin.providerId !== pair.providerId ||
        lin.modelId !== pair.modelId)
    ) {
      reasons.push('lineage_mismatch');
    }
    if (pair.verification.method !== 'human-review' && this.opts.verificationEvidence) {
      // A recorded result that is still known must still say "passed" for this lineage.
      let rec: DistillationVerificationRecord | null | undefined;
      try {
        rec = this.opts.verificationEvidence.getVerification(pair.verification.evidence.verifierId, pair.verification.evidence.resultDigest);
      } catch {
        rec = null;
      }
      if (rec && (rec.passed !== true || rec.lineageId !== pair.sourceLineageId)) reasons.push('verification_evidence_mismatch');
    }
    reasons.push(...this.evaluate(pair, intent));
    return { eligible: reasons.length === 0, reasons: [...new Set(reasons)] };
  }

  /** Re-checks eligibility at training time. Throws `DISTILLATION_PERMISSION_DENIED` if revoked or unknown. */
  assertEligibleForTraining(pairId: string, workspaceDir?: string): StoredDistillationPair {
    const res = this.assessPair(pairId, 'training', workspaceDir);
    if (!res.eligible) {
      throw new ForgeError(
        DISTILLATION_PERMISSION_DENIED_CODE,
        `Distillation pair '${pairId}' is not eligible for training: ${res.reasons.join(', ')}.`,
        res.reasons.includes('pair_not_found') ? 404 : 403,
      );
    }
    return copyPair(this.findPair(pairId)!.pair);
  }

  /** Re-checks eligibility at export time. Throws `DISTILLATION_PERMISSION_DENIED` if revoked or unknown. */
  assertEligibleForExport(pairId: string, workspaceDir?: string): StoredDistillationPair {
    const res = this.assessPair(pairId, 'export', workspaceDir);
    if (!res.eligible) {
      throw new ForgeError(
        DISTILLATION_PERMISSION_DENIED_CODE,
        `Distillation pair '${pairId}' is not eligible for export: ${res.reasons.join(', ')}.`,
        res.reasons.includes('pair_not_found') ? 404 : 403,
      );
    }
    return copyPair(this.findPair(pairId)!.pair);
  }

  /** Lists a workspace's pairs (copies). Quarantined pairs are hidden unless requested. */
  listPairs(workspaceDir: string, opts: { includeQuarantined?: boolean } = {}): StoredDistillationPair[] {
    if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
      throw new ForgeError('DISTILLATION_INVALID_INPUT', 'listPairs requires a workspaceDir.', 400);
    }
    return [...this.load(workspaceDir).pairs.values()]
      .filter((p) => opts.includeQuarantined || p.status === 'active')
      .map(copyPair);
  }

  /** Number of ACTIVE pairs captured for a workspace. */
  countPairs(workspaceDir: string): number {
    return [...this.load(workspaceDir).pairs.values()].filter((p) => p.status === 'active').length;
  }

  /** Purges every pair of a workspace (training permission revoked). Returns the number removed. */
  revokeWorkspaceTraining(workspaceDir: string): number {
    return this.purgeWorkspace(workspaceDir, 'workspace_training_revoked');
  }

  /** Revokes provider terms (all models or one) and quarantines the affected pairs. */
  revokeProviderTerms(providerId: string, modelId?: string): number {
    this.opts.providerTerms.revoke(providerId, modelId);
    return this.quarantineProvider(providerId, modelId);
  }

  private purgeWorkspace(workspaceDir: string, _reason: string): number {
    const st = this.load(workspaceDir);
    const n = st.pairs.size;
    if (n === 0 && st.ledger.size === 0) return 0;
    st.pairs.clear();
    st.ledger.clear();
    this.save(workspaceDir);
    return n;
  }

  private quarantineProvider(providerId: string, modelId?: string): number {
    const p = providerId.trim().toLowerCase();
    let n = 0;
    for (const st of this.byWorkspace.values()) {
      let changed: string | null = null;
      for (const pair of st.pairs.values()) {
        if (pair.status === 'active' && pair.providerId.toLowerCase() === p && (modelId === undefined || pair.modelId === modelId)) {
          if (this.opts.providerTerms.resolve(pair.providerId, pair.modelId).training === true) continue;
          pair.status = 'quarantined';
          pair.quarantineReason = 'provider_terms_revoked';
          changed = pair.workspaceId;
          n++;
        }
      }
      if (changed) this.save(changed);
    }
    return n;
  }

  /** Purges pairs when capture was disabled for the workspace (call after toggling capture off). */
  syncCaptureState(workspaceDir: string): number {
    let on = false;
    try {
      on = this.opts.captureQueue.isEnabled(workspaceDir);
    } catch {
      on = false;
    }
    return on ? 0 : this.purgeWorkspace(workspaceDir, 'capture_disabled');
  }

  /**
   * Re-checks every active pair for training and compiles the eligible ones into a Forge dataset
   * whose rows carry `permittedUses: ['background-capture']` only (training / export rights need
   * `permitForgeDatasetUses`). Ineligible pairs are reported, never included.
   */
  materializeDataset(
    workspaceDir: string,
    opts: { datasetId?: string; nowMs?: number } = {},
  ): { dataset: CompiledForgeDataset | null; included: string[]; excluded: Array<{ pairId: string; reasons: string[] }> } {
    const included: StoredDistillationPair[] = [];
    const excluded: Array<{ pairId: string; reasons: string[] }> = [];
    for (const pair of this.listPairs(workspaceDir)) {
      const res = this.assessPair(pair.pairId, 'training');
      if (!res.eligible) {
        excluded.push({ pairId: pair.pairId, reasons: res.reasons });
        continue;
      }
      if (this.isHeldOut(workspaceDir, [pair.prompt, pair.chosen, ...(pair.rejected ? [pair.rejected] : [])])) {
        excluded.push({ pairId: pair.pairId, reasons: ['held_out_excluded'] });
        continue;
      }
      included.push(pair);
    }
    if (included.length === 0) return { dataset: null, included: [], excluded };
    const grant = this.opts.permissionStore.findActiveGrant(workspaceDir, 'background-capture');
    if (!grant) {
      return { dataset: null, included: [], excluded: [...excluded, ...included.map((p) => ({ pairId: p.pairId, reasons: ['capture_grant_required'] }))] };
    }
    const formats = new Set<ForgeDatasetFormat>();
    for (const p of included) formats.add(p.format === 'dpo' ? 'dpo' : 'sft');
    const dataset = compileForgeDataset({
      workspaceDir,
      ...(opts.datasetId ? { datasetId: opts.datasetId } : {}),
      formats: [...formats],
      includeRepoFiles: false,
      diffPairs: included.map((p) => ({
        sourceId: `distill:${p.pairId}`,
        prompt: p.prompt,
        chosen: p.chosen,
        ...(p.rejected !== undefined ? { rejected: p.rejected } : {}),
        revision: p.sourceLineageId,
      })),
      redactSecrets: true,
      permittedUses: ['background-capture'],
      grantId: grant.grantId,
      origin: 'background-capture',
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    });
    return { dataset, included: included.map((p) => p.pairId), excluded };
  }
}
