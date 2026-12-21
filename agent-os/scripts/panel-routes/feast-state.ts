// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Durable Hybrid Feast state for the local Panel (Sprint 37.4.0 / AO-37D).
 *
 * Persists, atomically (`atomicWriteFile`, mode 0600) under the Panel user-data Forge dir:
 * - the routing policy of every workspace the owner explicitly saved one for (the auto-created
 *   restrictive default is NOT persisted and does not make a lobby Feast-managed), including the
 *   remaining frontier budget as debited by `dispatchWithGate`;
 * - the per-workspace UTC-day frontier spend;
 * - provider / model terms attestations (the fixed deterministic local-tools entry excepted);
 * - the server-counted escalation stalls of `/api/feast/escalate` task references (bounded to
 *   `FEAST_STALL_MAX_REFS` entries, each expiring `FEAST_STALL_TTL_MS` after its last update);
 * - the router's dispatch ledger and the completed local executions awaiting an owner outcome
 *   (newest `FEAST_LEDGER_PERSIST_MAX` / `FEAST_LOCAL_DISPATCH_MAX` entries, `FEAST_STALL_TTL_MS`
 *   TTL), so `/api/feast/local-outcome` keeps working across a Panel restart.
 *
 * On load every entry is re-validated: a policy is re-applied through
 * `HybridFeastRouter.setRoutingPolicy` (unknown data / cost policy ids, bad destinations, …
 * → dropped with a warning) and an attestation through `ProviderTermsRegistry.attest` (unknown
 * providers → dropped). A malformed or foreign file is ignored with a warning, never trusted.
 */

import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFile, LOCAL_DETERMINISTIC_PROVIDER_ID, type ProviderTermsRegistry } from '@agent-os/forge';
import {
  FEAST_LEDGER_PERSIST_MAX,
  FEAST_LEDGER_PERSIST_TTL_MS,
  isFeastFrontierProviderId,
  normalizeFeastWorkspaceId,
  type FeastRoutingPolicy,
  type HybridFeastRouter,
} from '@agent-os/lobby-server';

export const FEAST_STATE_SCHEMA = 'agent-os-feast-state/v1' as const;
export const FEAST_STATE_FILENAME = 'feast-state.json';
const MAX_STATE_BYTES = 2 * 1024 * 1024;

/** Escalation stall bookkeeping limits (persisted with the rest of the Feast state). */
export const FEAST_STALL_MAX_REFS = 500;
export const FEAST_STALL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FEAST_STALL_MAX_DISPATCH_IDS = 50;
const FEAST_STALL_ATTEMPT_MAX = 4 * 1024;
const STALL_TASK_REF_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const STALL_DISPATCH_ID_RE = /^fd_[A-Za-z0-9]{1,64}$/;

/** Completed local executions kept for the owner's solved / unsolved review. */
export const FEAST_LOCAL_DISPATCH_MAX = 500;
const FEAST_LOCAL_RESPONSE_PERSIST_MAX = 4 * 1024;

/** A completed local execution of `/api/feast/escalate` (dispatchId → this entry). */
export interface FeastLocalDispatch {
  workspaceKey: string;
  taskRef: string;
  response: string;
  /** Epoch ms of completion (TTL anchor). */
  at: number;
}

