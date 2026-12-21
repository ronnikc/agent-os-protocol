// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Opt-In Parallel Background Training-Data Capture Queue
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * - Default `OFF` per workspace; the enabled flag is persisted in
 *   `<ws>/.agent-os/forge/capture.json` so the CLI, the panel and git hooks agree.
 * - Outcome AND permission must both pass: every event needs `outcomePassed === true` and an
 *   active `background-capture` grant for the workspace covering the event's source.
 * - Strictly non-blocking: `enqueue()` is synchronous, bounded (per-event byte cap, queue cap),
 *   does no redaction / hashing of payloads (redaction runs at flush), and never throws into the
 *   caller (a full queue drops the newest event and counts it).
 * - Disabling capture or revoking / withdrawing the capture grant purges queued events.
 * - Queued and flushed rows carry `expiresAt` (default 30 days); expired rows are purged on
 *   flush. Flushed rows are labeled `permittedUses: ['background-capture']` only — capture alone
 *   grants no training, export or provider-reuse rights.
 * - Excludes held-out replay (flag or registered held-out content hash), unverified outcomes,
 *   provider-originated text, unpaired negatives and unapproved verifiers.
 * - `flushToDataset` removes events from the queue only after a successful compile.
 * - `drainCaptureInbox` ingests JSON-lines events appended by out-of-process producers
 *   (`appendCaptureInboxEvent`, e.g. the git post-merge hook) under the same checks.
 */

import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  APPROVED_GRPO_VERIFIERS,
  compileForgeDataset,
  type CompiledForgeDataset,
  type ForgeDatasetFormat,
  type ForgeDiffPair,
  type ForgeGrpoItem,
  type ForgeSourceDocument,
} from './dataset-compiler.js';
import { collectWorkspaceHeldOutHashes, forgeContentHash, purgeExpiredForgeRows } from './dataset-store.js';
import { ForgeError } from './forge-errors.js';
import {
  assertValidDatasetId,
  atomicWriteFile,
  normalizeWorkspaceKey,
  readFileCapped,
  resolveForgePath,
} from './forge-paths.js';
import { forgeRedactText } from './forge-redaction.js';
import {
  FORGE_GRANT_REVOKED_CODE,
  type ForgePermissionCheckResult,
  type ForgePermissionStore,
} from './permissions-and-lineage.js';

export const FORGE_CAPTURE_EVENT_KINDS = [
  'verified_diff',
  'retry_resolved',
  'sandbox_undo_fixed',
  'memory_update',
  'skill_approved',
  'verifier_task',
] as const;
export type ForgeCaptureEventKind = (typeof FORGE_CAPTURE_EVENT_KINDS)[number];

export const FORGE_CAPTURE_STATE_FILENAME = 'capture.json';
export const FORGE_CAPTURE_INBOX_FILENAME = 'capture-inbox.jsonl';
export const FORGE_CAPTURE_DEDUP_FILENAME = 'capture-dedup.json';
export const FORGE_CAPTURE_DEDUP_MAX_KEYS = 50_000;
export const FORGE_CAPTURE_DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const FORGE_CAPTURE_DEFAULT_MAX_EVENT_BYTES = 64 * 1024;
const MAX_INBOX_BYTES = 16 * 1024 * 1024;

/**
 * Capture event schema.
 * - `verified_diff`: verified worktree diff / PR merge → SFT (`prompt` = task, `chosen` = diff).
 * - `retry_resolved` / `sandbox_undo_fixed`: failed attempt + verified fix → DPO (`rejected` required).
 * - `memory_update` / `skill_approved`: domain SFT (`prompt` = title, `chosen` = content).
 * - `verifier_task`: GRPO (`verifierId` must be an approved local verifier; `chosen` = the verified
 *   completion actually produced, kept as `referenceCompletion`).
 */
export interface ForgeCaptureEvent {
  sourceId: string;
  kind: ForgeCaptureEventKind;
  workspaceDir: string;
  prompt: string;
  chosen: string;
  rejected?: string;
  verifierId?: string;
  expectedAssertions?: readonly string[];
  outcomePassed: boolean;
  isHeldOutReplay?: boolean;
  /** Provider-originated text is always excluded from capture. */
  providerId?: string;
  /** @deprecated Provider text is never captured; reuse requires a data-bound provider-reuse grant at training time. */
  providerReuseGrantId?: string;
  /** Optional explicit background-capture grant (otherwise the workspace's active grant is used). */
  captureGrantId?: string;
  /** Optional binding fields for restart-durable queue identity (Sprint 37.6.1). */
  eventId?: string;
  sourceVersion?: string;
  consentRevision?: string;
}

