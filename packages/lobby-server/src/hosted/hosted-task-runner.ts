// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Durable Website-Only Hosted Agent Task Runner (`@agent-os-protocol/lobby-server`, v5.0.0).
 *
 * Powers the website-only "Give my agent a task" loop so a user can schedule or trigger a real
 * autonomous purchase from `/launch/`, close their browser, and return to **My orders** to see
 * the verified payment, actual fee, and private deliverable — with ZERO CLI, API key export, or
 * customer dedicated payer key.
 *
 * Security & Accounting Invariants:
 *  - Persists every task atomically BEFORE acknowledging creation (`createTask`).
 *  - Stable `intentId` per task occurrence so retries never duplicate a purchase.
 *  - Routes every purchase through the single authoritative `AuthoritativeOrderEngine` + owner's
 *    isolated `HostedAllowancePilotLedger` balance (NEVER pooled treasury balance!).
 *  - Mutually exclusive settlement per order: internal merchant (`buyer debit + seller payable`)
 *    OR external CCD merchant (`one verified on-chain payout`, ZERO seller payable).
 *  - Delivery recovery retries fulfillment by paid `orderId` without paying again.
 *  - **Stop task** (`stopTask`) is strictly separate from **Freeze agent** (`freezeBudget`).
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';
import {
  validatePngImageBytes,
  type AuthoritativeOrderEngine,
  type AuthoritativeOrderRecord,
  type ConcordiumChainNetwork,
  type HostedTaskBoundaryDecision,
  type HostedTaskOriginalRequestTerms,
} from '@agent-os-protocol/concordium-commerce';
import type { HostedTreasuryWorker } from './hosted-treasury-worker.js';

export type HostedTaskStatus =
  | 'queued'
  | 'running'
  | 'needs_funds'
  | 'needs_signature'
  | 'waiting_approval'
  | 'paused'
  | 'verifying_payment'
  | 'paid_retrieving'
  | 'delivered'
  | 'refunded'
  | 'stopped'
  | 'failed';

export interface HostedTaskRecord {
  taskId: string;
  intentId: string;
  ownerDid: string;
  agentDid: string;
  budgetId: string;
  serviceSlug: string;
  serviceName: string;
  /** Immutable original owner-supplied external endpoint URL (undefined for slug-only requests). */
  externalEndpointUrl?: string;
  /** Mutable catalog-resolved external endpoint URL populated at quote time (never alters original terms). */
  resolvedExternalEndpointUrl?: string;
  prompt: string;
  agentName?: string;
  style?: string;
  /** Immutable original owner-requested delay in seconds (0 when immediate/omitted). */
  requestedDelaySeconds?: number;
  /** Immutable original owner-supplied scheduledForIso (undefined when omitted). */
  requestedScheduledForIso?: string;
  scheduledForIso?: string;
  /** Execution lease metadata so crashed/abandoned `running` tasks recover cleanly without stomping live runners. */
  executionLeaseOwner?: string;
  executionLeaseExpiresAt?: string;
  executionRevision?: number;
  status: HostedTaskStatus;
  statusDetail: string;
  orderId?: string;
  settlementRoute?: 'internal_payable' | 'external_onchain';
  internalPaymentId?: string;
  payoutTxHash?: string;
  actualChargeAtomic?: string;
  /** Exact buyer-debited fee (always <= signed maxBuyerFeeAtomic). */
  actualFeeAtomic?: string;
  /** Actual Concordium on-chain network fee paid by treasury (may differ from buyer debit if operator covered excess). */
  actualNetworkFeeAtomic?: string;
  /** Any excess network fee absorbed by operator_fee_expense. */
  operatorFeeExcessAtomic?: string;
  deliveryAttempts?: number;
  /** Consecutive post-delivery file repair failures (tracked independently from original delivery attempts). */
  repairFailureCount?: number;
  /** Backoff timestamp after transient delivery failure so background ticks never hammer indefinitely. */
  nextRetryAfterIso?: string;
  /** True after repeated unrecoverable delivery failures; owner/support may open a refund case. */
  refundEligible?: boolean;
  supportCaseId?: string;
  refundedAtomic?: string;
  refundedAt?: string;
  refundReason?: string;
  /** Durable internal ledger journal entryId or on-chain refund txHash proving settled refund. */
  refundSettlementRef?: string;
  /** Upstream async provider job ID persisted for takeover reconciliation. */
  providerJobId?: string;
  /** True when the provider state requires explicit operator/status reconciliation rather than blind re-submission. */
  reconciliationRequired?: boolean;
  assetId?: string;
  deliveryContentType?: string;
  expectedContentType?: string;
  deliverySha256?: string;
  deliveryBytesLength?: number;
  deliveryJson?: Record<string, unknown>;
  /** Kept server-side ONLY; NEVER returned in list/status JSON or URLs! */
  privateRetrievalToken?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export type PublicHostedTaskRecord = Omit<HostedTaskRecord, 'privateRetrievalToken'> & {
  hasPrivateArtifact: boolean;
};

export interface HostedServiceQuoteResolution {
  route: 'internal_payable' | 'external_onchain';
  serviceSlug: string;
  serviceName: string;
  /** Optional server-resolved marketplace listing incarnation ID bound at quote time. */
  serviceListingId?: string;
  /** Optional server-resolved SHA-256 digest of material service offer terms bound at quote time. */
  serviceTermsDigest?: string;
  sellerDid: string;
  sellerOrigin: string;
  network: ConcordiumChainNetwork;
  assetId: string;
  feeAssetId: string;
  purchaseAtomic: string;
  buyerFeeAtomic: string;
  feePayer: 'buyer' | 'operator';
  payeeAddress: string;
  quoteExpiresAt: string;
  externalEndpointUrl?: string;
  expectedContentType?: string;
}

export interface HostedTaskFulfillmentOutput {
  status?: 'fulfilled';
  artifactBytes: Buffer;
  contentType: string;
  sellerDid: string;
  expectedSha256?: string;
  deliveryJson?: Record<string, unknown>;
  /** Optional upstream async provider job ID returned by the fulfillment handler. */
  providerJobId?: string;
}

export interface HostedTaskFulfillmentPending {
  status: 'pending';
  /** Provider-issued job handle (distinct from local `providerIdempotencyKey`). */
  providerJobId?: string;
  /** Optional Retry-After delay in seconds from the merchant's HTTP 202 response. */
  retryAfterSeconds?: number;
  /** True when the merchant cannot safely re-create the job and requires status/support reconciliation. */
  reconciliationRequired?: boolean;
  detail?: string;
}

export type HostedTaskFulfillmentResult = HostedTaskFulfillmentOutput | HostedTaskFulfillmentPending;

export interface HostedTaskRunnerOptions {
  orderEngine: AuthoritativeOrderEngine;
  hostedTreasuryWorker: HostedTreasuryWorker;
  persistPath?: string;
  /** Durable delivery claim lease duration in ms (default 120_000). */
  deliveryLeaseMs?: number;
  /** Heartbeat renewal interval in ms for long-running deliveries (default 30_000). */
  deliveryHeartbeatMs?: number;
  resolveServiceQuote: (input: {
    serviceSlug: string;
    externalEndpointUrl?: string;
    network: ConcordiumChainNetwork;
  }) => Promise<HostedServiceQuoteResolution | null>;
  /**
   * Optional live pre-commit guard invoked immediately before `markSubmitted` / hosted debit
   * on proven-unsubmitted orders (`reserved` / `authorized`). Never called for already-submitted
   * or uncertain orders, preserving in-flight holds and reconciliation.
   */
  checkBeforeHostedCommit?: (input: {
    task: HostedTaskRecord;
    order: AuthoritativeOrderRecord;
    quote: HostedServiceQuoteResolution;
  }) => Promise<{ ok: true } | { ok: false; code: string; error: string }>;
  /**
   * Optional single shared guarded first-debit commit boundary (shared with `/settle-internal`)
   * that checks live service readiness, offer approval, terms match, and serialized moderation
   * inside the local commit lock BEFORE debiting the hosted ledger!
   */
  commitInternalFirstDebit?: (input: {
    task: HostedTaskRecord;
    order: AuthoritativeOrderRecord;
    quote: HostedServiceQuoteResolution;
  }) => Promise<
    | { ok: true; internalPaymentId: string; reconciledExistingDebit?: boolean }
    | { ok: false; status: number; reconciliationRequired?: boolean; code: string; error: string }
  >;
  fulfillInternalService: (input: {
    task: HostedTaskRecord;
    order: AuthoritativeOrderRecord;
    internalPaymentId: string;
    isRecoveryRetry?: boolean;
    claimId?: string;
    claimEpoch?: number;
    providerIdempotencyKey?: string;
    existingProviderJobId?: string;
    recordProviderJob?: (providerJobId: string) => Promise<void>;
    signal?: AbortSignal;
  }) => Promise<HostedTaskFulfillmentResult>;
  fulfillExternalService?: (input: {
    task: HostedTaskRecord;
    order: AuthoritativeOrderRecord;
    payoutTxHash: string;
    isRecoveryRetry?: boolean;
    claimId?: string;
    claimEpoch?: number;
    providerIdempotencyKey?: string;
    existingProviderJobId?: string;
    recordProviderJob?: (providerJobId: string) => Promise<void>;
    signal?: AbortSignal;
  }) => Promise<HostedTaskFulfillmentResult>;
  nowMs?: () => number;
}

interface PersistedHostedTaskState {
  schema: 'agent-os-hosted-tasks/v1';
  tasks: Record<string, HostedTaskRecord>;
}

const REFUND_QUALIFYING_FAILURE_THRESHOLD = 5;

function hasQualifyingRefundFailures(
  task: Pick<HostedTaskRecord, 'deliveryAttempts' | 'repairFailureCount'>,
): boolean {
  return (
    (task.deliveryAttempts ?? 0) >= REFUND_QUALIFYING_FAILURE_THRESHOLD ||
    (task.repairFailureCount ?? 0) >= REFUND_QUALIFYING_FAILURE_THRESHOLD
  );
}

function deriveRefundEligibleDisplayFlag(
  task: Pick<HostedTaskRecord, 'status' | 'deliveryAttempts' | 'repairFailureCount'>,
): boolean {
  if (task.status === 'delivered' || task.status === 'refunded') return false;
  return hasQualifyingRefundFailures(task);
}

function toPublicTask(t: HostedTaskRecord): PublicHostedTaskRecord {
  const { privateRetrievalToken, ...rest } = t;
  // Derive display-only `refundEligible` strictly from qualifying failure counters — never trust a stale boolean.
  const derivedRefundEligible = deriveRefundEligibleDisplayFlag(rest);
  return {
    ...structuredClone(rest),
    refundEligible: derivedRefundEligible,
    hasPrivateArtifact: t.status === 'delivered' && Boolean(privateRetrievalToken || t.deliverySha256),
  };
}

export class HostedTaskRunner {
  private readonly orderEngine: AuthoritativeOrderEngine;
  private readonly hostedTreasuryWorker: HostedTreasuryWorker;
  private readonly persistPath?: string;
  private readonly resolveServiceQuote: HostedTaskRunnerOptions['resolveServiceQuote'];
  private readonly checkBeforeHostedCommit?: HostedTaskRunnerOptions['checkBeforeHostedCommit'];
  private readonly commitInternalFirstDebit?: HostedTaskRunnerOptions['commitInternalFirstDebit'];
  private readonly fulfillInternalService: HostedTaskRunnerOptions['fulfillInternalService'];
  private readonly fulfillExternalService?: HostedTaskRunnerOptions['fulfillExternalService'];
  private readonly nowFn: () => number;
  private readonly deliveryLeaseMs: number;
  private readonly deliveryHeartbeatMs: number;
  private readonly runnerInstanceId = `runner_${process.pid}_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  private tasks = new Map<string, HostedTaskRecord>();
  private artifactMemoryStore = new Map<string, Buffer>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private activeTaskIds = new Set<string>();
  /** Tasks that have crossed the payment commitment boundary; `stopTask()` is mutually exclusive with commitment! */
  private committingTaskIds = new Set<string>();
  /** Tasks with an active in-flight delivery attempt (auto or manual); mutually exclusive with `resolveUnrecoverableTaskRefund()`. */
  private deliveringTaskIds = new Set<string>();
  /** Tasks currently committing a refund; blocks starting a concurrent delivery attempt! */
  private refundingTaskIds = new Set<string>();

  constructor(options: HostedTaskRunnerOptions) {
    this.orderEngine = options.orderEngine;
    this.hostedTreasuryWorker = options.hostedTreasuryWorker;
    this.persistPath = options.persistPath;
    this.resolveServiceQuote = options.resolveServiceQuote;
    this.checkBeforeHostedCommit = options.checkBeforeHostedCommit;
    this.commitInternalFirstDebit = options.commitInternalFirstDebit;
    this.fulfillInternalService = options.fulfillInternalService;
    this.fulfillExternalService = options.fulfillExternalService;
    this.deliveryLeaseMs = Math.max(50, options.deliveryLeaseMs ?? 120_000);
    this.deliveryHeartbeatMs = Math.max(
      20,
      options.deliveryHeartbeatMs ?? Math.min(30_000, Math.floor(this.deliveryLeaseMs / 3)),
    );
    this.nowFn = options.nowMs ?? (() => Date.now());
    this.reload();
  }

  private reload(): void {
    // 1) Load & migrate legacy monolithic `hosted-tasks.json` if present:
    //    - Backfill durable SQLite `(ownerDid, intentId)` identity & per-task files under `<store>/tasks/`.
    //    - Back up any pre-migration file containing non-mirror tasks (e.g. `queued`) to `.pre-migration-backup`.
    //    - Rewrite `hosted-tasks.json` as a rollback-safe mirror containing ONLY terminal/committed tasks
    //      (NEVER `queued`!), so rolling back to `255eb69` neither auto-replays stale queues NOR loses
    //      the `(ownerDid, intentId) -> taskId` mapping on identical owner retries!
    let migratedNonMirrorLegacy = false;
    if (this.persistPath && existsSync(this.persistPath)) {
      try {
        const rawLegacy = readFileSync(this.persistPath, 'utf8');
        const parsed = JSON.parse(rawLegacy) as PersistedHostedTaskState;
        if (parsed?.schema === 'agent-os-hosted-tasks/v1' && parsed.tasks) {
          for (const legacyTask of Object.values(parsed.tasks)) {
            if (!legacyTask?.taskId) continue;
            if (!HostedTaskRunner.isRollbackMirrorEligible(legacyTask)) {
              migratedNonMirrorLegacy = true;
            }
            // Backfill durable SQLite `(ownerDid, intentId)` identity for legacy tasks!
            try {
              this.orderEngine.claimOrGetHostedTaskIntent({
                ownerDid: legacyTask.ownerDid,
                intentId: legacyTask.intentId,
                candidateTaskId: legacyTask.taskId,
                orderId: legacyTask.orderId,
                terms: HostedTaskRunner.extractOriginalTermsFromTask(legacyTask),
              });
            } catch {
              // ignore non-fatal backfill conflict; existing authoritative record wins
            }
            const fp = this.taskFilePath(legacyTask.taskId);
            if (fp && !existsSync(fp)) {
              try {
                this.persistTaskFileOnly(legacyTask);
              } catch {
                // ignore transient write error
              }
            }
            const cur = this.tasks.get(legacyTask.taskId);
            if (HostedTaskRunner.isDiskTaskNewer(legacyTask, cur)) {
              this.tasks.set(legacyTask.taskId, legacyTask);
            }
          }
          if (migratedNonMirrorLegacy) {
            const backupPath = `${this.persistPath}.pre-migration-backup`;
            if (!existsSync(backupPath)) {
              try {
                writeFileSync(backupPath, rawLegacy, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
              } catch {
                // ignore if sibling runner already wrote backup
              }
            }
          }
        }
      } catch {
        // Leave empty map if unreadable
      }
    }
    // 2) Overlay all durable per-task JSON files from `<store>/tasks/*.json` (wins over legacy snapshot)
    this.syncTasksFromDiskStore();
    if (migratedNonMirrorLegacy) {
      this.refreshRollbackMirror();
    }
    // Automatically repair ALL durable SQLite refund decisions on boot — independently of task JSON,
    // delivery retry count, owner session, or policy status!
    this.reconcileAllPendingOrderRefunds();
  }

  private static extractOriginalTermsFromTask(task: HostedTaskRecord): HostedTaskOriginalRequestTerms {
    return {
      budgetId: task.budgetId,
      agentDid: task.agentDid,
      serviceSlug: task.serviceSlug,
      prompt: task.prompt,
      externalEndpointUrl: task.externalEndpointUrl || undefined,
      agentName: task.agentName || undefined,
      style: task.style || undefined,
      requestedDelaySeconds: typeof task.requestedDelaySeconds === 'number' ? task.requestedDelaySeconds : 0,
      requestedScheduledForIso: task.requestedScheduledForIso || undefined,
    };
  }

  private static isRollbackMirrorEligible(task: HostedTaskRecord): boolean {
    if (
      task.status === 'delivered' ||
      task.status === 'refunded' ||
      task.status === 'stopped' ||
      task.status === 'failed'
    ) {
      return true;
    }
    if (
      Boolean(task.orderId) &&
      (task.status === 'verifying_payment' || task.status === 'paid_retrieving' || task.status === 'running')
    ) {
      return true;
    }
    return false;
  }

  private taskStoreDir(): string | null {
    if (!this.persistPath) return null;
    const base = basename(this.persistPath, '.json').replace(/[^a-zA-Z0-9_-]/g, '_');
    return `${dirname(this.persistPath)}/${base}-store`;
  }

  private taskFilePath(taskId: string): string | null {
    const dir = this.taskStoreDir();
    if (!dir) return null;
    return `${dir}/tasks/${this.safeTaskKey(taskId)}.json`;
  }

  /**
   * Optional filesystem boundary audit path. The authoritative stop-vs-commit decision lives in
   * SQLite WAL (`AuthoritativeOrderEngine.tryClaimHostedTaskBoundary`, zero partial-write window).
   * If a pre-existing boundary file is present on disk with empty/corrupt bytes and no committed
   * SQLite decision exists yet, BOTH `stopTask()` and `executeTask()` FAIL CLOSED (`indeterminate`).
   */
  private boundaryDecisionFilePath(taskId: string): string | null {
    const dir = this.taskStoreDir();
    if (!dir) return null;
    return `${dir}/boundaries/${this.safeTaskKey(taskId)}.decision.json`;
  }

