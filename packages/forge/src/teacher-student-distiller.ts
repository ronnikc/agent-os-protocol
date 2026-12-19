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
 * hashes), pairs are size-capped and quota-limited per workspace, and stored pairs are persisted
 * under `<ws>/.agent-os/forge/distillation-pairs.json`.
 *
 * Training / export rechecks build the context from the STORED pair plus live permission lookups
 * (a caller cannot supply an identity). Revoking workspace training, the capture grant, or
 * disabling capture purges the workspace's pairs; revoking provider terms quarantines that
 * provider's pairs. Materialised datasets start with `permittedUses: ['background-capture']`
 * only — training / export rights need the separate `permitForgeDatasetUses` approval.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { FORGE_CAPTURE_DEFAULT_MAX_EVENT_BYTES } from './background-capture.js';
import { compileForgeDataset, type CompiledForgeDataset, type ForgeDatasetFormat } from './dataset-compiler.js';
import { collectWorkspaceHeldOutHashes, forgeContentHash } from './dataset-store.js';
import { ForgeError } from './forge-errors.js';
import { atomicWriteFile, normalizeWorkspaceKey, readFileCapped, resolveForgePath } from './forge-paths.js';
import { forgeRedactText } from './forge-redaction.js';
import type { ForgePermissionStore } from './permissions-and-lineage.js';

export const DISTILLATION_PERMISSION_DENIED_CODE = 'DISTILLATION_PERMISSION_DENIED' as const;
export const DISTILLATION_PAIRS_FILENAME = 'distillation-pairs.json';
/** Provider id used for deterministic local tools (scanners, verifiers) — no third-party terms. */
export const LOCAL_DETERMINISTIC_PROVIDER_ID = 'agent-os-local' as const;

export type DistillationPermission = boolean | 'unknown';

export interface DistillationLineageRecord {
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

export interface DistillationCaptureInput {
  /** Dispatch / run-trace id of the frontier rescue (verified against the lineage source). */
  lineageId: string;
  format: 'dpo' | 'sft';
  prompt: string;
  /** Required for DPO (the rejected local attempt). */
  localAttempt?: string;
  frontierRescue: string;
  verification: { verified: boolean; method: DistillationVerificationMethod; verifiedBy: string };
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
  verification: { method: DistillationVerificationMethod; verifiedBy: string };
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
  /** Persist pairs under `<ws>/.agent-os/forge/` (default true). */
  persist?: boolean;
  now?: () => number;
}

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

function copyPair(p: StoredDistillationPair): StoredDistillationPair {
  return structuredClone(p);
}

function isStoredPair(v: unknown): v is StoredDistillationPair {
  if (!v || typeof v !== 'object') return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.pairId === 'string' &&
    typeof p.workspaceId === 'string' &&
    typeof p.providerId === 'string' &&
    typeof p.modelId === 'string' &&
    typeof p.sourceLineageId === 'string' &&
    (p.format === 'dpo' || p.format === 'sft') &&
    typeof p.prompt === 'string' &&
    typeof p.chosen === 'string' &&
    (p.status === 'active' || p.status === 'quarantined') &&
    !!p.lineage &&
    typeof (p.lineage as Record<string, unknown>).promptSha256 === 'string'
  );
}

export class TeacherStudentDistiller {
  private readonly byWorkspace = new Map<string, Map<string, StoredDistillationPair>>();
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

  private storePath(workspaceDir: string, create: boolean): string | null {
    try {
      return resolveForgePath(workspaceDir, [DISTILLATION_PAIRS_FILENAME], { create });
    } catch {
      return null;
    }
  }

  private load(workspaceDir: string): Map<string, StoredDistillationPair> {
    const key = normalizeWorkspaceKey(workspaceDir);
    let m = this.byWorkspace.get(key);
    if (m) return m;
    m = new Map();
    if (this.opts.persist !== false) {
      const p = this.storePath(workspaceDir, false);
      if (p && existsSync(p)) {
        const res = readFileCapped(p, 32 * 1024 * 1024);
        if (res.ok) {
          try {
            const parsed = JSON.parse(res.data.toString('utf8')) as { pairs?: unknown[] };
            for (const raw of parsed.pairs ?? []) {
              if (isStoredPair(raw) && normalizeWorkspaceKey(raw.workspaceId) === key) m.set(raw.pairId, raw);
            }
          } catch {
            /* unreadable store → start empty (fail closed: nothing is eligible) */
          }
        }
      }
    }
    this.byWorkspace.set(key, m);
    return m;
  }