export interface ForgeCaptureEnqueueResult {
  accepted: boolean;
  reason?: string;
}

export interface ForgeCaptureStats {
  workspaceDir: string;
  enabled: boolean;
  captureGrantActive: boolean;
  queuedCount: number;
  droppedCount: number;
  rejectedCount: number;
  acceptedCount: number;
  oversizeDroppedCount: number;
  purgedCount: number;
  expiredCount: number;
  heldOutExcludedCount: number;
  duplicateRejectedCount?: number;
  maxQueueSize: number;
  maxEventBytes: number;
  retentionMs: number;
}

export interface ForgeCaptureState {
  schemaVersion: '1.0';
  enabled: boolean;
  updatedAt: string;
  grantId?: string;
}

export interface ForgeCaptureInboxDrainResult {
  read: number;
  accepted: number;
  rejected: number;
  invalid: number;
  oversize: number;
  discarded: boolean;
  reasons: Record<string, number>;
}

interface QueuedCaptureEvent {
  event: ForgeCaptureEvent;
  enqueuedAtMs: number;
  expiresAtMs: number;
}

interface WorkspaceEntry {
  key: string;
  dir: string;
  statePath: string | null;
  stateMtimeMs: number;
  stateSize: number;
  enabled: boolean;
  stateGrantId?: string;
  autoGrantId?: string;
  queue: QueuedCaptureEvent[];
  heldOut: Set<string>;
  dedupLoaded: boolean;
  seenIdentities: Set<string>;
  pendingIdentities: Map<QueuedCaptureEvent, string>;
  pendingKeys: Set<string>;
  stats: { dropped: number; rejected: number; accepted: number; oversize: number; purged: number; expired: number; heldOut: number; duplicates: number };
}

const KIND_SET = new Set<string>(FORGE_CAPTURE_EVENT_KINDS);

function captureStatePath(workspaceDir: string, create = false): string {
  return resolveForgePath(workspaceDir, [FORGE_CAPTURE_STATE_FILENAME], { create });
}

/** Reads the persisted capture state (default OFF when absent / unreadable). */
export function readForgeCaptureState(workspaceDir: string): ForgeCaptureState {
  const off: ForgeCaptureState = { schemaVersion: '1.0', enabled: false, updatedAt: new Date(0).toISOString() };
  let p: string;
  try {
    p = captureStatePath(workspaceDir);
  } catch {
    return off;
  }
  const res = readFileCapped(p, 16 * 1024);
  if (!res.ok) return off;
  try {
    const parsed = JSON.parse(res.data.toString('utf8')) as Partial<ForgeCaptureState>;
    return {
      schemaVersion: '1.0',
      enabled: parsed.enabled === true,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : off.updatedAt,
      ...(typeof parsed.grantId === 'string' && parsed.grantId ? { grantId: parsed.grantId } : {}),
    };
  } catch {
    return off;
  }
}

/** Persists the capture state for a workspace (atomic write). */
export function writeForgeCaptureState(workspaceDir: string, enabled: boolean, grantId?: string): ForgeCaptureState {
  const state: ForgeCaptureState = {
    schemaVersion: '1.0',
    enabled: enabled === true,
    updatedAt: new Date().toISOString(),
    ...(grantId ? { grantId } : {}),
  };
  atomicWriteFile(captureStatePath(workspaceDir, true), JSON.stringify(state, null, 2));
  return state;
}