  private readDurableBoundaryState(taskId: string): { state: HostedTaskBoundaryDecision | 'none' | 'indeterminate' } {
    // 1) Authoritative SQLite WAL decision first (ACID, zero existence-vs-content race!)
    const dbDecision = this.orderEngine.getHostedTaskBoundary(taskId);
    if (dbDecision === 'stopped' || dbDecision === 'committed') {
      return { state: dbDecision };
    }
    // 2) Check filesystem boundary file if present: valid decision backfills SQLite; empty/corrupt fails closed!
    const bp = this.boundaryDecisionFilePath(taskId);
    if (!bp || !existsSync(bp)) return { state: 'none' };
    try {
      const st = statSync(bp);
      if (!st.isFile() || st.size === 0) {
        return { state: 'indeterminate' };
      }
      const parsed = JSON.parse(readFileSync(bp, 'utf8')) as {
        taskId?: string;
        decision?: string;
        orderId?: string;
      };
      if (
        parsed?.taskId === taskId &&
        (parsed.decision === 'stopped' || parsed.decision === 'committed')
      ) {
        const committed = this.orderEngine.tryClaimHostedTaskBoundary(taskId, parsed.decision, parsed.orderId);
        return { state: committed };
      }
      return { state: 'indeterminate' };
    } catch {
      return { state: 'indeterminate' };
    }
  }

