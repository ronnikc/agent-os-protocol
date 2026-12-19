// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hybrid Feast routing for the STANDALONE Swarm lobby (`npm run lobby`, Sprint 37.4.0 / AC1).
 *
 * The lobby never holds provider keys. In Swarm Mode a `frontier` decision ASSIGNS the Task DAG
 * node to a connected agent that claims the frontier tier (`capability_claims.tier: 'frontier'`)
 * and runs it on its own key; local-primary roles go to local-tier agents; stall escalation
 * reassigns to a frontier-tier agent; with none online the node pauses with the router code
 * (`pauseRefusedFrontier`: no silent local fallback). Capability claims are self-asserted.
 *
 * Off by default. `AGENT_OS_LOBBY_FEAST=1` attaches the dispatcher; each lobby then opts in when
 * its owner / a lobby manager / the current Boss sets a routing policy through the authenticated
 * `/api/v1/agent-lobby/lobbies/:id/feast/routing-policy` route. Policies, today's spend and the
 * dispatch ledger (newest 500 records, 7-day TTL) are persisted atomically to
 * `AGENT_OS_LOBBY_FEAST_STATE_FILE` when set (re-validated on boot).
 *
 * Budget: frontier-tier agents spend their own keys. The cost policy is still ENFORCED by the
 * lobby on what it can see: every assignment reserves max(estimate, price × tokens) against the
 * per-task cap, the day cap and the remaining budget BEFORE the node is assigned, and the usage
 * the agent reports on completion replaces the reservation (priced, or the agent's reported cost
 * when higher). Reported usage is self-asserted; an agent that never reports keeps the
 * (conservative) reservation debited.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FeastDagDispatcher } from './feast-dag-dispatcher.js';
import {
  FEAST_LEDGER_PERSIST_MAX,
  FEAST_LEDGER_PERSIST_TTL_MS,
  FEAST_LOBBY_FRONTIER_AGENT_DESTINATION,
  FEAST_POLICY_INVALID_CODE,
  FeastModelPricing,
  FeastPolicyError,
  HybridFeastRouter,
  normalizeFeastWorkspaceId,
  type FeastDaySpendRecord,
  type FeastRoutingPolicy,
} from './hybrid-feast-router.js';
import type { WorkstationBridgeManager } from './workstation-bridge.js';

export const LOBBY_FEAST_ENV = 'AGENT_OS_LOBBY_FEAST' as const;
export const LOBBY_FEAST_STATE_FILE_ENV = 'AGENT_OS_LOBBY_FEAST_STATE_FILE' as const;
export const LOBBY_FEAST_STATE_SCHEMA = 'agent-os-lobby-feast/v1' as const;
export const LOBBY_FEAST_DISABLED_CODE = 'FEAST_ROUTING_DISABLED' as const;
export const LOBBY_FEAST_FORBIDDEN_CODE = 'FEAST_POLICY_FORBIDDEN' as const;
export const LOBBY_FEAST_NOT_FOUND_CODE = 'FEAST_POLICY_NOT_FOUND' as const;
const MAX_STATE_BYTES = 2 * 1024 * 1024;

/** Fields the lobby owner may set (training / export never apply: the lobby stores no content). */
const POLICY_FIELDS = [
  'localPrimaryRoles',
  'frontierTeacherRoles',
  'escalateAfterRetries',
  'permittedDestinations',
  'permittedInputClasses',
  'dataPolicyId',
  'costPolicyId',
  'remainingBudgetUsd',
  'allowFrontierReview',
] as const;

export function isLobbyFeastEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[LOBBY_FEAST_ENV] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** Router workspace key of a lobby (lobbies are the "workspaces" of a Swarm lobby). */
export function lobbyFeastWorkspaceId(lobbyId: string): string {
  return `lobby-feast-${lobbyId}`;
}

export type LobbyFeastPolicyView = Omit<FeastRoutingPolicy, 'workspaceId'> & { lobbyId: string };

export class LobbyFeastRouting {
  readonly router: HybridFeastRouter;
  readonly dispatcher: FeastDagDispatcher;
  private readonly lobbies = new Set<string>();
  private loading = false;

  constructor(
    private readonly opts: {
      bridge?: WorkstationBridgeManager;
      pricing?: FeastModelPricing;
      stateFile?: string | null;
      warn?: (message: string) => void;
    } = {},
  ) {
    this.router = new HybridFeastRouter({ pricing: opts.pricing ?? FeastModelPricing.fromEnv() });
    this.dispatcher = new FeastDagDispatcher({
      router: this.router,
      workspaceForLobby: (lobbyId) => (this.lobbies.has(lobbyId) ? lobbyFeastWorkspaceId(lobbyId) : undefined),
      ...(opts.bridge ? { bridge: opts.bridge } : {}),
      // Swarm Mode: no host-keyed executor; a refused frontier node pauses (no silent local fallback).
      pauseRefusedFrontier: true,
    });
    this.router.onStateChange(() => this.save());
  }

