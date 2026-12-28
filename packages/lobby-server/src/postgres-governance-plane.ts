// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 53 / Sprint 53.0.3 (P15) — Transactional Multi-Worker Governance Plane
 * (PostgreSQL 16+ with `pg_advisory_xact_lock` + `SELECT ... FOR UPDATE`, alongside
 * SQLite WAL parity via `node:sqlite`).
 *
 * Enforces identically across PostgreSQL 16+ and SQLite WAL:
 * 1. Fail-closed model pricing (`403 model_unpriced`) before opening any reservation.
 * 2. Atomic multi-worker monetary budget reservation (`429 budget_exceeded`): two concurrent
 *    workers racing for the last `$0.50` of a `$1.00` cap result in strictly 1 reservation
 *    (`201`) and 1 atomic `429 budget_exceeded`.
 * 3. Unknown-outcome reconciliation lock (`409 RECONCILIATION_REQUIRED`): interrupted external
 *    calls keep reserved funds locked until explicitly reconciled (`settled` or `released`).
 * 4. Single-use `DecisionReceipt` replay defense (`409 RECEIPT_REPLAYED`) under concurrent race.
 * 5. End-to-end prompt & OTLP trace regional residency (`403 RESIDENCY_VIOLATION`).
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { computePgAdvisoryLockKey, type PgQueryClient } from './postgres-store.js';