function validateEventShape(raw: unknown): { ok: true; event: ForgeCaptureEvent } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'invalid_event' };
  const e = raw as Record<string, unknown>;
  if (typeof e.kind !== 'string' || !KIND_SET.has(e.kind)) return { ok: false, reason: 'unknown_kind' };
  if (typeof e.sourceId !== 'string' || e.sourceId.length === 0 || e.sourceId.length > 1024) return { ok: false, reason: 'invalid_event' };
  if (typeof e.workspaceDir !== 'string' || !e.workspaceDir.trim()) return { ok: false, reason: 'invalid_event' };
  if (typeof e.prompt !== 'string' || typeof e.chosen !== 'string') return { ok: false, reason: 'invalid_event' };
  if (e.rejected !== undefined && typeof e.rejected !== 'string') return { ok: false, reason: 'invalid_event' };
  if (e.verifierId !== undefined && typeof e.verifierId !== 'string') return { ok: false, reason: 'invalid_event' };
  if (e.expectedAssertions !== undefined && (!Array.isArray(e.expectedAssertions) || e.expectedAssertions.some((a) => typeof a !== 'string'))) {
    return { ok: false, reason: 'invalid_event' };
  }
  if (typeof e.outcomePassed !== 'boolean') return { ok: false, reason: 'invalid_event' };
  return { ok: true, event: raw as ForgeCaptureEvent };
}

function eventBytes(e: ForgeCaptureEvent): number {
  let n = Buffer.byteLength(e.sourceId) + Buffer.byteLength(e.prompt) + Buffer.byteLength(e.chosen);
  if (e.rejected) n += Buffer.byteLength(e.rejected);
  if (e.verifierId) n += Buffer.byteLength(e.verifierId);
  for (const a of e.expectedAssertions ?? []) n += Buffer.byteLength(a);
  return n;
}

/**
 * Appends one event to `<ws>/.agent-os/forge/capture-inbox.jsonl` for out-of-process producers
 * (e.g. the git post-merge hook). No-op (returns false) when capture is disabled for the
 * workspace, the event is malformed / oversize, or the inbox is full.
 */
