// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Production Harness Operational Reliability Guards (Phase 32 / AO-32E).
 *
 * Implements battle-tested invariants for autonomous agent harnesses:
 *  - IdempotentRequestTracker: stable idempotency keys across retries, distinguishing
 *    `never_sent` from `sent_no_ack` vs `acked`, write-landed verification, and server-side
 *    recovery of unacknowledged messages.
 *  - RunCompletionLedger: exact-once run completion logging.
 *  - WorkerFenceGuard: monotonic fencing tokens preventing stale workers from overwriting
 *    a replacement worker's state, plus idle-subagent parent completion & human-wait wake guards.
 *  - AgentRuntimeClock & normalizeCachedTokenUsage: exclude human-wait intervals from active
 *    agent runtime and avoid double-counting cached input tokens.
 *  - BillingHoldManager: guaranteed release of billing holds when a worker crashes.
 *  - ApprovalBatcher: batched approval review cards bound to exact account, action, runId,
 *    and version; rejects stale versions; separates one-time approvals from standing grants;
 *    remembers answered questions and restores state across page refreshes.
 *  - AuthSessionGuard: resume after sign-in without restarting, verify actual signed-in account,
 *    and prevent a cancelled login from hijacking the next turn.
 *  - ScheduledRunCatchupPolicy: skip missed runs on unpause and isolate yesterday's output
 *    from today's final answer.
 *  - ArtifactDeliveryTracker: retry delivery without rerunning the task and verify byte-for-byte
 *    SHA-256 integrity against the checked file.
 *  - SandboxLivenessMonitor: detect VMs reporting "running" that do not answer and emit
 *    structured notifications when a VM wakes from sleep.
 *  - redactVerificationCodesSafe: redact OTP / 2FA codes without mangling PR numbers (`#584`)
 *    or Git SHAs.
 */