  private tryClaimBoundaryDecision(
    taskId: string,
    decision: HostedTaskBoundaryDecision,
    orderId?: string,
  ): HostedTaskBoundaryDecision {
    const existing = this.readDurableBoundaryState(taskId);
    if (existing.state === 'indeterminate') {
      throw new Error(
        `BOUNDARY_DECISION_INDETERMINATE: Existing boundary decision for task "${taskId}" is incomplete or unreadable; retry after reconciliation.`,
      );
    }
    if (existing.state === 'stopped' || existing.state === 'committed') {
      return existing.state;
    }
    // Single atomic SQLite `BEGIN IMMEDIATE` claim (first writer wins permanently; zero partial-write window!)
    const won = this.orderEngine.tryClaimHostedTaskBoundary(taskId, decision, orderId);
    // Publish complete boundary record atomically via temp file + hard-link (NEVER empty `flag: 'wx'`!)
    const bp = this.boundaryDecisionFilePath(taskId);
    if (bp) {
      try {
        mkdirSync(dirname(bp), { recursive: true, mode: 0o700 });
        const tmp = `${bp}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        writeFileSync(
          tmp,
          JSON.stringify({
            taskId,
            decision: won,
            ...(orderId ? { orderId } : {}),
            recordedAt: new Date(this.nowFn()).toISOString(),
          }),
          { encoding: 'utf8', mode: 0o600 },
        );
        try {
          linkSync(tmp, bp);
        } catch (linkErr: any) {
          if (linkErr?.code !== 'EEXIST') {
            renameSync(tmp, bp);
          }
        } finally {
          if (existsSync(tmp)) {
            try {
              unlinkSync(tmp);
            } catch {
              // ignore cleanup
            }
          }
        }
      } catch {
        // SQLite already committed the authoritative decision
      }
    }
    return won;
  }

  private isTaskDurablyStopped(task: HostedTaskRecord): boolean {
    if ((task.status as HostedTaskStatus) === 'stopped') return true;
    const bState = this.readDurableBoundaryState(task.taskId);
    if (bState.state === 'stopped') {
      task.status = 'stopped';
      task.statusDetail = 'Stopped by owner before payment commitment (agent budget remains unchanged).';
      return true;
    }
    const fp = this.taskFilePath(task.taskId);
    if (fp && existsSync(fp)) {
      try {
        const disk = JSON.parse(readFileSync(fp, 'utf8')) as Partial<HostedTaskRecord>;
        if (disk?.status === 'stopped') {
          task.status = 'stopped';
          task.statusDetail = disk.statusDetail || 'Stopped by owner before payment commitment (agent budget remains unchanged).';
          return true;
        }
      } catch {
        // ignore transient read error
      }
    }
    return false;
  }

  private static taskStatusRank(status?: HostedTaskStatus): number {
    switch (status) {
      case 'delivered':
      case 'refunded':
      case 'stopped':
      case 'failed':
        return 50;
      case 'paid_retrieving':
        return 40;
      case 'verifying_payment':
        return 30;
      case 'waiting_approval':
      case 'paused':
      case 'needs_funds':
      case 'needs_signature':
        return 25;
      case 'running':
        return 20;
      case 'queued':
      default:
        return 10;
    }
  }

  private static isDiskTaskNewer(disk: HostedTaskRecord, cur: HostedTaskRecord | undefined): boolean {
    if (!cur) return true;
    if (disk.updatedAt && cur.updatedAt) {
      if (disk.updatedAt > cur.updatedAt) return true;
      if (disk.updatedAt < cur.updatedAt) return false;
    } else if (disk.updatedAt && !cur.updatedAt) {
      return true;
    }
    // Equal timestamp tie-breaker: prefer higher lifecycle progression or presence of orderId/delivery!
    const dRank = HostedTaskRunner.taskStatusRank(disk.status);
    const cRank = HostedTaskRunner.taskStatusRank(cur.status);
    if (dRank !== cRank) return dRank > cRank;
    if (disk.orderId && !cur.orderId) return true;
    if (disk.deliverySha256 && !cur.deliverySha256) return true;
    return false;
  }

  /** Syncs per-task JSON files written by sibling/overlapping runners into memory without losing local tasks. */
  private syncTasksFromDiskStore(): void {
    const dir = this.taskStoreDir();
    if (!dir) return;
    const tasksDir = `${dir}/tasks`;
    if (!existsSync(tasksDir)) return;
    try {
      for (const f of readdirSync(tasksDir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(`${tasksDir}/${f}`, 'utf8')) as HostedTaskRecord;
          if (!parsed?.taskId) continue;
          if (this.activeTaskIds.has(parsed.taskId) || this.deliveringTaskIds.has(parsed.taskId)) continue;
          const cur = this.tasks.get(parsed.taskId);
          if (HostedTaskRunner.isDiskTaskNewer(parsed, cur)) {
            this.tasks.set(parsed.taskId, parsed);
          }
        } catch {
          // ignore transient/corrupt single file
        }
      }
    } catch {
      // ignore readdir errors
    }
  }

  private loadTaskFromDiskById(taskId: string): HostedTaskRecord | null {
    if (this.activeTaskIds.has(taskId) || this.deliveringTaskIds.has(taskId)) {
      return this.tasks.get(taskId) ?? null;
    }
    const fp = this.taskFilePath(taskId);
    if (!fp || !existsSync(fp)) return null;
    try {
      const parsed = JSON.parse(readFileSync(fp, 'utf8')) as HostedTaskRecord;
      if (parsed?.taskId) {
        const cur = this.tasks.get(parsed.taskId);
        if (HostedTaskRunner.isDiskTaskNewer(parsed, cur)) {
          this.tasks.set(parsed.taskId, parsed);
        }
        return this.tasks.get(parsed.taskId) ?? parsed;
      }
    } catch {
      // ignore read race
    }
    return null;
  }

  /**
   * Verifies that a delivered task actually has its matching digest-verified private artifact on disk/memory.
   * NEVER claims `hasPrivateArtifact: true` when the file is missing or its digest is wrong!
   */
  private hasVerifiedPrivateArtifact(task: HostedTaskRecord): boolean {
    if (task.status !== 'delivered' || !task.orderId) return false;
    const ord = this.orderEngine.getOrderStatus(task.orderId);
    if (!ord || ord.status !== 'delivered' || !ord.delivery?.artifactSha256) return false;
    const expectedSha = ord.delivery.artifactSha256.toLowerCase();
    const bytes = this.readStoredPrivateArtifactBytes(task.taskId, expectedSha);
    if (!bytes) return false;
    return createHash('sha256').update(bytes).digest('hex') === expectedSha;
  }

  private toPublicTaskVerified(task: HostedTaskRecord): PublicHostedTaskRecord {
    const pub = toPublicTask(task);
    pub.hasPrivateArtifact = this.hasVerifiedPrivateArtifact(task);
    // Keep refund availability strictly consistent with the authoritative order state, even for
    // previously saved tasks with stale failure counters: already-delivered or refunded orders
    // must never advertise `refundEligible: true`.
    if (task.orderId) {
      const ord = this.orderEngine.getOrderStatus(task.orderId);
      if (ord?.status === 'delivered' || ord?.status === 'refunded' || ord?.status === 'refund_pending') {
        pub.refundEligible = false;
      }
    }
    return pub;
  }

  /**
   * Scans ALL `refunded` orders directly from durable `AuthoritativeOrderEngine` SQLite state
   * (independent of task JSON, delivery retry count, owner session, or policy status) and ensures
   * every internal hosted refund has its idempotent buyer credit posted before any task can display "Refunded".
   */
  reconcileAllPendingOrderRefunds(): number {
    let repairedCount = 0;
    const refundCandidateOrders = [
      ...this.orderEngine.listOrdersByStatus('refund_pending'),
      ...this.orderEngine.listOrdersByStatus('refunded'),
    ];
    for (const ord of refundCandidateOrders) {
      const settlementKind = ord.refund?.settlementKind ?? ord.settlement?.kind;
      const isInternal = settlementKind === 'hosted_allowance_payable';
      const caseId = ord.refund?.caseId || `case_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const refundAmt = ord.refund?.refundedAtomic || ord.settlement?.actualPurchaseAtomic || ord.quote.purchaseAtomic;
      const reason = ord.refund?.reason || 'Automatic repair of interrupted refund';
      const ownerDid = ord.refund?.ownerDid || ord.ownerDid;
      const sellerDid = ord.refund?.sellerDid || ord.quote.sellerDid;

      if (isInternal && this.hostedTreasuryWorker.isEnabled) {
        try {
          const alreadyRefunded = this.hostedTreasuryWorker.ledger.isInternalOrderRefunded(ord.orderId);
          if (!alreadyRefunded || ord.status === 'refund_pending' || !ord.refund?.refundSettlementRef) {
            const settled = this.hostedTreasuryWorker.ledger.refundInternalHostedOrder({
              orderId: ord.orderId,
              ownerDid,
              sellerDid,
              amountAtomic: refundAmt,
              reason,
              caseId,
            });
            this.orderEngine.completeRefundSync(ord.orderId, {
              caseId: settled.caseId,
              refundSettlementRef: settled.entry.entryId,
              refundedAt: settled.refundedAt,
            });
            repairedCount += 1;
          }
        } catch {
          // Leave credit pending; matching task below will surface "Refund processing" & operator escalation
        }
      }

      for (const task of this.tasks.values()) {
        if (task.orderId === ord.orderId) {
          const prevStatus = task.status;
          this.reconcileDurableOrderRefundIfNeeded(task);
          if (task.status !== prevStatus && repairedCount === 0) {
            repairedCount += 1;
          }
        }
      }
    }

    // Also reconcile any task that still claims `refunded` locally even if its order status needs check
    for (const task of this.tasks.values()) {
      if (task.orderId && (task.status === 'paid_retrieving' || task.status === 'refunded' || task.status === 'paused' || task.status === 'verifying_payment' || task.status === 'running')) {
        this.reconcileDurableOrderRefundIfNeeded(task);
      }
    }
    return repairedCount;
  }

  /**
   * Automatically repairs any refund interrupted during two-phase `beginRefund()` (`refund_pending`)
   * -> `HostedAllowancePilotLedger.refundInternalHostedOrder()` -> `completeRefundSync()` (`refunded`).
   * NEVER marks or displays a task as `refunded` until the buyer's ledger credit AND durable
   * `refundSettlementRef` are verified; while pending or failed, surfaces "Refund processing"!
   */
  private reconcileDurableOrderRefundIfNeeded(task: HostedTaskRecord): boolean {
    if (!task.orderId || this.refundingTaskIds.has(task.taskId)) return false;
    let ord = this.orderEngine.getOrderStatus(task.orderId);
    if (!ord || (ord.status !== 'refund_pending' && ord.status !== 'refunded')) return false;

    const caseId = ord.refund?.caseId || task.supportCaseId || `case_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const refundAmt = ord.refund?.refundedAtomic || task.refundedAtomic || ord.settlement?.actualPurchaseAtomic || ord.quote.purchaseAtomic;
    const reason = ord.refund?.reason || task.refundReason || 'Automatic repair of interrupted refund';
    const settlementKind = ord.refund?.settlementKind ?? ord.settlement?.kind;

    if (task.settlementRoute !== 'external_onchain' && settlementKind === 'hosted_allowance_payable') {
      if (!this.hostedTreasuryWorker.isEnabled) {
        // Cannot verify or post ledger credit while hosted ledger is disabled -> show "Refund processing" (NEVER "Refunded")!
        const changed = task.status !== 'paid_retrieving' || task.supportCaseId !== caseId || !String(task.statusDetail || '').includes('Refund processing');
        task.status = 'paid_retrieving';
        task.supportCaseId = caseId;
        task.statusDetail = `Refund processing (case ${caseId}) — awaiting hosted ledger availability to confirm buyer credit.`;
        if (changed) {
          task.updatedAt = new Date(this.nowFn()).toISOString();
          this.persistTask(task);
        }
        return true;
      }
      if (
        !this.hostedTreasuryWorker.ledger.isInternalOrderRefunded(ord.orderId) ||
        ord.status === 'refund_pending' ||
        !ord.refund?.refundSettlementRef
      ) {
        try {
          const repaired = this.hostedTreasuryWorker.ledger.refundInternalHostedOrder({
            orderId: ord.orderId,
            ownerDid: ord.refund?.ownerDid || task.ownerDid,
            sellerDid: ord.refund?.sellerDid || ord.quote.sellerDid,
            amountAtomic: refundAmt,
            reason,
            caseId,
          });
          ord = this.orderEngine.completeRefundSync(ord.orderId, {
            caseId: repaired.caseId,
            refundSettlementRef: repaired.entry.entryId,
            refundedAt: repaired.refundedAt,
          });
          task.refundedAt = repaired.refundedAt;
          task.refundSettlementRef = repaired.entry.entryId;
        } catch (err: any) {
          // Keep task non-terminal until ledger credit actually succeeds — show "Refund processing" & escalate with case ID!
          task.status = 'paid_retrieving';
          task.supportCaseId = caseId;
          task.statusDetail = `Refund processing (case ${caseId}) — operator escalation required to complete buyer credit: ${err?.message || String(err)}`;
          task.updatedAt = new Date(this.nowFn()).toISOString();
          this.persistTask(task);
          return true;
        }
      }
      if (
        !this.hostedTreasuryWorker.ledger.isInternalOrderRefunded(ord.orderId) ||
        ord.status !== 'refunded' ||
        !ord.refund?.refundSettlementRef
      ) {
        task.status = 'paid_retrieving';
        task.supportCaseId = caseId;
        task.statusDetail = `Refund processing (case ${caseId}) — awaiting confirmed buyer ledger credit.`;
        task.updatedAt = new Date(this.nowFn()).toISOString();
        this.persistTask(task);
        return true;
      }
    } else if (ord.status === 'refund_pending') {
      // External / non-internal refund still pending settlement reference
      const changed = task.status !== 'paid_retrieving' || task.supportCaseId !== caseId || !String(task.statusDetail || '').includes('Refund processing');
      task.status = 'paid_retrieving';
      task.supportCaseId = caseId;
      task.statusDetail = `Refund processing (case ${caseId}) — awaiting confirmed refund settlement reference.`;
      if (changed) {
        task.updatedAt = new Date(this.nowFn()).toISOString();
        this.persistTask(task);
      }
      return true;
    }

    const settlementRef = ord.refund?.refundSettlementRef || task.refundSettlementRef;
    const needsUpdate =
      task.status !== 'refunded' ||
      Boolean(task.privateRetrievalToken) ||
      task.supportCaseId !== caseId ||
      task.refundedAtomic !== refundAmt ||
      task.refundSettlementRef !== settlementRef;
    this.removeRefundedArtifactBytes(task.taskId, ord.orderId);
    task.privateRetrievalToken = undefined;
    task.status = 'refunded';
    task.supportCaseId = caseId;
    task.refundedAtomic = refundAmt;
    task.refundedAt = task.refundedAt || ord.refund?.refundedAt || new Date(this.nowFn()).toISOString();
    task.refundReason = reason;
    task.refundSettlementRef = settlementRef;
    task.reconciliationRequired = false;
    task.refundEligible = false;
    task.nextRetryAfterIso = undefined;
    task.statusDetail = `Refunded ${refundAmt} microCCD to your hosted balance (case ${caseId}${settlementRef ? `, ref ${settlementRef}` : ''}). Original Spend Control authorization usage remains recorded unless renewed.`;
    if (needsUpdate) {
      task.updatedAt = new Date(this.nowFn()).toISOString();
      this.persistTask(task);
    }
    return true;
  }

  /** Persists a single task atomically to its own per-task file (overlapping runners never overwrite each other's tasks!). */
  private persistTaskFileOnly(task: HostedTaskRecord): void {
    this.tasks.set(task.taskId, task);
    const fp = this.taskFilePath(task.taskId);
    if (!fp) return;
    mkdirSync(dirname(fp), { recursive: true, mode: 0o700 });
    const tmp = `${fp}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(task, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, fp);
  }

  /**
   * Atomically refreshes the rollback-safe mirror in `this.persistPath` (`hosted-tasks.json`) under an
   * OS-exclusive lockfile. Includes ONLY terminal (`delivered`, `refunded`, `stopped`, `failed`) and
   * already-linked (`verifying_payment`, `paid_retrieving`, `running` with `orderId`) tasks — NEVER
   * `queued` tasks — so a rollback to `255eb69` neither auto-replays stale queued tasks NOR loses
   * `(ownerDid, intentId) -> taskId` deduplication on identical owner retries!
   */
  private refreshRollbackMirror(): void {
    if (!this.persistPath) return;
    const lockPath = `${this.persistPath}.mirror.lock`;
    mkdirSync(dirname(this.persistPath), { recursive: true, mode: 0o700 });
    let lockFd: number | null = null;
    const deadline = Date.now() + 5_000;
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    while (lockFd === null) {
      try {
        lockFd = openSync(lockPath, 'wx', 0o600);
      } catch (err: any) {
        if (err?.code !== 'EEXIST') return;
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > 15_000) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          // lock vanished
        }
        if (Date.now() >= deadline) return;
        Atomics.wait(sleepBuf, 0, 0, 10);
      }
    }
    try {
      const mirrored: Record<string, HostedTaskRecord> = {};
      const dir = this.taskStoreDir();
      const tasksDir = dir ? `${dir}/tasks` : null;
      if (tasksDir && existsSync(tasksDir)) {
        for (const f of readdirSync(tasksDir)) {
          if (!f.endsWith('.json')) continue;
          try {
            const parsed = JSON.parse(readFileSync(`${tasksDir}/${f}`, 'utf8')) as HostedTaskRecord;
            if (parsed?.taskId && HostedTaskRunner.isRollbackMirrorEligible(parsed)) {
              mirrored[parsed.taskId] = parsed;
            }
          } catch {
            // ignore corrupt single file
          }
        }
      }
      const state: PersistedHostedTaskState = {
        schema: 'agent-os-hosted-tasks/v1',
        tasks: mirrored,
      };
      const tmp = `${this.persistPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.persistPath);
    } finally {
      try {
        closeSync(lockFd);
      } catch {
        // ignore
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }

  private persistTask(task: HostedTaskRecord): void {
    this.persistTaskFileOnly(task);
    if (HostedTaskRunner.isRollbackMirrorEligible(task)) {
      this.refreshRollbackMirror();
    }
  }

  startBackgroundLoop(intervalMs = 4_000): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.tickDueTasks().catch(() => {});
    }, Math.max(1_000, intervalMs));
    this.tickTimer.unref?.();
  }

  stopBackgroundLoop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  /**
   * Persists a new owner-approved hosted task BEFORE acknowledging it.
   * Deduplicates cleanly by `(ownerDid, intentId)` so repeated clicks never double-purchase!
   */
  createTask(input: {
    ownerDid: string;
    agentDid: string;
    budgetId: string;
    serviceSlug: string;
    serviceName?: string;
    externalEndpointUrl?: string;
    prompt: string;
    agentName?: string;
    style?: string;
    intentId?: string;
    delaySeconds?: number;
    scheduledForIso?: string;
  }): PublicHostedTaskRecord {
    const budget = this.orderEngine.getBudgetSummary(input.budgetId, input.ownerDid);
    if (!budget) {
      throw new Error('Spend Control budget not found for this owner.');
    }
    const intentId =
      input.intentId?.trim() || `htask_int_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const normAgentDid = input.agentDid || budget.budget.policy.agentDid;
    const normServiceSlug = input.serviceSlug.trim();
    const normPrompt = input.prompt.trim();
    const normExtUrl = input.externalEndpointUrl?.trim() || undefined;
    const normAgentName = input.agentName?.trim() || undefined;
    const normStyle = input.style?.trim() || undefined;
    const requestedDelaySeconds =
      typeof input.delaySeconds === 'number' && Number.isFinite(input.delaySeconds) && input.delaySeconds > 0
        ? Math.min(3600, Math.floor(input.delaySeconds))
        : 0;
    const requestedScheduledForIso = input.scheduledForIso
      ? new Date(input.scheduledForIso).toISOString()
      : undefined;
    const originalTerms: HostedTaskOriginalRequestTerms = {
      budgetId: input.budgetId,
      agentDid: normAgentDid,
      serviceSlug: normServiceSlug,
      prompt: normPrompt,
      externalEndpointUrl: normExtUrl,
      agentName: normAgentName,
      style: normStyle,
      requestedDelaySeconds,
      requestedScheduledForIso,
    };
    const assertSameIntentTerms = (existing: HostedTaskRecord): void => {
      const existingDelay = typeof existing.requestedDelaySeconds === 'number' ? existing.requestedDelaySeconds : 0;
      const existingReqSched = existing.requestedScheduledForIso || undefined;
      if (
        existing.budgetId !== input.budgetId ||
        existing.agentDid !== normAgentDid ||
        existing.serviceSlug !== normServiceSlug ||
        existing.prompt !== normPrompt ||
        (existing.externalEndpointUrl || undefined) !== normExtUrl ||
        (existing.agentName || undefined) !== normAgentName ||
        (existing.style || undefined) !== normStyle ||
        existingDelay !== requestedDelaySeconds ||
        existingReqSched !== requestedScheduledForIso
      ) {
        throw new Error(
          `INTENT_TERMS_CONFLICT: Intent "${intentId}" was already created for owner "${input.ownerDid}" with different request terms.`,
        );
      }
    };
    this.syncTasksFromDiskStore();
    for (const existing of this.tasks.values()) {
      if (existing.ownerDid === input.ownerDid && existing.intentId === intentId) {
        assertSameIntentTerms(existing);
        return this.toPublicTaskVerified(existing);
      }
    }
    const now = this.nowFn();
    const nowIso = new Date(now).toISOString();
    const scheduledForIso = requestedScheduledForIso
      ? requestedScheduledForIso
      : requestedDelaySeconds > 0
        ? new Date(now + requestedDelaySeconds * 1000).toISOString()
        : undefined;

    const candidateTaskId = `htask_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    // Single atomic SQLite `BEGIN IMMEDIATE` claim binding `(ownerDid, intentId) -> (taskId, budgetId, termsDigest, orderId)`.
    // Survives task/intent JSON file loss, rejects changed budget/terms/schedule (`INTENT_TERMS_CONFLICT`),
    // and backfills cleanly from existing durable orders!
    const claimed = this.orderEngine.claimOrGetHostedTaskIntent({
      ownerDid: input.ownerDid,
      intentId,
      candidateTaskId,
      terms: originalTerms,
    });
    if (!claimed.ok) {
      throw new Error(claimed.reason);
    }
    const taskId = claimed.record.taskId;

    const existingAfterClaim = this.loadTaskFromDiskById(taskId);
    if (existingAfterClaim) {
      assertSameIntentTerms(existingAfterClaim);
      return this.toPublicTaskVerified(existingAfterClaim);
    }

    // If the intent already existed in SQLite (e.g. task JSON files were lost/wiped), reconstruct the
    // task bound to its existing authoritative order & boundary decision so retries NEVER double-charge!
    const existingOrder = claimed.record.orderId
      ? this.orderEngine.getOrderStatus(claimed.record.orderId)
      : this.orderEngine.findHostedOrderByOwnerIntent(input.ownerDid, intentId);
    const boundaryDecision = this.orderEngine.getHostedTaskBoundary(taskId);

    let initialStatus: HostedTaskStatus = 'queued';
    let initialDetail = scheduledForIso
      ? `Scheduled for ${scheduledForIso}. You can close this browser — Agent OS will execute within your Spend Control rules.`
      : 'Queued for autonomous hosted execution under your Spend Control rules.';
    if (existingOrder?.status === 'delivered' && existingOrder.delivery) {
      initialStatus = 'delivered';
      initialDetail = 'Paid and delivered privately. Open or download below.';
    } else if (existingOrder?.status === 'refunded') {
      initialStatus = 'refunded';
      initialDetail = `Refunded ${existingOrder.refund?.refundedAtomic || existingOrder.quote.purchaseAtomic} microCCD (case ${existingOrder.refund?.caseId || 'recorded'}).`;
    } else if (existingOrder && (existingOrder.status === 'paid_delivery_pending' || existingOrder.status === 'settled')) {
      initialStatus = 'paid_retrieving';
      initialDetail = 'Payment confirmed — retrieving and validating your private deliverable…';
    } else if (existingOrder && (existingOrder.status === 'submitted' || existingOrder.status === 'recovery_pending')) {
      initialStatus = 'verifying_payment';
      initialDetail = 'Payment submitted — reconciling verified settlement…';
    } else if (boundaryDecision === 'stopped') {
      initialStatus = 'stopped';
      initialDetail = 'Stopped by owner before payment commitment (agent budget remains unchanged).';
    }

    const rec: HostedTaskRecord = {
      taskId,
      intentId,
      ownerDid: input.ownerDid,
      agentDid: normAgentDid,
      budgetId: input.budgetId,
      serviceSlug: normServiceSlug,
      serviceName: (input.serviceName || input.serviceSlug).trim(),
      externalEndpointUrl: normExtUrl,
      prompt: normPrompt,
      agentName: normAgentName,
      style: normStyle,
      requestedDelaySeconds,
      requestedScheduledForIso,
      scheduledForIso,
      orderId: existingOrder?.orderId ?? claimed.record.orderId,
      deliveryContentType: existingOrder?.delivery?.contentType,
      deliverySha256: existingOrder?.delivery?.artifactSha256,
      deliveryBytesLength: existingOrder?.delivery?.artifactSha256
        ? this.readStoredPrivateArtifactBytes(taskId, existingOrder.delivery.artifactSha256)?.byteLength
        : undefined,
      completedAt: existingOrder?.delivery?.deliveredAt,
      supportCaseId: existingOrder?.refund?.caseId,
      refundedAtomic: existingOrder?.refund?.refundedAtomic,
      refundedAt: existingOrder?.refund?.refundedAt,
      status: initialStatus,
      statusDetail: initialDetail,
      createdAt: claimed.record.createdAt || nowIso,
      updatedAt: nowIso,
    };
    this.tasks.set(taskId, rec);
    this.persistTask(rec);
    return this.toPublicTaskVerified(rec);
  }

  /** Stops an unexecuted or waiting task WITHOUT freezing the agent's budget. Mutually exclusive with payment commitment across ALL runners! */
  stopTask(taskId: string, ownerDid: string): PublicHostedTaskRecord {
    this.loadTaskFromDiskById(taskId);
    const rec = this.tasks.get(taskId);
    if (!rec || rec.ownerDid !== ownerDid) {
      throw new Error(`Hosted task "${taskId}" not found.`);
    }
    if (rec.status === 'delivered') {
      throw new Error('Cannot stop a task that has already been delivered.');
    }
    if (rec.status === 'refunded') {
      throw new Error('Cannot stop a task that has already been refunded.');
    }
    const boundaryPre = this.readDurableBoundaryState(taskId);
    if (boundaryPre.state === 'indeterminate') {
      throw new Error(
        `BOUNDARY_DECISION_INDETERMINATE: Existing boundary decision for task "${taskId}" is incomplete or unreadable; retry after reconciliation.`,
      );
    }
    if (
      this.committingTaskIds.has(taskId) ||
      boundaryPre.state === 'committed' ||
      rec.status === 'verifying_payment' ||
      rec.status === 'paid_retrieving' ||
      Boolean(rec.internalPaymentId) ||
      Boolean(rec.payoutTxHash)
    ) {
      throw new Error('Payment is already committed on-chain or settled; delivery recovery will complete without charging again.');
    }
    if (rec.orderId) {
      const ord = this.orderEngine.getOrderStatus(rec.orderId);
      if (
        ord &&
        (ord.status === 'submitted' ||
          ord.status === 'recovery_pending' ||
          ord.status === 'paid_delivery_pending' ||
          ord.status === 'settled' ||
          ord.status === 'delivered')
      ) {
        throw new Error('Payment is already committed on-chain or settled; delivery recovery will complete without charging again.');
      }
      const existingExt = this.hostedTreasuryWorker.ledger
        .listExternalPayouts(ownerDid)
        .find((p) => p.orderId === rec.orderId);
      if (existingExt || this.hostedTreasuryWorker.ledger.findInternalOrderPayment(rec.orderId)) {
        throw new Error('Payment is already committed on-chain or settled; delivery recovery will complete without charging again.');
      }
    }
    // Atomically win the SQLite `BEGIN IMMEDIATE` decision BEFORE acknowledging `stopped`!
    const boundaryOutcome = this.tryClaimBoundaryDecision(taskId, 'stopped', rec.orderId);
    if (boundaryOutcome === 'committed') {
      throw new Error('Payment is already committed on-chain or settled; delivery recovery will complete without charging again.');
    }
    // Release any pre-submit Spend Control reservation or hosted hold cleanly on confirmed stop!
    if (rec.orderId) {
      const ordAfterStop = this.orderEngine.getOrderStatus(rec.orderId);
      if (
        ordAfterStop &&
        (ordAfterStop.status === 'reserved' ||
          ordAfterStop.status === 'authorized' ||
          ordAfterStop.status === 'approval_pending')
      ) {
        void this.orderEngine
          .markFailedBeforeSubmit(rec.orderId, 'Stopped by owner before payment commitment.')
          .catch(() => {});
      }
      if (this.hostedTreasuryWorker.isEnabled) {
        try {
          this.hostedTreasuryWorker.ledger.releaseHostedOrderHold(rec.orderId);
        } catch {
          // ignore if no active hold
        }
      }
    }
    rec.status = 'stopped';
    rec.statusDetail = 'Stopped by owner before payment commitment (agent budget remains unchanged).';
    rec.updatedAt = new Date(this.nowFn()).toISOString();
    this.persistTask(rec);
    return this.toPublicTaskVerified(rec);
  }

  listTasksForOwner(ownerDid: string): PublicHostedTaskRecord[] {
    this.syncTasksFromDiskStore();
    const owned = Array.from(this.tasks.values()).filter((t) => t.ownerDid === ownerDid);
    for (const t of owned) {
      if (t.orderId && (t.status === 'paid_retrieving' || t.status === 'refunded' || t.status === 'paused' || t.status === 'verifying_payment' || t.status === 'running')) {
        this.reconcileDurableOrderRefundIfNeeded(t);
      }
    }
    return owned.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((t) => this.toPublicTaskVerified(t));
  }

  getTaskForOwner(taskId: string, ownerDid: string): PublicHostedTaskRecord | null {
    this.loadTaskFromDiskById(taskId);
    const t = this.tasks.get(taskId);
    if (!t || t.ownerDid !== ownerDid) return null;
    if (t.orderId && (t.status === 'paid_retrieving' || t.status === 'refunded' || t.status === 'paused' || t.status === 'verifying_payment' || t.status === 'running')) {
      this.reconcileDurableOrderRefundIfNeeded(t);
    }
    return this.toPublicTaskVerified(t);
  }

  private artifactDirPath(): string | null {
    if (!this.persistPath) return null;
    return `${dirname(this.persistPath)}/hosted-artifacts`;
  }

  private safeTaskKey(taskId: string): string {
    return taskId.replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  private artifactFilePath(taskId: string, sha256?: string): string | null {
    const dir = this.artifactDirPath();
    if (!dir) return null;
    const safeTask = this.safeTaskKey(taskId);
    if (sha256 && /^[0-9a-f]{64}$/i.test(sha256)) {
      return `${dir}/${safeTask}.${sha256.toLowerCase()}.bin`;
    }
    return `${dir}/${safeTask}.bin`;
  }

  /**
   * Stages private bytes into an attempt-specific path BEFORE calling `orderEngine.markDelivered()`.
   * Overlapping runners never overwrite each other's staged or winning digest files!
   */
  private stageAttemptArtifact(
    taskId: string,
    attemptToken: string,
    bytes: Buffer,
  ): { attemptPath: string | null; sha256: string } {
    if (!bytes || bytes.byteLength === 0) {
      throw new Error('EMPTY_PRIVATE_ARTIFACT: Refusing to store 0-byte private artifact.');
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const dir = this.artifactDirPath();
    if (dir) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const safeTask = this.safeTaskKey(taskId);
      const safeAttempt = attemptToken.replace(/[^a-zA-Z0-9_-]/g, '_');
      const attemptPath = `${dir}/${safeTask}.attempt-${safeAttempt}.tmp`;
      writeFileSync(attemptPath, bytes, { mode: 0o600 });
      if (!existsSync(attemptPath) || readFileSync(attemptPath).byteLength !== bytes.byteLength) {
        throw new Error('PRIVATE_ARTIFACT_PERSIST_VERIFY_FAILED: Staged private artifact could not be verified on disk.');
      }
      return { attemptPath, sha256 };
    }
    return { attemptPath: null, sha256 };
  }

  /**
   * Atomically publishes an attempt's staged file to its immutable content-addressed digest path
   * (`<taskId>.<sha256>.bin`) and verifies full readback SHA-256 BEFORE `orderEngine.markDelivered()`!
   * Because the filename is content-addressed by SHA-256, overlapping runners with different outputs
   * NEVER overwrite each other, and a publish failure leaves the order un-delivered (`paid_delivery_pending`)
   * so retries and refunds remain cleanly available.
   */
  private publishDigestArtifact(taskId: string, sha256: string, attemptPath: string | null, bytes: Buffer): void {
    const cleanSha = sha256.toLowerCase();
    const finalPath = this.artifactFilePath(taskId, cleanSha);
    if (finalPath && attemptPath) {
      let existingVerified = false;
      if (existsSync(finalPath)) {
        try {
          const existingBuf = readFileSync(finalPath);
          if (
            existingBuf.byteLength === bytes.byteLength &&
            createHash('sha256').update(existingBuf).digest('hex') === cleanSha
          ) {
            existingVerified = true;
          }
        } catch {
          existingVerified = false;
        }
      }
      if (existingVerified) {
        this.cleanupAttemptStaging(attemptPath);
      } else {
        renameSync(attemptPath, finalPath);
      }
      if (!existsSync(finalPath)) {
        throw new Error('PRIVATE_ARTIFACT_PERSIST_VERIFY_FAILED: Published digest artifact missing on disk.');
      }
      const readBack = readFileSync(finalPath);
      if (
        readBack.byteLength !== bytes.byteLength ||
        createHash('sha256').update(readBack).digest('hex') !== cleanSha
      ) {
        throw new Error('PRIVATE_ARTIFACT_PERSIST_VERIFY_FAILED: Published digest artifact readback SHA-256 mismatch.');
      }
    } else {
      this.artifactMemoryStore.set(`${taskId}:${cleanSha}`, Buffer.from(bytes));
      this.artifactMemoryStore.set(taskId, Buffer.from(bytes));
    }
  }

  /** Removes ONLY the current attempt's staging temp file (NEVER deletes immutable content-addressed `<taskId>.<sha256>.bin`!). */
  private cleanupAttemptStaging(attemptPath: string | null): void {
    if (attemptPath && existsSync(attemptPath)) {
      try {
        unlinkSync(attemptPath);
      } catch {
        // ignore cleanup error
      }
    }
  }

  private readStoredPrivateArtifactBytes(taskId: string, sha256?: string): Buffer | undefined {
    const safeReadFile = (p: string | null): Buffer | undefined => {
      if (!p || !existsSync(p)) return undefined;
      try {
        const st = statSync(p);
        if (!st.isFile()) return undefined;
        return readFileSync(p);
      } catch {
        return undefined;
      }
    };
    if (sha256) {
      const digestBytes = safeReadFile(this.artifactFilePath(taskId, sha256));
      if (digestBytes) return digestBytes;
      const memDigest = this.artifactMemoryStore.get(`${taskId}:${sha256.toLowerCase()}`);
      if (memDigest) return memDigest;
    }
    const legacyBytes = safeReadFile(this.artifactFilePath(taskId));
    if (legacyBytes) return legacyBytes;
    return this.artifactMemoryStore.get(taskId);
  }

  private hasStoredPrivateArtifact(taskId: string, sha256?: string): boolean {
    const safeIsFile = (p: string | null): boolean => {
      if (!p || !existsSync(p)) return false;
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    };
    if (sha256) {
      if (safeIsFile(this.artifactFilePath(taskId, sha256))) return true;
      if (this.artifactMemoryStore.has(`${taskId}:${sha256.toLowerCase()}`)) return true;
    }
    if (safeIsFile(this.artifactFilePath(taskId))) return true;
    return this.artifactMemoryStore.has(taskId);
  }

  /** Removes any artifact files for a CONFIRMED refunded order (refuses to delete a delivered order's winning file!). */
  private removeRefundedArtifactBytes(taskId: string, orderId?: string): void {
    if (orderId) {
      const ord = this.orderEngine.getOrderStatus(orderId);
      if (ord && ord.status === 'delivered') return;
    }
    this.artifactMemoryStore.delete(taskId);
    for (const k of Array.from(this.artifactMemoryStore.keys())) {
      if (k.startsWith(`${taskId}:`)) this.artifactMemoryStore.delete(k);
    }
    const dir = this.artifactDirPath();
    if (dir && existsSync(dir)) {
      const prefix = `${this.safeTaskKey(taskId)}.`;
      try {
        for (const f of readdirSync(dir)) {
          if (f === `${this.safeTaskKey(taskId)}.bin` || f.startsWith(prefix)) {
            try {
              unlinkSync(`${dir}/${f}`);
            } catch {
              // ignore cleanup error
            }
          }
        }
      } catch {
        // ignore readdir error
      }
    }
  }

  /**
   * Retrieves private artifact bytes for an authorized owner/paired device (NEVER exposes token in URL
   * or serves refunded orders!). Authorizes cleanly across multiple active runners without rotating tokens!
   */
  getPrivateArtifactForOwner(
    taskId: string,
    ownerDid: string,
  ): { bytes: Buffer; contentType: string; sha256: string; orderId: string } | null {
    this.loadTaskFromDiskById(taskId);
    const t = this.tasks.get(taskId);
    if (!t || t.ownerDid !== ownerDid || !t.orderId) return null;
    if (t.status !== 'delivered') return null;
    const ord = this.orderEngine.getOrderStatus(t.orderId);
    if (!ord || ord.status !== 'delivered' || ord.ownerDid !== ownerDid || !ord.delivery) return null;
    if (this.hostedTreasuryWorker.isEnabled && this.hostedTreasuryWorker.ledger.isInternalOrderRefunded(t.orderId)) {
      return null;
    }
    const tokenValid =
      Boolean(t.privateRetrievalToken) &&
      this.orderEngine.verifyPrivateDeliveryToken(t.orderId, t.privateRetrievalToken!);
    const ownerWindowValid =
      Boolean(ord.delivery.retrievalExpiresAt) && Date.parse(ord.delivery.retrievalExpiresAt) > this.nowFn();
    if (!tokenValid && !ownerWindowValid) return null;
    const expectedSha = ord.delivery.artifactSha256 || t.deliverySha256;
    const bytes = this.readStoredPrivateArtifactBytes(taskId, expectedSha);
    if (!bytes) return null;
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (expectedSha && actualSha !== expectedSha.toLowerCase()) return null;
    return {
      bytes,
      contentType: ord.delivery.contentType || t.deliveryContentType || 'application/octet-stream',
      sha256: actualSha,
      orderId: t.orderId,
    };
  }

  async tickDueTasks(): Promise<number> {
    this.syncTasksFromDiskStore();
    const now = this.nowFn();
    // ALWAYS repair durable SQLite refund decisions FIRST — independently of task JSON, retry count, or session!
    let processed = this.reconcileAllPendingOrderRefunds();
    for (const task of Array.from(this.tasks.values())) {
      if (this.activeTaskIds.has(task.taskId)) continue;
      if (task.status === 'queued') {
        if (task.scheduledForIso && Date.parse(task.scheduledForIso) > now) continue;
        await this.executeTask(task.taskId);
        processed += 1;
      } else if (task.status === 'running') {
        if (task.orderId && this.reconcileDurableOrderRefundIfNeeded(task)) {
          processed += 1;
          continue;
        }
        // Recover interrupted/abandoned `running` tasks (e.g. after crash/restart with held funds,
        // quote-in-flight, or submitted order before debit) once any sibling execution lease expires
        // (or immediately if the task has no lease or its pre-submit quote has already expired!).
        const activeOtherLease =
          Boolean(task.executionLeaseExpiresAt) &&
          Date.parse(task.executionLeaseExpiresAt!) > now &&
          task.executionLeaseOwner !== this.runnerInstanceId;
        const preSubmitExpired = (() => {
          if (!task.orderId) return false;
          const o = this.orderEngine.getOrderStatus(task.orderId);
          return Boolean(
            o &&
              (o.status === 'reserved' || o.status === 'authorized' || o.status === 'approval_pending') &&
              Date.parse(o.quote.quoteExpiresAt) <= now,
          );
        })();
        if (activeOtherLease && !preSubmitExpired) continue;
        await this.executeTask(task.taskId);
        processed += 1;
      } else if (task.status === 'waiting_approval' && task.orderId) {
        const ord = this.orderEngine.getOrderStatus(task.orderId);
        if (ord?.status === 'authorized' || ord?.status === 'reserved') {
          await this.executeTask(task.taskId);
          processed += 1;
        } else if (ord && (ord.status === 'denied' || ord.status === 'expired')) {
          task.status = 'failed';
          task.statusDetail = ord.decisionReason || `Owner ${ord.status} the order.`;
          task.updatedAt = new Date(this.nowFn()).toISOString();
          this.persistTask(task);
        }
      } else if (task.status === 'verifying_payment' && task.orderId) {
        if (this.reconcileDurableOrderRefundIfNeeded(task)) {
          processed += 1;
          continue;
        }
        await this.executeTask(task.taskId);
        processed += 1;
      } else if (task.status === 'paid_retrieving' && task.orderId) {
        // ALWAYS repair any durable SQLite refund interrupted before ledger credit — EVEN if `refundEligible === true`
        // (after 5 delivery failures) or inside a delivery backoff window!
        if (this.reconcileDurableOrderRefundIfNeeded(task)) {
          processed += 1;
          continue;
        }
        // Respect reconciliation pause, exponential backoff & stop automatic delivery retries once qualifying failure threshold is reached!
        if (task.reconciliationRequired || hasQualifyingRefundFailures(task)) continue;
        if (task.nextRetryAfterIso && Date.parse(task.nextRetryAfterIso) > now) continue;
        await this.executeTask(task.taskId);
        processed += 1;
      } else if (task.status === 'refunded' && task.orderId) {
        // Ensure persisted `refunded` tasks also verify/repair ledger credit idempotently
        const wasCredited =
          task.settlementRoute === 'external_onchain' ||
          !this.hostedTreasuryWorker.isEnabled ||
          this.hostedTreasuryWorker.ledger.isInternalOrderRefunded(task.orderId);
        if (!wasCredited && this.reconcileDurableOrderRefundIfNeeded(task)) {
          processed += 1;
        }
      } else if (task.status === 'paused') {
        if (task.orderId && this.reconcileDurableOrderRefundIfNeeded(task)) {
          processed += 1;
          continue;
        }
        // Reconcile paused tasks immediately if payment was ALREADY committed (even while budget remains frozen!),
        // OR resume once the owner unfreezes the budget!
        const hasCommittedOrder = (() => {
          if (!task.orderId) return false;
          const ord = this.orderEngine.getOrderStatus(task.orderId);
          if (
            ord &&
            (ord.status === 'submitted' ||
              ord.status === 'recovery_pending' ||
              ord.status === 'paid_delivery_pending' ||
              ord.status === 'settled' ||
              ord.status === 'delivered')
          ) {
            return true;
          }
          if (this.hostedTreasuryWorker.isEnabled) {
            const hasExt = this.hostedTreasuryWorker.ledger
              .listExternalPayouts(task.ownerDid)
              .some((p) => p.orderId === task.orderId);
            if (hasExt || this.hostedTreasuryWorker.ledger.findInternalOrderPayment(task.orderId)) {
              return true;
            }
          }
          return false;
        })();
        if (hasCommittedOrder) {
          await this.executeTask(task.taskId);
          processed += 1;
        } else {
          const bSummary = this.orderEngine.getBudgetSummary(task.budgetId, task.ownerDid);
          if (bSummary && !bSummary.budget.frozen && !bSummary.budget.revoked && this.hostedTreasuryWorker.isEnabled) {
            if (!task.scheduledForIso || Date.parse(task.scheduledForIso) <= now) {
              await this.executeTask(task.taskId);
              processed += 1;
            }
          }
        }
      }
    }
    return processed;
  }

  /**
   * Shared recovery/sync path for an already-`delivered` order:
   *  - If digest-verified bytes exist on disk, syncs local task cleanly WITHOUT rotating the shared retrieval token.
   *  - If bytes are missing or corrupt, attempts merchant recovery by paid order, verifies exact SHA-256 against
   *    the receipt, and republishes; if no matching bytes can be recovered, opens a tracked support case and
   *    surfaces `"Paid, download unavailable"` with `hasPrivateArtifact: false`.
   */
  private async repairOrSyncDeliveredTask(
    task: HostedTaskRecord,
    existingOrd: AuthoritativeOrderRecord,
  ): Promise<PublicHostedTaskRecord> {
    if (!existingOrd.delivery) {
      return this.toPublicTaskVerified(task);
    }
    const winningSha = existingOrd.delivery.artifactSha256;
    const winningBytes = this.readStoredPrivateArtifactBytes(task.taskId, winningSha);
    if (winningBytes && createHash('sha256').update(winningBytes).digest('hex') === winningSha.toLowerCase()) {
      task.status = 'delivered';
      task.statusDetail = 'Paid and delivered privately. Open or download below.';
      task.deliveryContentType = existingOrd.delivery.contentType;
      task.deliverySha256 = winningSha;
      task.deliveryBytesLength = winningBytes.byteLength;
      task.completedAt = task.completedAt || existingOrd.delivery.deliveredAt;
      task.reconciliationRequired = false;
      task.repairFailureCount = 0;
      task.refundEligible = false;
      task.nextRetryAfterIso = undefined;
      task.updatedAt = new Date(this.nowFn()).toISOString();
      this.persistTask(task);
      return this.toPublicTaskVerified(task);
    }

    // Missing or corrupt artifact for an already-delivered receipt: re-fetch from merchant by paid order!
    try {
      const recovered =
        task.settlementRoute === 'external_onchain'
          ? this.fulfillExternalService
            ? await this.fulfillExternalService({
                task,
                order: existingOrd,
                payoutTxHash: task.payoutTxHash || existingOrd.settlement?.txHash || '',
                isRecoveryRetry: true,
                providerIdempotencyKey: existingOrd.providerIdempotencyKey || `prov_${existingOrd.orderId}`,
                existingProviderJobId: existingOrd.providerJobId || task.providerJobId,
              })
            : null
          : await this.fulfillInternalService({
              task,
              order: existingOrd,
              internalPaymentId: task.internalPaymentId || existingOrd.settlement?.internalPaymentId || `hpay_${existingOrd.orderId}`,
              isRecoveryRetry: true,
              providerIdempotencyKey: existingOrd.providerIdempotencyKey || `prov_${existingOrd.orderId}`,
              existingProviderJobId: existingOrd.providerJobId || task.providerJobId,
            });
      if (recovered && recovered.status === 'pending' && recovered.reconciliationRequired) {
        const missingCaseId = task.supportCaseId || `case_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const nowMs = this.nowFn();
        task.supportCaseId = missingCaseId;
        task.status = 'paid_retrieving';
        task.reconciliationRequired = true;
        task.refundEligible = false;
        task.nextRetryAfterIso = undefined;
        task.statusDetail = recovered.detail
          ? `Paid, download unavailable (case ${missingCaseId}) — ${recovered.detail}`
          : `Paid, download unavailable (case ${missingCaseId}) — manual artifact reconciliation required; automatic repair polling is paused.`;
        task.updatedAt = new Date(nowMs).toISOString();
        this.persistTask(task);
        return this.toPublicTaskVerified(task);
      }
      if (recovered && recovered.status !== 'pending' && createHash('sha256').update(recovered.artifactBytes).digest('hex') === winningSha.toLowerCase()) {
        const stagedRep = this.stageAttemptArtifact(task.taskId, `repair_${randomUUID().slice(0, 8)}`, recovered.artifactBytes);
        this.publishDigestArtifact(task.taskId, winningSha, stagedRep.attemptPath, recovered.artifactBytes);
        task.status = 'delivered';
        task.statusDetail = 'Paid and delivered privately (file recovered and verified). Open or download below.';
        task.deliveryContentType = existingOrd.delivery.contentType;
        task.deliverySha256 = winningSha;
        task.deliveryBytesLength = recovered.artifactBytes.byteLength;
        task.completedAt = task.completedAt || existingOrd.delivery.deliveredAt;
        // Clear retry/reconciliation/eligibility flags on successful recovery while keeping supportCaseId history!
        task.reconciliationRequired = false;
        task.repairFailureCount = 0;
        task.refundEligible = false;
        task.nextRetryAfterIso = undefined;
        task.updatedAt = new Date(this.nowFn()).toISOString();
        this.persistTask(task);
        return this.toPublicTaskVerified(task);
      }
    } catch {
      // Fall through to tracked operator escalation case
    }
    const missingCaseId = task.supportCaseId || `case_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const nowMs = this.nowFn();
    // Track consecutive file-repair failures independently from the original successful delivery attempt!
    const repairFailures = (task.repairFailureCount ?? 0) + 1;
    task.repairFailureCount = repairFailures;
    task.deliveryAttempts = (task.deliveryAttempts ?? 0) + 1;
    const backoffMs = Math.min(300_000, 15_000 * 2 ** Math.max(0, repairFailures - 1));
    task.supportCaseId = missingCaseId;
    task.status = 'paid_retrieving';
    task.reconciliationRequired = false;
    // Already-delivered orders are never automatically refund-eligible (delivered-order guard denies refund).
    task.refundEligible = false;
    if (repairFailures >= 5) {
      task.nextRetryAfterIso = undefined;
      task.statusDetail = `Paid, download unavailable (case ${missingCaseId}) — matching deliverable bytes could not be restored after ${repairFailures} repair attempts. Retry manually or view case ${missingCaseId}.`;
    } else {
      task.nextRetryAfterIso = new Date(nowMs + backoffMs).toISOString();
      task.statusDetail = `Paid, download unavailable (case ${missingCaseId}) — next automatic recovery retry in ${Math.round(backoffMs / 1000)}s.`;
    }
    task.updatedAt = new Date(nowMs).toISOString();
    this.persistTask(task);
    return this.toPublicTaskVerified(task);
  }

  /**
   * Executes or resumes a single hosted task cleanly through the authoritative order engine and
   * isolated owner balance. Safe to call repeatedly after restarts, freezes, or approvals!
   */
  async executeTask(taskId: string): Promise<PublicHostedTaskRecord> {
    this.loadTaskFromDiskById(taskId);
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Hosted task "${taskId}" not found.`);
    if (task.status === 'refunded') {
      this.reconcileDurableOrderRefundIfNeeded(task);
      return this.toPublicTaskVerified(task);
    }
    if (task.status === 'stopped' || this.hasVerifiedPrivateArtifact(task)) {
      return this.toPublicTaskVerified(task);
    }
    if (this.activeTaskIds.has(taskId)) {
      return this.toPublicTaskVerified(task);
    }
    this.activeTaskIds.add(taskId);

    const saveStatus = (status: HostedTaskStatus, detail: string) => {
      task.status = status;
      task.statusDetail = detail;
      task.updatedAt = new Date(this.nowFn()).toISOString();
      this.persistTask(task);
    };

    const releasePreSubmitOrderReservation = async (reason: string): Promise<void> => {
      if (!task.orderId) return;
      const curOrd = this.orderEngine.getOrderStatus(task.orderId);
      if (
        curOrd &&
        (curOrd.status === 'reserved' || curOrd.status === 'authorized' || curOrd.status === 'approval_pending') &&
        !curOrd.submissionAttempt &&
        !curOrd.settlement
      ) {
        await this.orderEngine.markFailedBeforeSubmit(curOrd.orderId, reason).catch(() => {});
        if (this.hostedTreasuryWorker.isEnabled) {
          try {
            this.hostedTreasuryWorker.ledger.releaseHostedOrderHold(curOrd.orderId);
          } catch {
            // ignore if no hosted hold existed
          }
        }
      }
    };

    try {
      // CRITICAL P0-4 & P1 CUSTODY-SWITCH FIX: Reconcile ANY already-paid, settled, delivered, refunded,
      // or already-submitted hosted order FIRST — BEFORE checking current policy fundingSource, freeze,
      // or fetching a fresh quote! Switching custody to dedicated_payer or freezing a budget ONLY blocks
      // NEW hosted spending; an already-settled order MUST still deliver under its original funding record!
      if (task.orderId) {
        if (this.reconcileDurableOrderRefundIfNeeded(task)) {
          return this.toPublicTaskVerified(task);
        }
        const existingOrd = this.orderEngine.getOrderStatus(task.orderId);
        if (existingOrd?.status === 'delivered' && existingOrd.delivery) {
          return await this.repairOrSyncDeliveredTask(task, existingOrd);
        }
        if (existingOrd?.status === 'paid_delivery_pending' || existingOrd?.status === 'settled') {
          return await this.completeDeliveryForSettledOrder(task, existingOrd);
        }
        // A different reservation, an owner policy edit or this tick can expire the order.
        // Reconcile every expiry against the hosted ledger using the same evidence and retry rules.
        const needsSweep =
          existingOrd?.status === 'reserved' ||
          existingOrd?.status === 'authorized' ||
          existingOrd?.status === 'approval_pending';
        if (needsSweep) {
          await this.orderEngine.releaseExpiredUnsubmittedHolds(task.budgetId);
        }
        const current = needsSweep ? this.orderEngine.getOrderStatus(task.orderId) : existingOrd;
        if (current?.status === 'expired') {
          // Expired after submission is a different recovery path. Never infer non-payment from expiry alone.
          if (
            current.fundingSource !== 'hosted_balance' || current.ownerDid !== task.ownerDid ||
            current.budgetId !== task.budgetId || current.buyerAgentDid !== task.agentDid ||
            current.reservationActive || current.submissionAttempt || current.settlement
          ) {
            saveStatus('failed', 'Expired order needs payment reconciliation. No automatic hold release.');
            return this.toPublicTaskVerified(task);
          }
          if (!this.hostedTreasuryWorker.isEnabled) {
            saveStatus('running', 'Expired before submission. Waiting for hosted balance reconciliation.');
            return this.toPublicTaskVerified(task);
          }
          const ledger = this.hostedTreasuryWorker.ledger;
          const held = () => ledger.listActiveOrderHoldIds(current.ownerDid).includes(current.orderId);
          try {
            if (held()) {
              if (
                ledger.findInternalOrderPayment(current.orderId) ||
                ledger.listExternalPayouts(current.ownerDid).some((p) => p.orderId === current.orderId)
              ) {
                saveStatus('failed', 'Payment evidence found for expired order. Operator reconciliation required.');
                return this.toPublicTaskVerified(task);
              }
              ledger.releaseHostedOrderHold(current.orderId);
            }
            if (held()) throw new Error('Hosted hold is still active.');
          } catch {
            // No new payment on retry. A sibling may also have completed the release.
            saveStatus('running', 'Expired before submission. Retrying hosted balance reconciliation.');
            return this.toPublicTaskVerified(task);
          }
          saveStatus('failed', current.decisionReason || 'Order expired before payment submission.');
          return this.toPublicTaskVerified(task);
        }
        if (needsSweep) {
          const afterSweepOrd = current;
          if (
            afterSweepOrd &&
            (afterSweepOrd.status === 'denied' ||
              afterSweepOrd.status === 'failed_before_submit' ||
              afterSweepOrd.status === 'failed_onchain')
          ) {
            if (this.hostedTreasuryWorker.isEnabled) {
              try {
                this.hostedTreasuryWorker.ledger.releaseHostedOrderHold(afterSweepOrd.orderId);
              } catch {
                // ignore if no hosted hold existed
              }
            }
            saveStatus(
              'failed',
              afterSweepOrd.decisionReason ||
                'Pre-submit order expired or was superseded before payment submission. Held balance and Spend Control reservation released.',
            );
            return this.toPublicTaskVerified(task);
          }
        }
        if (existingOrd && (existingOrd.status === 'submitted' || existingOrd.status === 'recovery_pending')) {
          if (this.hostedTreasuryWorker.isEnabled) {
            // 1) Check committed internal hosted payment first (no fresh quote needed!)
            const internalPaid = this.hostedTreasuryWorker.ledger.findInternalOrderPayment(existingOrd.orderId);
            if (internalPaid) {
              task.settlementRoute = 'internal_payable';
              task.internalPaymentId = internalPaid.internalPaymentId;
              task.actualChargeAtomic = internalPaid.amountAtomic;
              task.actualFeeAtomic = '0';
              const settledOrd = await this.orderEngine.markSettled(existingOrd.orderId, {
                kind: 'hosted_allowance_payable',
                internalPaymentId: internalPaid.internalPaymentId,
                verifiedOnChain: false,
                actualPurchaseAtomic: internalPaid.amountAtomic,
                actualBuyerFeeAtomic: '0',
                settledAt: new Date(this.nowFn()).toISOString(),
              });
              this.persistTask(task);
              return await this.completeDeliveryForSettledOrder(task, settledOrd);
            }

            // 2) Check queued/broadcasting/settled/rejected/cancelled external payout record (even after custody switch!)
            const existingExt = this.hostedTreasuryWorker.ledger
              .listExternalPayouts(task.ownerDid)
              .find((p) => p.orderId === existingOrd.orderId);
            if (existingExt) {
              task.settlementRoute = 'external_onchain';
              if (existingExt.status === 'cancelled') {
                await this.orderEngine
                  .releaseUnsentHostedExternalOrder(
                    existingOrd.orderId,
                    existingExt.cancelReason || 'Unsent external payout cancelled and hold released.',
                  )
                  .catch(() => {});
                saveStatus(
                  'failed',
                  'External payout was cancelled before broadcast (e.g. policy changed or expired). Held balance and Spend Control reservation returned.',
                );
                return toPublicTask(task);
              }
              if (existingExt.status === 'rejected') {
                const bFee = existingExt.buyerChargedFeeAtomic ?? '0';
                task.payoutTxHash = existingExt.payoutTxHash;
                task.actualNetworkFeeAtomic = existingExt.actualFeeAtomic ?? '0';
                task.actualFeeAtomic = bFee;
                task.operatorFeeExcessAtomic = existingExt.operatorFeeExcessAtomic ?? '0';
                await this.orderEngine
                  .markFailedOnChain(existingOrd.orderId, {
                    txHash: existingExt.payoutTxHash,
                    actualBuyerFeeAtomic: bFee,
                    reason: 'External merchant payout rejected on-chain.',
                  })
                  .catch(() => {});
                saveStatus(
                  'failed',
                  `External transfer rejected on-chain (buyer fee: ${bFee} microCCD, operator excess: ${task.operatorFeeExcessAtomic} microCCD). Hold released.`,
                );
                return toPublicTask(task);
              }
              if (existingExt.status === 'settled' && existingExt.payoutTxHash) {
                const bFee = existingExt.buyerChargedFeeAtomic ?? (existingExt.feePayer === 'buyer' ? (existingExt.actualFeeAtomic ?? '0') : '0');
                task.payoutTxHash = existingExt.payoutTxHash;
                task.actualChargeAtomic = existingOrd.quote.purchaseAtomic;
                task.actualFeeAtomic = bFee;
                task.actualNetworkFeeAtomic = existingExt.actualFeeAtomic ?? '0';
                task.operatorFeeExcessAtomic = existingExt.operatorFeeExcessAtomic ?? '0';
                await this.orderEngine.recordSubmittedTxHash(existingOrd.orderId, { txHash: existingExt.payoutTxHash }).catch(() => {});
                const settledOrd = await this.orderEngine.markSettled(existingOrd.orderId, {
                  kind: 'direct_onchain',
                  txHash: existingExt.payoutTxHash,
                  verifiedOnChain: true,
                  actualPurchaseAtomic: existingOrd.quote.purchaseAtomic,
                  actualBuyerFeeAtomic: bFee,
                  settledAt: existingExt.settledAt ?? new Date(this.nowFn()).toISOString(),
                });
                this.persistTask(task);
                return await this.completeDeliveryForSettledOrder(task, settledOrd);
              }
              saveStatus(
                'verifying_payment',
                'Queued for isolated on-chain treasury payout worker. Payment finality will update automatically.',
              );
              return toPublicTask(task);
            }
          }
        }
      }

      const budgetSummary = this.orderEngine.getBudgetSummary(task.budgetId, task.ownerDid);
      if (!budgetSummary) {
        saveStatus('needs_signature', 'No signed Spend Control policy found for this agent.');
        return toPublicTask(task);
      }
      const policy = budgetSummary.budget.policy;
      if ((policy.fundingSource ?? 'dedicated_payer') !== 'hosted_balance') {
        saveStatus(
          'needs_signature',
          'Active Spend Control policy is bound to Dedicated Payer (not Hosted Balance). Switch funding source and sign to run hosted tasks.',
        );
        return toPublicTask(task);
      }
      if (!this.hostedTreasuryWorker.isEnabled) {
        saveStatus('paused', 'Hosted Mainnet Balance is not enabled on this server.');
        return toPublicTask(task);
      }

      // Freeze / revoke check applies ONLY to new (uncommitted) spending!
      if (budgetSummary.budget.frozen || budgetSummary.budget.revoked) {
        saveStatus('paused', budgetSummary.budget.frozenReason || 'Agent spending is paused (frozen by owner).');
        return toPublicTask(task);
      }

      if (this.isTaskDurablyStopped(task)) {
        this.persistTask(task);
        return this.toPublicTaskVerified(task);
      }
      if (this.readDurableBoundaryState(task.taskId).state === 'indeterminate') {
        throw new Error(
          `BOUNDARY_DECISION_INDETERMINATE: Existing boundary decision for task "${task.taskId}" is incomplete or unreadable; retry after reconciliation.`,
        );
      }

      task.executionLeaseOwner = this.runnerInstanceId;
      task.executionLeaseExpiresAt = new Date(this.nowFn() + 45_000).toISOString();
      task.executionRevision = (task.executionRevision ?? 0) + 1;
      saveStatus('running', `Fetching fresh quote for ${task.serviceName}…`);
      const network = (policy.network === 'ccd:testnet' ? 'ccd:testnet' : 'ccd:mainnet') as ConcordiumChainNetwork;
      const quote = await this.resolveServiceQuote({
        serviceSlug: task.serviceSlug,
        externalEndpointUrl: task.externalEndpointUrl || task.resolvedExternalEndpointUrl,
        network,
      });
      // Re-check durable cross-runner stopTask() immediately after async quote fetch!
      if (this.isTaskDurablyStopped(task)) {
        this.persistTask(task);
        return this.toPublicTaskVerified(task);
      }
      if (!quote) {
        const detail = `Live service "${task.serviceSlug}" is unavailable or does not accept ${network} CCD.`;
        await releasePreSubmitOrderReservation(detail);
        saveStatus('failed', detail);
        return this.toPublicTaskVerified(task);
      }
      task.serviceName = quote.serviceName;
      task.settlementRoute = quote.route;
      task.assetId = quote.assetId;
      // Store catalog-resolved URL separately so immutable original `task.externalEndpointUrl` never drifts!
      if (quote.externalEndpointUrl) {
        task.resolvedExternalEndpointUrl = quote.externalEndpointUrl;
      }
      if (quote.expectedContentType) {
        task.expectedContentType = quote.expectedContentType;
      }
      this.persistTask(task);

      // Strictly read THIS owner's isolated available hosted balance (never pooled treasury balance!)
      // Pass `alreadyHeldOrderIds` so holds already deducted in `HostedPilotLedger` are never double-deducted in `OrderEngine`.
      const ownerBalances = this.hostedTreasuryWorker.ledger.getOwnerBalances(task.ownerDid);
      const ownerAvail = BigInt(ownerBalances.availableAtomic);
      const alreadyHeldOrderIds = this.hostedTreasuryWorker.ledger.listActiveOrderHoldIds(task.ownerDid);

      let order: AuthoritativeOrderRecord | null = task.orderId
        ? this.orderEngine.getOrderStatus(task.orderId)
        : null;

      if (!order) {
        const requestDigest = createHash('sha256')
          .update(JSON.stringify({ serviceSlug: quote.serviceSlug, prompt: task.prompt, agentName: task.agentName, style: task.style }))
          .digest('hex');

        // Keep `htask:${task.taskId}` as the canonical reservation idempotencyKey!
        // Because `taskId` is already uniquely & atomically claimed per `(ownerDid, intentId)`,
        // this guarantees single-charge deduplication BOTH across two new runners AND across a
        // mixed-version rolling upgrade where an old runner and a new runner pick up the same queued task!
        const resv = await this.orderEngine.requestOrderReservation({
          budgetId: task.budgetId,
          idempotencyKey: `htask:${task.taskId}`,
          intentId: task.intentId,
          fundingSource: 'hosted_balance',
          requestDigest,
          buyerAgentDid: task.agentDid,
          connectorId: 'website-hosted-runner',
          quote: {
            serviceSlug: quote.serviceSlug,
            ...(quote.serviceListingId ? { serviceListingId: quote.serviceListingId } : {}),
            ...(quote.serviceTermsDigest ? { serviceTermsDigest: quote.serviceTermsDigest } : {}),
            sellerDid: quote.sellerDid,
            sellerOrigin: quote.sellerOrigin,
            network: quote.network,
            assetId: quote.assetId,
            feeAssetId: quote.feeAssetId,
            purchaseAtomic: quote.purchaseAtomic,
            buyerFeeAtomic: quote.buyerFeeAtomic,
            payeeAddress: quote.payeeAddress,
            operation: 'x402-pay',
            quoteExpiresAt: quote.quoteExpiresAt,
          },
          payerAvailableAssetAtomic: ownerAvail,
          payerAvailableFeeAtomic: ownerAvail,
          alreadyHeldOrderIds,
        });

        if (!resv.ok || !resv.order) {
          const code = resv.code || '';
          if (code.includes('BALANCE') || code.includes('INSUFFICIENT')) {
            saveStatus('needs_funds', resv.reason || 'Insufficient hosted CCD balance. Deposit funds to continue.');
          } else if (code.includes('FROZEN') || code.includes('PAUSED')) {
            saveStatus('paused', resv.reason || 'Agent spending is paused.');
          } else {
            saveStatus('failed', resv.reason || 'Spend Control refused this purchase.');
          }
          return this.toPublicTaskVerified(task);
        }

        order = resv.order;
        task.orderId = order.orderId;
        this.persistTask(task);
      }

      // If an overlapping runner ALREADY settled, delivered, or refunded this exact deduplicated order,
      // converge cleanly on the authoritative order state without failing or re-charging!
      if (order.status === 'delivered' && order.delivery) {
        return await this.repairOrSyncDeliveredTask(task, order);
      }
      if (order.status === 'paid_delivery_pending' || order.status === 'settled') {
        return await this.completeDeliveryForSettledOrder(task, order);
      }
      if (order.status === 'refunded') {
        this.reconcileDurableOrderRefundIfNeeded(task);
        return this.toPublicTaskVerified(task);
      }

      // Fail closed BEFORE debiting if a pre-submit order's approved/reserved payment terms
      // (price, payee, seller, asset, or network) no longer match the seller's live quote!
      // Non-payment metadata edits (such as title changes) keep identical terms and proceed cleanly.
      if (order.status === 'reserved' || order.status === 'authorized' || order.status === 'approval_pending') {
        const isCcdNetwork = quote.network.toLowerCase().startsWith('ccd:');
        const payeeMatches = isCcdNetwork
          ? order.quote.payeeAddress.trim() === quote.payeeAddress.trim()
          : order.quote.payeeAddress.trim().toLowerCase() === quote.payeeAddress.trim().toLowerCase();
        const requiresListingBinding = Boolean(quote.serviceListingId || quote.serviceTermsDigest);
        const listingIdentityMatches = requiresListingBinding
          ? Boolean(order.quote.serviceListingId) &&
            order.quote.serviceListingId === quote.serviceListingId &&
            Boolean(order.quote.serviceTermsDigest) &&
            order.quote.serviceTermsDigest === quote.serviceTermsDigest
          : (!order.quote.serviceListingId || order.quote.serviceListingId === quote.serviceListingId) &&
            (!order.quote.serviceTermsDigest || order.quote.serviceTermsDigest === quote.serviceTermsDigest);
        const quoteTermsMatch =
          order.quote.serviceSlug === quote.serviceSlug &&
          order.quote.purchaseAtomic === quote.purchaseAtomic &&
          payeeMatches &&
          order.quote.sellerDid === quote.sellerDid &&
          order.quote.assetId.toUpperCase() === quote.assetId.toUpperCase() &&
          order.quote.network.toLowerCase() === quote.network.toLowerCase() &&
          listingIdentityMatches;
        if (!quoteTermsMatch) {
          const mismatchMsg =
            `QUOTE_TERMS_CHANGED: Live payment terms for "${quote.serviceSlug}" changed after order reservation (price, payee, or seller no longer matches approved quote); no hosted funds or Spend Control allowance were consumed.`;
          await releasePreSubmitOrderReservation(mismatchMsg);
          saveStatus('failed', mismatchMsg);
          return this.toPublicTaskVerified(task);
        }
      }

      // Re-check durable cross-runner stopTask() right before crossing the payment commitment boundary!
      if (this.isTaskDurablyStopped(task)) {
        if (order.status === 'reserved' || order.status === 'authorized') {
          await this.orderEngine.markFailedBeforeSubmit(order.orderId, 'Stopped by owner before payment commitment.').catch(() => {});
        }
        this.persistTask(task);
        return this.toPublicTaskVerified(task);
      }

      if (order.status === 'approval_pending') {
        saveStatus(
          'waiting_approval',
          `Waiting for your approval before paying ${quote.purchaseAtomic} micro${quote.assetId} to ${quote.serviceName}.`,
        );
        return this.toPublicTaskVerified(task);
      }

      if (order.status !== 'reserved' && order.status !== 'authorized' && order.status !== 'submitted') {
        saveStatus('failed', order.decisionReason || `Order is in non-executable state "${order.status}".`);
        return this.toPublicTaskVerified(task);
      }

      // Atomically lock out `stopTask()` across ALL runners via SQLite `BEGIN IMMEDIATE` boundary decision!
      // If another runner won `'stopped'` or the boundary record is indeterminate, abort cleanly without charging!
      let commitDecision: HostedTaskBoundaryDecision;
      try {
        commitDecision = this.tryClaimBoundaryDecision(taskId, 'committed', order.orderId);
      } catch (boundaryErr) {
        if (order.status === 'reserved' || order.status === 'authorized') {
          await this.orderEngine
            .markFailedBeforeSubmit(order.orderId, 'Boundary decision indeterminate before payment commitment.')
            .catch(() => {});
        }
        throw boundaryErr;
      }
      if (commitDecision === 'stopped') {
        if (order.status === 'reserved' || order.status === 'authorized') {
          await this.orderEngine.markFailedBeforeSubmit(order.orderId, 'Stopped by owner before payment commitment.').catch(() => {});
        }
        task.status = 'stopped';
        task.statusDetail = 'Stopped by owner before payment commitment (agent budget remains unchanged).';
        task.updatedAt = new Date(this.nowFn()).toISOString();
        this.persistTask(task);
        return this.toPublicTaskVerified(task);
      }
      this.committingTaskIds.add(taskId);

      // Reserve funds in THIS owner's hosted balance atomically (competes safely with other agents & withdrawals!)
      const feeReserve = quote.route === 'external_onchain' && quote.feePayer === 'buyer' ? quote.buyerFeeAtomic : '0';
      try {
        this.hostedTreasuryWorker.ledger.reserveHostedOrderHold({
          orderId: order.orderId,
          ownerDid: task.ownerDid,
          purchaseAtomic: order.quote.purchaseAtomic,
          feeReserveAtomic: feeReserve,
          feePayer: quote.feePayer,
        });
      } catch (err: any) {
        const msg = err?.message || String(err);
        if (!msg.includes('HOSTED_HOLD_ALREADY_EXISTS')) {
          await this.orderEngine.markFailedBeforeSubmit(order.orderId, msg).catch(() => {});
          saveStatus('needs_funds', msg);
          return toPublicTask(task);
        }
      }

      // Mutually exclusive settlement route per order!
      // Revalidate live publisher/service moderation BEFORE the irreversible markSubmitted/debit
      // boundary ONLY for proven-unsubmitted orders (`reserved` / `authorized`). Never release holds
      // for already-submitted or uncertain orders!
      if (this.checkBeforeHostedCommit && (order.status === 'reserved' || order.status === 'authorized')) {
        const preCommit = await this.checkBeforeHostedCommit({ task, order, quote });
        if (!preCommit.ok) {
          await this.orderEngine.markFailedBeforeSubmit(order.orderId, preCommit.error).catch(() => {});
          try {
            this.hostedTreasuryWorker.ledger.releaseHostedOrderHold(order.orderId);
          } catch {
            // ignore if hold was not active or already released
          }
          saveStatus('failed', preCommit.error);
          return this.toPublicTaskVerified(task);
        }
      }
      if (quote.route === 'internal_payable') {
        // 1) Internal Agent OS merchant: look up an already-committed debit FIRST so recovery
        //    reconciles completed debits without creating a first payable for a suspended publisher!
        const existingDebit = this.hostedTreasuryWorker.ledger.getCommittedOrderDebit(order.orderId);
        let internalPaymentId: string;
        if (existingDebit) {
          internalPaymentId = existingDebit.internalPaymentId;
        } else {
          // Only proven-unsubmitted (`reserved`/`authorized`) or uncertain (`submitted`/`recovery_pending`)
          // orders may proceed toward a first debit — terminal/unapproved states MUST return with ZERO mutation!
          const curStatus = String(order.status);
          const eligiblePreSubmit = curStatus === 'reserved' || curStatus === 'authorized';
          const eligibleUncertain = curStatus === 'submitted' || curStatus === 'recovery_pending';
          if (!eligiblePreSubmit && !eligibleUncertain) {
            saveStatus('failed', `Order "${order.orderId}" is in non-debitable status "${curStatus}".`);
            return this.toPublicTaskVerified(task);
          }
          if (eligiblePreSubmit) {
            try {
              order = await this.orderEngine.markSubmitted(order.orderId, { attemptId: `hosted_${order.orderId}` });
            } catch (err: any) {
              this.hostedTreasuryWorker.ledger.releaseHostedOrderHold(order.orderId);
              const afterSubmitErr = this.orderEngine.getOrderStatus(order.orderId);
              if (
                afterSubmitErr &&
                (afterSubmitErr.status === 'expired' ||
                  afterSubmitErr.status === 'denied' ||
                  afterSubmitErr.status === 'failed_before_submit' ||
                  afterSubmitErr.status === 'failed_onchain')
              ) {
                saveStatus('failed', err?.message || afterSubmitErr.decisionReason || 'Order expired or superseded before submission.');
              } else {
                saveStatus('paused', err?.message || 'Blocked at signing boundary (budget frozen or policy changed).');
              }
              return this.toPublicTaskVerified(task);
            }
          }
          // Final guarded first-debit commit boundary AFTER markSubmitted:
          // Always re-verify live eligibility right at the local debit commit boundary so a
          // suspension committing between pre-check/markSubmitted and debit can NEVER create
          // a first payable or invoke fulfillment — preserving the uncertain hold for reconciliation!
          if (this.commitInternalFirstDebit) {
            const guarded = await this.commitInternalFirstDebit({ task, order, quote });
            if (!guarded.ok) {
              saveStatus(
                'paused',
                guarded.error ||
                  'Order was blocked before first debit; uncertain hold preserved for reconciliation without creating a seller payable.',
              );
              return this.toPublicTaskVerified(task);
            }
            internalPaymentId = guarded.internalPaymentId;
          } else {
            const activeOrder = order;
            const existingFallbackDebit = this.hostedTreasuryWorker.ledger.getCommittedOrderDebit(activeOrder.orderId);
            if (existingFallbackDebit) {
              if (
                !this.hostedTreasuryWorker.ledger.verifyCommittedOrderDebitMatch(existingFallbackDebit, {
                  orderId: activeOrder.orderId,
                  ownerDid: activeOrder.ownerDid,
                  sellerDid: activeOrder.quote.sellerDid,
                  amountAtomic: activeOrder.quote.purchaseAtomic,
                })
              ) {
                saveStatus(
                  'paused',
                  'Committed debit journal entry does not match order owner, seller, or amount; uncertain hold preserved for reconciliation.',
                );
                return this.toPublicTaskVerified(task);
              }
              internalPaymentId = existingFallbackDebit.internalPaymentId;
            } else {
              if (this.checkBeforeHostedCommit) {
                const postSubmitCheck = await this.checkBeforeHostedCommit({ task, order: activeOrder, quote });
                if (!postSubmitCheck.ok) {
                  saveStatus(
                    'paused',
                    'Order was blocked after submission marker before first debit; uncertain hold preserved for reconciliation without creating a seller payable.',
                  );
                  return this.toPublicTaskVerified(task);
                }
              }
              const serializedFallback = this.orderEngine.withSerializedFirstDebitAuthorization(activeOrder.orderId, (ownerAuth) => {
                const recheckDebit = this.hostedTreasuryWorker.ledger.getCommittedOrderDebit(activeOrder.orderId);
                if (recheckDebit) {
                  if (
                    !this.hostedTreasuryWorker.ledger.verifyCommittedOrderDebitMatch(recheckDebit, {
                      orderId: activeOrder.orderId,
                      ownerDid: activeOrder.ownerDid,
                      sellerDid: activeOrder.quote.sellerDid,
                      amountAtomic: activeOrder.quote.purchaseAtomic,
                    })
                  ) {
                    return {
                      ok: false as const,
                      error:
                        'Committed debit journal entry does not match order owner, seller, or amount; uncertain hold preserved for reconciliation.',
                    };
                  }
                  return { ok: true as const, internalPaymentId: recheckDebit.internalPaymentId };
                }
                if (!ownerAuth.ok) {
                  return { ok: false as const, error: ownerAuth.error };
                }
                try {
                  const debited = this.hostedTreasuryWorker.ledger.debitForHostedOrder({
                    ownerDid: ownerAuth.order.ownerDid,
                    sellerDid: ownerAuth.order.quote.sellerDid,
                    orderId: ownerAuth.order.orderId,
                    amountAtomic: ownerAuth.order.quote.purchaseAtomic,
                  });
                  return { ok: true as const, internalPaymentId: debited.internalPaymentId };
                } catch (err: any) {
                  const msg = err instanceof Error ? err.message : String(err);
                  if (
                    msg.includes('HOSTED_PILOT_CONFLICTING_SETTLEMENT') ||
                    msg.includes('HOSTED_PILOT_HOLD_RELEASED') ||
                    msg.includes('HOSTED_PILOT_INVALID_STATE')
                  ) {
                    return {
                      ok: false as const,
                      error:
                        'Order has conflicting external payout or released-hold ledger state; paused for operator reconciliation without creating a seller payable.',
                    };
                  }
                  throw err;
                }
              });
              if (!serializedFallback.ok) {
                saveStatus(
                  'paused',
                  serializedFallback.error ||
                    'Order was blocked before first debit; uncertain hold preserved for reconciliation without creating a seller payable.',
                );
                return this.toPublicTaskVerified(task);
              }
              internalPaymentId = serializedFallback.internalPaymentId;
            }
          }
        }
        saveStatus('verifying_payment', 'Settling hosted balance with verified Agent OS merchant…');
        task.internalPaymentId = internalPaymentId;
        task.actualChargeAtomic = order.quote.purchaseAtomic;
        task.actualFeeAtomic = '0';
        order = await this.orderEngine.markSettled(order.orderId, {
          kind: 'hosted_allowance_payable',
          internalPaymentId,
          verifiedOnChain: false,
          actualPurchaseAtomic: order.quote.purchaseAtomic,
          actualBuyerFeeAtomic: '0',
          settledAt: new Date(this.nowFn()).toISOString(),
        });
        this.persistTask(task);
        return await this.completeDeliveryForSettledOrder(task, order);
      }

      // 2) External CCD merchant: ONE verified on-chain transfer via isolated treasury signer (ZERO seller payable!)
      if (order.status === 'reserved' || order.status === 'authorized') {
        try {
          order = await this.orderEngine.markSubmitted(order.orderId, { attemptId: `ext_${order.orderId}` });
        } catch (err: any) {
          this.hostedTreasuryWorker.ledger.releaseHostedOrderHold(order.orderId);
          const afterSubmitErr = this.orderEngine.getOrderStatus(order.orderId);
          if (
            afterSubmitErr &&
            (afterSubmitErr.status === 'expired' ||
              afterSubmitErr.status === 'denied' ||
              afterSubmitErr.status === 'failed_before_submit' ||
              afterSubmitErr.status === 'failed_onchain')
          ) {
            saveStatus('failed', err?.message || afterSubmitErr.decisionReason || 'Order expired or superseded before submission.');
          } else {
            saveStatus('paused', err?.message || 'Blocked at signing boundary.');
          }
          return this.toPublicTaskVerified(task);
        }
      }
      saveStatus('verifying_payment', 'Broadcasting verified on-chain CCD payment to external merchant…');

      let extTxHash = task.payoutTxHash;
      let extNetworkFee: string | undefined = task.actualNetworkFeeAtomic;
      let extBuyerFee: string | undefined = task.actualFeeAtomic;
      let extOperatorExcess: string | undefined = task.operatorFeeExcessAtomic;

      const maxBuyerFeeAtomic =
        policy.limits.maxBuyerFeeAtomic && /^\d+$/.test(policy.limits.maxBuyerFeeAtomic)
          ? policy.limits.maxBuyerFeeAtomic
          : undefined;
      if (this.hostedTreasuryWorker.hasDirectSigner) {
        try {
          const paid = await this.hostedTreasuryWorker.executeExternalMerchantPayout({
            orderId: order.orderId,
            ownerDid: task.ownerDid,
            destinationAddress: order.quote.payeeAddress,
            amountAtomic: order.quote.purchaseAtomic,
            feePayer: quote.feePayer,
            maxBuyerFeeAtomic,
          });
          extTxHash = paid.txHash;
          extNetworkFee = paid.record.actualFeeAtomic ?? paid.actualFeeAtomic;
          extBuyerFee =
            paid.record.buyerChargedFeeAtomic ??
            (quote.feePayer === 'buyer' ? extNetworkFee : '0');
          extOperatorExcess = paid.record.operatorFeeExcessAtomic ?? '0';
        } catch (err: any) {
          const rec = this.hostedTreasuryWorker.ledger
            .listExternalPayouts(task.ownerDid)
            .find((p) => p.orderId === order!.orderId);
          if (rec?.status === 'rejected') {
            const bFee = rec.buyerChargedFeeAtomic ?? '0';
            task.payoutTxHash = rec.payoutTxHash;
            task.actualNetworkFeeAtomic = rec.actualFeeAtomic ?? '0';
            task.actualFeeAtomic = bFee;
            task.operatorFeeExcessAtomic = rec.operatorFeeExcessAtomic ?? '0';
            await this.orderEngine
              .markFailedOnChain(order.orderId, {
                txHash: rec.payoutTxHash,
                actualBuyerFeeAtomic: bFee,
                reason: err?.message || 'External merchant payout rejected on-chain.',
              })
              .catch(() => {});
            saveStatus(
              'failed',
              `External transfer rejected on-chain (buyer fee: ${bFee} microCCD, operator excess: ${task.operatorFeeExcessAtomic} microCCD). Hold released.`,
            );
            return toPublicTask(task);
          }
          throw err;
        }
      } else {
        // Out-of-process isolated `agentos-payout` worker mode: queue record cleanly and check terminal state
        const queued = this.hostedTreasuryWorker.ledger.queueExternalMerchantPayout({
          orderId: order.orderId,
          ownerDid: task.ownerDid,
          destinationAddress: order.quote.payeeAddress,
          amountAtomic: order.quote.purchaseAtomic,
          feePayer: quote.feePayer,
          reservedFeeAtomic: feeReserve,
          maxBuyerFeeAtomic,
        });
        if (queued.status === 'rejected') {
          const bFee = queued.buyerChargedFeeAtomic ?? '0';
          task.payoutTxHash = queued.payoutTxHash;
          task.actualNetworkFeeAtomic = queued.actualFeeAtomic ?? '0';
          task.actualFeeAtomic = bFee;
          task.operatorFeeExcessAtomic = queued.operatorFeeExcessAtomic ?? '0';
          await this.orderEngine
            .markFailedOnChain(order.orderId, {
              txHash: queued.payoutTxHash,
              actualBuyerFeeAtomic: bFee,
              reason: 'External merchant payout rejected on-chain.',
            })
            .catch(() => {});
          saveStatus(
            'failed',
            `External transfer rejected on-chain (buyer fee: ${bFee} microCCD, operator excess: ${task.operatorFeeExcessAtomic} microCCD). Hold released.`,
          );
          return toPublicTask(task);
        }
        if (queued.status !== 'settled' || !queued.payoutTxHash) {
          saveStatus(
            'verifying_payment',
            'Queued for isolated on-chain treasury payout worker. Payment finality will update automatically.',
          );
          return toPublicTask(task);
        }
        extTxHash = queued.payoutTxHash;
        extNetworkFee = queued.actualFeeAtomic;
        extBuyerFee =
          queued.buyerChargedFeeAtomic ??
          (quote.feePayer === 'buyer' ? queued.actualFeeAtomic : '0');
        extOperatorExcess = queued.operatorFeeExcessAtomic ?? '0';
      }

      if (!extTxHash || extNetworkFee === undefined || extBuyerFee === undefined) {
        saveStatus('verifying_payment', 'External CCD transfer submitted — awaiting finalized on-chain confirmation…');
        return toPublicTask(task);
      }

      task.payoutTxHash = extTxHash;
      task.actualChargeAtomic = order.quote.purchaseAtomic;
      task.actualFeeAtomic = quote.feePayer === 'buyer' ? extBuyerFee : '0';
      task.actualNetworkFeeAtomic = extNetworkFee;
      task.operatorFeeExcessAtomic = extOperatorExcess ?? '0';
      await this.orderEngine.recordSubmittedTxHash(order.orderId, { txHash: extTxHash });
      order = await this.orderEngine.markSettled(order.orderId, {
        kind: 'direct_onchain',
        txHash: extTxHash,
        verifiedOnChain: true,
        actualPurchaseAtomic: order.quote.purchaseAtomic,
        actualBuyerFeeAtomic: task.actualFeeAtomic,
        settledAt: new Date(this.nowFn()).toISOString(),
      });
      this.persistTask(task);
      return await this.completeDeliveryForSettledOrder(task, order);
    } catch (err: any) {
      const msg = err?.message || 'Hosted task execution failed.';
      if (msg.includes('BOUNDARY_DECISION_INDETERMINATE')) {
        saveStatus('paused', msg);
        throw err;
      }
      await releasePreSubmitOrderReservation(msg);
      saveStatus('failed', msg);
      return this.toPublicTaskVerified(task);
    } finally {
      if (task.executionLeaseOwner === this.runnerInstanceId) {
        task.executionLeaseOwner = undefined;
        task.executionLeaseExpiresAt = undefined;
      }
      this.committingTaskIds.delete(taskId);
      this.activeTaskIds.delete(taskId);
    }
  }

  /**
   * Delivery stage separated cleanly from payment: can be retried after transient merchant errors
   * using the existing settled `orderId` without EVER charging twice!
   */
  async retryTaskDelivery(taskId: string, ownerDid: string): Promise<PublicHostedTaskRecord> {
    this.loadTaskFromDiskById(taskId);
    const task = this.tasks.get(taskId);
    if (!task || task.ownerDid !== ownerDid) {
      throw new Error(`Hosted task "${taskId}" not found.`);
    }
    if (!task.orderId) {
      throw new Error('Task has no paid order yet.');
    }
    if (task.status === 'refunded' || this.refundingTaskIds.has(taskId)) {
      throw new Error(`Order "${task.orderId}" has already been refunded or is being refunded (case ${task.supportCaseId || 'recorded'}).`);
    }
    if (this.deliveringTaskIds.has(taskId)) {
      throw new Error(`DELIVERY_IN_PROGRESS: Delivery retry is already running for task "${taskId}".`);
    }
    const ord = this.orderEngine.getOrderStatus(task.orderId);
    if (ord?.status === 'refunded' || ord?.status === 'refund_pending') {
      this.reconcileDurableOrderRefundIfNeeded(task);
      throw new Error(`ORDER_ALREADY_REFUNDED: Order "${task.orderId}" is already refunded or refund_pending.`);
    }
    if (!ord || (ord.status !== 'paid_delivery_pending' && ord.status !== 'settled' && ord.status !== 'delivered')) {
      throw new Error(`Order "${task.orderId}" is not settled yet (status=${ord?.status ?? 'missing'}).`);
    }
    if (ord.status === 'delivered') {
      // Validate digest BEFORE taking delivered shortcut; if file is missing/corrupt OR task is still
      // paused/not marked delivered, route through repairOrSyncDeliveredTask so pause flags clear cleanly!
      if (task.status === 'delivered' && !task.reconciliationRequired && this.hasVerifiedPrivateArtifact(task)) {
        return this.toPublicTaskVerified(task);
      }
      return await this.repairOrSyncDeliveredTask(task, ord);
    }
    return this.completeDeliveryForSettledOrder(task, ord, { forceRecoveryRetry: true });
  }

  /**
   * Operator/Owner Case Resolution for unrecoverable undelivered hosted orders:
   *  - Mutually exclusive with any in-flight delivery (`deliveringTaskIds`) AND with `orderEngine.markDelivered()`
   *    via one durable SQLite `BEGIN IMMEDIATE` terminal decision (`orderEngine.markRefunded()`).
   *  - Refuses if a delivery attempt (auto or manual) is currently running (`DELIVERY_IN_PROGRESS`)
   *    or if the order is already `delivered` (`REFUND_DENIED_ALREADY_DELIVERED`).
   *  - Enforces the 5-failure threshold for instant automatic internal ledger credits (`refundEligible === true`
   *    or explicit `operatorOverride`), while allowing immediate support case opening (`support_case_opened`, 0 credited).
   *  - For `internal_payable`: commits durable `orderEngine.markRefunded()` FIRST, then reverses
   *    unpaid `seller_payable` -> `user_available` ONCE in `HostedAllowancePilotLedger` and removes any staged artifact.
   *  - For `external_onchain`: opens a tracked support case (`supportCaseId`) without issuing
   *    unbacked treasury credits.
   */
  async resolveUnrecoverableTaskRefund(
    taskId: string,
    ownerDid: string,
    reason = 'Unrecoverable merchant delivery failure',
    opts?: { operatorOverride?: boolean },
  ): Promise<{
    task: PublicHostedTaskRecord;
    caseId: string;
    refundedAtomic: string;
    resolution: 'refunded_internal' | 'case_opened_external' | 'support_case_opened';
  }> {
    this.loadTaskFromDiskById(taskId);
    const task = this.tasks.get(taskId);
    if (!task || task.ownerDid !== ownerDid) {
      throw new Error(`Hosted task "${taskId}" not found.`);
    }
    if (!task.orderId) {
      throw new Error('Task has no paid order to refund.');
    }
    if (this.deliveringTaskIds.has(taskId)) {
      throw new Error(
        `DELIVERY_IN_PROGRESS: A delivery attempt is currently running for order "${task.orderId}". Wait for it to finish before requesting a refund.`,
      );
    }
    if (this.refundingTaskIds.has(taskId)) {
      throw new Error(`REFUND_IN_PROGRESS: Refund resolution is already running for order "${task.orderId}".`);
    }
    this.refundingTaskIds.add(taskId);
    try {
      const ord = this.orderEngine.getOrderStatus(task.orderId);
      if (!ord) {
        throw new Error(`Order "${task.orderId}" not found.`);
      }
      if (ord.status === 'delivered' || task.status === 'delivered') {
        throw new Error('REFUND_DENIED_ALREADY_DELIVERED: Order has already been verified delivered.');
      }
      const isExternalOrder =
        task.settlementRoute === 'external_onchain' || ord.settlement?.kind !== 'hosted_allowance_payable';
      if (isExternalOrder) {
        const externalHasVerifiedRefundRef =
          ord.status === 'refunded' && Boolean(ord.refund?.refundSettlementRef || ord.refund?.refundTxHash);
        const caseId = ord.refund?.caseId || task.supportCaseId || `case_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        if (externalHasVerifiedRefundRef) {
          const refundedAmt = ord.refund?.refundedAtomic || ord.settlement?.actualPurchaseAtomic || ord.quote.purchaseAtomic;
          this.removeRefundedArtifactBytes(task.taskId, ord.orderId);
          task.privateRetrievalToken = undefined;
          task.status = 'refunded';
          task.supportCaseId = caseId;
          task.refundedAtomic = refundedAmt;
          task.refundSettlementRef = ord.refund?.refundSettlementRef || ord.refund?.refundTxHash;
          task.refundedAt = ord.refund?.refundedAt || task.refundedAt || new Date(this.nowFn()).toISOString();
          task.reconciliationRequired = false;
          task.refundEligible = false;
          task.nextRetryAfterIso = undefined;
          this.persistTask(task);
          return {
            task: toPublicTask(task),
            caseId,
            refundedAtomic: refundedAmt,
            resolution: 'case_opened_external',
          };
        }
        // External order still pending on-chain/merchant refund settlement (including repeat resolution calls!)
        // NEVER label as `refunded_internal` or display terminal `refunded` without a confirmed settlement reference!
        task.status = 'paid_retrieving';
        task.supportCaseId = caseId;
        task.refundReason = reason;
        task.statusDetail = `Support case ${caseId} opened (0 CCD credited yet) for external merchant payout ${task.payoutTxHash || ord.settlement?.txHash || 'recorded'}. Awaiting confirmed external refund settlement reference.`;
        task.updatedAt = new Date(this.nowFn()).toISOString();
        this.persistTask(task);
        return {
          task: toPublicTask(task),
          caseId,
          refundedAtomic: '0',
          resolution: 'case_opened_external',
        };
      }

      if (ord.status === 'refund_pending' || ord.status === 'refunded' || (task.status === 'refunded' && task.supportCaseId)) {
        const existingCaseId = ord.refund?.caseId || task.supportCaseId || `case_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const existingAmt = ord.refund?.refundedAtomic || task.refundedAtomic || ord.settlement?.actualPurchaseAtomic || ord.quote.purchaseAtomic;
        const settled = this.hostedTreasuryWorker.ledger.refundInternalHostedOrder({
          orderId: ord.orderId,
          ownerDid: ord.refund?.ownerDid || task.ownerDid,
          sellerDid: ord.refund?.sellerDid || ord.quote.sellerDid,
          amountAtomic: existingAmt,
          reason,
          caseId: existingCaseId,
        });
        const settlementRef = settled.entry.entryId;
        await this.orderEngine.completeRefund(ord.orderId, {
          caseId: settled.caseId,
          refundSettlementRef: settlementRef,
          refundedAt: settled.refundedAt,
        });
        this.removeRefundedArtifactBytes(task.taskId, ord.orderId);
        task.privateRetrievalToken = undefined;
        task.status = 'refunded';
        task.supportCaseId = existingCaseId;
        task.refundedAtomic = existingAmt;
        task.refundedAt = ord.refund?.refundedAt || settled.refundedAt || task.refundedAt || new Date(this.nowFn()).toISOString();
        task.refundSettlementRef = settlementRef;
        task.reconciliationRequired = false;
        task.refundEligible = false;
        task.nextRetryAfterIso = undefined;
        this.persistTask(task);
        return {
          task: toPublicTask(task),
          caseId: existingCaseId,
          refundedAtomic: existingAmt,
          resolution: 'refunded_internal',
        };
      }
      if (ord.status !== 'paid_delivery_pending' && ord.status !== 'settled') {
        throw new Error(`REFUND_NOT_ELIGIBLE: Order "${task.orderId}" is in status "${ord.status}" (not paid_delivery_pending).`);
      }

      // Enforce qualifying failure counters strictly for automatic/instant internal credits unless operator explicitly overrides.
      // A persisted display boolean (`task.refundEligible`) is NEVER an authorization source; manual reconciliation pauses polling
      // without granting a ledger credit (0 CCD credited; support case opened).
      const hasQualifyingFailures = hasQualifyingRefundFailures(task);
      task.refundEligible = deriveRefundEligibleDisplayFlag(task);
      const eligibleForInstantCredit = Boolean(opts?.operatorOverride) || hasQualifyingFailures;
      if (!eligibleForInstantCredit) {
        const caseId = task.supportCaseId || `case_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        task.supportCaseId = caseId;
        task.refundReason = reason;
        task.statusDetail = task.reconciliationRequired
          ? `Support case ${caseId} opened for order ${ord.orderId} (0 CCD credited while provider reconciliation is unresolved). Paid state and seller payable remain preserved until verified resolution.`
          : `Support case ${caseId} opened (0 CCD credited yet). Automatic delivery retries remain active until 5 failed attempts; instant refund unlocks once retries exhaust.`;
        task.updatedAt = new Date(this.nowFn()).toISOString();
        this.persistTask(task);
        return {
          task: toPublicTask(task),
          caseId,
          refundedAtomic: '0',
          resolution: 'support_case_opened',
        };
      }

      const refundAmt = ord.settlement?.actualPurchaseAtomic || ord.quote.purchaseAtomic;
      const caseId = task.supportCaseId || `case_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      // Verify seller payable has sufficient backing BEFORE flipping authoritative order state to `refunded`
      const internalPaid = this.hostedTreasuryWorker.ledger.findInternalOrderPayment(ord.orderId);
      if (!internalPaid || internalPaid.ownerDid !== task.ownerDid || internalPaid.sellerDid !== ord.quote.sellerDid) {
        throw new Error(`REFUND_NOT_ELIGIBLE: No matching internal hosted payment found for order "${ord.orderId}".`);
      }

      // PHASE 1 (SQLite `BEGIN IMMEDIATE`): atomically transition to `refund_pending`, locking out late `markDelivered()`!
      // Always use the durable `refund` identity returned by `beginRefund()` (even if already `refund_pending`).
      const pendingRefund = await this.orderEngine.beginRefund(ord.orderId, {
        caseId,
        refundedAtomic: refundAmt,
        reason,
        refundIdempotencyKey: `ref_${ord.orderId}`,
      });
      const durableCaseId = pendingRefund.refund?.caseId || caseId;

      const refunded = this.hostedTreasuryWorker.ledger.refundInternalHostedOrder({
        orderId: ord.orderId,
        ownerDid: task.ownerDid,
        sellerDid: ord.quote.sellerDid,
        amountAtomic: pendingRefund.refund?.refundedAtomic || refundAmt,
        reason: pendingRefund.refund?.reason || reason,
        caseId: durableCaseId,
      });

      // PHASE 2 (SQLite `BEGIN IMMEDIATE`): record durable `refundSettlementRef` (`entry.entryId`) and finalize `refunded`!
      await this.orderEngine.completeRefund(ord.orderId, {
        caseId: refunded.caseId,
        refundSettlementRef: refunded.entry.entryId,
        refundedAt: refunded.refundedAt,
      });

      this.removeRefundedArtifactBytes(task.taskId, ord.orderId);
      task.privateRetrievalToken = undefined;
      task.status = 'refunded';
      task.supportCaseId = refunded.caseId;
      task.refundedAtomic = refunded.refundedAtomic;
      task.refundedAt = refunded.refundedAt;
      task.refundSettlementRef = refunded.entry.entryId;
      task.refundReason = reason;
      task.reconciliationRequired = false;
      task.refundEligible = false;
      task.nextRetryAfterIso = undefined;
      task.statusDetail = `Refunded ${refunded.refundedAtomic} microCCD to your hosted balance (case ${refunded.caseId}, ref ${refunded.entry.entryId}). Original Spend Control authorization usage remains recorded unless renewed.`;
      task.updatedAt = refunded.refundedAt;
      this.persistTask(task);
      return {
        task: toPublicTask(task),
        caseId: refunded.caseId,
        refundedAtomic: refunded.refundedAtomic,
        resolution: 'refunded_internal',
      };
    } finally {
      this.refundingTaskIds.delete(taskId);
    }
  }

  private async completeDeliveryForSettledOrder(
    task: HostedTaskRecord,
    order: AuthoritativeOrderRecord,
    opts?: { forceRecoveryRetry?: boolean },
  ): Promise<PublicHostedTaskRecord> {
    if (this.deliveringTaskIds.has(task.taskId)) {
      return toPublicTask(task);
    }
    const preCheckOrd = this.orderEngine.getOrderStatus(order.orderId);
    if (
      this.refundingTaskIds.has(task.taskId) ||
      task.status === 'refunded' ||
      preCheckOrd?.status === 'refunded' ||
      preCheckOrd?.status === 'refund_pending'
    ) {
      this.removeRefundedArtifactBytes(task.taskId, order.orderId);
      task.privateRetrievalToken = undefined;
      this.reconcileDurableOrderRefundIfNeeded(task);
      return toPublicTask(task);
    }

    // Acquire durable per-order delivery lease + monotonic fencing epoch in SQLite so overlapping
    // runners cannot invoke the provider twice or commit stale results after a takeover!
    const claimId = `claim_${process.pid}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const claim = await this.orderEngine.tryClaimDelivery(order.orderId, claimId, this.deliveryLeaseMs);
    if (!claim.claimed) {
      const freshOrd = this.orderEngine.getOrderStatus(order.orderId);
      if (freshOrd?.status === 'refunded' || freshOrd?.status === 'refund_pending') {
        this.reconcileDurableOrderRefundIfNeeded(task);
        return toPublicTask(task);
      }
      if (freshOrd?.status === 'delivered' && freshOrd.delivery) {
        const winBytes = this.readStoredPrivateArtifactBytes(task.taskId, freshOrd.delivery.artifactSha256);
        if (winBytes && createHash('sha256').update(winBytes).digest('hex') === freshOrd.delivery.artifactSha256.toLowerCase()) {
          // Sync local task WITHOUT rotating the shared retrieval token!
          task.status = 'delivered';
          task.statusDetail = 'Paid and delivered privately. Open or download below.';
          task.nextRetryAfterIso = undefined;
          task.reconciliationRequired = false;
          task.refundEligible = false;
          task.deliveryContentType = freshOrd.delivery.contentType;
          task.deliverySha256 = freshOrd.delivery.artifactSha256;
          task.deliveryBytesLength = winBytes.byteLength;
          task.completedAt = task.completedAt || freshOrd.delivery.deliveredAt;
          task.updatedAt = new Date(this.nowFn()).toISOString();
          this.persistTask(task);
          return toPublicTask(task);
        }
      }
      // Another active runner holds the durable delivery lease — wait cleanly without duplicate call!
      return toPublicTask(task);
    }

    const claimEpoch = claim.claimEpoch ?? 1;
    const providerIdempotencyKey = claim.providerIdempotencyKey || `prov_${order.orderId}`;
    const existingProviderJobId = claim.providerJobId || task.providerJobId;
    const recordProviderJob = async (providerJobId: string): Promise<void> => {
      const rec = await this.orderEngine.recordDeliveryProviderJob(order.orderId, claimId, claimEpoch, providerJobId);
      if (rec.recorded && rec.providerJobId) {
        task.providerJobId = rec.providerJobId;
        this.persistTask(task);
      }
    };

    // Heartbeat lease renewal timer for long-running jobs (>120s image/research pipelines).
    // If renewal fails (lease lost/expired/taken over), immediately abort outbound provider work!
    const leaseAbortController = new AbortController();
    const heartbeatTimer = setInterval(() => {
      void this.orderEngine
        .renewDeliveryClaim(order.orderId, claimId, claimEpoch, this.deliveryLeaseMs)
        .then((res) => {
          if (!res.renewed && !leaseAbortController.signal.aborted) {
            leaseAbortController.abort(new Error(`DELIVERY_LEASE_LOST: Heartbeat renewal failed for epoch ${claimEpoch}.`));
          }
        })
        .catch(() => {
          if (!leaseAbortController.signal.aborted) {
            leaseAbortController.abort(new Error(`DELIVERY_LEASE_LOST: Heartbeat renewal errored for epoch ${claimEpoch}.`));
          }
        });
    }, this.deliveryHeartbeatMs);
    heartbeatTimer.unref?.();

    const wasAlreadyPendingRetrieval = task.status === 'paid_retrieving';
    this.deliveringTaskIds.add(task.taskId);
    task.status = 'paid_retrieving';
    task.statusDetail = 'Payment confirmed — retrieving and validating your private deliverable…';
    const isRecoveryRetry = Boolean(
      opts?.forceRecoveryRetry ||
        wasAlreadyPendingRetrieval ||
        (task.deliveryAttempts ?? 0) > 0 ||
        existingProviderJobId ||
        claimEpoch > 1,
    );
    task.updatedAt = new Date(this.nowFn()).toISOString();
    this.persistTask(task);

    let attemptTmpPath: string | null = null;
    try {
      const fulfilled: HostedTaskFulfillmentResult =
        task.settlementRoute === 'external_onchain'
          ? this.fulfillExternalService
            ? await this.fulfillExternalService({
                task,
                order,
                payoutTxHash: task.payoutTxHash || order.settlement?.txHash || '',
                isRecoveryRetry,
                claimId,
                claimEpoch,
                providerIdempotencyKey,
                existingProviderJobId,
                recordProviderJob,
                signal: leaseAbortController.signal,
              })
            : {
                artifactBytes: Buffer.from(
                  JSON.stringify({ ok: true, orderId: order.orderId, txHash: task.payoutTxHash }, null, 2),
                  'utf8',
                ),
                contentType: 'application/json',
                sellerDid: order.quote.sellerDid,
              }
          : await this.fulfillInternalService({
              task,
              order,
              internalPaymentId: task.internalPaymentId || order.settlement?.internalPaymentId || `hpay_${order.orderId}`,
              isRecoveryRetry,
              claimId,
              claimEpoch,
              providerIdempotencyKey,
              existingProviderJobId,
              recordProviderJob,
              signal: leaseAbortController.signal,
            });

      if (fulfilled.providerJobId && fulfilled.providerJobId !== task.providerJobId) {
        await recordProviderJob(fulfilled.providerJobId);
      }

      // First-class pending outcome (e.g. HTTP 202 Accepted / async provider job still running):
      // Keep `paid_retrieving`, do NOT commit a receipt or private artifact, do NOT increment the
      // failure counter (`deliveryAttempts`), and do NOT create refund eligibility from a normal pending poll!
      if (fulfilled.status === 'pending') {
        const freshPending = this.orderEngine.getOrderStatus(order.orderId);
        if (freshPending?.status === 'refunded' || freshPending?.status === 'refund_pending') {
          this.removeRefundedArtifactBytes(task.taskId, order.orderId);
          task.privateRetrievalToken = undefined;
          this.reconcileDurableOrderRefundIfNeeded(task);
          return toPublicTask(task);
        }
        const nowMs = this.nowFn();
        const retrySec =
          typeof fulfilled.retryAfterSeconds === 'number' && Number.isFinite(fulfilled.retryAfterSeconds)
            ? Math.max(0, Math.min(86_400, Math.floor(fulfilled.retryAfterSeconds)))
            : 5;
        task.status = 'paid_retrieving';
        if (fulfilled.reconciliationRequired) {
          task.reconciliationRequired = true;
          task.nextRetryAfterIso = undefined;
          // NEVER set `refundEligible = true` to pause polling — reconciliation pauses scheduling
          // explicitly while preserving buyer balance & seller payable until verified resolution!
          task.refundEligible = false;
          task.statusDetail =
            fulfilled.detail ||
            `Paid (order ${order.orderId}), provider job "${fulfilled.providerJobId || task.providerJobId || providerIdempotencyKey}" requires reconciliation — another retry click will not re-create the job; check verified job status or open a support case with order ${order.orderId}.`;
        } else {
          task.reconciliationRequired = false;
          task.nextRetryAfterIso = new Date(nowMs + retrySec * 1000).toISOString();
          task.refundEligible = false;
          task.statusDetail =
            fulfilled.detail ||
            `Paid (order ${order.orderId}), merchant job "${fulfilled.providerJobId || task.providerJobId || providerIdempotencyKey}" is still processing — next check in ${retrySec}s.`;
        }
        task.updatedAt = new Date(nowMs).toISOString();
        this.persistTask(task);
        return this.toPublicTaskVerified(task);
      }

      // CRITICAL PRE-PUBLISH CHECK: Re-read authoritative order state & ledger refund status BEFORE writing
      // any private file or committing `markDelivered()`!
      const freshBeforePublish = this.orderEngine.getOrderStatus(order.orderId);
      if (
        (task.status as HostedTaskStatus) === 'refunded' ||
        freshBeforePublish?.status === 'refunded' ||
        freshBeforePublish?.status === 'refund_pending' ||
        (this.hostedTreasuryWorker.isEnabled && this.hostedTreasuryWorker.ledger.isInternalOrderRefunded(order.orderId))
      ) {
        this.removeRefundedArtifactBytes(task.taskId, order.orderId);
        task.privateRetrievalToken = undefined;
        this.reconcileDurableOrderRefundIfNeeded(task);
        return toPublicTask(task);
      }

      if (task.expectedContentType) {
        const expNorm = task.expectedContentType.toLowerCase();
        const gotNorm = (fulfilled.contentType || '').toLowerCase();
        if (!gotNorm.includes(expNorm)) {
          throw new Error(
            `Promised deliverable format mismatch: expected "${task.expectedContentType}", received "${fulfilled.contentType || 'unknown'}".`,
          );
        }
      }
      if (
        fulfilled.contentType.toLowerCase().includes('image/png') ||
        (task.expectedContentType || '').toLowerCase().includes('image/png')
      ) {
        const pngCheck = validatePngImageBytes(fulfilled.artifactBytes);
        if (!pngCheck.valid || !pngCheck.width || !pngCheck.height || pngCheck.width <= 0 || pngCheck.height <= 0) {
          throw new Error(`Delivered PNG failed validation: ${pngCheck.error || 'corrupt or zero-dimension PNG'}`);
        }
      }

      // Stage to an ATTEMPT-SPECIFIC temp file, then durably publish & verify the immutable
      // content-addressed digest file (`<taskId>.<sha256>.bin`) BEFORE committing `orderEngine.markDelivered()`!
      // That way:
      //  1) If publish fails, `markDelivered()` is NEVER committed -> retries & refunds remain available.
      //  2) Once `markDelivered()` commits, the verified bytes are ALREADY durably recoverable on disk.
      //  3) Overlapping runners with different bytes have distinct `<sha256>.bin` paths and NEVER clobber each other!
      const staged = this.stageAttemptArtifact(task.taskId, claimId, fulfilled.artifactBytes);
      attemptTmpPath = staged.attemptPath;
      this.publishDigestArtifact(task.taskId, staged.sha256, attemptTmpPath, fulfilled.artifactBytes);
      attemptTmpPath = null;

      // Immutable content-addressed `<taskId>.<sha256>.bin` is NEVER unlinked by a losing delivery attempt
      // (a winning sibling attempt with identical bytes may still be committing `markDelivered()`; only a
      // committed terminal refund removes artifact bytes via `removeRefundedArtifactBytes()`).
      const delivered = await this.orderEngine.markDelivered(order.orderId, {
        artifactBytes: fulfilled.artifactBytes,
        expectedSha256: fulfilled.expectedSha256,
        contentType: fulfilled.contentType,
        sellerDid: fulfilled.sellerDid,
        retrievalTtlMs: 7 * 24 * 60 * 60_000,
        expectedClaimId: claimId,
        expectedClaimEpoch: claimEpoch,
      });

      const winningSha = delivered.order.delivery?.artifactSha256 || staged.sha256;

      task.status = 'delivered';
      task.statusDetail = 'Paid and delivered privately. Open or download below.';
      task.nextRetryAfterIso = undefined;
      task.reconciliationRequired = false;
      task.refundEligible = false;
      task.deliveryContentType = fulfilled.contentType;
      task.deliverySha256 = winningSha;
      task.deliveryBytesLength = fulfilled.artifactBytes.byteLength;
      task.deliveryJson = fulfilled.deliveryJson;
      task.privateRetrievalToken = delivered.privateRetrievalToken;
      task.completedAt = new Date(this.nowFn()).toISOString();
      task.updatedAt = task.completedAt;
      this.persistTask(task);
      return this.toPublicTaskVerified(task);
    } catch (err: any) {
      this.cleanupAttemptStaging(attemptTmpPath);
      attemptTmpPath = null;
      const errMsg = err?.message || String(err);
      const freshAfterErr = this.orderEngine.getOrderStatus(order.orderId);
      if (errMsg.includes('ORDER_ALREADY_REFUNDED') || freshAfterErr?.status === 'refunded' || freshAfterErr?.status === 'refund_pending') {
        this.removeRefundedArtifactBytes(task.taskId, order.orderId);
        task.privateRetrievalToken = undefined;
        this.reconcileDurableOrderRefundIfNeeded(task);
        return toPublicTask(task);
      }
      // If another overlapping runner already won `markDelivered()` with a different digest,
      // sync cleanly to the winning immutable digest file instead of deleting it or failing the task!
      if (freshAfterErr?.status === 'delivered' && freshAfterErr.delivery) {
        const winBytes = this.readStoredPrivateArtifactBytes(task.taskId, freshAfterErr.delivery.artifactSha256);
        if (winBytes && createHash('sha256').update(winBytes).digest('hex') === freshAfterErr.delivery.artifactSha256.toLowerCase()) {
          // Sync cleanly WITHOUT rotating retrieval token!
          task.status = 'delivered';
          task.statusDetail = 'Paid and delivered privately. Open or download below.';
          task.nextRetryAfterIso = undefined;
          task.reconciliationRequired = false;
          task.refundEligible = false;
          task.deliveryContentType = freshAfterErr.delivery.contentType;
          task.deliverySha256 = freshAfterErr.delivery.artifactSha256;
          task.deliveryBytesLength = winBytes.byteLength;
          task.completedAt = task.completedAt || freshAfterErr.delivery.deliveredAt;
          task.updatedAt = new Date(this.nowFn()).toISOString();
          this.persistTask(task);
          return toPublicTask(task);
        }
      }
      // Keep status in `paid_retrieving` with exponential backoff (15s -> 30s -> 60s -> 120s -> 300s)
      // and halt runaway background retries after 5 failed attempts while surfacing `refundEligible: true`!
      task.deliveryAttempts = (task.deliveryAttempts ?? 0) + 1;
      const attempts = task.deliveryAttempts;
      const maxAutoRetries = 5;
      const backoffMs = Math.min(300_000, 15_000 * 2 ** Math.max(0, attempts - 1));
      const nowMs = this.nowFn();
      task.status = 'paid_retrieving';
      if (attempts >= maxAutoRetries) {
        task.refundEligible = true;
        task.nextRetryAfterIso = undefined;
        task.statusDetail = `Paid (order ${order.orderId}), delivery failed after ${attempts} attempts: ${errMsg}. You may retry manually or open a refund case.`;
      } else {
        task.refundEligible = false;
        task.nextRetryAfterIso = new Date(nowMs + backoffMs).toISOString();
        task.statusDetail = `Paid (order ${order.orderId}), delivery pending retry #${attempts + 1} after ${Math.round(backoffMs / 1000)}s backoff: ${errMsg}`;
      }
      task.updatedAt = new Date(nowMs).toISOString();
      this.persistTask(task);
      return toPublicTask(task);
    } finally {
      clearInterval(heartbeatTimer);
      await this.orderEngine.releaseDeliveryClaim(order.orderId, claimId).catch(() => {});
      this.deliveringTaskIds.delete(task.taskId);
    }
  }
}