  private save(workspaceDir: string): void {
    if (this.opts.persist === false) return;
    const m = this.load(workspaceDir);
    const p = this.storePath(workspaceDir, true);
    if (!p) return;
    atomicWriteFile(p, JSON.stringify({ schemaVersion: '1.0', pairs: [...m.values()] }, null, 2));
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

    // Lineage: a real, completed record whose content hashes match the submitted content.
    if (typeof input.lineageId !== 'string' || !input.lineageId.trim()) return deny('lineage_required');
    const lin = this.opts.lineage.getLineage(input.lineageId.trim());
    if (!lin || lin.lineageId !== input.lineageId.trim()) return deny('lineage_not_found');
    if (lin.status !== 'completed') return deny(`lineage_${lin.status}`);
    if (!lin.promptSha256 || !lin.responseSha256) return deny('lineage_unverifiable');
    if (sha256(input.prompt) !== lin.promptSha256) return deny('lineage_prompt_mismatch');
    if (sha256(input.frontierRescue) !== lin.responseSha256) return deny('lineage_response_mismatch');
    if (input.format === 'dpo') {
      if (!lin.localAttemptSha256) return deny('lineage_local_attempt_missing');
      if (sha256(input.localAttempt!) !== lin.localAttemptSha256) return deny('lineage_local_attempt_mismatch');
    }
    const ws = resolve(lin.workspaceId);
    const ctx = { workspaceId: ws, providerId: lin.providerId, modelId: lin.modelId };
    const reasons = this.evaluate(ctx, 'capture');
    if (reasons.length) return deny(reasons.join(','));
    if (this.isHeldOut(ws, [input.prompt, input.frontierRescue, ...(input.localAttempt ? [input.localAttempt] : [])])) {
      return deny('held_out_excluded');
    }
    const store = this.load(ws);
    const active = [...store.values()].filter((p) => p.status === 'active');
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
      verification: { method: v.method, verifiedBy: v.verifiedBy.trim().slice(0, 200) },
      captureGrantId: grant.grantId,
      status: 'active',
      createdAt: this.nowIso(),
    };
    store.set(pair.pairId, pair);
    this.save(ws);
    return { captured: true, pair: copyPair(pair) };
  }

  private findPair(pairId: string): StoredDistillationPair | undefined {
    for (const m of this.byWorkspace.values()) {
      const p = m.get(pairId);
      if (p) return p;
    }
    return undefined;
  }

  /**
   * Live eligibility of a stored pair. Identity (workspace / provider / model / lineage) comes
   * from the stored pair; permissions are looked up live. If the lineage source still holds the
   * record it must still match the hashes recorded at capture.
   */
  assessPair(pairId: string, intent: 'training' | 'export', workspaceDir?: string): DistillationEligibility {
    if (workspaceDir) this.load(workspaceDir);
    const pair = this.findPair(pairId);
    if (!pair) return { eligible: false, reasons: ['pair_not_found'] };
    const reasons: string[] = [];
    if (pair.status !== 'active') reasons.push(`pair_${pair.status}`);
    const lin = this.opts.lineage.getLineage(pair.sourceLineageId);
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
    reasons.push(...this.evaluate(pair, intent));
    return { eligible: reasons.length === 0, reasons };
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
    return copyPair(this.findPair(pairId)!);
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
    return copyPair(this.findPair(pairId)!);
  }

  /** Lists a workspace's pairs (copies). Quarantined pairs are hidden unless requested. */
  listPairs(workspaceDir: string, opts: { includeQuarantined?: boolean } = {}): StoredDistillationPair[] {
    if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
      throw new ForgeError('DISTILLATION_INVALID_INPUT', 'listPairs requires a workspaceDir.', 400);
    }
    return [...this.load(workspaceDir).values()]
      .filter((p) => opts.includeQuarantined || p.status === 'active')
      .map(copyPair);
  }

  /** Number of ACTIVE pairs captured for a workspace. */
  countPairs(workspaceDir: string): number {
    return [...this.load(workspaceDir).values()].filter((p) => p.status === 'active').length;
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
    const m = this.load(workspaceDir);
    const n = m.size;
    if (n === 0) return 0;
    m.clear();
    this.save(workspaceDir);
    return n;
  }

  private quarantineProvider(providerId: string, modelId?: string): number {
    const p = providerId.trim().toLowerCase();
    let n = 0;
    for (const m of this.byWorkspace.values()) {
      let changed: string | null = null;
      for (const pair of m.values()) {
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