/** Drops expired local dispatches and keeps the newest `FEAST_LOCAL_DISPATCH_MAX`. */
export function pruneFeastLocalDispatches(map: Map<string, FeastLocalDispatch>, nowMs: number = Date.now()): void {
  for (const [k, v] of map) if (nowMs - v.at > FEAST_STALL_TTL_MS) map.delete(k);
  while (map.size > FEAST_LOCAL_DISPATCH_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Server-counted stalls of one escalate task reference. */
export interface FeastEscalationStall {
  count: number;
  dispatchIds: Set<string>;
  lastLocalAttempt?: string;
  /** Epoch ms of the last update (TTL anchor). */
  updatedAt: number;
}

/** Key of the escalation stall map: normalised workspace + NUL + task reference. */
export function feastStallKey(workspaceDir: string, taskRef: string): string {
  return `${normalizeFeastWorkspaceId(workspaceDir)}\u0000${taskRef}`;
}

/** Drops expired entries and keeps the most recently updated `FEAST_STALL_MAX_REFS`. */
export function pruneFeastStalls(stalls: Map<string, FeastEscalationStall>, nowMs: number = Date.now()): void {
  for (const [k, v] of stalls) if (nowMs - v.updatedAt > FEAST_STALL_TTL_MS) stalls.delete(k);
  if (stalls.size <= FEAST_STALL_MAX_REFS) return;
  const keep = [...stalls.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, FEAST_STALL_MAX_REFS);
  stalls.clear();
  for (const [k, v] of keep.reverse()) stalls.set(k, v);
}

export interface FeastStateLoadReport {
  loaded: boolean;
  policies: number;
  attestations: number;
  daySpend: number;
  escalationStalls: number;
  dispatchRecords: number;
  localDispatches: number;
  warnings: string[];
}

type Warn = (message: string) => void;

export class FeastStateStore {
  private readonly explicit = new Set<string>();
  private loading = false;
  private stalls?: Map<string, FeastEscalationStall>;
  private localDispatches?: Map<string, FeastLocalDispatch>;

  /** Attaches the runtime's completed-local-dispatch map: persisted on save, restored by `load`. */
  attachLocalDispatches(map: Map<string, FeastLocalDispatch>): void {
    this.localDispatches = map;
  }

  /** Attaches the runtime's escalation-stall map: persisted on save, restored by `load`. */
  attachEscalationStalls(stalls: Map<string, FeastEscalationStall>): void {
    this.stalls = stalls;
  }

  /** `filePath: null` → in-memory only (explicit-policy tracking without persistence). */
  constructor(
    readonly filePath: string | null,
    private readonly router: HybridFeastRouter,
    private readonly providerTerms: ProviderTermsRegistry,
    private readonly warn: Warn = (m) => console.warn(`[feast-state] ${m}`),
  ) {}

  /** True when the owner explicitly saved a routing policy for the workspace (this run or before). */
  hasExplicitPolicy(workspaceId: string): boolean {
    return this.explicit.has(normalizeFeastWorkspaceId(workspaceId));
  }

  markExplicit(workspaceId: string): void {
    this.explicit.add(normalizeFeastWorkspaceId(workspaceId));
  }

  /** Re-validating load. Never throws; returns what was restored and what was dropped. */
  load(): FeastStateLoadReport {
    const report: FeastStateLoadReport = { loaded: false, policies: 0, attestations: 0, daySpend: 0, escalationStalls: 0, dispatchRecords: 0, localDispatches: 0, warnings: [] };
    const warn = (m: string): void => {
      report.warnings.push(m);
      this.warn(m);
    };
    if (!this.filePath || !existsSync(this.filePath)) return report;
    let raw: unknown;
    try {
      const buf = readFileSync(this.filePath);
      if (buf.byteLength > MAX_STATE_BYTES) {
        warn(`${this.filePath} exceeds ${MAX_STATE_BYTES} bytes; ignored.`);
        return report;
      }
      raw = JSON.parse(buf.toString('utf8'));
    } catch (err) {
      warn(`${this.filePath} is not valid JSON; ignored (${err instanceof Error ? err.message : String(err)}).`);
      return report;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as Record<string, unknown>).schema !== FEAST_STATE_SCHEMA) {
      warn(`${this.filePath} has an unknown schema; ignored.`);
      return report;
    }
    const state = raw as Record<string, unknown>;
    this.loading = true;
    try {
      for (const p of Array.isArray(state.policies) ? state.policies : []) {
        try {
          const saved = this.router.setRoutingPolicy(p as FeastRoutingPolicy);
          this.explicit.add(normalizeFeastWorkspaceId(saved.workspaceId));
          report.policies += 1;
        } catch (err) {
          const ws = p && typeof p === 'object' ? String((p as Record<string, unknown>).workspaceId ?? '?').slice(0, 200) : '?';
          warn(`Dropped persisted routing policy for '${ws}': ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      for (const a of Array.isArray(state.providerTerms) ? state.providerTerms : []) {
        const rec = a && typeof a === 'object' ? (a as Record<string, unknown>) : {};
        const providerId = typeof rec.providerId === 'string' ? rec.providerId.trim().toLowerCase() : '';
        if (providerId === LOCAL_DETERMINISTIC_PROVIDER_ID) continue; // fixed entry, never persisted
        if (!isFeastFrontierProviderId(providerId)) {
          warn(`Dropped persisted provider-terms attestation for unknown provider '${providerId.slice(0, 64)}'.`);
          continue;
        }
        if (typeof rec.attestedAt !== 'string' || Number.isNaN(Date.parse(rec.attestedAt))) {
          warn(`Dropped persisted provider-terms attestation for '${providerId}': invalid attestedAt.`);
          continue;
        }
        try {
          this.providerTerms.attest({
            providerId,
            modelId: rec.modelId as string,
            training: rec.training as boolean | 'unknown',
            export: rec.export as boolean | 'unknown',
            attestedBy: rec.attestedBy as string,
            attestedAt: rec.attestedAt,
          });
          report.attestations += 1;
        } catch (err) {
          warn(`Dropped persisted provider-terms attestation for '${providerId}': ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const spend = state.daySpend && typeof state.daySpend === 'object' && !Array.isArray(state.daySpend) ? (state.daySpend as Record<string, unknown>) : {};
      for (const [ws, rec] of Object.entries(spend)) {
        if (!this.explicit.has(normalizeFeastWorkspaceId(ws))) continue;
        if (this.router.restoreDaySpend(ws, rec as { day: string; spentUsd: number })) report.daySpend += 1;
      }
      if (this.stalls) {
        const nowMs = Date.now();
        for (const e of Array.isArray(state.escalationStalls) ? state.escalationStalls : []) {
          const r = e && typeof e === 'object' ? (e as Record<string, unknown>) : {};
          const updatedAt = typeof r.updatedAt === 'string' ? Date.parse(r.updatedAt) : Number.NaN;
          const ids = Array.isArray(r.dispatchIds) ? r.dispatchIds : [];
          const valid =
            typeof r.workspace === 'string' &&
            r.workspace.trim().length > 0 &&
            typeof r.taskRef === 'string' &&
            STALL_TASK_REF_RE.test(r.taskRef) &&
            Number.isInteger(r.count) &&
            (r.count as number) >= 0 &&
            (r.count as number) <= 1000 &&
            ids.length <= FEAST_STALL_MAX_DISPATCH_IDS &&
            ids.every((d) => typeof d === 'string' && STALL_DISPATCH_ID_RE.test(d)) &&
            (r.lastLocalAttempt === undefined || (typeof r.lastLocalAttempt === 'string' && r.lastLocalAttempt.length <= FEAST_STALL_ATTEMPT_MAX)) &&
            Number.isFinite(updatedAt) &&
            updatedAt <= nowMs + 60_000;
          if (!valid) {
            warn('Dropped an invalid persisted escalation-stall entry.');
            continue;
          }
          if (nowMs - updatedAt > FEAST_STALL_TTL_MS) continue; // expired: silently aged out
          this.stalls.set(feastStallKey(r.workspace as string, r.taskRef as string), {
            count: r.count as number,
            dispatchIds: new Set(ids as string[]),
            ...(typeof r.lastLocalAttempt === 'string' ? { lastLocalAttempt: r.lastLocalAttempt } : {}),
            updatedAt,
          });
          report.escalationStalls += 1;
        }
        pruneFeastStalls(this.stalls, nowMs);
      }
      // Dispatch ledger (validated by the router; expired / malformed / duplicate → dropped).
      let droppedRecords = 0;
      for (const rec of (Array.isArray(state.dispatchRecords) ? state.dispatchRecords : []).slice(-FEAST_LEDGER_PERSIST_MAX)) {
        if (this.router.restoreDispatchRecord(rec, { ttlMs: FEAST_LEDGER_PERSIST_TTL_MS })) report.dispatchRecords += 1;
        else droppedRecords += 1;
      }
      if (droppedRecords) warn(`Dropped ${droppedRecords} persisted Feast dispatch record(s) (invalid, expired or duplicate).`);
      if (this.localDispatches) {
        const nowMs = Date.now();
        let droppedLocal = 0;
        for (const e of (Array.isArray(state.localDispatches) ? state.localDispatches : []).slice(-FEAST_LOCAL_DISPATCH_MAX)) {
          const r = e && typeof e === 'object' ? (e as Record<string, unknown>) : {};
          const at = typeof r.at === 'string' ? Date.parse(r.at) : Number.NaN;
          const valid =
            typeof r.dispatchId === 'string' &&
            STALL_DISPATCH_ID_RE.test(r.dispatchId) &&
            typeof r.workspaceKey === 'string' &&
            r.workspaceKey.trim().length > 0 &&
            r.workspaceKey.length <= 4096 &&
            typeof r.taskRef === 'string' &&
            STALL_TASK_REF_RE.test(r.taskRef) &&
            typeof r.response === 'string' &&
            r.response.length <= FEAST_LOCAL_RESPONSE_PERSIST_MAX &&
            Number.isFinite(at) &&
            at <= nowMs + 60_000 &&
            this.router.getDispatchRecord(r.dispatchId)?.action === 'local';
          if (!valid) {
            droppedLocal += 1;
            continue;
          }
          if (nowMs - at > FEAST_STALL_TTL_MS) continue;
          this.localDispatches.set(r.dispatchId as string, { workspaceKey: r.workspaceKey as string, taskRef: r.taskRef as string, response: r.response as string, at });
          report.localDispatches += 1;
        }
        if (droppedLocal) warn(`Dropped ${droppedLocal} invalid persisted local-dispatch entr${droppedLocal === 1 ? 'y' : 'ies'}.`);
        pruneFeastLocalDispatches(this.localDispatches, nowMs);
      }
      report.loaded = true;
    } finally {
      this.loading = false;
    }
    return report;
  }

  /** Atomic save of the explicit policies, day spend and attestations. */
  save(): void {
    if (this.loading || !this.filePath) return;
    const policies: FeastRoutingPolicy[] = [];
    const daySpend: Record<string, { day: string; spentUsd: number }> = {};
    const allSpend = this.router.exportDaySpend();
    for (const key of this.explicit) {
      const p = this.router.getRoutingPolicy(key);
      if (p) policies.push(p);
      if (allSpend[key]) daySpend[key] = allSpend[key];
    }
    const providerTerms = this.providerTerms.list().filter((a) => a.providerId !== LOCAL_DETERMINISTIC_PROVIDER_ID);
    const escalationStalls: Array<Record<string, unknown>> = [];
    if (this.stalls) {
      pruneFeastStalls(this.stalls);
      for (const [key, v] of this.stalls) {
        const sep = key.lastIndexOf('\u0000');
        if (sep <= 0) continue;
        escalationStalls.push({
          workspace: key.slice(0, sep),
          taskRef: key.slice(sep + 1),
          count: v.count,
          dispatchIds: [...v.dispatchIds].slice(-FEAST_STALL_MAX_DISPATCH_IDS),
          ...(v.lastLocalAttempt !== undefined ? { lastLocalAttempt: v.lastLocalAttempt.slice(0, FEAST_STALL_ATTEMPT_MAX) } : {}),
          updatedAt: new Date(v.updatedAt).toISOString(),
        });
      }
    }
    const dispatchRecords = this.router.exportDispatchRecords({ max: FEAST_LEDGER_PERSIST_MAX, ttlMs: FEAST_LEDGER_PERSIST_TTL_MS });
    const localDispatches: Array<Record<string, unknown>> = [];
    if (this.localDispatches) {
      pruneFeastLocalDispatches(this.localDispatches);
      for (const [dispatchId, v] of this.localDispatches) {
        localDispatches.push({
          dispatchId,
          workspaceKey: v.workspaceKey,
          taskRef: v.taskRef,
          response: v.response.slice(0, FEAST_LOCAL_RESPONSE_PERSIST_MAX),
          at: new Date(v.at).toISOString(),
        });
      }
    }
    const body = JSON.stringify(
      { schema: FEAST_STATE_SCHEMA, savedAt: new Date().toISOString(), policies, daySpend, providerTerms, escalationStalls, dispatchRecords, localDispatches },
      null,
      2,
    );
    try {
      atomicWriteFile(this.filePath, body);
    } catch (err) {
      this.warn(`Could not persist Feast state to ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