import { createHash, randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// 1. Idempotent Request & Write-Landed Tracker
// ---------------------------------------------------------------------------

export type DeliveryRequestState = 'never_sent' | 'sent_no_ack' | 'acked' | 'failed_permanently';

export interface TrackedRequestRecord {
  operationId: string;
  idempotencyKey: string;
  state: DeliveryRequestState;
  attempts: number;
  createdAt: string;
  lastAttemptAt?: string;
  ackedAt?: string;
  ackPayload?: unknown;
}

export class IdempotentRequestTracker {
  private readonly records = new Map<string, TrackedRequestRecord>();

  /** Create or retrieve the stable idempotency key for an operation across retries. */
  prepare(operationId: string): TrackedRequestRecord {
    const existing = this.records.get(operationId);
    if (existing) return { ...existing };
    const created: TrackedRequestRecord = {
      operationId,
      idempotencyKey: `idem_${createHash('sha256').update(operationId).digest('hex').slice(0, 24)}`,
      state: 'never_sent',
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.records.set(operationId, created);
    return { ...created };
  }

  /** Mark that bytes left the client (`never_sent` -> `sent_no_ack`), reusing the same idempotencyKey. */
  markSent(operationId: string): TrackedRequestRecord {
    const rec = this.records.get(operationId) ?? this.prepare(operationId);
    const live = this.records.get(operationId)!;
    live.state = 'sent_no_ack';
    live.attempts += 1;
    live.lastAttemptAt = new Date().toISOString();
    return { ...live };
  }

  /** Mark that the server acknowledged the operation. */
  markAcked(operationId: string, ackPayload?: unknown): TrackedRequestRecord {
    this.prepare(operationId);
    const live = this.records.get(operationId)!;
    live.state = 'acked';
    live.ackedAt = new Date().toISOString();
    live.ackPayload = ackPayload;
    return { ...live };
  }

  getState(operationId: string): DeliveryRequestState {
    return this.records.get(operationId)?.state ?? 'never_sent';
  }

  getRecord(operationId: string): TrackedRequestRecord | undefined {
    const rec = this.records.get(operationId);
    return rec ? { ...rec } : undefined;
  }

  /**
   * Before retrying a `sent_no_ack` write, check whether the write actually landed on the server.
   * If it landed, recover the acknowledgement without re-executing the mutation!
   */
  async executeWithWriteCheck<T>(
    operationId: string,
    opts: {
      checkLanded: (idempotencyKey: string) => Promise<{ landed: boolean; result?: T }>;
      send: (idempotencyKey: string) => Promise<T>;
    },
  ): Promise<{ result: T; recoveredWithoutResend: boolean; idempotencyKey: string; attempts: number }> {
    const rec = this.prepare(operationId);
    if (rec.state === 'acked') {
      return {
        result: rec.ackPayload as T,
        recoveredWithoutResend: true,
        idempotencyKey: rec.idempotencyKey,
        attempts: rec.attempts,
      };
    }

    if (rec.state === 'sent_no_ack') {
      const check = await opts.checkLanded(rec.idempotencyKey);
      if (check.landed) {
        this.markAcked(operationId, check.result);
        return {
          result: check.result as T,
          recoveredWithoutResend: true,
          idempotencyKey: rec.idempotencyKey,
          attempts: rec.attempts,
        };
      }
    }

    const sent = this.markSent(operationId);
    const result = await opts.send(sent.idempotencyKey);
    const acked = this.markAcked(operationId, result);
    return {
      result,
      recoveredWithoutResend: false,
      idempotencyKey: acked.idempotencyKey,
      attempts: acked.attempts,
    };
  }
}

// ---------------------------------------------------------------------------
// 2. Exact-Once Run Completion Ledger
// ---------------------------------------------------------------------------

export interface RunCompletionEntry {
  runId: string;
  status: 'completed' | 'failed' | 'cancelled';
  summary?: string;
  completedAt: string;
  completionId: string;
}

export class RunCompletionLedger {
  private readonly entries = new Map<string, RunCompletionEntry>();

  recordCompletion(
    runId: string,
    status: RunCompletionEntry['status'],
    summary?: string,
  ): { logged: true; entry: RunCompletionEntry } | { logged: false; duplicate: true; entry: RunCompletionEntry } {
    const existing = this.entries.get(runId);
    if (existing) {
      return { logged: false, duplicate: true, entry: { ...existing } };
    }
    const entry: RunCompletionEntry = {
      runId,
      status,
      ...(summary !== undefined ? { summary } : {}),
      completedAt: new Date().toISOString(),
      completionId: `cmp_${randomUUID().slice(0, 12)}`,
    };
    this.entries.set(runId, entry);
    return { logged: true, entry: { ...entry } };
  }

  hasCompleted(runId: string): boolean {
    return this.entries.has(runId);
  }

  getEntry(runId: string): RunCompletionEntry | undefined {
    const e = this.entries.get(runId);
    return e ? { ...e } : undefined;
  }

  listEntries(): RunCompletionEntry[] {
    return [...this.entries.values()].map((e) => ({ ...e }));
  }
}

// ---------------------------------------------------------------------------
// 3. Worker Fencing Tokens & Subagent Isolation / Parent Wake Guards
// ---------------------------------------------------------------------------

export interface WorkerLease {
  resourceId: string;
  workerId: string;
  fenceToken: number;
  acquiredAt: string;
}

export type SubagentRunState = 'running' | 'idle' | 'completed' | 'stuck_isolated';

export class WorkerFenceGuard {
  private readonly leases = new Map<string, WorkerLease>();
  private readonly subagentsByParent = new Map<string, Map<string, SubagentRunState>>();
  private readonly parentsAwaitingHuman = new Set<string>();

  /** Acquire or replace the active lease for a resource, monotonically incrementing `fenceToken`. */
  acquireLease(resourceId: string, workerId: string): WorkerLease {
    const prev = this.leases.get(resourceId);
    const lease: WorkerLease = {
      resourceId,
      workerId,
      fenceToken: (prev?.fenceToken ?? 0) + 1,
      acquiredAt: new Date().toISOString(),
    };
    this.leases.set(resourceId, lease);
    return { ...lease };
  }

  /** Rejects writes from any displaced or stale worker whose fence token is behind the current lease. */
  assertWriteAuthorized(
    resourceId: string,
    workerId: string,
    fenceToken: number,
  ): { allowed: true } | { allowed: false; code: 'STALE_WORKER_FENCE'; reason: string } {
    const current = this.leases.get(resourceId);
    if (!current) {
      return {
        allowed: false,
        code: 'STALE_WORKER_FENCE',
        reason: `No active lease exists for resource "${resourceId}".`,
      };
    }
    if (current.workerId !== workerId || current.fenceToken !== fenceToken) {
      return {
        allowed: false,
        code: 'STALE_WORKER_FENCE',
        reason: `Worker "${workerId}" (fence=${fenceToken}) was displaced by "${current.workerId}" (fence=${current.fenceToken}).`,
      };
    }
    return { allowed: true };
  }

  registerSubagent(parentRunId: string, subagentId: string, state: SubagentRunState = 'running'): void {
    let map = this.subagentsByParent.get(parentRunId);
    if (!map) {
      map = new Map();
      this.subagentsByParent.set(parentRunId, map);
    }
    map.set(subagentId, state);
  }

  setSubagentState(parentRunId: string, subagentId: string, state: SubagentRunState): void {
    this.registerSubagent(parentRunId, subagentId, state);
  }

  /** Isolate a stuck subagent so it cannot block sibling agents or parent completion. */
  isolateStuckSubagent(parentRunId: string, subagentId: string): void {
    this.setSubagentState(parentRunId, subagentId, 'stuck_isolated');
  }

  /** Parent can finish when all subagents are idle, completed, or isolated (not actively running). */
  canParentFinish(parentRunId: string): boolean {
    const map = this.subagentsByParent.get(parentRunId);
    if (!map || map.size === 0) return true;
    for (const st of map.values()) {
      if (st === 'running') return false;
    }
    return true;
  }

  setParentAwaitingHuman(parentRunId: string, awaiting: boolean): void {
    if (awaiting) this.parentsAwaitingHuman.add(parentRunId);
    else this.parentsAwaitingHuman.delete(parentRunId);
  }

  /**
   * Prevents a finished subagent from waking a parent that is currently blocked on human input.
   * The subagent result should be buffered until the human replies.
   */
  shouldWakeParentOnSubagentComplete(parentRunId: string, subagentId: string): boolean {
    this.setSubagentState(parentRunId, subagentId, 'completed');
    return !this.parentsAwaitingHuman.has(parentRunId);
  }
}

// ---------------------------------------------------------------------------
// 4. Agent Runtime Clock (Excluding Human Wait) & Single-Count Cached Tokens
// ---------------------------------------------------------------------------

export class AgentRuntimeClock {
  private readonly startedAtMs: number;
  private finishedAtMs: number | null = null;
  private humanWaitStartedAtMs: number | null = null;
  private accumulatedHumanWaitMs = 0;

  constructor(nowMs = Date.now()) {
    this.startedAtMs = nowMs;
  }

  beginHumanWait(nowMs = Date.now()): void {
    if (this.humanWaitStartedAtMs !== null) return;
    this.humanWaitStartedAtMs = Math.max(this.startedAtMs, nowMs);
  }

  endHumanWait(nowMs = Date.now()): void {
    if (this.humanWaitStartedAtMs === null) return;
    this.accumulatedHumanWaitMs += Math.max(0, nowMs - this.humanWaitStartedAtMs);
    this.humanWaitStartedAtMs = null;
  }

  stop(nowMs = Date.now()): void {
    this.endHumanWait(nowMs);
    this.finishedAtMs = Math.max(this.startedAtMs, nowMs);
  }

  getHumanWaitMs(nowMs = Date.now()): number {
    const end = this.finishedAtMs ?? nowMs;
    const activeWait = this.humanWaitStartedAtMs !== null ? Math.max(0, end - this.humanWaitStartedAtMs) : 0;
    return this.accumulatedHumanWaitMs + activeWait;
  }

  /** Elapsed agent compute time strictly excluding time spent waiting on a human. */
  getAgentActiveRuntimeMs(nowMs = Date.now()): number {
    const end = this.finishedAtMs ?? nowMs;
    const wall = Math.max(0, end - this.startedAtMs);
    return Math.max(0, wall - this.getHumanWaitMs(end));
  }
}

export interface NormalizedTokenUsage {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  totalInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/**
 * Normalizes provider token reports so cached input tokens are counted strictly ONCE
 * regardless of whether a provider reports `inputTokens` inclusive (OpenAI/Gemini)
 * or exclusive (Anthropic) of `cachedInputTokens`.
 */
export function normalizeCachedTokenUsage(params: {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** True for OpenAI/Gemini (prompt_tokens already includes cached_tokens); false for Anthropic. */
  inputTokensIncludesCached: boolean;
}): NormalizedTokenUsage {
  const rawIn = Math.max(0, Math.floor(params.inputTokens));
  const cached = Math.max(0, Math.floor(params.cachedInputTokens));
  const out = Math.max(0, Math.floor(params.outputTokens));

  const uncachedInputTokens = params.inputTokensIncludesCached ? Math.max(0, rawIn - cached) : rawIn;
  const effectiveCached = params.inputTokensIncludesCached ? Math.min(rawIn, cached) : cached;
  const totalInputTokens = uncachedInputTokens + effectiveCached;
  return {
    uncachedInputTokens,
    cachedInputTokens: effectiveCached,
    totalInputTokens,
    outputTokens: out,
    totalTokens: totalInputTokens + out,
  };
}

// ---------------------------------------------------------------------------
// 5. Billing Hold Manager (Guaranteed Crash Release)
// ---------------------------------------------------------------------------

export interface BillingHold {
  holdId: string;
  workerId: string;
  accountId: string;
  amountMinorUnits: number;
  currency: string;
  status: 'active' | 'settled' | 'released';
  settledAmountMinorUnits?: number;
  releaseReason?: string;
  createdAt: string;
  updatedAt: string;
}

export class BillingHoldManager {
  private readonly holds = new Map<string, BillingHold>();

  placeHold(input: {
    holdId?: string;
    workerId: string;
    accountId: string;
    amountMinorUnits: number;
    currency: string;
  }): BillingHold {
    if (!Number.isFinite(input.amountMinorUnits) || input.amountMinorUnits < 0) {
      throw new Error('Billing hold amountMinorUnits must be a non-negative finite number.');
    }
    const now = new Date().toISOString();
    const hold: BillingHold = {
      holdId: input.holdId?.trim() || `hold_${randomUUID().slice(0, 10)}`,
      workerId: input.workerId,
      accountId: input.accountId,
      amountMinorUnits: input.amountMinorUnits,
      currency: input.currency,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    this.holds.set(hold.holdId, hold);
    return { ...hold };
  }

  settleHold(holdId: string, finalAmountMinorUnits: number): BillingHold {
    const hold = this.holds.get(holdId);
    if (!hold) throw new Error(`Unknown billing hold "${holdId}".`);
    if (hold.status !== 'active') throw new Error(`Billing hold "${holdId}" is already ${hold.status}.`);
    if (!Number.isFinite(finalAmountMinorUnits) || finalAmountMinorUnits < 0 || finalAmountMinorUnits > hold.amountMinorUnits) {
      throw new Error(`Invalid settlement amount ${finalAmountMinorUnits} for hold ${hold.amountMinorUnits}.`);
    }
    hold.status = 'settled';
    hold.settledAmountMinorUnits = finalAmountMinorUnits;
    hold.updatedAt = new Date().toISOString();
    return { ...hold };
  }

  releaseHold(holdId: string, reason: string): BillingHold {
    const hold = this.holds.get(holdId);
    if (!hold) throw new Error(`Unknown billing hold "${holdId}".`);
    if (hold.status === 'active') {
      hold.status = 'released';
      hold.releaseReason = reason;
      hold.updatedAt = new Date().toISOString();
    }
    return { ...hold };
  }

  /** Automatically releases every active hold belonging to a crashed worker. */
  releaseAllHoldsForCrashedWorker(workerId: string): BillingHold[] {
    const released: BillingHold[] = [];
    for (const hold of this.holds.values()) {
      if (hold.workerId === workerId && hold.status === 'active') {
        released.push(this.releaseHold(hold.holdId, `worker_crashed:${workerId}`));
      }
    }
    return released;
  }

  getActiveReservedTotal(accountId: string, currency: string): number {
    let total = 0;
    for (const hold of this.holds.values()) {
      if (hold.accountId === accountId && hold.currency === currency && hold.status === 'active') {
        total += hold.amountMinorUnits;
      }
    }
    return total;
  }
}

// ---------------------------------------------------------------------------
// 6. Approval Batcher + Run/Version Binding + Standing vs One-Time + Q&A Memory
// ---------------------------------------------------------------------------

export type ApprovalScope = 'one_time' | 'standing';

export interface PendingApprovalItem {
  requestId: string;
  runId: string;
  version: number;
  account: string;
  action: string;
  resource: string;
  scope: ApprovalScope;
  status: 'pending' | 'approved' | 'rejected' | 'consumed';
  createdAt: string;
  decidedAt?: string;
}

export interface StandingPermissionGrant {
  grantId: string;
  account: string;
  action: string;
  resourcePrefix: string;
  grantedAt: string;
}

export interface ApprovalRecoverySnapshot {
  pending: PendingApprovalItem[];
  standingGrants: StandingPermissionGrant[];
  answeredQuestions: Record<string, { answer: string; answeredAt: string }>;
  partialDrafts: Record<string, { text: string; updatedAt: string }>;
}

export class ApprovalBatcher {
  private readonly items = new Map<string, PendingApprovalItem>();
  private readonly standingGrants = new Map<string, StandingPermissionGrant>();
  private readonly answeredQuestions = new Map<string, { answer: string; answeredAt: string }>();
  private readonly partialDrafts = new Map<string, { text: string; updatedAt: string }>();

  enqueue(input: {
    requestId: string;
    runId: string;
    account: string;
    action: string;
    resource: string;
    scope?: ApprovalScope;
  }): PendingApprovalItem {
    const existing = this.items.get(input.requestId);
    const version = existing ? existing.version + 1 : 1;
    const item: PendingApprovalItem = {
      requestId: input.requestId,
      runId: input.runId,
      version,
      account: input.account,
      action: input.action,
      resource: input.resource,
      scope: input.scope ?? 'one_time',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    this.items.set(item.requestId, item);
    return { ...item };
  }

  /** Return all currently pending items for a run as one batched review card. */
  getBatchedCard(runId: string): { runId: string; count: number; items: PendingApprovalItem[] } {
    const items = [...this.items.values()]
      .filter((i) => i.runId === runId && i.status === 'pending')
      .map((i) => ({ ...i }));
    return { runId, count: items.length, items };
  }

  /** Approve or reject an item, strictly verifying runId and current version. */
  decide(params: {
    requestId: string;
    runId: string;
    version: number;
    decision: 'approved' | 'rejected';
    grantStanding?: boolean;
  }): { ok: true; item: PendingApprovalItem; standingGrant?: StandingPermissionGrant } | { ok: false; code: string; reason: string } {
    const item = this.items.get(params.requestId);
    if (!item) {
      return { ok: false, code: 'APPROVAL_NOT_FOUND', reason: `Approval "${params.requestId}" does not exist.` };
    }
    if (item.runId !== params.runId) {
      return {
        ok: false,
        code: 'APPROVAL_RUN_MISMATCH',
        reason: `Approval "${params.requestId}" belongs to run "${item.runId}", not "${params.runId}".`,
      };
    }
    if (item.version !== params.version) {
      return {
        ok: false,
        code: 'APPROVAL_VERSION_STALE',
        reason: `Approval "${params.requestId}" is at version ${item.version}; decision for version ${params.version} rejected.`,
      };
    }
    item.status = params.decision;
    item.decidedAt = new Date().toISOString();

    let standingGrant: StandingPermissionGrant | undefined;
    if (params.decision === 'approved' && (params.grantStanding || item.scope === 'standing')) {
      const grantId = `grant_${createHash('sha256').update(`${item.account}|${item.action}|${item.resource}`).digest('hex').slice(0, 12)}`;
      standingGrant = {
        grantId,
        account: item.account,
        action: item.action,
        resourcePrefix: item.resource,
        grantedAt: item.decidedAt,
      };
      this.standingGrants.set(grantId, standingGrant);
    }

    return { ok: true, item: { ...item }, ...(standingGrant ? { standingGrant } : {}) };
  }

  /** Consume a one-time approval strictly once; standing grants remain reusable for matching account/action/resource. */
  authorizeExecution(params: {
    requestId?: string;
    runId: string;
    account: string;
    action: string;
    resource: string;
  }): { authorized: true; via: 'one_time' | 'standing' } | { authorized: false; reason: string } {
    for (const grant of this.standingGrants.values()) {
      if (
        grant.account === params.account &&
        grant.action === params.action &&
        params.resource.startsWith(grant.resourcePrefix)
      ) {
        return { authorized: true, via: 'standing' };
      }
    }
    if (!params.requestId) {
      return { authorized: false, reason: 'No standing permission and no one-time requestId supplied.' };
    }
    const item = this.items.get(params.requestId);
    if (!item || item.runId !== params.runId || item.account !== params.account || item.action !== params.action) {
      return { authorized: false, reason: 'One-time approval does not match runId, account, or action.' };
    }
    if (item.status === 'consumed') {
      return { authorized: false, reason: 'One-time approval was already consumed.' };
    }
    if (item.status !== 'approved') {
      return { authorized: false, reason: `One-time approval status is "${item.status}".` };
    }
    item.status = 'consumed';
    return { authorized: true, via: 'one_time' };
  }

  rememberAnsweredQuestion(questionKey: string, answer: string): void {
    this.answeredQuestions.set(questionKey, { answer, answeredAt: new Date().toISOString() });
  }

  getAnsweredQuestion(questionKey: string): string | undefined {
    return this.answeredQuestions.get(questionKey)?.answer;
  }

  savePartialDraft(runId: string, text: string): void {
    this.partialDrafts.set(runId, { text, updatedAt: new Date().toISOString() });
  }

  recoverPartialDraft(runId: string): string | undefined {
    return this.partialDrafts.get(runId)?.text;
  }

  exportSnapshot(): ApprovalRecoverySnapshot {
    return {
      pending: [...this.items.values()].map((i) => ({ ...i })),
      standingGrants: [...this.standingGrants.values()].map((g) => ({ ...g })),
      answeredQuestions: Object.fromEntries(this.answeredQuestions.entries()),
      partialDrafts: Object.fromEntries(this.partialDrafts.entries()),
    };
  }

  restoreSnapshot(snapshot: ApprovalRecoverySnapshot): void {
    this.items.clear();
    this.standingGrants.clear();
    this.answeredQuestions.clear();
    this.partialDrafts.clear();
    for (const item of snapshot.pending) this.items.set(item.requestId, { ...item });
    for (const grant of snapshot.standingGrants) this.standingGrants.set(grant.grantId, { ...grant });
    for (const [k, v] of Object.entries(snapshot.answeredQuestions)) this.answeredQuestions.set(k, { ...v });
    for (const [k, v] of Object.entries(snapshot.partialDrafts)) this.partialDrafts.set(k, { ...v });
  }
}

// ---------------------------------------------------------------------------
// 7. Sign-In Resume, Account Verification & Cancelled Login Guard
// ---------------------------------------------------------------------------

export interface AuthChallengeRecord {
  challengeId: string;
  turnId: number;
  expectedAccount?: string;
  resumeCheckpoint: Record<string, unknown>;
  status: 'pending' | 'completed' | 'cancelled';
  signedInAccount?: string;
}

export class AuthSessionGuard {
  private readonly challenges = new Map<string, AuthChallengeRecord>();

  beginChallenge(input: {
    turnId: number;
    expectedAccount?: string;
    resumeCheckpoint: Record<string, unknown>;
  }): AuthChallengeRecord {
    const record: AuthChallengeRecord = {
      challengeId: `auth_${randomUUID().slice(0, 10)}`,
      turnId: input.turnId,
      expectedAccount: input.expectedAccount?.trim().toLowerCase(),
      resumeCheckpoint: { ...input.resumeCheckpoint },
      status: 'pending',
    };
    this.challenges.set(record.challengeId, record);
    return { ...record };
  }

  cancelChallenge(challengeId: string): boolean {
    const rec = this.challenges.get(challengeId);
    if (!rec || rec.status !== 'pending') return false;
    rec.status = 'cancelled';
    return true;
  }

  completeChallenge(params: {
    challengeId: string;
    activeTurnId: number;
    actualSignedInAccount: string;
  }):
    | { ok: true; resumeCheckpoint: Record<string, unknown>; signedInAccount: string }
    | { ok: false; code: 'AUTH_CHALLENGE_UNKNOWN' | 'AUTH_CANCELLED' | 'AUTH_STALE_TURN' | 'AUTH_ACCOUNT_MISMATCH'; reason: string } {
    const rec = this.challenges.get(params.challengeId);
    if (!rec) {
      return { ok: false, code: 'AUTH_CHALLENGE_UNKNOWN', reason: `Unknown auth challenge "${params.challengeId}".` };
    }
    if (rec.status === 'cancelled') {
      return {
        ok: false,
        code: 'AUTH_CANCELLED',
        reason: 'Cancelled login callback cannot take over the active turn.',
      };
    }
    if (rec.turnId !== params.activeTurnId) {
      return {
        ok: false,
        code: 'AUTH_STALE_TURN',
        reason: `Login callback for turn ${rec.turnId} cannot hijack active turn ${params.activeTurnId}.`,
      };
    }
    const normalizedActual = params.actualSignedInAccount.trim().toLowerCase();
    if (rec.expectedAccount && rec.expectedAccount !== normalizedActual) {
      return {
        ok: false,
        code: 'AUTH_ACCOUNT_MISMATCH',
        reason: `Expected account "${rec.expectedAccount}", but "${normalizedActual}" signed in.`,
      };
    }
    rec.status = 'completed';
    rec.signedInAccount = normalizedActual;
    return { ok: true, resumeCheckpoint: { ...rec.resumeCheckpoint }, signedInAccount: normalizedActual };
  }
}

// ---------------------------------------------------------------------------
// 8. Scheduled Run Unpause Catch-Up & Yesterday Output Isolation
// ---------------------------------------------------------------------------

export function computeUnpauseScheduleAction(params: {
  lastScheduledRunMs: number;
  unpausedAtMs: number;
  intervalMs: number;
  skipMissedRuns?: boolean;
}): {
  missedRuns: number;
  skippedRuns: number;
  nextRunAtMs: number;
} {
  const interval = Math.max(1_000, params.intervalMs);
  const elapsed = Math.max(0, params.unpausedAtMs - params.lastScheduledRunMs);
  const missedRuns = Math.floor(elapsed / interval);
  const skipMissed = params.skipMissedRuns ?? true;
  if (skipMissed) {
    const nextRunAtMs = params.lastScheduledRunMs + (missedRuns + 1) * interval;
    return { missedRuns, skippedRuns: missedRuns, nextRunAtMs };
  }
  return {
    missedRuns,
    skippedRuns: 0,
    nextRunAtMs: missedRuns > 0 ? params.unpausedAtMs : params.lastScheduledRunMs + interval,
  };
}

export interface DatedRunOutput {
  runDateUtc: string; // YYYY-MM-DD
  output: string;
}

/** Filters out stale outputs from prior UTC dates so yesterday's output never leaks into today's answer. */
export function selectCurrentDayOutputs(outputs: readonly DatedRunOutput[], todayUtcDate: string): DatedRunOutput[] {
  return outputs.filter((o) => o.runDateUtc === todayUtcDate);
}

// ---------------------------------------------------------------------------
// 9. Byte-for-Byte Verified Artifact Delivery & Delivery-Only Retry
// ---------------------------------------------------------------------------

export interface CheckedArtifact {
  artifactId: string;
  sha256: string;
  byteLength: number;
  deliveryAttempts: number;
  delivered: boolean;
}

export class ArtifactDeliveryTracker {
  private readonly artifacts = new Map<string, CheckedArtifact>();

  registerCheckedArtifact(artifactId: string, bytes: Buffer | Uint8Array | string): CheckedArtifact {
    const buf = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const entry: CheckedArtifact = {
      artifactId,
      sha256,
      byteLength: buf.byteLength,
      deliveryAttempts: 0,
      delivered: false,
    };
    this.artifacts.set(artifactId, entry);
    return { ...entry };
  }

  /**
   * Verifies the bytes being sent match the exact SHA-256 of the checked file, then attempts
   * delivery. Can be retried repeatedly without rerunning the task that produced the artifact.
   */
  async deliverVerified(
    artifactId: string,
    payloadBytes: Buffer | Uint8Array | string,
    transport: (bytes: Buffer, sha256: string) => Promise<void>,
  ): Promise<
    | { ok: true; sha256: string; deliveryAttempts: number }
    | { ok: false; code: 'ARTIFACT_NOT_CHECKED' | 'ARTIFACT_INTEGRITY_MISMATCH' | 'DELIVERY_FAILED'; reason: string; deliveryAttempts: number }
  > {
    const entry = this.artifacts.get(artifactId);
    if (!entry) {
      return {
        ok: false,
        code: 'ARTIFACT_NOT_CHECKED',
        reason: `Artifact "${artifactId}" was never registered as checked.`,
        deliveryAttempts: 0,
      };
    }
    const buf = typeof payloadBytes === 'string' ? Buffer.from(payloadBytes, 'utf8') : Buffer.from(payloadBytes);
    const actualSha256 = createHash('sha256').update(buf).digest('hex');
    if (actualSha256 !== entry.sha256) {
      return {
        ok: false,
        code: 'ARTIFACT_INTEGRITY_MISMATCH',
        reason: `Artifact "${artifactId}" changed since check (expected sha256=${entry.sha256}, actual=${actualSha256}).`,
        deliveryAttempts: entry.deliveryAttempts,
      };
    }
    entry.deliveryAttempts += 1;
    try {
      await transport(buf, actualSha256);
      entry.delivered = true;
      return { ok: true, sha256: actualSha256, deliveryAttempts: entry.deliveryAttempts };
    } catch (err) {
      return {
        ok: false,
        code: 'DELIVERY_FAILED',
        reason: err instanceof Error ? err.message : String(err),
        deliveryAttempts: entry.deliveryAttempts,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// 10. Sandbox VM Liveness & Sleep/Wake Detection
// ---------------------------------------------------------------------------

export interface VmLivenessReport {
  vmId: string;
  reportedStatus: 'running' | 'stopped' | 'paused';
  healthy: boolean;
  code: 'OK' | 'UNRESPONSIVE_VM' | 'VM_NOT_RUNNING' | 'VM_WOKE_FROM_SLEEP';
  wokeFromSleep: boolean;
  sleepGapMs: number;
  modelNotice?: string;
}

export class SandboxLivenessMonitor {
  private readonly lastBeat = new Map<string, { wallMs: number; monotonicMs: number }>();

  evaluateProbe(input: {
    vmId: string;
    reportedStatus: 'running' | 'stopped' | 'paused';
    probeAnswered: boolean;
    probeLatencyMs: number;
    maxProbeLatencyMs?: number;
    wallClockMs: number;
    monotonicClockMs: number;
    sleepDriftThresholdMs?: number;
  }): VmLivenessReport {
    const maxLatency = input.maxProbeLatencyMs ?? 5_000;
    const sleepThreshold = input.sleepDriftThresholdMs ?? 15_000;
    const prev = this.lastBeat.get(input.vmId);
    let wokeFromSleep = false;
    let sleepGapMs = 0;

    if (prev) {
      const wallDelta = input.wallClockMs - prev.wallMs;
      const monoDelta = input.monotonicClockMs - prev.monotonicMs;
      const drift = wallDelta - monoDelta;
      if (drift >= sleepThreshold) {
        wokeFromSleep = true;
        sleepGapMs = drift;
      }
    }
    this.lastBeat.set(input.vmId, { wallMs: input.wallClockMs, monotonicMs: input.monotonicClockMs });

    if (input.reportedStatus !== 'running') {
      return {
        vmId: input.vmId,
        reportedStatus: input.reportedStatus,
        healthy: false,
        code: 'VM_NOT_RUNNING',
        wokeFromSleep,
        sleepGapMs,
        modelNotice: `Sandbox VM "${input.vmId}" is ${input.reportedStatus}.`,
      };
    }

    if (!input.probeAnswered || input.probeLatencyMs > maxLatency) {
      return {
        vmId: input.vmId,
        reportedStatus: input.reportedStatus,
        healthy: false,
        code: 'UNRESPONSIVE_VM',
        wokeFromSleep,
        sleepGapMs,
        modelNotice: `Sandbox VM "${input.vmId}" reports "running" but failed liveness probe (answered=${input.probeAnswered}, latency=${input.probeLatencyMs}ms).`,
      };
    }

    if (wokeFromSleep) {
      return {
        vmId: input.vmId,
        reportedStatus: input.reportedStatus,
        healthy: true,
        code: 'VM_WOKE_FROM_SLEEP',
        wokeFromSleep: true,
        sleepGapMs,
        modelNotice: `Sandbox VM "${input.vmId}" woke from sleep after ~${Math.round(sleepGapMs / 1000)}s; verify open sockets, dev servers, and background jobs before continuing.`,
      };
    }

    return {
      vmId: input.vmId,
      reportedStatus: input.reportedStatus,
      healthy: true,
      code: 'OK',
      wokeFromSleep: false,
      sleepGapMs: 0,
    };
  }
}

// ---------------------------------------------------------------------------
// 11. Context-Aware Verification Code / OTP Redaction (Preserves PR Numbers & SHAs)
// ---------------------------------------------------------------------------

const OTP_CONTEXT_RE =
  /((?:verification|security|login|sign[- ]?in|one[- ]?time|2fa|mfa|otp|passcode|auth(?:entication)?|confirmation)(?:\s+(?:code|pin|token))?(?:\s+is\b|\s*[:=])?\s*["'`]?)(\d{3}[- ]?\d{3}|\d{4,8})(["'`]?)/gi;

export function redactVerificationCodesSafe(text: string): { text: string; redactedCount: number } {
  let redactedCount = 0;
  const output = text.replace(OTP_CONTEXT_RE, (_match, prefix: string, _code: string, suffix: string) => {
    redactedCount += 1;
    return `${prefix}[REDACTED_OTP]${suffix}`;
  });
  return { text: output, redactedCount };
}