// A durable reservation and its dispatch ticket are committed together. A claim
// is never reissued on timeout. Resolve unknown external outcomes first.
const OUTBOX_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_os_gov_outbox (
  reservation_id TEXT PRIMARY KEY REFERENCES agent_os_gov_reservations(reservation_id),
  provider_region TEXT NOT NULL,
  input_rate BIGINT NOT NULL,
  output_rate BIGINT NOT NULL,
  claimed_by TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_os_gov_tenant_operation
  ON agent_os_gov_reservations (tenant_id, operation_id);
CREATE UNIQUE INDEX IF NOT EXISTS agent_os_gov_receipt_request
  ON agent_os_gov_consumed_receipts (request_id);
`;

export const POSTGRES_GOVERNANCE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_os_gov_model_pricing (
  model_id TEXT PRIMARY KEY,
  input_micro_usd_per_1k BIGINT NOT NULL CHECK (input_micro_usd_per_1k >= 0),
  output_micro_usd_per_1k BIGINT NOT NULL CHECK (output_micro_usd_per_1k >= 0),
  provider_region TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_os_gov_budgets (
  budget_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  cap_micro_usd BIGINT NOT NULL CHECK (cap_micro_usd >= 0),
  spent_micro_usd BIGINT NOT NULL DEFAULT 0 CHECK (spent_micro_usd >= 0),
  reserved_micro_usd BIGINT NOT NULL DEFAULT 0 CHECK (reserved_micro_usd >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (spent_micro_usd + reserved_micro_usd <= cap_micro_usd)
);

CREATE TABLE IF NOT EXISTS agent_os_gov_reservations (
  reservation_id TEXT PRIMARY KEY,
  budget_id TEXT NOT NULL REFERENCES agent_os_gov_budgets(budget_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_region TEXT NOT NULL,
  reserved_micro_usd BIGINT NOT NULL CHECK (reserved_micro_usd >= 0),
  settled_micro_usd BIGINT NOT NULL DEFAULT 0 CHECK (settled_micro_usd >= 0),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released', 'unknown_outcome')),
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_os_gov_consumed_receipts (
  payload_digest TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  signer_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_os_gov_residency_policies (
  tenant_id TEXT PRIMARY KEY,
  allowed_regions JSONB NOT NULL,
  require_prompt_redaction_in_traces BOOLEAN NOT NULL DEFAULT TRUE,
  allowed_collector_hosts JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
${OUTBOX_SCHEMA}
`.trim();

export interface ModelPricingSpec {
  modelId: string;
  /** Micro-USD per 1,000 input tokens (1 USD = 1,000,000 micro-USD). */
  inputMicroUsdPer1k: number;
  /** Micro-USD per 1,000 output tokens. */
  outputMicroUsdPer1k: number;
  providerRegion: string;
}

export interface TenantResidencyPolicy {
  tenantId: string;
  allowedRegions: string[];
  requirePromptRedactionInTraces: boolean;
  allowedCollectorHosts: string[];
}

export interface ReserveModelCallInput {
  budgetId: string;
  tenantId: string;
  workerId: string;
  operationId: string;
  modelId: string;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  promptRegion: string;
  /** Optional explicit override delay in ms inside transaction lock for contention testing only (0 in production). */
  lockHoldMsForTest?: number;
}

export type ReserveModelCallResult =
  | {
      ok: true;
      status: 201;
      reservationId: string;
      operationId: string;
      reservedMicroUsd: number;
      remainingMicroUsd: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 409 | 429;
      code:
        | 'INVALID_INPUT'
        | 'model_unpriced'
        | 'budget_exceeded'
        | 'RESIDENCY_VIOLATION'
        | 'RECONCILIATION_REQUIRED'
        | 'DUPLICATE_OPERATION_ID';
      error: string;
    };

export type SettleOrReconcileResult =
  | {
      ok: true;
      status: 200;
      operationId: string;
      finalStatus: 'settled' | 'released' | 'unknown_outcome';
      spentMicroUsd: number;
      reservedMicroUsd: number;
    }
  | {
      ok: false;
      status: 400 | 404 | 409;
      code: 'RESERVATION_NOT_FOUND' | 'ALREADY_SETTLED' | 'INVALID_TRANSITION' | 'ACTUAL_EXCEEDS_CAP';
      error: string;
    };

export type ConsumeReceiptResult =
  | { ok: true; status: 200; payloadDigest: string; workerId: string }
  | { ok: false; status: 409; code: 'RECEIPT_REPLAYED'; error: string };

export interface BudgetSnapshot {
  budgetId: string;
  tenantId: string;
  capMicroUsd: number;
  spentMicroUsd: number;
  reservedMicroUsd: number;
  remainingMicroUsd: number;
}

export interface DispatchClaim {
  tenantId: string;
  budgetId: string;
  operationId: string;
  workerId: string;
}

export interface OpenDispatch {
  operationId: string;
  budgetId: string;
  modelId: string;
  promptRegion: string;
  providerRegion: string;
  claimedBy: string | null;
  status: 'reserved' | 'unknown_outcome';
}

// Persist only references and routing metadata. Prompts stay in the authorized tenant store.
const OPEN_DISPATCHES = `SELECT r.operation_id AS "operationId", r.budget_id AS "budgetId",
  r.model_id AS "modelId", r.prompt_region AS "promptRegion", o.provider_region AS "providerRegion",
  o.claimed_by AS "claimedBy", r.status
  FROM agent_os_gov_outbox o JOIN agent_os_gov_reservations r ON r.reservation_id = o.reservation_id
  WHERE r.status IN ('reserved','unknown_outcome') AND r.tenant_id = `;

export interface GovernancePlane {
  listOpenDispatches(tenantId: string, afterOperationId?: string): Promise<OpenDispatch[]>;
  claimDispatch(input: DispatchClaim): Promise<boolean>;
  readonly backend: 'postgres' | 'sqlite';
  initializeSchema(): Promise<void>;
  upsertModelPricing(spec: ModelPricingSpec): Promise<void>;
  createOrResetBudget(input: { budgetId: string; tenantId: string; capMicroUsd: number }): Promise<void>;
  setTenantResidencyPolicy(policy: TenantResidencyPolicy): Promise<void>;
  getTenantResidencyPolicy(tenantId: string): Promise<TenantResidencyPolicy | null>;
  getBudgetSnapshot(budgetId: string, tenantId: string): Promise<BudgetSnapshot | null>;
  reserveModelCall(input: ReserveModelCallInput): Promise<ReserveModelCallResult>;
  settleReservation(input: { tenantId: string; budgetId: string; operationId: string; actualMicroUsd?: number }): Promise<SettleOrReconcileResult>;
  markUnknownOutcome(input: { tenantId: string; budgetId: string; operationId: string; reason: string }): Promise<SettleOrReconcileResult>;
  reconcileUnknownOutcome(input: { tenantId: string;
    budgetId: string;
    operationId: string;
    outcome: 'settled' | 'released';
    actualMicroUsd?: number;
  }): Promise<SettleOrReconcileResult>;
  consumeDecisionReceipt(input: {
    payloadDigest: string;
    requestId: string;
    signerId: string;
    workerId: string;
  }): Promise<ConsumeReceiptResult>;
}

/**
 * Minimal pool interface matching `pg.Pool` so every concurrent worker gets its own
 * dedicated PostgreSQL connection/session for true transactional isolation.
 */
export interface PgConnectionPoolLike {
  connect(): Promise<PgQueryClient & { release(): void }>;
}

export function computeEstimatedMicroUsd(
  pricing: { inputMicroUsdPer1k: number; outputMicroUsdPer1k: number },
  estimatedInputTokens: number,
  estimatedOutputTokens: number,
): number {
  const fields = [estimatedInputTokens, estimatedOutputTokens, pricing.inputMicroUsdPer1k, pricing.outputMicroUsdPer1k];
  if (!fields.every(validatePositiveInt)) throw new Error('INVALID_MODEL_COST');
  const units = BigInt(estimatedInputTokens) * BigInt(pricing.inputMicroUsdPer1k)
    + BigInt(estimatedOutputTokens) * BigInt(pricing.outputMicroUsdPer1k);
  const cost = (units + 999n) / 1000n;
  if (cost > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('MODEL_COST_OUT_OF_RANGE');
  return Number(cost);
}

function validatePolicy(p: TenantResidencyPolicy): void {
  if (!p.tenantId.trim() || !p.allowedRegions.length || p.allowedRegions.some(r => !r.trim())
    || typeof p.requirePromptRedactionInTraces !== 'boolean' || !Array.isArray(p.allowedCollectorHosts)
    || p.allowedCollectorHosts.some(h => typeof h !== 'string' || !h.trim())) throw new Error('INVALID_RESIDENCY_POLICY');
}

function validReservation(r: ReserveModelCallInput): boolean {
  return [r.tenantId, r.budgetId, r.operationId, r.workerId, r.modelId, r.promptRegion]
    .every(x => typeof x === 'string' && !!x.trim()) && validatePositiveInt(r.estimatedInputTokens)
    && validatePositiveInt(r.estimatedOutputTokens) && (r.estimatedInputTokens > 0 || r.estimatedOutputTokens > 0);
}

function requireReceiptKey(input: { payloadDigest: string; requestId: string; signerId: string; workerId: string }) {
  if (!/^[0-9a-f]{64}$/i.test(input.payloadDigest) || !input.requestId.trim()
    || !input.signerId.trim() || !input.workerId.trim()) throw new Error('INVALID_RECEIPT_KEY');
}

function invalidTransition(): SettleOrReconcileResult {
  return { ok: false, status: 400, code: 'INVALID_TRANSITION', error: 'Invalid outcome or amount.' };
}

function normalizeRegion(raw: string): string {
  return String(raw ?? '').trim().toLowerCase();
}

function validatePositiveInt(n: number): boolean {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

/**
 * Authoritative multi-worker PostgreSQL 16+ governance plane.
 * Every concurrent operation acquires a dedicated client from `pool`, starts a transaction,
 * acquires `pg_advisory_xact_lock` + `SELECT ... FOR UPDATE`, enforces invariants atomically,
 * and commits or rolls back cleanly.
 */
export class PostgresGovernancePlane implements GovernancePlane {
  readonly backend = 'postgres' as const;

  constructor(private readonly pool: PgConnectionPoolLike) {}

  async initializeSchema(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(POSTGRES_GOVERNANCE_SCHEMA_SQL);
    } finally {
      client.release();
    }
  }

  async upsertModelPricing(spec: ModelPricingSpec): Promise<void> {
    spec = { ...spec };
    if (!spec.providerRegion.trim() || !spec.modelId.trim() || !validatePositiveInt(spec.inputMicroUsdPer1k) || !validatePositiveInt(spec.outputMicroUsdPer1k)) {
      throw new Error('INVALID_MODEL_PRICING');
    }
    const client = await this.pool.connect();
    try {
      await client.query(
        `INSERT INTO agent_os_gov_model_pricing (model_id, input_micro_usd_per_1k, output_micro_usd_per_1k, provider_region, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (model_id) DO UPDATE
         SET input_micro_usd_per_1k = EXCLUDED.input_micro_usd_per_1k,
             output_micro_usd_per_1k = EXCLUDED.output_micro_usd_per_1k,
             provider_region = EXCLUDED.provider_region,
             updated_at = NOW()`,
        [spec.modelId.trim(), spec.inputMicroUsdPer1k, spec.outputMicroUsdPer1k, normalizeRegion(spec.providerRegion)],
      );
    } finally {
      client.release();
    }
  }

  async createOrResetBudget(input: { budgetId: string; tenantId: string; capMicroUsd: number }): Promise<void> {
    input = { ...input };
    if (!input.budgetId.trim() || !input.tenantId.trim() || !validatePositiveInt(input.capMicroUsd)) {
      throw new Error('INVALID_BUDGET_SPEC');
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [computePgAdvisoryLockKey(`gov-budget:${input.budgetId.trim()}`)]);
      const result = await client.query(
        `INSERT INTO agent_os_gov_budgets AS b (budget_id, tenant_id, cap_micro_usd)
         VALUES ($1, $2, $3)
         ON CONFLICT (budget_id) DO UPDATE SET cap_micro_usd = EXCLUDED.cap_micro_usd, updated_at = NOW()
         WHERE b.tenant_id = EXCLUDED.tenant_id AND b.spent_micro_usd + b.reserved_micro_usd <= EXCLUDED.cap_micro_usd
         RETURNING budget_id`, [input.budgetId.trim(), input.tenantId.trim(), input.capMicroUsd]);
      if (!result.rows.length) throw new Error('BUDGET_OWNER_OR_COMMITMENT_CONFLICT');
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async setTenantResidencyPolicy(policy: TenantResidencyPolicy): Promise<void> {
    policy = structuredClone(policy);
    validatePolicy(policy);
    const client = await this.pool.connect();
    try {
      await client.query(
        `INSERT INTO agent_os_gov_residency_policies
           (tenant_id, allowed_regions, require_prompt_redaction_in_traces, allowed_collector_hosts, updated_at)
         VALUES ($1, $2::jsonb, $3, $4::jsonb, NOW())
         ON CONFLICT (tenant_id) DO UPDATE
         SET allowed_regions = EXCLUDED.allowed_regions,
             require_prompt_redaction_in_traces = EXCLUDED.require_prompt_redaction_in_traces,
             allowed_collector_hosts = EXCLUDED.allowed_collector_hosts,
             updated_at = NOW()`,
        [
          policy.tenantId.trim(),
          JSON.stringify(policy.allowedRegions.map(normalizeRegion)),
          Boolean(policy.requirePromptRedactionInTraces),
          JSON.stringify(policy.allowedCollectorHosts.map((h) => h.trim().toLowerCase())),
        ],
      );
    } finally {
      client.release();
    }
  }

  async getTenantResidencyPolicy(tenantId: string): Promise<TenantResidencyPolicy | null> {
    const client = await this.pool.connect();
    try {
      const res = await client.query<{
        tenant_id: string;
        allowed_regions: string[] | string;
        require_prompt_redaction_in_traces: boolean;
        allowed_collector_hosts: string[] | string;
      }>(
        `SELECT tenant_id, allowed_regions, require_prompt_redaction_in_traces, allowed_collector_hosts
         FROM agent_os_gov_residency_policies WHERE tenant_id = $1`,
        [tenantId.trim()],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        tenantId: row.tenant_id,
        allowedRegions: typeof row.allowed_regions === 'string' ? JSON.parse(row.allowed_regions) : row.allowed_regions,
        requirePromptRedactionInTraces: Boolean(row.require_prompt_redaction_in_traces),
        allowedCollectorHosts:
          typeof row.allowed_collector_hosts === 'string'
            ? JSON.parse(row.allowed_collector_hosts)
            : row.allowed_collector_hosts,
      };
    } finally {
      client.release();
    }
  }

  async getBudgetSnapshot(budgetId: string, tenantId: string): Promise<BudgetSnapshot | null> {
    const client = await this.pool.connect();
    try {
      const res = await client.query<{
        budget_id: string;
        tenant_id: string;
        cap_micro_usd: string | number;
        spent_micro_usd: string | number;
        reserved_micro_usd: string | number;
      }>(
        `SELECT budget_id, tenant_id, cap_micro_usd, spent_micro_usd, reserved_micro_usd
         FROM agent_os_gov_budgets WHERE budget_id = $1 AND tenant_id = $2`,
        [budgetId.trim(), tenantId.trim()],
      );
      const row = res.rows[0];
      if (!row) return null;
      const cap = Number(row.cap_micro_usd);
      const spent = Number(row.spent_micro_usd);
      const reserved = Number(row.reserved_micro_usd);
      return {
        budgetId: row.budget_id,
        tenantId: row.tenant_id,
        capMicroUsd: cap,
        spentMicroUsd: spent,
        reservedMicroUsd: reserved,
        remainingMicroUsd: Math.max(0, cap - spent - reserved),
      };
    } finally {
      client.release();
    }
  }

  async reserveModelCall(input: ReserveModelCallInput): Promise<ReserveModelCallResult> {
    input = { ...input };
    if (!validReservation(input)) {
      return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'Invalid reservation request parameters.' };
    }

    const promptRegion = normalizeRegion(input.promptRegion);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Blocking transaction-scoped advisory lock serializes competing workers on this budget_id!
      const lockKey = computePgAdvisoryLockKey(`gov-budget:${input.budgetId.trim()}`);
      await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

      // 1. Residency policy check (fail closed before model call or reservation)
      const resPol = await client.query<{ allowed_regions: string[] | string }>(
        'SELECT allowed_regions FROM agent_os_gov_residency_policies WHERE tenant_id = $1 FOR SHARE',
        [input.tenantId.trim()],
      );
      if (!resPol.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, status: 403, code: 'RESIDENCY_VIOLATION', error: 'No active tenant policy.' };
      }
      if (resPol.rows[0]) {
        const allowed: string[] =
          typeof resPol.rows[0].allowed_regions === 'string'
            ? JSON.parse(resPol.rows[0].allowed_regions)
            : resPol.rows[0].allowed_regions;
        if (!allowed.map(normalizeRegion).includes(promptRegion)) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            status: 403,
            code: 'RESIDENCY_VIOLATION',
            error: `Prompt region "${promptRegion}" violates tenant "${input.tenantId}" residency policy (${allowed.join(', ')}).`,
          };
        }
      }

      // 2. Fail-closed model pricing lookup (`403 model_unpriced`)
      const priceRes = await client.query<{
        input_micro_usd_per_1k: string | number;
        output_micro_usd_per_1k: string | number;
        provider_region: string;
      }>(
        'SELECT input_micro_usd_per_1k, output_micro_usd_per_1k, provider_region FROM agent_os_gov_model_pricing WHERE model_id = $1 FOR SHARE',
        [input.modelId.trim()],
      );
      const priceRow = priceRes.rows[0];
      if (!priceRow) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          status: 403,
          code: 'model_unpriced',
          error: `Model "${input.modelId}" has no authoritative pricing table entry (403 model_unpriced).`,
        };
      }

      // Also enforce provider region residency when tenant policy exists
      if (resPol.rows[0]) {
        const allowed: string[] =
          typeof resPol.rows[0].allowed_regions === 'string'
            ? JSON.parse(resPol.rows[0].allowed_regions)
            : resPol.rows[0].allowed_regions;
        const provReg = normalizeRegion(priceRow.provider_region);
        if (!allowed.map(normalizeRegion).includes(provReg)) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            status: 403,
            code: 'RESIDENCY_VIOLATION',
            error: `Model "${input.modelId}" provider region "${provReg}" violates tenant residency policy (${allowed.join(', ')}).`,
          };
        }
      }

      const costMicroUsd = computeEstimatedMicroUsd(
        {
          inputMicroUsdPer1k: Number(priceRow.input_micro_usd_per_1k),
          outputMicroUsdPer1k: Number(priceRow.output_micro_usd_per_1k),
        },
        input.estimatedInputTokens,
        input.estimatedOutputTokens,
      );

      // 3. Check for existing operationId or unknown_outcome reconciliation block
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [53, computePgAdvisoryLockKey(input.operationId.trim())]);
      const existingOp = await client.query<{ status: string; tenant_id: string; budget_id: string }>(
        'SELECT status, tenant_id, budget_id FROM agent_os_gov_reservations WHERE operation_id = $1 AND tenant_id = $2',
        [input.operationId.trim(), input.tenantId.trim()],
      );
      if (existingOp.rows[0]) {
        await client.query('ROLLBACK');
        if (existingOp.rows[0].tenant_id === input.tenantId.trim() && existingOp.rows[0].budget_id === input.budgetId.trim() && existingOp.rows[0].status === 'unknown_outcome') {
          return {
            ok: false,
            status: 409,
            code: 'RECONCILIATION_REQUIRED',
            error: `Operation "${input.operationId}" has unknown external outcome and must be reconciled before retry.`,
          };
        }
        return {
          ok: false,
          status: 409,
          code: 'DUPLICATE_OPERATION_ID',
          error: 'Operation already recorded.',
        };
      }

      // 4. Lock budget row (`SELECT ... FOR UPDATE`) and enforce cap atomically
      const bRes = await client.query<{
        tenant_id: string;
        cap_micro_usd: string | number;
        spent_micro_usd: string | number;
        reserved_micro_usd: string | number;
      }>(
        'SELECT tenant_id, cap_micro_usd, spent_micro_usd, reserved_micro_usd FROM agent_os_gov_budgets WHERE budget_id = $1 FOR UPDATE',
        [input.budgetId.trim()],
      );
      const bRow = bRes.rows[0];
      if (!bRow || bRow.tenant_id !== input.tenantId.trim()) {
        await client.query('ROLLBACK');
        return { ok: false, status: 403, code: 'INVALID_INPUT', error: 'Budget not found for tenant.' };
      }

      if (input.lockHoldMsForTest && input.lockHoldMsForTest > 0) {
        await new Promise((r) => setTimeout(r, Math.min(200, input.lockHoldMsForTest!)));
      }

      const cap = Number(bRow.cap_micro_usd);
      const spent = Number(bRow.spent_micro_usd);
      const reserved = Number(bRow.reserved_micro_usd);
      if (costMicroUsd > cap - spent - reserved) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          status: 429,
          code: 'budget_exceeded',
          error: `Reservation of ${costMicroUsd} micro-USD exceeds remaining budget (${cap - spent - reserved} micro-USD of ${cap}).`,
        };
      }

      const reservationId = `resv_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      await client.query(
        'UPDATE agent_os_gov_budgets SET reserved_micro_usd = reserved_micro_usd + $2, updated_at = NOW() WHERE budget_id = $1',
        [input.budgetId.trim(), costMicroUsd],
      );
      await client.query(
        `INSERT INTO agent_os_gov_reservations
           (reservation_id, budget_id, tenant_id, worker_id, operation_id, model_id, prompt_region, reserved_micro_usd, settled_micro_usd, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 'reserved')`,
        [
          reservationId,
          input.budgetId.trim(),
          input.tenantId.trim(),
          input.workerId.trim(),
          input.operationId.trim(),
          input.modelId.trim(),
          promptRegion,
          costMicroUsd,
        ],
      );

      await client.query(
        `INSERT INTO agent_os_gov_outbox (reservation_id,provider_region,input_rate,output_rate)
         VALUES ($1,$2,$3,$4)`,
        [reservationId, priceRow.provider_region, priceRow.input_micro_usd_per_1k, priceRow.output_micro_usd_per_1k]);
      await client.query('COMMIT');
      return {
        ok: true,
        status: 201,
        reservationId,
        operationId: input.operationId.trim(),
        reservedMicroUsd: costMicroUsd,
        remainingMicroUsd: cap - spent - reserved - costMicroUsd,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async listOpenDispatches(tenantId: string, afterOperationId = ''): Promise<OpenDispatch[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<OpenDispatch & Record<string, unknown>>(
        OPEN_DISPATCHES + '$1 AND r.operation_id > $2 ORDER BY r.operation_id LIMIT 100',
        [tenantId.trim(), afterOperationId]);
      return result.rows;
    } finally { client.release(); }
  }

  async claimDispatch(input: DispatchClaim): Promise<boolean> {
    input = { ...input };
    if (!input.workerId.trim()) return false;
    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `UPDATE agent_os_gov_outbox AS o SET claimed_by = $4
         WHERE o.claimed_by IS NULL AND o.reservation_id IN (
           SELECT r.reservation_id FROM agent_os_gov_reservations r
           JOIN agent_os_gov_residency_policies p ON p.tenant_id = r.tenant_id
           JOIN agent_os_gov_model_pricing m ON m.model_id = r.model_id
           WHERE r.tenant_id = $1 AND r.budget_id = $2 AND r.operation_id = $3 AND r.status = 'reserved'
             AND p.allowed_regions ? r.prompt_region AND p.allowed_regions ? m.provider_region
             AND o.provider_region = m.provider_region AND o.input_rate = m.input_micro_usd_per_1k
             AND o.output_rate = m.output_micro_usd_per_1k FOR UPDATE OF r FOR SHARE OF p,m)
         RETURNING o.reservation_id`,
        [input.tenantId.trim(), input.budgetId.trim(), input.operationId.trim(), input.workerId.trim()]);
      return result.rows.length === 1;
    } finally { client.release(); }
  }

  async settleReservation(input: { tenantId: string;
    budgetId: string;
    operationId: string;
    actualMicroUsd?: number;
  }): Promise<SettleOrReconcileResult> {
    input = { ...input };
    if (input.actualMicroUsd !== undefined && !validatePositiveInt(input.actualMicroUsd)) return invalidTransition();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [computePgAdvisoryLockKey(`gov-budget:${input.budgetId.trim()}`)]);

      const rRes = await client.query<{ status: string; reserved_micro_usd: string | number }>(
        'SELECT status, reserved_micro_usd FROM agent_os_gov_reservations WHERE budget_id = $1 AND operation_id = $2 AND tenant_id = $3 FOR UPDATE',
        [input.budgetId.trim(), input.operationId.trim(), input.tenantId.trim()],
      );
      const rRow = rRes.rows[0];
      if (!rRow) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, code: 'RESERVATION_NOT_FOUND', error: 'Reservation not found.' };
      }
      if (rRow.status === 'settled') {
        await client.query('ROLLBACK');
        return { ok: false, status: 409, code: 'ALREADY_SETTLED', error: 'Reservation already settled (zero double-settle).' };
      }
      if (rRow.status !== 'reserved') {
        await client.query('ROLLBACK');
        return { ok: false, status: 409, code: 'INVALID_TRANSITION', error: `Cannot settle reservation in status "${rRow.status}".` };
      }

      const reservedAmt = Number(rRow.reserved_micro_usd);
      const settleAmt = input.actualMicroUsd !== undefined ? input.actualMicroUsd : reservedAmt;
      if (!validatePositiveInt(settleAmt)) {
        await client.query('ROLLBACK');
        return { ok: false, status: 400, code: 'INVALID_TRANSITION', error: 'Invalid actualMicroUsd.' };
      }

      const bRes = await client.query<{ cap_micro_usd: string | number; spent_micro_usd: string | number; reserved_micro_usd: string | number }>(
        'SELECT cap_micro_usd, spent_micro_usd, reserved_micro_usd FROM agent_os_gov_budgets WHERE budget_id = $1 FOR UPDATE',
        [input.budgetId.trim()],
      );
      const bRow = bRes.rows[0]!;
      const cap = Number(bRow.cap_micro_usd);
      const nextReserved = Number(bRow.reserved_micro_usd) - reservedAmt;
      const nextSpent = Number(bRow.spent_micro_usd) + settleAmt;
      if (nextReserved < 0 || nextSpent + nextReserved > cap) {
        await client.query('ROLLBACK');
        return { ok: false, status: 409, code: 'ACTUAL_EXCEEDS_CAP', error: 'Settled actual cost exceeds budget cap.' };
      }

      await client.query(
        'UPDATE agent_os_gov_budgets SET spent_micro_usd = $2, reserved_micro_usd = $3, updated_at = NOW() WHERE budget_id = $1',
        [input.budgetId.trim(), nextSpent, nextReserved],
      );
      await client.query(
        `UPDATE agent_os_gov_reservations SET status = 'settled', settled_micro_usd = $3, updated_at = NOW()
         WHERE budget_id = $1 AND operation_id = $2`,
        [input.budgetId.trim(), input.operationId.trim(), settleAmt],
      );
      await client.query('COMMIT');
      return {
        ok: true,
        status: 200,
        operationId: input.operationId.trim(),
        finalStatus: 'settled',
        spentMicroUsd: nextSpent,
        reservedMicroUsd: nextReserved,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async markUnknownOutcome(input: { tenantId: string; budgetId: string; operationId: string; reason: string }): Promise<SettleOrReconcileResult> {
    input = { ...input };
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [computePgAdvisoryLockKey(`gov-budget:${input.budgetId.trim()}`)]);
      const rRes = await client.query<{ status: string }>(
        'SELECT status FROM agent_os_gov_reservations WHERE budget_id = $1 AND operation_id = $2 AND tenant_id = $3 FOR UPDATE',
        [input.budgetId.trim(), input.operationId.trim(), input.tenantId.trim()],
      );
      if (!rRes.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, code: 'RESERVATION_NOT_FOUND', error: 'Reservation not found.' };
      }
      if (rRes.rows[0].status !== 'reserved') {
        await client.query('ROLLBACK');
        return { ok: false, status: 409, code: 'INVALID_TRANSITION', error: `Cannot mark unknown_outcome from "${rRes.rows[0].status}".` };
      }
      await client.query(
        `UPDATE agent_os_gov_reservations SET status = 'unknown_outcome', reason = $3, updated_at = NOW()
         WHERE budget_id = $1 AND operation_id = $2`,
        [input.budgetId.trim(), input.operationId.trim(), input.reason.trim()],
      );
      const bRes = await client.query<{ spent_micro_usd: string | number; reserved_micro_usd: string | number }>(
        'SELECT spent_micro_usd, reserved_micro_usd FROM agent_os_gov_budgets WHERE budget_id = $1',
        [input.budgetId.trim()],
      );
      await client.query('COMMIT');
      return {
        ok: true,
        status: 200,
        operationId: input.operationId.trim(),
        finalStatus: 'unknown_outcome',
        spentMicroUsd: Number(bRes.rows[0]!.spent_micro_usd),
        reservedMicroUsd: Number(bRes.rows[0]!.reserved_micro_usd),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async reconcileUnknownOutcome(input: { tenantId: string;
    budgetId: string;
    operationId: string;
    outcome: 'settled' | 'released';
    actualMicroUsd?: number;
  }): Promise<SettleOrReconcileResult> {
    input = { ...input };
    if (!['settled', 'released'].includes(input.outcome) ||
      (input.actualMicroUsd !== undefined && (!validatePositiveInt(input.actualMicroUsd)
        || (input.outcome === 'released' && input.actualMicroUsd !== 0)))) return invalidTransition();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [computePgAdvisoryLockKey(`gov-budget:${input.budgetId.trim()}`)]);
      const rRes = await client.query<{ status: string; reserved_micro_usd: string | number }>(
        'SELECT status, reserved_micro_usd FROM agent_os_gov_reservations WHERE budget_id = $1 AND operation_id = $2 AND tenant_id = $3 FOR UPDATE',
        [input.budgetId.trim(), input.operationId.trim(), input.tenantId.trim()],
      );
      if (!rRes.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, code: 'RESERVATION_NOT_FOUND', error: 'Reservation not found.' };
      }
      if (rRes.rows[0].status !== 'unknown_outcome') {
        await client.query('ROLLBACK');
        return { ok: false, status: 409, code: 'INVALID_TRANSITION', error: `Reservation is "${rRes.rows[0].status}", not unknown_outcome.` };
      }
      const reservedAmt = Number(rRes.rows[0].reserved_micro_usd);
      const settleAmt = input.outcome === 'settled' ? (input.actualMicroUsd ?? reservedAmt) : 0;
      const bRes = await client.query<{ cap_micro_usd: string | number; spent_micro_usd: string | number; reserved_micro_usd: string | number }>(
        'SELECT cap_micro_usd, spent_micro_usd, reserved_micro_usd FROM agent_os_gov_budgets WHERE budget_id = $1 FOR UPDATE',
        [input.budgetId.trim()],
      );
      const nextReserved = Number(bRes.rows[0]!.reserved_micro_usd) - reservedAmt;
      const nextSpent = Number(bRes.rows[0]!.spent_micro_usd) + settleAmt;
      if (nextReserved < 0 || nextSpent + nextReserved > Number(bRes.rows[0]!.cap_micro_usd)) {
        await client.query('ROLLBACK');
        return { ok: false, status: 409, code: 'ACTUAL_EXCEEDS_CAP', error: 'Reconciled settlement exceeds cap.' };
      }
      await client.query(
        'UPDATE agent_os_gov_budgets SET spent_micro_usd = $2, reserved_micro_usd = $3, updated_at = NOW() WHERE budget_id = $1',
        [input.budgetId.trim(), nextSpent, nextReserved],
      );
      await client.query(
        `UPDATE agent_os_gov_reservations SET status = $3, settled_micro_usd = $4, updated_at = NOW()
         WHERE budget_id = $1 AND operation_id = $2`,
        [input.budgetId.trim(), input.operationId.trim(), input.outcome, settleAmt],
      );
      await client.query('COMMIT');
      return {
        ok: true,
        status: 200,
        operationId: input.operationId.trim(),
        finalStatus: input.outcome,
        spentMicroUsd: nextSpent,
        reservedMicroUsd: nextReserved,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async consumeDecisionReceipt(input: {
    payloadDigest: string;
    requestId: string;
    signerId: string;
    workerId: string;
  }): Promise<ConsumeReceiptResult> {
    input = { ...input };
    requireReceiptKey(input);
    const digest = input.payloadDigest.trim().toLowerCase();
    const client = await this.pool.connect();
    try {
      const res = await client.query<{ payload_digest: string }>(
        `INSERT INTO agent_os_gov_consumed_receipts (payload_digest, request_id, signer_id, worker_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING
         RETURNING payload_digest`,
        [digest, input.requestId.trim(), input.signerId.trim(), input.workerId.trim()],
      );
      if (res.rows.length === 0) {
        return {
          ok: false,
          status: 409,
          code: 'RECEIPT_REPLAYED',
          error: `DecisionReceipt "${digest.slice(0, 16)}…" was already consumed.`,
        };
      }
      return { ok: true, status: 200, payloadDigest: digest, workerId: input.workerId.trim() };
    } finally {
      client.release();
    }
  }
}

// ── SQLite WAL Parity Governance Plane (`node:sqlite`, zero external daemon) ──

interface SqliteDbLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes?: number };
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): unknown[];
  };
  close(): void;
}

const requireMod = createRequire(import.meta.url);

export class SqliteGovernancePlane implements GovernancePlane {
  readonly backend = 'sqlite' as const;
  private readonly db: SqliteDbLike;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const mod = requireMod('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDbLike };
    this.db = new mod.DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  }

  close(): void {
    this.db.close();
  }

  async initializeSchema(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_os_gov_model_pricing (
        model_id TEXT PRIMARY KEY,
        input_micro_usd_per_1k INTEGER NOT NULL,
        output_micro_usd_per_1k INTEGER NOT NULL,
        provider_region TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_os_gov_budgets (
        budget_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cap_micro_usd INTEGER NOT NULL,
        spent_micro_usd INTEGER NOT NULL DEFAULT 0,
        reserved_micro_usd INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS agent_os_gov_reservations (
        reservation_id TEXT PRIMARY KEY,
        budget_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        prompt_region TEXT NOT NULL,
        reserved_micro_usd INTEGER NOT NULL,
        settled_micro_usd INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        reason TEXT
      );
      CREATE TABLE IF NOT EXISTS agent_os_gov_consumed_receipts (
        payload_digest TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        signer_id TEXT NOT NULL,
        worker_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_os_gov_residency_policies (
        tenant_id TEXT PRIMARY KEY,
        allowed_regions TEXT NOT NULL,
        require_prompt_redaction_in_traces INTEGER NOT NULL DEFAULT 1,
        allowed_collector_hosts TEXT NOT NULL
      );
      ${OUTBOX_SCHEMA}
    `);
  }

  async upsertModelPricing(spec: ModelPricingSpec): Promise<void> {
    if (!spec.providerRegion.trim() || !spec.modelId.trim() || !validatePositiveInt(spec.inputMicroUsdPer1k)
      || !validatePositiveInt(spec.outputMicroUsdPer1k)) throw new Error('INVALID_MODEL_PRICING');
    this.db
      .prepare(
        `INSERT INTO agent_os_gov_model_pricing (model_id, input_micro_usd_per_1k, output_micro_usd_per_1k, provider_region)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(model_id) DO UPDATE SET
           input_micro_usd_per_1k = excluded.input_micro_usd_per_1k,
           output_micro_usd_per_1k = excluded.output_micro_usd_per_1k,
           provider_region = excluded.provider_region`,
      )
      .run(spec.modelId.trim(), spec.inputMicroUsdPer1k, spec.outputMicroUsdPer1k, normalizeRegion(spec.providerRegion));
  }

  async createOrResetBudget(input: { budgetId: string; tenantId: string; capMicroUsd: number }): Promise<void> {
    if (!input.budgetId.trim() || !input.tenantId.trim() || !validatePositiveInt(input.capMicroUsd)) throw new Error('INVALID_BUDGET_SPEC');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare(
        `INSERT INTO agent_os_gov_budgets (budget_id, tenant_id, cap_micro_usd, spent_micro_usd, reserved_micro_usd)
         VALUES (?, ?, ?, 0, 0)
         ON CONFLICT(budget_id) DO UPDATE SET cap_micro_usd = excluded.cap_micro_usd
         WHERE tenant_id = excluded.tenant_id AND spent_micro_usd + reserved_micro_usd <= excluded.cap_micro_usd`,
      ).run(input.budgetId.trim(), input.tenantId.trim(), input.capMicroUsd);
      if (!result.changes) throw new Error('BUDGET_OWNER_OR_COMMITMENT_CONFLICT');
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async setTenantResidencyPolicy(policy: TenantResidencyPolicy): Promise<void> {
    validatePolicy(policy);
    this.db
      .prepare(
        `INSERT INTO agent_os_gov_residency_policies (tenant_id, allowed_regions, require_prompt_redaction_in_traces, allowed_collector_hosts)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(tenant_id) DO UPDATE SET
           allowed_regions = excluded.allowed_regions,
           require_prompt_redaction_in_traces = excluded.require_prompt_redaction_in_traces,
           allowed_collector_hosts = excluded.allowed_collector_hosts`,
      )
      .run(
        policy.tenantId.trim(),
        JSON.stringify(policy.allowedRegions.map(normalizeRegion)),
        policy.requirePromptRedactionInTraces ? 1 : 0,
        JSON.stringify(policy.allowedCollectorHosts.map((h) => h.trim().toLowerCase())),
      );
  }

  async getTenantResidencyPolicy(tenantId: string): Promise<TenantResidencyPolicy | null> {
    const row = this.db
      .prepare('SELECT tenant_id, allowed_regions, require_prompt_redaction_in_traces, allowed_collector_hosts FROM agent_os_gov_residency_policies WHERE tenant_id = ?')
      .get(tenantId.trim());
    if (!row) return null;
    return {
      tenantId: String(row.tenant_id),
      allowedRegions: JSON.parse(String(row.allowed_regions)),
      requirePromptRedactionInTraces: Number(row.require_prompt_redaction_in_traces) === 1,
      allowedCollectorHosts: JSON.parse(String(row.allowed_collector_hosts)),
    };
  }

  async getBudgetSnapshot(budgetId: string, tenantId: string): Promise<BudgetSnapshot | null> {
    const row = this.db
      .prepare('SELECT budget_id, tenant_id, cap_micro_usd, spent_micro_usd, reserved_micro_usd FROM agent_os_gov_budgets WHERE budget_id = ? AND tenant_id = ?')
      .get(budgetId.trim(), tenantId.trim());
    if (!row) return null;
    const cap = Number(row.cap_micro_usd);
    const spent = Number(row.spent_micro_usd);
    const reserved = Number(row.reserved_micro_usd);
    return {
      budgetId: String(row.budget_id),
      tenantId: String(row.tenant_id),
      capMicroUsd: cap,
      spentMicroUsd: spent,
      reservedMicroUsd: reserved,
      remainingMicroUsd: Math.max(0, cap - spent - reserved),
    };
  }

  async reserveModelCall(input: ReserveModelCallInput): Promise<ReserveModelCallResult> {
    input = { ...input };
    if (!validReservation(input)) return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'Invalid reservation.' };
    const promptRegion = normalizeRegion(input.promptRegion);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const polRow = this.db
        .prepare('SELECT allowed_regions FROM agent_os_gov_residency_policies WHERE tenant_id = ?')
        .get(input.tenantId.trim());
      const allowedRegions: string[] | null = polRow ? JSON.parse(String(polRow.allowed_regions)) : null;
      if (!allowedRegions || !allowedRegions.map(normalizeRegion).includes(promptRegion)) {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          status: 403,
          code: 'RESIDENCY_VIOLATION',
          error: `Prompt region "${promptRegion}" violates tenant "${input.tenantId}" residency policy.`,
        };
      }

      const priceRow = this.db
        .prepare('SELECT input_micro_usd_per_1k, output_micro_usd_per_1k, provider_region FROM agent_os_gov_model_pricing WHERE model_id = ?')
        .get(input.modelId.trim());
      if (!priceRow) {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          status: 403,
          code: 'model_unpriced',
          error: `Model "${input.modelId}" has no authoritative pricing table entry (403 model_unpriced).`,
        };
      }
      if (allowedRegions && !allowedRegions.map(normalizeRegion).includes(normalizeRegion(String(priceRow.provider_region)))) {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          status: 403,
          code: 'RESIDENCY_VIOLATION',
          error: `Model "${input.modelId}" provider region violates tenant residency policy.`,
        };
      }

      const costMicroUsd = computeEstimatedMicroUsd(
        { inputMicroUsdPer1k: Number(priceRow.input_micro_usd_per_1k), outputMicroUsdPer1k: Number(priceRow.output_micro_usd_per_1k) },
        input.estimatedInputTokens,
        input.estimatedOutputTokens,
      );

      const exRow = this.db
        .prepare('SELECT status, tenant_id, budget_id FROM agent_os_gov_reservations WHERE operation_id = ? AND tenant_id = ?')
        .get(input.operationId.trim(), input.tenantId.trim());
      if (exRow) {
        this.db.exec('ROLLBACK');
        if (exRow.tenant_id === input.tenantId.trim() && exRow.budget_id === input.budgetId.trim() && String(exRow.status) === 'unknown_outcome') {
          return { ok: false, status: 409, code: 'RECONCILIATION_REQUIRED', error: 'Unknown outcome requires reconciliation.' };
        }
        return { ok: false, status: 409, code: 'DUPLICATE_OPERATION_ID', error: 'Duplicate operationId.' };
      }

      const bRow = this.db
        .prepare('SELECT tenant_id, cap_micro_usd, spent_micro_usd, reserved_micro_usd FROM agent_os_gov_budgets WHERE budget_id = ?')
        .get(input.budgetId.trim());
      if (!bRow || String(bRow.tenant_id) !== input.tenantId.trim()) {
        this.db.exec('ROLLBACK');
        return { ok: false, status: 403, code: 'INVALID_INPUT', error: 'Budget not found for tenant.' };
      }

      const cap = Number(bRow.cap_micro_usd);
      const spent = Number(bRow.spent_micro_usd);
      const reserved = Number(bRow.reserved_micro_usd);
      if (costMicroUsd > cap - spent - reserved) {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          status: 429,
          code: 'budget_exceeded',
          error: `Reservation of ${costMicroUsd} micro-USD exceeds remaining budget (${cap - spent - reserved}).`,
        };
      }

      const reservationId = `resv_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      this.db
        .prepare('UPDATE agent_os_gov_budgets SET reserved_micro_usd = reserved_micro_usd + ? WHERE budget_id = ?')
        .run(costMicroUsd, input.budgetId.trim());
      this.db
        .prepare(
          `INSERT INTO agent_os_gov_reservations
             (reservation_id, budget_id, tenant_id, worker_id, operation_id, model_id, prompt_region, reserved_micro_usd, settled_micro_usd, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'reserved')`,
        )
        .run(
          reservationId,
          input.budgetId.trim(),
          input.tenantId.trim(),
          input.workerId.trim(),
          input.operationId.trim(),
          input.modelId.trim(),
          promptRegion,
          costMicroUsd,
        );
      this.db.prepare(`INSERT INTO agent_os_gov_outbox (reservation_id,provider_region,input_rate,output_rate)
        VALUES (?, ?, ?, ?)`).run(reservationId, priceRow.provider_region, priceRow.input_micro_usd_per_1k, priceRow.output_micro_usd_per_1k);
      this.db.exec('COMMIT');
      return {
        ok: true,
        status: 201,
        reservationId,
        operationId: input.operationId.trim(),
        reservedMicroUsd: costMicroUsd,
        remainingMicroUsd: cap - spent - reserved - costMicroUsd,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async listOpenDispatches(tenantId: string, afterOperationId = ''): Promise<OpenDispatch[]> {
    return this.db.prepare(OPEN_DISPATCHES + '? AND r.operation_id > ? ORDER BY r.operation_id LIMIT 100')
      .all(tenantId.trim(), afterOperationId) as OpenDispatch[];
  }

  async claimDispatch(input: DispatchClaim): Promise<boolean> {
    if (!input.workerId.trim()) return false;
    const result = this.db.prepare(
      `UPDATE agent_os_gov_outbox AS o SET claimed_by = ?
       WHERE o.claimed_by IS NULL AND o.reservation_id IN (
         SELECT r.reservation_id FROM agent_os_gov_reservations r
         JOIN agent_os_gov_residency_policies p ON p.tenant_id = r.tenant_id
         JOIN agent_os_gov_model_pricing m ON m.model_id = r.model_id
         WHERE r.tenant_id = ? AND r.budget_id = ? AND r.operation_id = ? AND r.status = 'reserved'
           AND r.prompt_region IN (SELECT value FROM json_each(p.allowed_regions))
           AND m.provider_region IN (SELECT value FROM json_each(p.allowed_regions))
           AND o.provider_region = m.provider_region AND o.input_rate = m.input_micro_usd_per_1k
           AND o.output_rate = m.output_micro_usd_per_1k)`,
    ).run(input.workerId.trim(), input.tenantId.trim(), input.budgetId.trim(), input.operationId.trim());
    return result.changes === 1;
  }

  async settleReservation(input: { tenantId: string;
    budgetId: string;
    operationId: string;
    actualMicroUsd?: number;
  }): Promise<SettleOrReconcileResult> {
    if (input.actualMicroUsd !== undefined && !validatePositiveInt(input.actualMicroUsd)) return invalidTransition();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rRow = this.db
        .prepare('SELECT status, reserved_micro_usd FROM agent_os_gov_reservations WHERE budget_id = ? AND operation_id = ? AND tenant_id = ?')
        .get(input.budgetId.trim(), input.operationId.trim(), input.tenantId.trim());
      if (!rRow) {
        this.db.exec('ROLLBACK');
        return { ok: false, status: 404, code: 'RESERVATION_NOT_FOUND', error: 'Reservation not found.' };
      }
      if (String(rRow.status) === 'settled') {
        this.db.exec('ROLLBACK');
        return { ok: false, status: 409, code: 'ALREADY_SETTLED', error: 'Already settled.' };
      }
      if (String(rRow.status) !== 'reserved') {
        this.db.exec('ROLLBACK');
        return { ok: false, status: 409, code: 'INVALID_TRANSITION', error: `Invalid transition from ${String(rRow.status)}.` };
      }
      const reservedAmt = Number(rRow.reserved_micro_usd);
      const settleAmt = input.actualMicroUsd ?? reservedAmt;
      const bRow = this.db
        .prepare('SELECT cap_micro_usd, spent_micro_usd, reserved_micro_usd FROM agent_os_gov_budgets WHERE budget_id = ?')
        .get(input.budgetId.trim())!;
      const nextReserved = Number(bRow.reserved_micro_usd) - reservedAmt;
      const nextSpent = Number(bRow.spent_micro_usd) + settleAmt;
      if (nextReserved < 0 || nextSpent + nextReserved > Number(bRow.cap_micro_usd)) {
        this.db.exec('ROLLBACK');
        return { ok: false, status: 409, code: 'ACTUAL_EXCEEDS_CAP', error: 'Actual cost exceeds cap.' };
      }
      this.db
        .prepare('UPDATE agent_os_gov_budgets SET spent_micro_usd = ?, reserved_micro_usd = ? WHERE budget_id = ?')
        .run(nextSpent, nextReserved, input.budgetId.trim());
      this.db
        .prepare(`UPDATE agent_os_gov_reservations SET status = 'settled', settled_micro_usd = ? WHERE budget_id = ? AND operation_id = ?`)
        .run(settleAmt, input.budgetId.trim(), input.operationId.trim());
      this.db.exec('COMMIT');
      return {
        ok: true,
        status: 200,
        operationId: input.operationId.trim(),
        finalStatus: 'settled',
        spentMicroUsd: nextSpent,
        reservedMicroUsd: nextReserved,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async markUnknownOutcome(input: { tenantId: string; budgetId: string; operationId: string; reason: string }): Promise<SettleOrReconcileResult> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rRow = this.db
        .prepare('SELECT status FROM agent_os_gov_reservations WHERE budget_id = ? AND operation_id = ? AND tenant_id = ?')
        .get(input.budgetId.trim(), input.operationId.trim(), input.tenantId.trim());
      if (!rRow) {
        this.db.exec('ROLLBACK');
        return { ok: false, status: 404, code: 'RESERVATION_NOT_FOUND', error: 'Reservation not found.' };
      }
      if (String(rRow.status) !== 'reserved') {
        this.db.exec('ROLLBACK');
        return { ok: false, status: 409, code: 'INVALID_TRANSITION', error: 'Not in reserved state.' };
      }
      this.db
        .prepare(`UPDATE agent_os_gov_reservations SET status = 'unknown_outcome', reason = ? WHERE budget_id = ? AND operation_id = ?`)
        .run(input.reason.trim(), input.budgetId.trim(), input.operationId.trim());
      const bRow = this.db
        .prepare('SELECT spent_micro_usd, reserved_micro_usd FROM agent_os_gov_budgets WHERE budget_id = ?')
        .get(input.budgetId.trim())!;
      this.db.exec('COMMIT');
      return {
        ok: true,
        status: 200,
        operationId: input.operationId.trim(),
        finalStatus: 'unknown_outcome',
        spentMicroUsd: Number(bRow.spent_micro_usd),
        reservedMicroUsd: Number(bRow.reserved_micro_usd),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async reconcileUnknownOutcome(input: { tenantId: string;
    budgetId: string;
    operationId: string;
    outcome: 'settled' | 'released';
    actualMicroUsd?: number;
  }): Promise<SettleOrReconcileResult> {
    if (!['settled', 'released'].includes(input.outcome) ||
      (input.actualMicroUsd !== undefined && (!validatePositiveInt(input.actualMicroUsd)
        || (input.outcome === 'released' && input.actualMicroUsd !== 0)))) return invalidTransition();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rRow = this.db
        .prepare('SELECT status, reserved_micro_usd FROM agent_os_gov_reservations WHERE budget_id = ? AND operation_id = ? AND tenant_id = ?')
        .get(input.budgetId.trim(), input.operationId.trim(), input.tenantId.trim());
      if (!rRow) {
        this.db.exec('ROLLBACK');
        return { ok: false, status: 404, code: 'RESERVATION_NOT_FOUND', error: 'Reservation not found.' };
      }
      if (String(rRow.status) !== 'unknown_outcome') {
        this.db.exec('ROLLBACK');
        return { ok: false, status: 409, code: 'INVALID_TRANSITION', error: 'Not in unknown_outcome state.' };
      }
      const reservedAmt = Number(rRow.reserved_micro_usd);
      const settleAmt = input.outcome === 'settled' ? (input.actualMicroUsd ?? reservedAmt) : 0;
      const bRow = this.db
        .prepare('SELECT cap_micro_usd, spent_micro_usd, reserved_micro_usd FROM agent_os_gov_budgets WHERE budget_id = ?')
        .get(input.budgetId.trim())!;
      const nextReserved = Number(bRow.reserved_micro_usd) - reservedAmt;
      const nextSpent = Number(bRow.spent_micro_usd) + settleAmt;
      if (nextReserved < 0 || nextSpent + nextReserved > Number(bRow.cap_micro_usd)) {
        this.db.exec('ROLLBACK');
        return { ok: false, status: 409, code: 'ACTUAL_EXCEEDS_CAP', error: 'Reconciled settlement exceeds cap.' };
      }
      this.db
        .prepare('UPDATE agent_os_gov_budgets SET spent_micro_usd = ?, reserved_micro_usd = ? WHERE budget_id = ?')
        .run(nextSpent, nextReserved, input.budgetId.trim());
      this.db
        .prepare('UPDATE agent_os_gov_reservations SET status = ?, settled_micro_usd = ? WHERE budget_id = ? AND operation_id = ?')
        .run(input.outcome, settleAmt, input.budgetId.trim(), input.operationId.trim());
      this.db.exec('COMMIT');
      return {
        ok: true,
        status: 200,
        operationId: input.operationId.trim(),
        finalStatus: input.outcome,
        spentMicroUsd: nextSpent,
        reservedMicroUsd: nextReserved,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async consumeDecisionReceipt(input: {
    payloadDigest: string;
    requestId: string;
    signerId: string;
    workerId: string;
  }): Promise<ConsumeReceiptResult> {
    requireReceiptKey(input);
    const digest = input.payloadDigest.trim().toLowerCase();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO agent_os_gov_consumed_receipts (payload_digest, request_id, signer_id, worker_id)
         VALUES (?, ?, ?, ?)`,
      )
      .run(digest, input.requestId.trim(), input.signerId.trim(), input.workerId.trim());
    if (!res.changes || res.changes === 0) {
      return {
        ok: false,
        status: 409,
        code: 'RECEIPT_REPLAYED',
        error: `DecisionReceipt "${digest.slice(0, 16)}…" was already consumed.`,
      };
    }
    return { ok: true, status: 200, payloadDigest: digest, workerId: input.workerId.trim() };
  }
}
