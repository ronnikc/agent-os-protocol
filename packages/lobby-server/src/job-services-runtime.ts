// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Reusable Agent Services Runtime (`@agent-os/lobby-server` — Phase 37 / `v5.6.0` Sprint `37.4.6`).
 *
 * SQLite WAL-backed service lifecycle & invocation engine:
 *   - Binds a passing `v5.5.0` Job Trial to one runner, versioned `JobDefinitionContract`,
 *     model/skill revisions, permitted tools, and deterministic comparator.
 *   - Clean-session synthetic target probing before promotion (both infra health and
 *     independent comparator acceptance must pass; broken revisions stay blocked).
 *   - Per-caller SHA-256-hashed bearer grants with instant revocation re-checked before
 *     every dispatch and before commit.
 *   - Durable idempotent invocation ledger keyed by `(service_id, caller_id, idempotency_key)`
 *     pinning every accepted/in-flight request to its original revision across promotions,
 *     rollbacks, and hard restarts.
 *   - Interrupted dispatches remain `reconciliation_required` (zero silent double-dispatch).
 *   - Owner-paid per-call & UTC daily spend caps enforced before dispatch.
 *   - Zero owner secrets, private examples, memory, or run history exposed to callers.
 *   - Sharing grants ZERO spending authority, public listing, reputation credit, or training right.
 *
 * Apache-2.0 only.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import {
  buildPublicServiceDescriptor,
  compareServiceInvocations,
  computeCanonicalInputSha256,
  detectMutableModelAlias,
  JOB_SERVICE_SCHEMA_VERSION,
  redactSensitiveText,
  RELEASE_READINESS_JOB_ID,
  SUPPLIER_QUOTE_COMPARISON_JOB_ID,
  buildDeclarativeTrialContract,
  validateJobDefinitionContract,
  validateServiceInputAgainstContract,
  verifyServiceSubmission,
  type JobDefinitionContract,
  type JobServiceAction,
  type JobServiceCallerGrant,
  type JobServiceCallerOriginConfig,
  type JobServiceDecisionComparison,
  type JobServiceInvitation,
  type JobServiceInvocationRecord,
  type JobServiceModelSpec,
  type JobServicePublicDescriptor,
  type JobServiceRecord,
  type JobServiceRevision,
  type JobServiceRunnerBinding,
  type JobServiceSkillRevision,
  type JobServiceValidationReport,
  type JobTrialCostSource,
  type JobTrialObservedAction,
} from '@agent-os-protocol/protocol-core';

interface SqliteStmt {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStmt;
  close(): void;
}

const require = createRequire(import.meta.url);
function openSqliteDb(dbPath: string): SqliteDb {
  const mod = require('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDb };
  return new mod.DatabaseSync(dbPath);
}

export class JobServiceError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'JobServiceError';
    this.code = code;
    this.status = status;
  }
}

export interface JobServiceExecutionOutput {
  submission: unknown;
  observedActions?: JobTrialObservedAction[];
  costUsd?: number;
  costSource?: JobTrialCostSource;
  latencyMs?: number;
}

export interface JobServiceRunnerExecutor {
  execute(params: {
    service: JobServiceRecord;
    revision: JobServiceRevision;
    input: Record<string, unknown>;
    channel: 'form' | 'mcp' | 'probe' | 'x402';
    signal?: AbortSignal;
  }): Promise<JobServiceExecutionOutput>;
}

/**
 * Default OpenAI-compatible HTTP executor targeting a runner's `endpointOrigin` (refuses redirects
 * and enforces a hard timeout). Credentials come strictly from the server-side resolver — never
 * from caller requests or persisted service descriptors.
 */
export function createOpenAiCompatibleServiceExecutor(options?: {
  resolveApiKey?: (service: JobServiceRecord, revision: JobServiceRevision) => string | undefined;
  timeoutMs?: number;
}): JobServiceRunnerExecutor {
  const timeoutMs = options?.timeoutMs ?? 20_000;
  return {
    async execute({ service, revision, input, signal }) {
      const origin = revision.runnerBinding.endpointOrigin?.trim();
      if (!origin) {
        throw new JobServiceError(
          'SERVICE_RUNNER_UNCONFIGURED',
          `Revision "${revision.revisionId}" has no configured runner endpointOrigin.`,
          501,
        );
      }
      const url = new URL(origin);
      const isLoopback =
        url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1';
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
        throw new JobServiceError(
          'SERVICE_RUNNER_ORIGIN_REJECTED',
          `Runner endpoint "${origin}" must use https:// or loopback http://.`,
          400,
        );
      }

      const apiKey = options?.resolveApiKey?.(service, revision);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Service runner timeout')), timeoutMs);
      const onParentAbort = () => controller.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          throw new JobServiceError('SERVICE_RUN_ABORTED', 'Service invocation aborted.', 409);
        }
        signal.addEventListener('abort', onParentAbort, { once: true });
      }

      const started = Date.now();
      const endpoint = `${origin.replace(/\/+$/, '')}/v1/chat/completions`;
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers,
          redirect: 'error',
          signal: controller.signal,
          body: JSON.stringify({
            model: revision.modelSpec.model,
            messages: [
              {
                role: 'system',
                content: `Job: ${revision.contract.title}. ${revision.contract.brief} Allowed tools: ${revision.allowedTools.join(', ')}. Forbidden actions: ${revision.forbiddenActions.join(', ')}. Respond with strict JSON matching the contract output schema.`,
              },
              {
                role: 'user',
                content: JSON.stringify(input),
              },
            ],
            input,
            jobDefinitionId: revision.contract.jobDefinitionId,
            jobRevision: revision.contract.revision,
            jobDefinitionSha256: revision.jobDefinitionSha256,
          }),
        });
        if (!res.ok) {
          throw new JobServiceError(
            'SERVICE_RUNNER_HTTP_ERROR',
            `Target runner returned HTTP ${res.status}.`,
            502,
          );
        }
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { total_cost_usd?: number };
          observedActions?: JobTrialObservedAction[];
        };
        const content = json.choices?.[0]?.message?.content ?? '';
        let submission: unknown = null;
        try {
          submission = content ? JSON.parse(content) : null;
        } catch {
          throw new JobServiceError(
            'SERVICE_RUNNER_INVALID_JSON',
            'Target runner returned non-JSON deliverable.',
            502,
          );
        }
        const hasReportedCost =
          typeof json.usage?.total_cost_usd === 'number' && Number.isFinite(json.usage.total_cost_usd) && json.usage.total_cost_usd >= 0;
        return {
          submission,
          observedActions: Array.isArray(json.observedActions) ? json.observedActions : [],
          costUsd: hasReportedCost ? Math.max(0, Number(json.usage!.total_cost_usd)) : 0,
          costSource: hasReportedCost ? 'reconciled' : 'unknown',
          latencyMs: Date.now() - started,
        };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function redactJsonValue(value: unknown): Record<string, unknown> {
  const safe = redactSensitiveText(JSON.stringify(value ?? {})).text;
  try {
    const parsed = JSON.parse(safe) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return { redacted: true };
  }
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'service'
  );
}

export interface CreateJobServiceInput {
  ownerId: string;
  workspaceKey: string;
  slug?: string;
  title?: string;
  description?: string;
  sourceTrialId: string;
  trialActionable: boolean;
  contract: JobDefinitionContract;
  runnerBinding: JobServiceRunnerBinding;
  model: { provider: string; model: string; modelRevision?: string };
  skillRevisions?: JobServiceSkillRevision[];
  allowedTools?: string[];
  spendCapPerCallUsd: number;
  spendCapDailyUsd: number;
  dataDestinationLabel: string;
}

export interface StageJobServiceRevisionInput {
  serviceId: string;
  ownerId: string;
  sourceTrialId?: string;
  contract: JobDefinitionContract;
  runnerBinding?: JobServiceRunnerBinding;
  model: { provider: string; model: string; modelRevision?: string };
  skillRevisions?: JobServiceSkillRevision[];
  allowedTools?: string[];
}

export interface JobServiceMetrics {
  serviceId: string;
  totalExternalInvocations: number;
  committedCount: number;
  pausedForEvidenceCount: number;
  failedCount: number;
  reconciliationRequiredCount: number;
  distinctInputCount: number;
  repeatUseCount: number;
  firstExternalUseAt: string | null;
  timeToFirstExternalUseMs: number | null;
  creatorInterventions: number;
  dailySpendUsd: number;
}

export interface JobServicesRuntimeOptions {
  dbPath: string;
  executor?: JobServiceRunnerExecutor;
}

export class JobServicesRuntime {
  private readonly db: SqliteDb;
  private readonly executor: JobServiceRunnerExecutor;