  private warn(message: string): void {
    (this.opts.warn ?? ((m: string) => console.warn(`[lobby-feast] ${m}`)))(message);
  }

  hasPolicy(lobbyId: string): boolean {
    return this.lobbies.has(lobbyId);
  }

  getPolicy(lobbyId: string): LobbyFeastPolicyView | undefined {
    if (!this.lobbies.has(lobbyId)) return undefined;
    const p = this.router.getRoutingPolicy(lobbyFeastWorkspaceId(lobbyId));
    if (!p) return undefined;
    const { workspaceId: _ws, ...rest } = p;
    return { lobbyId, ...rest };
  }

  /** Strictly validates an owner-supplied policy body and applies it. Throws `FeastPolicyError`. */
  setPolicy(lobbyId: string, body: Record<string, unknown>): LobbyFeastPolicyView {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'policy body must be an object.');
    const unknown = Object.keys(body).filter((k) => !(POLICY_FIELDS as readonly string[]).includes(k));
    if (unknown.length) throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, `Unknown field(s): ${unknown.slice(0, 5).join(', ')}.`);
    const destinations = body.permittedDestinations ?? [FEAST_LOBBY_FRONTIER_AGENT_DESTINATION];
    if (!Array.isArray(destinations) || destinations.some((d) => d !== FEAST_LOBBY_FRONTIER_AGENT_DESTINATION)) {
      throw new FeastPolicyError(
        FEAST_POLICY_INVALID_CODE,
        `A Swarm lobby holds no provider keys: permittedDestinations may only contain '${FEAST_LOBBY_FRONTIER_AGENT_DESTINATION}'.`,
      );
    }
    if (body.allowFrontierReview !== undefined && typeof body.allowFrontierReview !== 'boolean') {
      throw new FeastPolicyError(FEAST_POLICY_INVALID_CODE, 'allowFrontierReview must be a boolean.');
    }
    const policy: FeastRoutingPolicy = {
      workspaceId: lobbyFeastWorkspaceId(lobbyId),
      localPrimaryRoles: body.localPrimaryRoles as string[],
      frontierTeacherRoles: body.frontierTeacherRoles as string[],
      escalateAfterRetries: body.escalateAfterRetries as number,
      permittedDestinations: destinations as string[],
      ...(body.permittedInputClasses !== undefined ? { permittedInputClasses: body.permittedInputClasses as string[] } : {}),
      dataPolicyId: (body.dataPolicyId as string | undefined) ?? 'redacted-frontier',
      costPolicyId: (body.costPolicyId as string | undefined) ?? 'owner-cap-default',
      remainingBudgetUsd: body.remainingBudgetUsd as number,
      allowFrontierReview: (body.allowFrontierReview as boolean | undefined) ?? true,
      allowFrontierTrainingReuse: false,
      allowFrontierExport: false,
    };
    this.lobbies.add(lobbyId);
    try {
      this.router.setRoutingPolicy(policy);
    } catch (err) {
      if (!this.router.hasRoutingPolicy(lobbyFeastWorkspaceId(lobbyId))) this.lobbies.delete(lobbyId);
      throw err;
    }
    this.save();
    return this.getPolicy(lobbyId)!;
  }

  removePolicy(lobbyId: string): boolean {
    const had = this.lobbies.delete(lobbyId);
    this.router.removeRoutingPolicy(lobbyFeastWorkspaceId(lobbyId));
    this.save();
    return had;
  }

  daySpendUsd(lobbyId: string): number {
    return this.router.getDaySpendUsd(lobbyFeastWorkspaceId(lobbyId));
  }

  /** Loads and RE-VALIDATES the persisted policies; anything invalid is dropped with a warning. */
  load(): { policies: number; dispatches: number; warnings: number } {
    const file = this.opts.stateFile;
    const report = { policies: 0, dispatches: 0, warnings: 0 };
    if (!file || !existsSync(file)) return report;
    const warn = (m: string): void => {
      report.warnings += 1;
      this.warn(m);
    };
    let raw: unknown;
    try {
      if (statSync(file).size > MAX_STATE_BYTES) {
        warn(`${file} exceeds ${MAX_STATE_BYTES} bytes; ignored.`);
        return report;
      }
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      warn(`${file} is not valid JSON; ignored (${err instanceof Error ? err.message : String(err)}).`);
      return report;
    }
    if (!raw || typeof raw !== 'object' || (raw as Record<string, unknown>).schema !== LOBBY_FEAST_STATE_SCHEMA) {
      warn(`${file} has an unknown schema; ignored.`);
      return report;
    }
    const state = raw as { policies?: unknown; daySpend?: unknown; dispatches?: unknown };
    this.loading = true;
    try {
      for (const entry of Array.isArray(state.policies) ? state.policies : []) {
        const e = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
        const lobbyId = typeof e.lobbyId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(e.lobbyId) ? e.lobbyId : '';
        if (!lobbyId) {
          warn('Dropped a persisted Feast lobby policy without a valid lobbyId.');
          continue;
        }
        const { lobbyId: _l, workspaceId: _w, allowFrontierTrainingReuse: _t, allowFrontierExport: _x, ...body } = e;
        try {
          this.setPolicy(lobbyId, body);
          report.policies += 1;
        } catch (err) {
          warn(`Dropped persisted Feast policy for lobby '${lobbyId}': ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const spend = state.daySpend && typeof state.daySpend === 'object' && !Array.isArray(state.daySpend) ? (state.daySpend as Record<string, unknown>) : {};
      for (const [lobbyId, rec] of Object.entries(spend)) {
        if (this.lobbies.has(lobbyId)) this.router.restoreDaySpend(lobbyFeastWorkspaceId(lobbyId), rec as FeastDaySpendRecord);
      }
      // Dispatch ledger (bounded, TTL): a remote frontier dispatch still `running` at shutdown stays
      // settleable by the agent's late completion / usage report. Spend is not re-debited.
      const ledger = state.dispatches && typeof state.dispatches === 'object' && !Array.isArray(state.dispatches) ? (state.dispatches as Record<string, unknown>) : {};
      let dropped = 0;
      for (const [lobbyId, recs] of Object.entries(ledger)) {
        if (!this.lobbies.has(lobbyId) || !Array.isArray(recs)) {
          dropped += Array.isArray(recs) ? recs.length : 1;
          continue;
        }
        for (const rec of recs.slice(-FEAST_LEDGER_PERSIST_MAX)) {
          if (this.router.restoreDispatchRecord(rec, { workspaceId: lobbyFeastWorkspaceId(lobbyId), ttlMs: FEAST_LEDGER_PERSIST_TTL_MS })) report.dispatches += 1;
          else dropped += 1;
        }
      }
      if (dropped) warn(`Dropped ${dropped} persisted Feast dispatch record(s) (invalid, expired, duplicate or for a lobby without a policy).`);
    } finally {
      this.loading = false;
    }
    return report;
  }

  /** Atomic save (tmp + rename, 0600) of the lobby policies and today's spend. */
  save(): void {
    const file = this.opts.stateFile;
    if (this.loading || !file) return;
    const allSpend = this.router.exportDaySpend();
    const policies: Array<Record<string, unknown>> = [];
    const daySpend: Record<string, FeastDaySpendRecord> = {};
    const dispatches: Record<string, unknown[]> = {};
    const perLobby = Math.max(20, Math.floor(FEAST_LEDGER_PERSIST_MAX / Math.max(1, this.lobbies.size)));
    for (const lobbyId of this.lobbies) {
      const view = this.getPolicy(lobbyId);
      if (view) policies.push({ ...view });
      const key = normalizeFeastWorkspaceId(lobbyFeastWorkspaceId(lobbyId));
      if (allSpend[key]) daySpend[lobbyId] = allSpend[key];
      const recs = this.router.exportDispatchRecords({ workspaceId: lobbyFeastWorkspaceId(lobbyId), max: perLobby });
      if (recs.length) dispatches[lobbyId] = recs.map(({ workspaceId: _w, ...rest }) => rest);
    }
    const body = JSON.stringify({ schema: LOBBY_FEAST_STATE_SCHEMA, savedAt: new Date().toISOString(), policies, daySpend, dispatches }, null, 2);
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      this.warn(`Could not persist Feast lobby state to ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** `AGENT_OS_LOBBY_FEAST=1` → a Swarm-lobby Feast router (+ persisted state); otherwise undefined. */
export function createLobbyFeastRoutingFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { bridge?: WorkstationBridgeManager; warn?: (m: string) => void } = {},
): LobbyFeastRouting | undefined {
  if (!isLobbyFeastEnabled(env)) return undefined;
  const stateFile = env[LOBBY_FEAST_STATE_FILE_ENV]?.trim() || null;
  const routing = new LobbyFeastRouting({
    ...(opts.bridge ? { bridge: opts.bridge } : {}),
    pricing: FeastModelPricing.fromEnv(env),
    stateFile,
    ...(opts.warn ? { warn: opts.warn } : {}),
  });
  routing.load();
  return routing;
}