export function appendCaptureInboxEvent(
  workspaceDir: string,
  event: Omit<ForgeCaptureEvent, 'workspaceDir'> & { workspaceDir?: string },
  opts: { maxEventBytes?: number } = {},
): boolean {
  try {
    const ws = resolve(workspaceDir);
    if (!readForgeCaptureState(ws).enabled) return false;
    const candidate = { ...event, workspaceDir: ws };
    const shape = validateEventShape(candidate);
    if (!shape.ok) return false;
    if (eventBytes(shape.event) > (opts.maxEventBytes ?? FORGE_CAPTURE_DEFAULT_MAX_EVENT_BYTES)) return false;
    const inbox = resolveForgePath(ws, [FORGE_CAPTURE_INBOX_FILENAME], { create: true });
    const st = statSync(inbox, { throwIfNoEntry: false });
    if (st && st.size > MAX_INBOX_BYTES) return false;
    const line = JSON.stringify({
      sourceId: candidate.sourceId,
      kind: candidate.kind,
      prompt: candidate.prompt,
      chosen: candidate.chosen,
      ...(candidate.rejected !== undefined ? { rejected: candidate.rejected } : {}),
      ...(candidate.verifierId !== undefined ? { verifierId: candidate.verifierId } : {}),
      ...(candidate.expectedAssertions !== undefined ? { expectedAssertions: [...candidate.expectedAssertions] } : {}),
      outcomePassed: candidate.outcomePassed,
      ...(candidate.isHeldOutReplay ? { isHeldOutReplay: true } : {}),
    });
    appendFileSync(inbox, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export class ForgeBackgroundCaptureQueue {
  private readonly workspaces = new Map<string, WorkspaceEntry>();
  private readonly approvedVerifiers: ReadonlySet<string>;

  constructor(
    private readonly options: {
      maxQueueSize?: number;
      permissionStore?: ForgePermissionStore;
      /** Per-event payload cap (default 64 KB); oversize events are dropped and counted. */
      maxEventBytes?: number;
      /** Retention for queued and flushed capture rows (default 30 days). */
      retentionMs?: number;
      approvedVerifiers?: ReadonlySet<string> | readonly string[];
      now?: () => number;
    } = {},
  ) {
    const r = options.retentionMs;
    if (r !== undefined && (typeof r !== 'number' || !Number.isFinite(r) || r <= 0)) {
      throw new ForgeError('FORGE_INVALID_RETENTION', 'Capture retentionMs must be a positive finite number.', 400);
    }
    this.approvedVerifiers = options.approvedVerifiers ? new Set(options.approvedVerifiers) : APPROVED_GRPO_VERIFIERS;
    options.permissionStore?.onRevoke((grant) => {
      if (grant.purpose !== 'background-capture') return;
      const entry = this.workspaces.get(normalizeWorkspaceKey(grant.workspaceDir));
      if (entry) this.purgeEntry(entry, 'grant_revoked');
    });
  }

  private get maxQueueSize(): number {
    return Math.max(1, this.options.maxQueueSize ?? 256);
  }

  private get maxEventBytes(): number {
    return Math.max(1, this.options.maxEventBytes ?? FORGE_CAPTURE_DEFAULT_MAX_EVENT_BYTES);
  }

  private get retentionMs(): number {
    return this.options.retentionMs ?? FORGE_CAPTURE_DEFAULT_RETENTION_MS;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private entry(workspaceDir: string): WorkspaceEntry {
    const key = normalizeWorkspaceKey(workspaceDir);
    let e = this.workspaces.get(key);
    if (!e) {
      let statePath: string | null = null;
      try {
        statePath = captureStatePath(workspaceDir);
      } catch {
        statePath = null;
      }
      e = {
        key,
        dir: resolve(workspaceDir),
        statePath,
        stateMtimeMs: -1,
        stateSize: -1,
        enabled: false,
        queue: [],
        heldOut: new Set(),
        dedupLoaded: false,
        seenIdentities: new Set(),
        pendingIdentities: new Map(),
        pendingKeys: new Set(),
        stats: { dropped: 0, rejected: 0, accepted: 0, oversize: 0, purged: 0, expired: 0, heldOut: 0, duplicates: 0 },
      };
      this.workspaces.set(key, e);
    }
    return e;
  }

  /** Re-reads capture.json when it changed on disk (cheap stat on every call). */
  private refreshState(e: WorkspaceEntry): void {
    if (!e.statePath) {
      try {
        e.statePath = captureStatePath(e.dir);
      } catch {
        e.enabled = false;
        return;
      }
    }
    const st = statSync(e.statePath, { throwIfNoEntry: false });
    if (!st) {
      if (e.enabled) this.purgeEntry(e, 'capture_disabled');
      e.enabled = false;
      e.stateMtimeMs = -1;
      e.stateSize = -1;
      e.stateGrantId = undefined;
      return;
    }
    if (st.mtimeMs === e.stateMtimeMs && st.size === e.stateSize) return;
    const state = readForgeCaptureState(e.dir);
    e.stateMtimeMs = st.mtimeMs;
    e.stateSize = st.size;
    if (e.enabled && !state.enabled) this.purgeEntry(e, 'capture_disabled');
    e.enabled = state.enabled;
    e.stateGrantId = state.grantId;
  }

  private loadDedup(e: WorkspaceEntry): void {
    if (e.dedupLoaded) return;
    e.dedupLoaded = true;
    try {
      const p = resolveForgePath(e.dir, [FORGE_CAPTURE_DEDUP_FILENAME]);
      const res = readFileCapped(p, 8 * 1024 * 1024);
      if (!res.ok) return;
      const parsed = JSON.parse(res.data.toString('utf8')) as { identities?: unknown };
      if (Array.isArray(parsed?.identities)) {
        for (const id of parsed.identities) {
          if (typeof id === 'string' && id.length <= 128) e.seenIdentities.add(id);
        }
      }
    } catch {
      // Unreadable dedup cache degrades safely to empty without blocking capture.
    }
  }

  private persistDedup(e: WorkspaceEntry, newIds: string[]): void {
    if (newIds.length === 0) return;
    for (const id of newIds) e.seenIdentities.add(id);
    const trimmed = [...e.seenIdentities].slice(-FORGE_CAPTURE_DEDUP_MAX_KEYS);
    e.seenIdentities = new Set(trimmed);
    try {
      const p = resolveForgePath(e.dir, [FORGE_CAPTURE_DEDUP_FILENAME], { create: true });
      atomicWriteFile(p, JSON.stringify({ schemaVersion: '1.0', identities: trimmed }));
    } catch {
      // Best effort: in-memory set still prevents duplicates in this process.
    }
  }

  private computeQueueIdentity(e: WorkspaceEntry, ev: ForgeCaptureEvent): string {
    const contentKey = `${ev.kind}\0${ev.prompt}\0${ev.chosen}\0${ev.rejected ?? ''}`;
    const basis = `${e.key}\0${ev.sourceVersion ?? ''}\0${ev.eventId ?? ev.sourceId}\0${ev.kind}\0background-capture\0${ev.consentRevision ?? ev.captureGrantId ?? e.stateGrantId ?? ''}\0${contentKey}`;
    return createHash('sha256').update(basis).digest('hex');
  }

  private purgeEntry(e: WorkspaceEntry, _reason: string): void {
    if (e.queue.length) {
      e.stats.purged += e.queue.length;
      for (const q of e.queue) {
        const id = e.pendingIdentities.get(q);
        if (id) {
          e.pendingKeys.delete(id);
          e.pendingIdentities.delete(q);
        }
      }
      e.queue.length = 0;
    }
  }

  isEnabled(workspaceDir: string): boolean {
    try {
      const e = this.entry(workspaceDir);
      this.refreshState(e);
      return e.enabled;
    } catch {
      return false;
    }
  }

  /**
   * Persists the per-workspace capture toggle (`capture.json`). Disabling purges queued events.
   * Optionally pins the `background-capture` grant to use for this workspace.
   */
  setEnabled(workspaceDir: string, enabled: boolean, opts: { grantId?: string } = {}): void {
    const e = this.entry(workspaceDir);
    writeForgeCaptureState(e.dir, enabled === true, opts.grantId);
    e.stateMtimeMs = -1;
    this.refreshState(e);
    if (!e.enabled) this.purgeEntry(e, 'capture_disabled');
  }

  /** Discards all queued events for a workspace. */
  purge(workspaceDir: string): number {
    const e = this.entry(workspaceDir);
    const n = e.queue.length;
    this.purgeEntry(e, 'manual');
    return n;
  }

  /** Registers held-out normalized content hashes (as recorded in manifests' `splitHashes.held_out`). */
  registerHeldOutHashes(workspaceDir: string, hashes: Iterable<string>): void {
    const e = this.entry(workspaceDir);
    for (const h of hashes) if (typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) e.heldOut.add(h);
  }

  /** Registers held-out evaluation text; captured events with the same normalized content are dropped. */
  registerHeldOutContent(workspaceDir: string, texts: Iterable<string>): void {
    const e = this.entry(workspaceDir);
    for (const t of texts) {
      if (typeof t !== 'string') continue;
      e.heldOut.add(forgeContentHash(t));
      e.heldOut.add(forgeContentHash(forgeRedactText(t).text));
    }
  }

  private checkCaptureGrant(e: WorkspaceEntry, sourceId: string | undefined, explicitGrantId?: string): ForgePermissionCheckResult {
    const store = this.options.permissionStore;
    if (!store) return { allowed: false, reason: 'No permission store configured for background capture.' };
    let grantId = explicitGrantId ?? e.stateGrantId ?? e.autoGrantId;
    if (!grantId) {
      const found = store.findActiveGrant(e.dir, 'background-capture', this.now());
      if (!found) return { allowed: false, reason: 'No active background-capture grant for this workspace.' };
      grantId = found.grantId;
      e.autoGrantId = grantId;
    }
    const res = store.checkGrant({
      grantId,
      workspaceDir: e.dir,
      purpose: 'background-capture',
      nowMs: this.now(),
      ...(sourceId !== undefined ? { sourceId } : {}),
    });
    if (!res.allowed && grantId === e.autoGrantId) {
      // Auto-selected grant expired / revoked: forget it and try another active grant once.
      e.autoGrantId = undefined;
      if (!explicitGrantId && !e.stateGrantId && !/not eligible/.test(res.reason ?? '')) {
        const next = store.findActiveGrant(e.dir, 'background-capture', this.now());
        if (next && next.grantId !== grantId) {
          e.autoGrantId = next.grantId;
          return this.checkCaptureGrant(e, sourceId);
        }
      }
    }
    return res;
  }

  private reject(e: WorkspaceEntry, reason: string): ForgeCaptureEnqueueResult {
    e.stats.rejected++;
    return { accepted: false, reason };
  }

  /**
   * Synchronous, bounded, never-throwing enqueue (no payload redaction / hashing on this path).
   */
  enqueue(event: ForgeCaptureEvent): ForgeCaptureEnqueueResult {
    try {
      const shape = validateEventShape(event);
      if (!shape.ok) {
        if (event && typeof event === 'object' && typeof (event as ForgeCaptureEvent).workspaceDir === 'string') {
          this.entry((event as ForgeCaptureEvent).workspaceDir).stats.rejected++;
        }
        return { accepted: false, reason: shape.reason };
      }
      const ev = shape.event;
      const e = this.entry(ev.workspaceDir);
      this.refreshState(e);
      if (!e.enabled) return this.reject(e, 'capture_disabled');
      if (ev.outcomePassed !== true) return this.reject(e, 'outcome_not_verified');
      if (ev.isHeldOutReplay) return this.reject(e, 'held_out_replay_excluded');
      if (ev.providerId) return this.reject(e, 'provider_reuse_denied');
      if ((ev.kind === 'retry_resolved' || ev.kind === 'sandbox_undo_fixed') && (!ev.rejected || ev.rejected.trim().length === 0)) {
        return this.reject(e, 'unpaired_negative_rejected');
      }
      if (ev.kind === 'verifier_task' && (!ev.verifierId || !this.approvedVerifiers.has(ev.verifierId))) {
        return this.reject(e, 'unapproved_verifier');
      }
      if (!ev.chosen.trim() || (ev.kind !== 'memory_update' && ev.kind !== 'skill_approved' && !ev.prompt.trim())) {
        return this.reject(e, 'empty_payload');
      }
      if (eventBytes(ev) > this.maxEventBytes) {
        e.stats.oversize++;
        return this.reject(e, 'event_too_large');
      }
      const grant = this.checkCaptureGrant(e, ev.sourceId, ev.captureGrantId);
      if (!grant.allowed || !grant.grant) {
        if (grant.code === FORGE_GRANT_REVOKED_CODE) {
          this.purgeEntry(e, 'grant_revoked');
          return this.reject(e, 'capture_grant_revoked');
        }
        return this.reject(e, /not eligible/.test(grant.reason ?? '') ? 'source_not_eligible' : 'capture_grant_required');
      }
      if (e.queue.length >= this.maxQueueSize) {
        e.stats.dropped++;
        return { accepted: false, reason: 'queue_full_dropped' };
      }
      this.loadDedup(e);
      const queueId = this.computeQueueIdentity(e, { ...ev, captureGrantId: grant.grant.grantId });
      if (e.pendingKeys.has(queueId) || e.seenIdentities.has(queueId)) {
        e.stats.duplicates++;
        return this.reject(e, 'duplicate_capture_event');
      }
      const nowMs = this.now();
      const item: QueuedCaptureEvent = {
        event: {
          sourceId: ev.sourceId,
          kind: ev.kind,
          workspaceDir: e.dir,
          prompt: ev.prompt,
          chosen: ev.chosen,
          ...(ev.rejected !== undefined ? { rejected: ev.rejected } : {}),
          ...(ev.verifierId !== undefined ? { verifierId: ev.verifierId } : {}),
          ...(ev.expectedAssertions !== undefined ? { expectedAssertions: [...ev.expectedAssertions] } : {}),
          outcomePassed: true,
          captureGrantId: grant.grant.grantId,
          ...(ev.eventId ? { eventId: ev.eventId } : {}),
          ...(ev.sourceVersion ? { sourceVersion: ev.sourceVersion } : {}),
          ...(ev.consentRevision ? { consentRevision: ev.consentRevision } : {}),
        },
        enqueuedAtMs: nowMs,
        expiresAtMs: nowMs + this.retentionMs,
      };
      e.queue.push(item);
      e.pendingKeys.add(queueId);
      e.pendingIdentities.set(item, queueId);
      e.stats.accepted++;
      return { accepted: true };
    } catch {
      return { accepted: false, reason: 'capture_internal_error' };
    }
  }

  /**
   * Ingests events appended to `<ws>/.agent-os/forge/capture-inbox.jsonl` by out-of-process
   * producers. The inbox is claimed atomically (rename) before reading, so concurrent appends
   * land in a fresh inbox. Each line is schema/size validated and passed through `enqueue`
   * (workspace forced to `workspaceDir`), applying the same enabled / grant / outcome checks.
   */
  drainCaptureInbox(workspaceDir: string): ForgeCaptureInboxDrainResult {
    const out: ForgeCaptureInboxDrainResult = { read: 0, accepted: 0, rejected: 0, invalid: 0, oversize: 0, discarded: false, reasons: {} };
    const ws = resolve(workspaceDir);
    let inbox: string;
    let claimed: string;
    try {
      inbox = resolveForgePath(ws, [FORGE_CAPTURE_INBOX_FILENAME]);
      if (!existsSync(inbox)) return out;
      claimed = resolveForgePath(ws, [`capture-inbox.${process.pid}.${randomUUID().slice(0, 8)}.draining`]);
      renameSync(inbox, claimed);
    } catch {
      return out;
    }
    let text = '';
    try {
      const res = readFileCapped(claimed, MAX_INBOX_BYTES);
      if (!res.ok) {
        out.discarded = true;
        return out;
      }
      text = res.data.toString('utf8');
    } finally {
      rmSync(claimed, { force: true });
    }
    const bump = (reason: string): void => {
      out.reasons[reason] = (out.reasons[reason] ?? 0) + 1;
    };
    const maxLine = this.maxEventBytes * 2 + 4096;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      out.read++;
      if (Buffer.byteLength(line) > maxLine) {
        out.oversize++;
        this.entry(ws).stats.oversize++;
        bump('event_too_large');
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        out.invalid++;
        bump('invalid_json');
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        out.invalid++;
        bump('invalid_event');
        continue;
      }
      const res = this.enqueue({ ...(parsed as ForgeCaptureEvent), workspaceDir: ws });
      if (res.accepted) out.accepted++;
      else {
        if (res.reason === 'invalid_event' || res.reason === 'unknown_kind') out.invalid++;
        else if (res.reason === 'event_too_large') out.oversize++;
        else out.rejected++;
        bump(res.reason ?? 'rejected');
      }
    }
    return out;
  }

  /**
   * Compiles the queued events into a background-capture dataset. Honors the enabled flag and
   * the capture grant (purging on failure), drops expired / held-out / no-longer-eligible events,
   * purges expired capture rows on disk, and removes events from the queue ONLY after a
   * successful compile (on error the queue is left intact and the error is rethrown).
   */
  flushToDataset(workspaceDir: string, datasetId?: string): CompiledForgeDataset | null {
    const e = this.entry(workspaceDir);
    this.refreshState(e);
    if (!e.enabled) {
      this.purgeEntry(e, 'capture_disabled');
      return null;
    }
    const grant = this.checkCaptureGrant(e, undefined);
    if (!grant.allowed || !grant.grant) {
      this.purgeEntry(e, 'grant_invalid');
      return null;
    }
    if (datasetId !== undefined) assertValidDatasetId(datasetId);
    const nowMs = this.now();
    try {
      purgeExpiredForgeRows({ workspaceDir: e.dir, origin: 'background-capture', nowMs });
    } catch {
      // retention purge is best-effort; never blocks the flush
    }
    if (e.queue.length === 0) return null;

    const heldOut = new Set<string>([...e.heldOut, ...collectWorkspaceHeldOutHashes(e.dir)]);
    const store = this.options.permissionStore!;
    const processed = new Set<QueuedCaptureEvent>();
    const batch: QueuedCaptureEvent[] = [];
    let expired = 0;
    let heldOutDropped = 0;
    for (const q of e.queue) {
      processed.add(q);
      if (q.expiresAtMs <= nowMs) {
        expired++;
        continue;
      }
      const ev = q.event;
      // A replacement grant does not authorize queued data from the previous one.
      if (ev.captureGrantId !== grant.grant.grantId || !store.isSourceEligible(grant.grant, ev.sourceId)) {
        e.stats.rejected++;
        continue;
      }
      const red = (s: string): string => forgeRedactText(s).text;
      const isDoc = ev.kind === 'memory_update' || ev.kind === 'skill_approved';
      const leakRaw = ev.kind === 'verifier_task' ? ev.prompt : isDoc ? ev.chosen : `${ev.prompt}\n${ev.chosen}`;
      const leakRed = ev.kind === 'verifier_task' ? red(ev.prompt) : isDoc ? red(ev.chosen) : `${red(ev.prompt)}\n${red(ev.chosen)}`;
      // Held-out content is excluded whether it appears whole or as any single field (prompt,
      // chosen or rejected), raw or redacted.
      const fields = [ev.prompt, ev.chosen, ...(typeof ev.rejected === 'string' ? [ev.rejected] : [])].filter((f) => f.trim().length > 0);
      const candidates = [leakRaw, leakRed, ...fields, ...fields.map(red)];
      if (candidates.some((text) => heldOut.has(forgeContentHash(text)))) {
        heldOutDropped++;
        continue;
      }
      batch.push(q);
    }

    let result: CompiledForgeDataset | null = null;
    if (batch.length > 0) {
      const formats = new Set<ForgeDatasetFormat>();
      const documents: ForgeSourceDocument[] = [];
      const diffPairs: ForgeDiffPair[] = [];
      const grpoItems: ForgeGrpoItem[] = [];
      for (const q of batch) {
        const ev = q.event;
        const expiresAt = new Date(q.expiresAtMs).toISOString();
        if (ev.kind === 'verified_diff') {
          formats.add('sft');
          diffPairs.push({ sourceId: ev.sourceId, prompt: ev.prompt, chosen: ev.chosen, expiresAt });
        } else if (ev.kind === 'retry_resolved' || ev.kind === 'sandbox_undo_fixed') {
          formats.add('dpo');
          diffPairs.push({ sourceId: ev.sourceId, prompt: ev.prompt, chosen: ev.chosen, rejected: ev.rejected!, expiresAt });
        } else if (ev.kind === 'verifier_task') {
          formats.add('grpo');
          grpoItems.push({
            sourceId: ev.sourceId,
            prompt: ev.prompt,
            verifierId: ev.verifierId!,
            expectedAssertions: ev.expectedAssertions ?? [],
            referenceCompletion: ev.chosen,
            expiresAt,
          });
        } else {
          formats.add('sft');
          documents.push({
            sourceId: ev.sourceId,
            sourceType: ev.kind === 'skill_approved' ? 'skill-patch' : 'diary',
            title: ev.prompt,
            content: ev.chosen,
            expiresAt,
          });
        }
      }
      // Throws on failure — the queue has not been modified yet.
      result = compileForgeDataset({
        workspaceDir: e.dir,
        datasetId: datasetId ?? `cap_${nowMs.toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
        formats: [...formats],
        documents,
        diffPairs,
        grpoItems,
        redactSecrets: true,
        permittedUses: ['background-capture'],
        grantId: grant.grant.grantId,
        origin: 'background-capture',
        retentionMs: this.retentionMs,
        approvedVerifiers: this.approvedVerifiers,
        nowMs,
      });
    }
    const flushedIds: string[] = [];
    for (const q of batch) {
      const id = e.pendingIdentities.get(q);
      if (id) flushedIds.push(id);
    }
    if (result && flushedIds.length > 0) this.persistDedup(e, flushedIds);
    for (const q of processed) {
      const key = e.pendingIdentities.get(q);
      if (key) e.pendingKeys.delete(key);
      e.pendingIdentities.delete(q);
    }
    e.queue = e.queue.filter((q) => !processed.has(q));
    e.stats.expired += expired;
    e.stats.heldOut += heldOutDropped;
    return result;
  }

  getStats(workspaceDir: string): ForgeCaptureStats {
    const e = this.entry(workspaceDir);
    try {
      this.refreshState(e);
    } catch {
      e.enabled = false;
    }
    return {
      workspaceDir: e.dir,
      enabled: e.enabled,
      captureGrantActive: Boolean(this.options.permissionStore?.findActiveGrant(e.dir, 'background-capture', this.now())),
      queuedCount: e.queue.length,
      droppedCount: e.stats.dropped,
      rejectedCount: e.stats.rejected,
      acceptedCount: e.stats.accepted,
      oversizeDroppedCount: e.stats.oversize,
      purgedCount: e.stats.purged,
      expiredCount: e.stats.expired,
      heldOutExcludedCount: e.stats.heldOut,
      duplicateRejectedCount: e.stats.duplicates,
      maxQueueSize: this.maxQueueSize,
      maxEventBytes: this.maxEventBytes,
      retentionMs: this.retentionMs,
    };
  }
}