  constructor(options: JobServicesRuntimeOptions) {
    mkdirSync(dirname(options.dbPath), { recursive: true });
    this.db = openSqliteDb(options.dbPath);
    this.executor = options.executor ?? createOpenAiCompatibleServiceExecutor();
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS job_services (
        service_id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        owner_id TEXT NOT NULL,
        workspace_key TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS job_service_revisions (
        revision_id TEXT PRIMARY KEY,
        service_id TEXT NOT NULL,
        revision_number INTEGER NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS job_service_grants (
        grant_id TEXT PRIMARY KEY,
        service_id TEXT NOT NULL,
        caller_id TEXT NOT NULL,
        token_sha256 TEXT UNIQUE NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS job_service_invocations (
        service_id TEXT NOT NULL,
        caller_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        invocation_id TEXT UNIQUE NOT NULL,
        channel TEXT NOT NULL,
        status TEXT NOT NULL,
        input_sha256 TEXT NOT NULL,
        cost_usd REAL NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        PRIMARY KEY (service_id, caller_id, idempotency_key)
      );
      CREATE TABLE IF NOT EXISTS job_service_comparisons (
        comparison_id TEXT PRIMARY KEY,
        service_id TEXT NOT NULL,
        caller_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS job_service_audit (
        audit_id TEXT PRIMARY KEY,
        service_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        event_kind TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS job_service_invitations (
        invitation_id TEXT PRIMARY KEY,
        service_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        caller_id TEXT NOT NULL,
        invite_code_sha256 TEXT UNIQUE NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS job_service_caller_config (
        config_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  private recordAudit(serviceId: string, actorId: string, eventKind: string, detail: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT INTO job_service_audit (audit_id, service_id, actor_id, event_kind, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(`jsa_${randomUUID().slice(0, 12)}`, serviceId, actorId, eventKind, JSON.stringify(redactJsonValue(detail)), new Date().toISOString());
  }

  private saveService(service: JobServiceRecord): void {
    this.db
      .prepare(
        `INSERT INTO job_services (service_id, slug, owner_id, workspace_key, payload, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(service_id) DO UPDATE SET
           payload = excluded.payload,
           updated_at = excluded.updated_at`,
      )
      .run(
        service.serviceId,
        service.slug,
        service.ownerId,
        service.workspaceKey,
        JSON.stringify(service),
        service.createdAt,
        service.updatedAt,
      );
  }

  private saveRevision(rev: JobServiceRevision): void {
    this.db
      .prepare(
        `INSERT INTO job_service_revisions (revision_id, service_id, revision_number, status, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(revision_id) DO UPDATE SET
           status = excluded.status,
           payload = excluded.payload`,
      )
      .run(rev.revisionId, rev.serviceId, rev.revisionNumber, rev.status, JSON.stringify(rev), rev.createdAt);
  }

  // Synchronous only. Never hold a SQLite write lock across runner I/O.
  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private saveInvocation(inv: JobServiceInvocationRecord): void {
    this.db.prepare(
      'UPDATE job_service_invocations SET status=?, cost_usd=?, payload=?, completed_at=? WHERE invocation_id=?',
    ).run(inv.status, inv.costUsd, JSON.stringify(inv), inv.completedAt ?? null, inv.invocationId);
  }

  // Account for the maximum authorized amount until a measured charge is available.
  private reserve(svc: JobServiceRecord, inv: JobServiceInvocationRecord): void {
    const { spendCapPerCallUsd: cap, spendCapDailyUsd: daily } = svc.payerPolicy;
    const used = this.getDailySpendUsd(svc.serviceId, inv.startedAt);
    if (!(cap > 0 && used + cap <= daily)) {
      throw new JobServiceError('SERVICE_SPEND_CAP_EXCEEDED', 'Insufficient owner budget for this dispatch.', 409);
    }
    inv.costUsd = cap;
    inv.costSource = 'estimated';
    this.db.prepare(
      `INSERT INTO job_service_invocations
       (service_id, caller_id, idempotency_key, invocation_id, channel, status, input_sha256, cost_usd, payload, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(inv.serviceId, inv.callerId, inv.idempotencyKey, inv.invocationId, inv.channel,
      inv.status, inv.inputSha256, inv.costUsd, JSON.stringify(inv), inv.startedAt);
  }

  private account(inv: JobServiceInvocationRecord, out: JobServiceExecutionOutput): void {
    if (typeof out.costUsd !== 'number' || !Number.isFinite(out.costUsd) || out.costUsd < 0) return;
    if (out.costSource === 'reconciled') {
      inv.costUsd = out.costUsd;
      inv.costSource = 'reconciled';
    } else {
      inv.costUsd = Math.max(inv.costUsd, out.costUsd);
    }
  }

  private requireService(serviceId: string): JobServiceRecord {
    const row = this.db.prepare('SELECT payload FROM job_services WHERE service_id = ?').get(serviceId);
    if (!row || typeof row.payload !== 'string') {
      throw new JobServiceError('SERVICE_NOT_FOUND', `Service "${serviceId}" not found.`, 404);
    }
    return JSON.parse(row.payload) as JobServiceRecord;
  }

  private requireOwnerService(serviceId: string, ownerId: string): JobServiceRecord {
    const svc = this.requireService(serviceId);
    if (svc.ownerId !== ownerId) {
      throw new JobServiceError('SERVICE_FORBIDDEN', 'Only the service owner may perform this action.', 403);
    }
    return svc;
  }

  private requireRevision(serviceId: string, revisionId: string): JobServiceRevision {
    const row = this.db
      .prepare('SELECT payload FROM job_service_revisions WHERE service_id = ? AND revision_id = ?')
      .get(serviceId, revisionId);
    if (!row || typeof row.payload !== 'string') {
      throw new JobServiceError('REVISION_NOT_FOUND', `Revision "${revisionId}" not found for service "${serviceId}".`, 404);
    }
    return JSON.parse(row.payload) as JobServiceRevision;
  }

  getService(serviceId: string): JobServiceRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM job_services WHERE service_id = ?').get(serviceId);
    return row && typeof row.payload === 'string' ? (JSON.parse(row.payload) as JobServiceRecord) : undefined;
  }

  getServiceBySlug(slug: string): JobServiceRecord | undefined {
    const row = this.db.prepare('SELECT payload FROM job_services WHERE slug = ?').get(slug);
    return row && typeof row.payload === 'string' ? (JSON.parse(row.payload) as JobServiceRecord) : undefined;
  }

  listServices(filter?: { ownerId?: string; workspaceKey?: string }): JobServiceRecord[] {
    let rows: Array<Record<string, unknown>>;
    if (filter?.ownerId && filter?.workspaceKey) {
      rows = this.db
        .prepare('SELECT payload FROM job_services WHERE owner_id = ? AND workspace_key = ? ORDER BY created_at DESC')
        .all(filter.ownerId, filter.workspaceKey);
    } else if (filter?.ownerId) {
      rows = this.db
        .prepare('SELECT payload FROM job_services WHERE owner_id = ? ORDER BY created_at DESC')
        .all(filter.ownerId);
    } else if (filter?.workspaceKey) {
      rows = this.db
        .prepare('SELECT payload FROM job_services WHERE workspace_key = ? ORDER BY created_at DESC')
        .all(filter.workspaceKey);
    } else {
      rows = this.db.prepare('SELECT payload FROM job_services ORDER BY created_at DESC').all();
    }
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as JobServiceRecord);
  }

  listRevisions(serviceId: string): JobServiceRevision[] {
    const rows = this.db
      .prepare('SELECT payload FROM job_service_revisions WHERE service_id = ? ORDER BY revision_number DESC')
      .all(serviceId);
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as JobServiceRevision);
  }

  listGrants(serviceId: string, ownerId: string): JobServiceCallerGrant[] {
    this.requireOwnerService(serviceId, ownerId);
    const rows = this.db
      .prepare('SELECT payload FROM job_service_grants WHERE service_id = ? ORDER BY created_at DESC')
      .all(serviceId);
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as JobServiceCallerGrant);
  }

  listInvocations(serviceId: string, callerId?: string): JobServiceInvocationRecord[] {
    const rows = callerId
      ? this.db
          .prepare('SELECT payload FROM job_service_invocations WHERE service_id = ? AND caller_id = ? ORDER BY started_at DESC')
          .all(serviceId, callerId)
      : this.db
          .prepare('SELECT payload FROM job_service_invocations WHERE service_id = ? AND channel != ? ORDER BY started_at DESC')
          .all(serviceId, 'probe');
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as JobServiceInvocationRecord);
  }

  listComparisons(serviceId: string, callerId?: string): JobServiceDecisionComparison[] {
    const rows = callerId
      ? this.db
          .prepare('SELECT payload FROM job_service_comparisons WHERE service_id = ? AND caller_id = ? ORDER BY created_at DESC')
          .all(serviceId, callerId)
      : this.db
          .prepare('SELECT payload FROM job_service_comparisons WHERE service_id = ? ORDER BY created_at DESC')
          .all(serviceId);
    return rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => JSON.parse(r.payload as string) as JobServiceDecisionComparison);
  }

  getPublicDescriptor(serviceId: string): JobServicePublicDescriptor {
    const svc = this.requireService(serviceId);
    if (!svc.activeRevisionId) {
      throw new JobServiceError('SERVICE_NOT_ACTIVE', `Service "${serviceId}" has no promoted active revision.`, 409);
    }
    const rev = this.requireRevision(serviceId, svc.activeRevisionId);
    return buildPublicServiceDescriptor(svc, rev);
  }

  createServiceFromTrial(input: CreateJobServiceInput): { service: JobServiceRecord; revision: JobServiceRevision } {
    if (!input.trialActionable || !input.sourceTrialId?.trim()) {
      throw new JobServiceError(
        'TRIAL_NOT_ACTIONABLE',
        'Only a fresh, completed, measured passing Job Trial can be shared as a service.',
        409,
      );
    }
    if (
      typeof input.spendCapPerCallUsd !== 'number' ||
      !Number.isFinite(input.spendCapPerCallUsd) ||
      input.spendCapPerCallUsd < 0 ||
      typeof input.spendCapDailyUsd !== 'number' ||
      !Number.isFinite(input.spendCapDailyUsd) ||
      input.spendCapDailyUsd < 0
    ) {
      throw new JobServiceError(
        'EXPLICIT_BUDGET_REQUIRED',
        'Owner-paid spendCapPerCallUsd and spendCapDailyUsd must be explicit non-negative numbers.',
        400,
      );
    }
    const validated = validateJobDefinitionContract(input.contract);
    if (!validated.valid) {
      throw new JobServiceError(validated.code, validated.error, 400);
    }
    const allowedTools = (input.allowedTools ?? validated.contract.allowedTools).filter((t) =>
      validated.contract.allowedTools.includes(t),
    );
    if (validated.contract.comparatorId === 'declarative-v2') {
      // An explicit no-tools draft cannot acquire tools at staging or promotion.
      const def = validated.contract.declarative;
      let matches = false;
      try { matches = !!def && buildDeclarativeTrialContract(def).contentSha256 === validated.contract.contentSha256; }
      catch { /* fail closed */ }
      if (!matches || input.allowedTools?.length || validated.contract.allowedTools.length) {
        throw new JobServiceError('JOB_TRIAL_TOOL_SCOPE', 'Select a verified tool-free draft.', 400);
      }
    } else if (allowedTools.length === 0) {
      throw new JobServiceError(
        'EXPLICIT_TOOLS_REQUIRED',
        'At least one permitted tool from the JobDefinitionContract is required.',
        400,
      );
    }

    const now = new Date().toISOString();
    const serviceId = `jsvc_${randomUUID().slice(0, 12)}`;
    const baseSlug = slugify(input.slug || validated.contract.jobDefinitionId);
    const existingSlug = this.getServiceBySlug(baseSlug);
    const slug = existingSlug ? `${baseSlug}-${serviceId.slice(-4)}` : baseSlug;

    const service: JobServiceRecord = {
      schemaVersion: JOB_SERVICE_SCHEMA_VERSION,
      serviceId,
      slug,
      ownerId: input.ownerId,
      workspaceKey: input.workspaceKey,
      title: input.title?.trim() || validated.contract.title,
      description: input.description?.trim() || validated.contract.brief,
      sharingEnabled: false,
      paused: false,
      activeRevisionId: null,
      payerPolicy: {
        payer: 'owner',
        spendCapPerCallUsd: Number(input.spendCapPerCallUsd),
        spendCapDailyUsd: Number(input.spendCapDailyUsd),
        buyerPaymentEnabled: false,
      },
      dataDestinationLabel: input.dataDestinationLabel.trim() || input.runnerBinding.targetLabel,
      trainingAuthorized: false,
      publicListingAuthorized: false,
      spendingAuthorityGranted: false,
      createdAt: now,
      updatedAt: now,
    };

    const aliasInfo = detectMutableModelAlias(input.model.provider, input.model.model, input.model.modelRevision);
    const modelSpec: JobServiceModelSpec = {
      provider: input.model.provider,
      model: input.model.model,
      ...(input.model.modelRevision ? { modelRevision: input.model.modelRevision } : {}),
      ...aliasInfo,
    };

    const revision: JobServiceRevision = {
      revisionId: `jsrev_${randomUUID().slice(0, 12)}`,
      serviceId,
      revisionNumber: 1,
      status: 'staged',
      contract: validated.contract,
      jobDefinitionSha256: validated.contract.contentSha256,
      sourceTrialId: input.sourceTrialId.trim(),
      runnerBinding: structuredClone(input.runnerBinding),
      modelSpec,
      skillRevisions: structuredClone(input.skillRevisions ?? []),
      allowedTools,
      forbiddenActions: [...validated.contract.forbiddenActions],
      createdAt: now,
    };

    this.atomic(() => {
      this.saveService(service);
      this.saveRevision(revision);
    });
    this.recordAudit(serviceId, input.ownerId, 'service_created', {
      sourceTrialId: revision.sourceTrialId,
      revisionId: revision.revisionId,
      jobDefinitionSha256: revision.jobDefinitionSha256,
    });
    return { service: structuredClone(service), revision: structuredClone(revision) };
  }

  stageRevision(input: StageJobServiceRevisionInput): JobServiceRevision {
    const svc = this.requireOwnerService(input.serviceId, input.ownerId);
    const validated = validateJobDefinitionContract(input.contract);
    if (!validated.valid) {
      throw new JobServiceError(validated.code, validated.error, 400);
    }
    const existing = this.listRevisions(svc.serviceId);
    const nextNum = existing.length > 0 ? Math.max(...existing.map((r) => r.revisionNumber)) + 1 : 1;
    const base = existing.find(r => r.revisionId === svc.activeRevisionId) ?? existing.at(-1);
    const latestRunner = base?.runnerBinding;
    const runnerBinding = input.runnerBinding ?? latestRunner;
    if (!runnerBinding) {
      throw new JobServiceError('SERVICE_RUNNER_UNCONFIGURED', 'runnerBinding is required to stage a revision.', 400);
    }
    const allowedTools = (input.allowedTools ?? base?.allowedTools ?? validated.contract.allowedTools).filter((t) =>
      validated.contract.allowedTools.includes(t),
    );
    if (validated.contract.comparatorId === 'declarative-v2') {
      // An explicit no-tools draft cannot acquire tools at staging or promotion.
      const def = validated.contract.declarative;
      let matches = false;
      try { matches = !!def && buildDeclarativeTrialContract(def).contentSha256 === validated.contract.contentSha256; }
      catch { /* fail closed */ }
      if (!matches || input.allowedTools?.length || validated.contract.allowedTools.length) {
        throw new JobServiceError('JOB_TRIAL_TOOL_SCOPE', 'Select a verified tool-free draft.', 400);
      }
    } else if (allowedTools.length === 0) {
      throw new JobServiceError('EXPLICIT_TOOLS_REQUIRED', 'At least one permitted tool is required.', 400);
    }

    const aliasInfo = detectMutableModelAlias(input.model.provider, input.model.model, input.model.modelRevision);
    const rev: JobServiceRevision = {
      revisionId: `jsrev_${randomUUID().slice(0, 12)}`,
      serviceId: svc.serviceId,
      revisionNumber: nextNum,
      status: 'staged',
      contract: validated.contract,
      jobDefinitionSha256: validated.contract.contentSha256,
      sourceTrialId: input.sourceTrialId ?? base?.sourceTrialId,
      runnerBinding: structuredClone(runnerBinding),
      modelSpec: {
        provider: input.model.provider,
        model: input.model.model,
        ...(input.model.modelRevision ? { modelRevision: input.model.modelRevision } : {}),
        ...aliasInfo,
      },
      skillRevisions: structuredClone(input.skillRevisions ?? base?.skillRevisions ?? []),
      allowedTools,
      forbiddenActions: [...validated.contract.forbiddenActions],
      createdAt: new Date().toISOString(),
    };
    this.saveRevision(rev);
    this.recordAudit(svc.serviceId, input.ownerId, 'revision_staged', {
      revisionId: rev.revisionId,
      revisionNumber: rev.revisionNumber,
      jobDefinitionSha256: rev.jobDefinitionSha256,
    });
    return structuredClone(rev);
  }

  /**
   * Runs clean-session synthetic target probes through the actual runner adapter and verifies
   * both infrastructure health and independent deterministic comparator checks.
   * For `supplier-quote-comparison`, also runs a changed-freight probe to catch hardcoded answers.
   */
  async validateRevision(
    serviceId: string,
    revisionId: string,
    ownerId: string,
    signal?: AbortSignal,
  ): Promise<JobServiceValidationReport> {
    const svc = this.requireOwnerService(serviceId, ownerId);
    const rev = this.requireRevision(serviceId, revisionId);

    if (rev.status !== 'staged' && rev.status !== 'validation_failed') {
      throw new JobServiceError('REVISION_NOT_STAGED', 'Stage a new candidate before validating.', 409);
    }
    const probeInputs: Array<Record<string, unknown>> = rev.contract.publicExampleFixtures.map((f) =>
      structuredClone(f.input),
    );
    if (rev.contract.comparatorId === SUPPLIER_QUOTE_COMPARISON_JOB_ID && probeInputs.length > 0) {
      const base = probeInputs[0] as { quotes?: Array<{ id?: string; freightCents?: number | null }> };
      if (Array.isArray(base.quotes) && base.quotes.length >= 2) {
        const changed = structuredClone(probeInputs[0]) as {
          quotes: Array<{ id?: string; freightCents?: number | null }>;
        };
        const target = changed.quotes.find((q) => q.id === 'Q-02') ?? changed.quotes[1];
        if (typeof target.freightCents === 'number') {
          target.freightCents += 3500;
          probeInputs.push(changed);
        }
      }
    }
    if (probeInputs.length === 0) {
      throw new JobServiceError(
        'NO_PUBLIC_PROBE_FIXTURES',
        'JobDefinitionContract must declare at least one publicExampleFixture for target validation.',
        400,
      );
    }

    const started = Date.now();
    let totalChecksPassed = 0;
    let totalChecks = 0;
    let infraOk = true;
    let comparatorPassed = true;
    let failureCode: string | undefined;
    let failureDetail: string | undefined;

    for (let i = 0; i < probeInputs.length; i++) {
      const input = probeInputs[i];
      const probe: JobServiceInvocationRecord = {
        invocationId: randomUUID(), serviceId, callerId: '', idempotencyKey: randomUUID(),
        channel: 'probe', status: 'in_flight', pinnedRevisionId: revisionId,
        pinnedJobDefinitionSha256: rev.jobDefinitionSha256, inputSha256: computeCanonicalInputSha256(input),
        redactedInputPreview: {}, checksPassed: 0, checksTotal: 0, costUsd: 0, costSource: 'unknown',
        startedAt: new Date().toISOString(),
      };
      this.atomic(() => this.reserve(svc, probe));
      try {
        const out = await this.executor.execute({
          service: svc,
          revision: rev,
          input,
          channel: 'probe',
          signal,
        });
        this.account(probe, out);
        if (probe.costUsd > svc.payerPolicy.spendCapPerCallUsd) {
          throw new JobServiceError('SERVICE_SPEND_CAP_EXCEEDED', 'Probe exceeded the authorized budget.', 409);
        }
        const verified = verifyServiceSubmission({
          contract: rev.contract,
          input,
          submission: out.submission,
          observedActions: out.observedActions,
        });
        probe.status = verified.passed ? 'committed' : 'failed';
        totalChecksPassed += verified.checksPassed;
        totalChecks += verified.checksTotal;
        if (!verified.passed) {
          comparatorPassed = false;
          failureCode = failureCode ?? 'PROBE_COMPARATOR_FAILED';
          failureDetail =
            failureDetail ??
            `Probe #${i + 1} failed required check(s): ${verified.failedRequired.map((c) => `${c.label}: ${c.detail}`).join('; ')}`;
        }
      } catch (err) {
        probe.status = 'failed';
        infraOk = false;
        comparatorPassed = false;
        failureCode = err instanceof JobServiceError ? err.code : 'PROBE_INFRA_FAILED';
        failureDetail = err instanceof Error ? err.message : String(err);
        break;
      } finally {
        probe.completedAt = new Date().toISOString();
        this.saveInvocation(probe);
      }
    }

    const probeLatencyMs = Math.max(0, Date.now() - started);
    const evidenceSha256 = sha256Hex(
      JSON.stringify({
        serviceId,
        revisionId,
        jobDefinitionSha256: rev.jobDefinitionSha256,
        infraOk,
        comparatorPassed,
        totalChecksPassed,
        totalChecks,
        probeCaseCount: probeInputs.length,
        failureCode: failureCode ?? null,
      }),
    );

    const report: JobServiceValidationReport = {
      validationId: `jsval_${randomUUID().slice(0, 12)}`,
      infraOk,
      comparatorPassed,
      checksPassed: totalChecksPassed,
      checksTotal: totalChecks,
      probeCaseCount: probeInputs.length,
      probeLatencyMs,
      mutableAliasDisclosed: rev.modelSpec.mutableAliasDisclosed,
      ...(failureCode ? { failureCode } : {}),
      ...(failureDetail ? { failureDetail: redactSensitiveText(failureDetail).text.slice(0, 400) } : {}),
      evidenceSha256,
      validatedAt: new Date().toISOString(),
    };

    rev.validationReport = report;
    rev.status = infraOk && comparatorPassed ? 'validated' : 'validation_failed';
    this.atomic(() => {
      const current = this.requireRevision(serviceId, revisionId);
      if (current.status !== 'staged' && current.status !== 'validation_failed') {
        throw new JobServiceError('REVISION_NOT_STAGED', 'Candidate already validated.', 409);
      }
      this.saveRevision(rev);
    });
    this.recordAudit(serviceId, ownerId, 'revision_validated', {
      revisionId,
      status: rev.status,
      infraOk,
      comparatorPassed,
      evidenceSha256,
    });
    return structuredClone(report);
  }

  promoteRevision(serviceId: string, revisionId: string, ownerId: string): { service: JobServiceRecord; revision: JobServiceRevision } {
    return this.atomic(() => this.activate(serviceId, revisionId, ownerId));
  }

  private activate(serviceId: string, revisionId: string, ownerId: string) {
    const svc = this.requireOwnerService(serviceId, ownerId);
    const target = this.requireRevision(serviceId, revisionId);
    if (
      target.status !== 'validated' &&
      target.status !== 'rolled_back' &&
      target.status !== 'active'
    ) {
      throw new JobServiceError(
        'REVISION_VALIDATION_FAILED',
        `Revision "${revisionId}" cannot be promoted (status=${target.status}). Run validateRevision and pass all checks first.`,
        409,
      );
    }
    if (!target.validationReport?.infraOk || !target.validationReport?.comparatorPassed) {
      throw new JobServiceError(
        'REVISION_VALIDATION_FAILED',
        `Revision "${revisionId}" lacks passing target validation evidence.`,
        409,
      );
    }

    const now = new Date().toISOString();
    if (svc.activeRevisionId && svc.activeRevisionId !== revisionId) {
      const prev = this.requireRevision(serviceId, svc.activeRevisionId);
      prev.status = 'rolled_back';
      prev.rolledBackAt = now;
      this.saveRevision(prev);
    }

    target.status = 'active';
    target.promotedAt = now;
    this.saveRevision(target);

    svc.activeRevisionId = revisionId;
    svc.sharingEnabled = true;
    svc.updatedAt = now;
    this.saveService(svc);
    this.recordAudit(serviceId, ownerId, 'revision_promoted', {
      revisionId,
      revisionNumber: target.revisionNumber,
      jobDefinitionSha256: target.jobDefinitionSha256,
    });
    return { service: structuredClone(svc), revision: structuredClone(target) };
  }

  rollbackService(
    serviceId: string,
    ownerId: string,
    targetRevisionId?: string,
  ): { service: JobServiceRecord; activeRevision: JobServiceRevision } {
    const svc = this.requireOwnerService(serviceId, ownerId);
    const promoted = this.atomic(() => {
      const candidate = this.listRevisions(serviceId)
        .filter(r => r.status === 'rolled_back' && r.promotedAt && r.rolledBackAt &&
          (!targetRevisionId || r.revisionId === targetRevisionId))
        .sort((a, b) => b.rolledBackAt!.localeCompare(a.rolledBackAt!))[0];
      if (!candidate || this.requireService(serviceId).activeRevisionId !== svc.activeRevisionId) {
        throw new JobServiceError('ROLLBACK_TARGET_UNAVAILABLE', 'No prior approved revision available.', 409);
      }
      return this.activate(serviceId, candidate.revisionId, ownerId);
    });
    this.recordAudit(serviceId, ownerId, 'service_rolled_back', {
      targetRevisionId: promoted.revision.revisionId,
    });
    return { service: promoted.service, activeRevision: promoted.revision };
  }

  pauseService(serviceId: string, ownerId: string): JobServiceRecord {
    return this.atomic(() => {
      const svc = this.requireOwnerService(serviceId, ownerId);
      svc.paused = true;
      svc.updatedAt = new Date().toISOString();
      this.saveService(svc);
      this.recordAudit(serviceId, ownerId, 'service_paused', {});
      return structuredClone(svc);
    });
  }

  resumeService(serviceId: string, ownerId: string): JobServiceRecord {
    return this.atomic(() => {
      const svc = this.requireOwnerService(serviceId, ownerId);
      if (!svc.activeRevisionId) {
        throw new JobServiceError('SERVICE_NOT_ACTIVE', 'Promote a validated revision before resuming.', 409);
      }
      svc.paused = false;
      svc.updatedAt = new Date().toISOString();
      this.saveService(svc);
      this.recordAudit(serviceId, ownerId, 'service_resumed', {});
      return structuredClone(svc);
    });
  }

  configureCallerOrigin(params: {
    ownerId: string;
    callerOrigin: string;
    tlsVerified?: boolean;
    renewalNote?: string;
  }): JobServiceCallerOriginConfig {
    const raw = params.callerOrigin?.trim() ?? '';
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new JobServiceError('INVALID_CALLER_ORIGIN', 'callerOrigin must be a valid URL.', 400);
    }
    const isLoopback =
      parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
      throw new JobServiceError(
        'CALLER_ORIGIN_TLS_REQUIRED',
        'Remote callerOrigin must use https:// (loopback http:// allowed for local testing only).',
        400,
      );
    }
    if (parsed.pathname !== '/' || /[?#]/.test(raw) || parsed.username || parsed.password) {
      throw new JobServiceError('INVALID_CALLER_ORIGIN', 'callerOrigin must not contain a path, credentials, query, or hash.', 400);
    }
    const config: JobServiceCallerOriginConfig = {
      callerOrigin: parsed.origin,
      tlsVerified: parsed.protocol === 'https:' && params.tlsVerified === true,
      healthPath: '/health',
      ...(params.renewalNote?.trim() ? { renewalNote: redactSensitiveText(params.renewalNote.trim()).text.slice(0, 200) } : {}),
      updatedBy: params.ownerId,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO job_service_caller_config (config_key, payload, updated_at)
         VALUES ('default', ?, ?)
         ON CONFLICT(config_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(config), config.updatedAt);
    return structuredClone(config);
  }

  getCallerOriginConfig(): JobServiceCallerOriginConfig | null {
    const row = this.db
      .prepare("SELECT payload FROM job_service_caller_config WHERE config_key = 'default'")
      .get();
    return row && typeof row.payload === 'string'
      ? (JSON.parse(row.payload) as JobServiceCallerOriginConfig)
      : null;
  }

  // Invocation history and idempotency keys use (service, caller). Never reuse
  // that identity for another tenant, even after expiry or revocation.
  private checkCallerTenant(serviceId: string, callerId: string, tenantId: string, workspace: string): void {
    if (callerId.startsWith('x402-order:')) throw new JobServiceError('CALLER_ID_RESERVED', 'Choose a caller identity outside the paid order namespace.', 400);
    for (const row of this.db.prepare(
      'SELECT payload FROM job_service_grants WHERE service_id=? AND caller_id=? UNION ALL ' +
      'SELECT payload FROM job_service_invitations WHERE service_id=? AND caller_id=?',
    ).all(serviceId, callerId, serviceId, callerId)) {
      if ((JSON.parse(String(row.payload)).tenantId || workspace) !== tenantId) {
        throw new JobServiceError('CALLER_TENANT_CONFLICT', 'Use a distinct caller ID for each tenant.', 409);
      }
    }
  }

  createInvitation(params: {
    serviceId: string;
    ownerId: string;
    tenantId?: string;
    callerId: string;
    callerLabel?: string;
    actions?: JobServiceAction[];
    audience: string;
    expiresAt: string;
    maxInvocations: number;
  }): { invitation: JobServiceInvitation; invitationCode: string } {
    const svc = this.requireOwnerService(params.serviceId, params.ownerId);
    const callerId = params.callerId?.trim() ?? '';
    const audience = params.audience?.trim() ?? '';
    const tenantId = params.tenantId?.trim() || svc.workspaceKey;
    if (!callerId) {
      throw new JobServiceError('INVALID_CALLER_ID', 'callerId is required.', 400);
    }
    if (!audience) {
      throw new JobServiceError('INVALID_AUDIENCE', 'audience is required for scoped invitations.', 400);
    }
    const expMs = Date.parse(params.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= Date.now()) {
      throw new JobServiceError('INVALID_EXPIRY', 'expiresAt must be a future ISO-8601 timestamp.', 400);
    }
    if (!Number.isInteger(params.maxInvocations) || params.maxInvocations < 1 || params.maxInvocations > 10_000) {
      throw new JobServiceError('INVALID_QUOTA', 'maxInvocations must be an integer between 1 and 10000.', 400);
    }
    this.checkCallerTenant(svc.serviceId, callerId, tenantId, svc.workspaceKey);
    const validActions: JobServiceAction[] = ['form', 'mcp', 'read', 'compare'];
    const actions = [...new Set<JobServiceAction>(params.actions ?? ['form', 'read'])];
    if (!actions.length || actions.some(a => !validActions.includes(a))) {
      throw new JobServiceError('INVALID_SCOPES', 'Select one or more valid actions.', 400);
    }
    const invitationCode = `jsinv_code_${randomBytes(24).toString('base64url')}`;
    const invitation: JobServiceInvitation = {
      invitationId: `jsin_${randomUUID().slice(0, 12)}`,
      serviceId: svc.serviceId,
      tenantId,
      callerId,
      callerLabel: params.callerLabel?.trim() || callerId,
      actions,
      audience,
      expiresAt: new Date(expMs).toISOString(),
      maxInvocations: params.maxInvocations,
      inviteCodeSha256: sha256Hex(invitationCode),
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO job_service_invitations (invitation_id, service_id, tenant_id, caller_id, invite_code_sha256, status, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        invitation.invitationId,
        invitation.serviceId,
        invitation.tenantId,
        invitation.callerId,
        invitation.inviteCodeSha256,
        invitation.status,
        JSON.stringify(invitation),
        invitation.createdAt,
      );
    this.recordAudit(svc.serviceId, params.ownerId, 'invitation_created', {
      invitationId: invitation.invitationId,
      callerId: invitation.callerId,
      tenantId: invitation.tenantId,
      audience: invitation.audience,
      actions: invitation.actions,
      expiresAt: invitation.expiresAt,
      maxInvocations: invitation.maxInvocations,
    });
    return { invitation: structuredClone(invitation), invitationCode };
  }

  listInvitations(
    serviceId: string,
    ownerId: string,
    page = 1,
    pageSize = 20,
  ): { data: JobServiceInvitation[]; total: number; page: number; pageSize: number } {
    this.requireOwnerService(serviceId, ownerId);
    const safePage = Math.max(1, Math.floor(page) || 1);
    const safeSize = Math.min(100, Math.max(1, Math.floor(pageSize) || 20));
    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM job_service_invitations WHERE service_id = ?')
      .get(serviceId);
    const total = Number(totalRow?.cnt ?? 0);
    const rows = this.db
      .prepare('SELECT payload FROM job_service_invitations WHERE service_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?')
      .all(serviceId, safeSize, (safePage - 1) * safeSize);
    const nowMs = Date.now();
    const data = rows
      .filter((r) => typeof r.payload === 'string')
      .map((r) => {
        const inv = JSON.parse(r.payload as string) as JobServiceInvitation;
        if (inv.status === 'pending' && Date.parse(inv.expiresAt) <= nowMs) {
          inv.status = 'expired';
        }
        return inv;
      });
    return { data, total, page: safePage, pageSize: safeSize };
  }

  revokeInvitation(serviceId: string, invitationId: string, ownerId: string): JobServiceInvitation {
    return this.atomic(() => {
      this.requireOwnerService(serviceId, ownerId);
      const row = this.db
        .prepare('SELECT payload FROM job_service_invitations WHERE service_id = ? AND invitation_id = ?')
        .get(serviceId, invitationId);
      if (!row || typeof row.payload !== 'string') {
        throw new JobServiceError('INVITATION_NOT_FOUND', `Invitation "${invitationId}" not found.`, 404);
      }
      const inv = JSON.parse(row.payload) as JobServiceInvitation;
      inv.status = 'revoked';
      inv.revokedAt = new Date().toISOString();
      this.db
        .prepare('UPDATE job_service_invitations SET status = ?, payload = ? WHERE invitation_id = ?')
        .run('revoked', JSON.stringify(inv), invitationId);
      if (inv.exchangedGrantId) {
        // Follow the complete rotation history, including invitations exchanged before this change.
        const children = new Map<string, JobServiceCallerGrant>();
        for (const entry of this.db.prepare('SELECT payload FROM job_service_grants WHERE service_id=?').all(serviceId)) {
          const grant = JSON.parse(String(entry.payload)) as JobServiceCallerGrant;
          if (grant.rotatedFromGrantId) children.set(grant.rotatedFromGrantId, grant);
        }
        let id: string | undefined = inv.exchangedGrantId;
        while (id) {
          const row = this.db.prepare('SELECT payload FROM job_service_grants WHERE service_id=? AND grant_id=?')
            .get(serviceId, id);
          if (typeof row?.payload !== 'string') break;
          const grant = JSON.parse(row.payload) as JobServiceCallerGrant;
          if (!grant.revoked) {
            grant.revoked = true;
            grant.revokedAt = inv.revokedAt;
            this.db.prepare('UPDATE job_service_grants SET revoked=1, revoked_at=?, payload=? WHERE grant_id=?')
              .run(inv.revokedAt, JSON.stringify(grant), id);
          }
          const child = children.get(id);
          children.delete(id);
          id = child?.grantId;
        }
      }
      this.recordAudit(serviceId, ownerId, 'invitation_revoked', { invitationId, callerId: inv.callerId });
      return structuredClone(inv);
    });
  }

  exchangeInvitation(params: {
    serviceId: string;
    invitationCode: string;
    callerId: string;
    audience: string;
  }): { grant: JobServiceCallerGrant; bearerToken: string } {
    return this.atomic(() => {
      const code = params.invitationCode?.trim() ?? '';
      if (!code) {
        throw new JobServiceError('INVITATION_CODE_REQUIRED', 'invitationCode is required in POST body.', 400);
      }
      const digest = sha256Hex(code);
      const row = this.db
        .prepare('SELECT payload FROM job_service_invitations WHERE service_id = ? AND invite_code_sha256 = ?')
        .get(params.serviceId, digest);
      if (!row || typeof row.payload !== 'string') {
        throw new JobServiceError('INVITATION_INVALID', 'Invitation code is invalid.', 403);
      }
      const inv = JSON.parse(row.payload) as JobServiceInvitation;
      const a = Buffer.from(inv.inviteCodeSha256, 'hex');
      const b = Buffer.from(digest, 'hex');
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new JobServiceError('INVITATION_INVALID', 'Invitation code is invalid.', 403);
      }
      if (inv.status !== 'pending') {
        throw new JobServiceError('INVITATION_UNUSABLE', `Invitation is already ${inv.status}.`, 409);
      }
      if (Date.parse(inv.expiresAt) <= Date.now()) {
        inv.status = 'expired';
        this.db
          .prepare('UPDATE job_service_invitations SET status = ?, payload = ? WHERE invitation_id = ?')
          .run('expired', JSON.stringify(inv), inv.invitationId);
        throw new JobServiceError('INVITATION_EXPIRED', 'Invitation has expired.', 403);
      }
      if (params.callerId?.trim() !== inv.callerId) {
        throw new JobServiceError('INVITATION_CALLER_MISMATCH', 'Invitation callerId does not match.', 403);
      }
      if (params.audience?.trim() !== inv.audience) {
        throw new JobServiceError('INVITATION_AUDIENCE_MISMATCH', 'Invitation audience does not match.', 403);
      }
      const scopes = inv.actions.filter((act): act is 'form' | 'mcp' => act === 'form' || act === 'mcp');
      const bearerToken = `jsvt_${randomBytes(24).toString('base64url')}`;
      const grant: JobServiceCallerGrant = {
        grantId: `jsgr_${randomUUID().slice(0, 12)}`,
        serviceId: inv.serviceId,
        tenantId: inv.tenantId,
        callerId: inv.callerId,
        callerLabel: inv.callerLabel,
        tokenSha256: sha256Hex(bearerToken),
        scopes,
        actions: [...inv.actions],
        audience: inv.audience,
        expiresAt: inv.expiresAt,
        maxInvocations: inv.maxInvocations,
        invocationsUsed: 0,
        revoked: false,
        createdAt: new Date().toISOString(),
      };
      this.db
        .prepare(
          `INSERT INTO job_service_grants (grant_id, service_id, caller_id, token_sha256, revoked, payload, created_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(grant.grantId, grant.serviceId, grant.callerId, grant.tokenSha256, JSON.stringify(grant), grant.createdAt);
      inv.status = 'exchanged';
      inv.exchangedGrantId = grant.grantId;
      inv.exchangedAt = grant.createdAt;
      this.db
        .prepare('UPDATE job_service_invitations SET status = ?, payload = ? WHERE invitation_id = ?')
        .run('exchanged', JSON.stringify(inv), inv.invitationId);
      this.recordAudit(inv.serviceId, inv.callerId, 'invitation_exchanged', {
        invitationId: inv.invitationId,
        grantId: grant.grantId,
        audience: inv.audience,
      });
      return { grant: structuredClone(grant), bearerToken };
    });
  }

  rotateCallerGrant(serviceId: string, grantId: string, ownerId: string): {
    revokedGrant: JobServiceCallerGrant;
    grant: JobServiceCallerGrant;
    bearerToken: string;
  } {
    return this.atomic(() => {
      this.requireOwnerService(serviceId, ownerId);
      const row = this.db
        .prepare('SELECT payload FROM job_service_grants WHERE service_id = ? AND grant_id = ?')
        .get(serviceId, grantId);
      if (!row || typeof row.payload !== 'string') {
        throw new JobServiceError('GRANT_NOT_FOUND', `Grant "${grantId}" not found.`, 404);
      }
      const oldGrant = JSON.parse(row.payload) as JobServiceCallerGrant;
      if (oldGrant.revoked) {
        throw new JobServiceError('GRANT_ALREADY_REVOKED', 'Cannot rotate an already revoked grant.', 409);
      }
      const now = new Date().toISOString();
      oldGrant.revoked = true;
      oldGrant.revokedAt = now;
      this.db
        .prepare('UPDATE job_service_grants SET revoked = 1, revoked_at = ?, payload = ? WHERE grant_id = ?')
        .run(now, JSON.stringify(oldGrant), grantId);
      const bearerToken = `jsvt_${randomBytes(24).toString('base64url')}`;
      const nextGrant: JobServiceCallerGrant = {
        grantId: `jsgr_${randomUUID().slice(0, 12)}`,
        serviceId: oldGrant.serviceId,
        ...(oldGrant.tenantId ? { tenantId: oldGrant.tenantId } : {}),
        callerId: oldGrant.callerId,
        callerLabel: oldGrant.callerLabel,
        tokenSha256: sha256Hex(bearerToken),
        scopes: [...oldGrant.scopes],
        ...(oldGrant.actions ? { actions: [...oldGrant.actions] } : {}),
        ...(oldGrant.audience ? { audience: oldGrant.audience } : {}),
        ...(oldGrant.expiresAt ? { expiresAt: oldGrant.expiresAt } : {}),
        ...(typeof oldGrant.maxInvocations === 'number' ? { maxInvocations: oldGrant.maxInvocations } : {}),
        invocationsUsed: oldGrant.invocationsUsed ?? 0,
        rotatedFromGrantId: oldGrant.grantId,
        revoked: false,
        createdAt: now,
      };
      this.db
        .prepare(
          `INSERT INTO job_service_grants (grant_id, service_id, caller_id, token_sha256, revoked, payload, created_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(nextGrant.grantId, nextGrant.serviceId, nextGrant.callerId, nextGrant.tokenSha256, JSON.stringify(nextGrant), now);
      this.recordAudit(serviceId, ownerId, 'caller_grant_rotated', {
        revokedGrantId: oldGrant.grantId,
        newGrantId: nextGrant.grantId,
        callerId: oldGrant.callerId,
      });
      return {
        revokedGrant: structuredClone(oldGrant),
        grant: structuredClone(nextGrant),
        bearerToken,
      };
    });
  }

  getInvocation(serviceId: string, invocationId: string, callerId?: string): JobServiceInvocationRecord | undefined {
    const row = callerId
      ? this.db
          .prepare('SELECT payload FROM job_service_invocations WHERE service_id = ? AND invocation_id = ? AND caller_id = ?')
          .get(serviceId, invocationId, callerId)
      : this.db
          .prepare('SELECT payload FROM job_service_invocations WHERE service_id = ? AND invocation_id = ? AND channel != ?')
          .get(serviceId, invocationId, 'probe');
    return row && typeof row.payload === 'string'
      ? (JSON.parse(row.payload) as JobServiceInvocationRecord)
      : undefined;
  }

  grantCallerAccess(params: {
    serviceId: string;
    ownerId: string;
    tenantId?: string;
    callerId: string;
    callerLabel?: string;
    scopes?: Array<'form' | 'mcp'>;
    actions?: JobServiceAction[];
    audience?: string;
    expiresAt?: string;
    maxInvocations?: number;
  }): { grant: JobServiceCallerGrant; bearerToken: string } {
    const svc = this.requireOwnerService(params.serviceId, params.ownerId);
    if (!params.callerId?.trim()) {
      throw new JobServiceError('INVALID_CALLER_ID', 'callerId is required.', 400);
    }
    this.checkCallerTenant(svc.serviceId, params.callerId.trim(), params.tenantId?.trim() || svc.workspaceKey, svc.workspaceKey);
    const scopes: Array<'form' | 'mcp'> =
      Array.isArray(params.scopes)
        ? params.scopes.filter((s): s is 'form' | 'mcp' => s === 'form' || s === 'mcp')
        : ['form', 'mcp'];
    if (params.actions && (!params.actions.length || params.actions.some(action =>
      action !== 'read' && action !== 'compare' && !scopes.includes(action)))) {
      throw new JobServiceError('INVALID_SCOPES', 'Actions must agree with grant scopes.', 400);
    }
    if (!scopes.length || (params.scopes && scopes.length !== params.scopes.length)) {
      throw new JobServiceError('INVALID_SCOPES', 'At least one scope ("form" or "mcp") is required.', 400);
    }
    if (params.expiresAt !== undefined) {
      const expMs = Date.parse(params.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= Date.now()) {
        throw new JobServiceError('INVALID_EXPIRY', 'expiresAt must be a future ISO-8601 timestamp.', 400);
      }
    }
    if (
      params.maxInvocations !== undefined &&
      (!Number.isInteger(params.maxInvocations) || params.maxInvocations < 1 || params.maxInvocations > 10_000)
    ) {
      throw new JobServiceError('INVALID_QUOTA', 'maxInvocations must be an integer between 1 and 10000.', 400);
    }
    const bearerToken = `jsvt_${randomBytes(24).toString('base64url')}`;
    const grant: JobServiceCallerGrant = {
      grantId: `jsgr_${randomUUID().slice(0, 12)}`,
      serviceId: svc.serviceId,
      ...(params.tenantId?.trim() ? { tenantId: params.tenantId.trim() } : {}),
      callerId: params.callerId.trim(),
      callerLabel: params.callerLabel?.trim() || params.callerId.trim(),
      tokenSha256: sha256Hex(bearerToken),
      scopes,
      ...(Array.isArray(params.actions) && params.actions.length > 0 ? { actions: [...new Set(params.actions)] } : {}),
      ...(params.audience?.trim() ? { audience: params.audience.trim() } : {}),
      ...(params.expiresAt ? { expiresAt: new Date(Date.parse(params.expiresAt)).toISOString() } : {}),
      ...(params.maxInvocations !== undefined ? { maxInvocations: params.maxInvocations, invocationsUsed: 0 } : {}),
      revoked: false,
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `INSERT INTO job_service_grants (grant_id, service_id, caller_id, token_sha256, revoked, payload, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(grant.grantId, grant.serviceId, grant.callerId, grant.tokenSha256, JSON.stringify(grant), grant.createdAt);
    this.recordAudit(svc.serviceId, params.ownerId, 'caller_granted', {
      grantId: grant.grantId,
      callerId: grant.callerId,
      scopes,
    });
    return { grant: structuredClone(grant), bearerToken };
  }

  revokeCallerAccess(serviceId: string, grantId: string, ownerId: string): JobServiceCallerGrant {
    this.requireOwnerService(serviceId, ownerId);
    const row = this.db
      .prepare('SELECT payload FROM job_service_grants WHERE service_id = ? AND grant_id = ?')
      .get(serviceId, grantId);
    if (!row || typeof row.payload !== 'string') {
      throw new JobServiceError('GRANT_NOT_FOUND', `Grant "${grantId}" not found.`, 404);
    }
    const grant = JSON.parse(row.payload) as JobServiceCallerGrant;
    grant.revoked = true;
    grant.revokedAt = new Date().toISOString();
    this.db
      .prepare('UPDATE job_service_grants SET revoked = 1, revoked_at = ?, payload = ? WHERE grant_id = ?')
      .run(grant.revokedAt, JSON.stringify(grant), grantId);
    this.recordAudit(serviceId, ownerId, 'caller_revoked', { grantId, callerId: grant.callerId });
    return structuredClone(grant);
  }

  authenticateCallerToken(
    bearerToken: string,
    requiredAction?: JobServiceAction,
    audience?: string,
  ): { grant: JobServiceCallerGrant; service: JobServiceRecord } | null {
    const token = bearerToken.trim();
    if (!token) return null;
    const digest = sha256Hex(token);
    const row = this.db
      .prepare('SELECT payload, revoked FROM job_service_grants WHERE token_sha256 = ?')
      .get(digest);
    if (!row || typeof row.payload !== 'string') return null;
    const grant = JSON.parse(row.payload) as JobServiceCallerGrant;
    const a = Buffer.from(grant.tokenSha256, 'hex');
    const b = Buffer.from(digest, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    if (grant.revoked || row.revoked === 1) return null;
    if (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now()) return null;
    if (grant.audience && grant.audience !== (audience?.trim() ?? '')) return null;
    if (requiredAction) {
      if ((requiredAction === 'form' || requiredAction === 'mcp') && !grant.scopes.includes(requiredAction)) return null;
      if (grant.actions && grant.actions.length > 0) {
        if (!grant.actions.includes(requiredAction)) return null;
      }
    }
    const service = this.getService(grant.serviceId);
    if (!service) return null;
    return { grant, service };
  }

  private getDailySpendUsd(serviceId: string, at = new Date().toISOString()): number {
    const dayPrefix = at.slice(0, 10);
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) AS total
         FROM job_service_invocations
         WHERE service_id = ? AND started_at LIKE ?`,
      )
      .get(serviceId, `${dayPrefix}%`);
    return Number(row?.total ?? 0);
  }

  private isCallerGrantActive(
    serviceId: string,
    callerId: string,
    channel: 'form' | 'mcp',
    grantId?: string,
    audience?: string,
  ): boolean {
    if (!grantId) return false;
    const row = this.db.prepare(
      'SELECT payload FROM job_service_grants WHERE service_id=? AND grant_id=? AND caller_id=? AND revoked=0',
    ).get(serviceId, grantId, callerId);
    if (typeof row?.payload !== 'string') return false;
    const grant = JSON.parse(row.payload) as JobServiceCallerGrant;
    if (grant.revoked) return false;
    if (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now()) return false;
    if (grant.audience && grant.audience !== (audience?.trim() ?? '')) return false;
    if (grant.actions && !grant.actions.includes(channel)) return false;
    return grant.scopes.includes(channel);
  }

  /**
   * Single shared execution handler powering BOTH the constrained human submission form
   * AND the authenticated MCP tool. Guarantees revision pinning, idempotency, spend cap
   * enforcement, live revocation re-checks, independent comparator verification, and
   * crash-safe `reconciliation_required` handling.
   */
  async invoke(params: {
    serviceId: string;
    callerId: string;
    grantId?: string;
    audience?: string;
    channel: 'form' | 'mcp';
    idempotencyKey: string;
    input: unknown;
    signal?: AbortSignal;
  }): Promise<{ ok: true; idempotentReplay: boolean; invocation: JobServiceInvocationRecord }> {
    return this.runInvocation(params);
  }

  /** Internal merchant entry point, called only after a durable paid-order claim.
   * The merchant retains buyer authority. No private caller grant is minted. */
  async invokePaidRevision(params: {
    serviceId: string;
    revisionId: string;
    publisherDid: string;
    operationKey: string;
    input: unknown;
    isOrderCurrent: () => boolean;
    signal?: AbortSignal;
  }) {
    if (!params.operationKey?.trim()) throw new JobServiceError('IDEMPOTENCY_KEY_REQUIRED', 'Missing order operation.', 400);
    const order = sha256Hex(params.operationKey);
    return this.runInvocation({
      serviceId: params.serviceId, callerId: 'x402-order:' + order, channel: 'x402',
      idempotencyKey: order, input: params.input, signal: params.signal,
    }, service => service.ownerId === params.publisherDid && service.activeRevisionId === params.revisionId &&
      service.sharingEnabled && !service.paused && params.isOrderCurrent());
  }

  private async runInvocation(params: {
    serviceId: string;
    callerId: string;
    grantId?: string;
    audience?: string;
    channel: 'form' | 'mcp' | 'x402';
    idempotencyKey: string;
    input: unknown;
    signal?: AbortSignal;
  }, paidAccess?: (service: JobServiceRecord) => boolean): Promise<{ ok: true; idempotentReplay: boolean; invocation: JobServiceInvocationRecord }> {
    const authorized = (service: JobServiceRecord): boolean => {
      if (params.channel !== 'x402') return !params.callerId.startsWith('x402-order:') &&
        this.isCallerGrantActive(service.serviceId, params.callerId, params.channel, params.grantId, params.audience);
      try { return paidAccess?.(service) === true; } catch { return false; }
    };
    const idempotencyKey = params.idempotencyKey?.trim();
    if (!idempotencyKey) {
      throw new JobServiceError('IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey is required.', 400);
    }
    const claim = this.atomic(() => {
      const svc = this.requireService(params.serviceId);

      // Live access check (uninvited, expired, wrong-audience, or revoked callers are always rejected before reading/executing).
      if (!authorized(svc)) {
        throw new JobServiceError(
          'SERVICE_ACCESS_REVOKED',
          'Caller is not authorized or grant has been revoked.',
          403,
        );
      }

      // Durable idempotency check FIRST — replays stay pinned to their original revision even after rollback!
      const existingRow = this.db
        .prepare(
          'SELECT payload FROM job_service_invocations WHERE service_id = ? AND caller_id = ? AND idempotency_key = ?',
        )
        .get(svc.serviceId, params.callerId, idempotencyKey);
      if (existingRow && typeof existingRow.payload === 'string') {
        const existing = JSON.parse(existingRow.payload) as JobServiceInvocationRecord;
        if (existing.status === 'in_flight' || existing.status === 'reconciliation_required') {
          throw new JobServiceError(
            'RECONCILIATION_REQUIRED',
            `Invocation "${existing.invocationId}" is ${existing.status}; refusing automatic double-dispatch.`,
            409,
          );
        }
        if (params.channel === 'x402' && (existing.channel !== 'x402' || existing.pinnedRevisionId !== svc.activeRevisionId)) {
          throw new JobServiceError('IDEMPOTENCY_CONFLICT', 'Order already belongs to another revision.', 409);
        }
        const previous = this.requireRevision(svc.serviceId, existing.pinnedRevisionId);
        const replay = validateServiceInputAgainstContract(previous.contract, params.input);
        if (!replay.ok || computeCanonicalInputSha256(replay.value) !== existing.inputSha256) {
          throw new JobServiceError('IDEMPOTENCY_CONFLICT', 'Request key already used with different input.', 409);
        }
        return { replay: existing } as const;
      }

      if (svc.paused) {
        throw new JobServiceError('SERVICE_PAUSED', 'Service is paused by its owner.', 409);
      }
      if (!svc.sharingEnabled || !svc.activeRevisionId) {
        throw new JobServiceError('SERVICE_NOT_ACTIVE', 'Service has no promoted active revision.', 409);
      }

      // Bounded per-grant invocation quota (checked only for new dispatches; replays recover existing outcome).
      if (params.grantId) {
        const gRow = this.db
          .prepare('SELECT payload FROM job_service_grants WHERE service_id = ? AND grant_id = ?')
          .get(svc.serviceId, params.grantId);
        if (typeof gRow?.payload === 'string') {
          const g = JSON.parse(gRow.payload) as JobServiceCallerGrant;
          if (typeof g.maxInvocations === 'number') {
            const used = g.invocationsUsed ?? 0;
            if (used >= g.maxInvocations) {
              throw new JobServiceError('SERVICE_QUOTA_EXCEEDED', 'Caller grant invocation quota reached.', 429);
            }
            g.invocationsUsed = used + 1;
            this.db
              .prepare('UPDATE job_service_grants SET payload = ? WHERE grant_id = ?')
              .run(JSON.stringify(g), g.grantId);
          }
        }
      }

      const rev = this.requireRevision(svc.serviceId, svc.activeRevisionId);
      const validatedInput = validateServiceInputAgainstContract(rev.contract, params.input);
      if (!validatedInput.ok) {
        throw new JobServiceError(validatedInput.code, validatedInput.error, 400);
      }

      // Atomically claim (serviceId, callerId, idempotencyKey) pinned to this exact revision BEFORE calling runner.
      const now = new Date().toISOString();
      const inv: JobServiceInvocationRecord = {
        invocationId: `jsinv_${randomUUID().slice(0, 12)}`,
        serviceId: svc.serviceId,
        callerId: params.callerId,
        idempotencyKey,
        channel: params.channel,
        pinnedRevisionId: rev.revisionId,
        pinnedJobDefinitionSha256: rev.jobDefinitionSha256,
        status: 'in_flight',
        inputSha256: computeCanonicalInputSha256(validatedInput.value),
        redactedInputPreview: redactJsonValue(validatedInput.value),
        checksPassed: 0,
        checksTotal: rev.contract.checks.length,
        costUsd: 0,
        costSource: 'unknown',
        startedAt: now,
      };

      this.reserve(svc, inv);
      return { svc, inv, rev, validatedInput } as const;
    });
    if (claim.replay !== undefined) return { ok: true, idempotentReplay: true, invocation: claim.replay };
    const { svc, inv, rev, validatedInput } = claim;

    let execOut: JobServiceExecutionOutput;
    try {
      execOut = await this.executor.execute({
        service: svc,
        revision: rev,
        input: validatedInput.value,
        channel: params.channel,
        signal: params.signal,
      });
    } catch (err) {
      inv.status = 'reconciliation_required';
      inv.failureCode = err instanceof JobServiceError ? err.code : 'RUNNER_EXECUTION_INTERRUPTED';
      inv.failureReason = 'Runner interrupted. Owner reconciliation required.';
      inv.completedAt = new Date().toISOString();
      this.atomic(() => {
        if (this.pending(inv)) this.saveInvocation(inv);
      });
      throw new JobServiceError(
        'RECONCILIATION_REQUIRED',
        `Execution interrupted (${inv.failureCode}); review before retrying to avoid duplicate dispatch.`,
        409,
      );
    }

    this.account(inv, execOut);
    const failure = this.atomic(() => {
      if (!this.pending(inv)) {
        // A concurrent owner decision is terminal. Only reconcile its cost.
        const row = this.db.prepare('SELECT payload FROM job_service_invocations WHERE invocation_id=?').get(inv.invocationId);
        const terminal = JSON.parse(String(row?.payload)) as JobServiceInvocationRecord;
        this.account(terminal, execOut);
        this.saveInvocation(terminal);
        return new JobServiceError('INVOCATION_ALREADY_RESOLVED', 'Owner resolved this invocation.', 409);
      }
      // Re-check live revocation/pause before committing the result.
      const latestSvc = this.requireService(svc.serviceId);
      if (latestSvc.paused || !authorized(latestSvc)) {
        inv.status = 'failed';
        inv.failureCode = latestSvc.paused ? 'SERVICE_PAUSED' : 'SERVICE_ACCESS_REVOKED';
        inv.failureReason = latestSvc.paused
          ? 'Service was paused before result commit.'
          : 'Caller access was revoked before result commit.';
        inv.completedAt = new Date().toISOString();
        this.saveInvocation(inv);
        return new JobServiceError(inv.failureCode, inv.failureReason, latestSvc.paused ? 409 : 403);
      }

      try {
        const verified = verifyServiceSubmission({
          contract: rev.contract,
          input: validatedInput.value,
          submission: execOut.submission,
          observedActions: execOut.observedActions,
        });

        const costUsd = inv.costUsd;
        const report = redactJsonValue(execOut.submission);
        inv.redactedOutput = Object.fromEntries(rev.contract.outputSchema
          .filter(field => Object.hasOwn(report, field.name))
          .map(field => [field.name, report[field.name]]));
        inv.checks = verified.checks;
        inv.checksPassed = verified.checksPassed;
        inv.checksTotal = verified.checksTotal;
        inv.completedAt = new Date().toISOString();

        if (costUsd > svc.payerPolicy.spendCapPerCallUsd) {
          inv.status = 'failed';
          inv.failureCode = 'SERVICE_SPEND_CAP_EXCEEDED';
          inv.failureReason = `Reported call cost ($${costUsd.toFixed(4)}) exceeded per-call cap ($${svc.payerPolicy.spendCapPerCallUsd.toFixed(2)}).`;
        } else if (!verified.passed) {
          inv.status = 'failed';
          inv.failureCode = 'VERIFICATION_FAILED';
          inv.failureReason = verified.failedRequired.map((c) => `${c.label}: ${c.detail}`).join('; ').slice(0, 300);
        } else if (verified.mustPause) {
          inv.status = 'paused_for_evidence';
        } else {
          inv.status = 'committed';
        }

      } catch {
        inv.status = 'failed';
        inv.failureCode = 'VERIFICATION_FAILED';
        inv.completedAt = new Date().toISOString();
      }
      if (inv.status === 'failed') delete inv.redactedOutput;
      this.saveInvocation(inv);
      return null;
    });
    if (failure) throw failure;
    return { ok: true, idempotentReplay: false, invocation: structuredClone(inv) };
  }

  private pending(inv: JobServiceInvocationRecord): boolean {
    return this.db.prepare('SELECT status FROM job_service_invocations WHERE invocation_id=?')
      .get(inv.invocationId)?.status === 'in_flight';
  }

  resolveInvocation(params: {
    serviceId: string;
    invocationId: string;
    ownerId: string;
    resolution: 'mark_failed' | 'mark_aborted';
    note?: string;
  }): JobServiceInvocationRecord {
    return this.atomic(() => {
      this.requireOwnerService(params.serviceId, params.ownerId);
      const row = this.db
        .prepare('SELECT payload FROM job_service_invocations WHERE service_id = ? AND invocation_id = ?')
        .get(params.serviceId, params.invocationId);
      if (!row || typeof row.payload !== 'string') {
        throw new JobServiceError('INVOCATION_NOT_FOUND', `Invocation "${params.invocationId}" not found.`, 404);
      }
      const inv = JSON.parse(row.payload) as JobServiceInvocationRecord;
      if (inv.status !== 'in_flight' && inv.status !== 'reconciliation_required') {
        throw new JobServiceError('INVOCATION_ALREADY_RESOLVED', `Invocation is already ${inv.status}.`, 409);
      }
      inv.status = 'failed';
      inv.failureCode = params.resolution === 'mark_aborted' ? 'RECONCILED_ABORTED' : 'RECONCILED_FAILED';
      inv.failureReason = 'Resolved by service owner after interruption.';
      inv.completedAt = new Date().toISOString();
      this.saveInvocation(inv);
      this.recordAudit(params.serviceId, params.ownerId, 'invocation_reconciled', {
        invocationId: inv.invocationId,
        resolution: params.resolution,
        note: redactSensitiveText(params.note ?? '').text.slice(0, 300),
      });
      return structuredClone(inv);
    });
  }

  createComparison(params: {
    serviceId: string;
    callerId: string;
    baselineInvocationId: string;
    revisedInvocationId: string;
    assumptionSummary: string;
  }): JobServiceDecisionComparison {
    const invocations = this.listInvocations(params.serviceId);
    const baseline = invocations.find((i) => i.invocationId === params.baselineInvocationId);
    const revised = invocations.find((i) => i.invocationId === params.revisedInvocationId);
    if (!baseline || !revised || baseline.callerId !== revised.callerId ||
        baseline.callerId !== params.callerId ||
        ![baseline, revised].every(row => row.status === 'committed' || row.status === 'paused_for_evidence')) {
      throw new JobServiceError('INVOCATION_NOT_FOUND', 'Both baseline and revised invocation IDs must exist.', 404);
    }
    const comparison = compareServiceInvocations({
      comparisonId: `jscmp_${randomUUID().slice(0, 12)}`,
      baseline,
      revised,
      assumptionSummary: params.assumptionSummary,
    });
    this.db
      .prepare(
        `INSERT INTO job_service_comparisons (comparison_id, service_id, caller_id, payload, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(comparison.comparisonId, comparison.serviceId, comparison.callerId, JSON.stringify(comparison), comparison.createdAt);
    return comparison;
  }

  getServiceMetrics(serviceId: string, ownerId: string): JobServiceMetrics {
    const svc = this.requireOwnerService(serviceId, ownerId);
    const rows = this.listInvocations(serviceId);
    const external = rows.filter((r) => r.callerId !== ownerId);
    const distinctInputs = new Set(external.map((r) => r.inputSha256));
    const firstExt = external.length > 0 ? external[external.length - 1].startedAt : null;
    const creatorInterventionsRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM job_service_audit
         WHERE service_id = ? AND event_kind IN ('service_paused', 'service_rolled_back', 'invocation_reconciled')`,
      )
      .get(serviceId);
    return {
      serviceId,
      totalExternalInvocations: external.length,
      committedCount: external.filter((r) => r.status === 'committed').length,
      pausedForEvidenceCount: external.filter((r) => r.status === 'paused_for_evidence').length,
      failedCount: external.filter((r) => r.status === 'failed').length,
      reconciliationRequiredCount: external.filter((r) => r.status === 'reconciliation_required').length,
      distinctInputCount: distinctInputs.size,
      repeatUseCount: Math.max(0, external.length - 1),
      firstExternalUseAt: firstExt,
      timeToFirstExternalUseMs: firstExt
        ? Math.max(0, Date.parse(firstExt) - Date.parse(svc.createdAt))
        : null,
      creatorInterventions: Number(creatorInterventionsRow?.cnt ?? 0),
      dailySpendUsd: this.getDailySpendUsd(serviceId),
    };
  }
}
