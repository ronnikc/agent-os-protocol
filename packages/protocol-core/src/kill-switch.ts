// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Real-Time Fleet Kill-Switch & Zero-Token Behavioral Circuit Breakers
 * (`@agent-os-protocol/protocol-core` — Phase 27 / AO-27E).
 *
 * Provides sub-millisecond O(1) fail-closed safety controls for live autonomous agent fleets:
 *  - `KillSwitchController`: instant revocation across `global`, `agent`, `mandate`, and
 *    `delegation` scopes with pub/sub broadcast for Panel, Lobby, MCP Proxy, and SDK bridges.
 *  - `BehavioralCircuitBreaker`: deterministic zero-LLM-token sliding-window detector for
 *    runaway tool-call velocity, consecutive refusals, and spend-rate spikes.
 */

import { createHash } from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';

export const KILL_SWITCH_ACTIVE_CODE = 'KILL_SWITCH_ACTIVE' as const;
export const CIRCUIT_BREAKER_TRIPPED_CODE = 'CIRCUIT_BREAKER_TRIPPED' as const;

export type KillSwitchScope = 'global' | 'agent' | 'mandate' | 'delegation';

export interface KillSwitchEntry {
  scope: KillSwitchScope;
  targetId: string;
  reason: string;
  activatedBy: string;
  activatedAt: string;
  decisionReceiptDigest?: string;
}

export interface KillSwitchCheckContext {
  agentId?: string;
  mandateRef?: string;
  delegationGrantIds?: readonly string[];
}

export type KillSwitchCheckResult =
  | { allowed: true }
  | {
      allowed: false;
      code: typeof KILL_SWITCH_ACTIVE_CODE;
      entry: KillSwitchEntry;
      reason: string;
    };

export type KillSwitchEventListener = (event: {
  type: 'activated' | 'cleared';
  entry: KillSwitchEntry;
}) => void;

/**
 * Sub-second fleet-wide emergency kill-switch and instant revocation broadcast controller.
 */
export class KillSwitchController {
  private readonly activeEntries = new Map<string, KillSwitchEntry>();
  private readonly listeners = new Set<KillSwitchEventListener>();

  private static makeKey(scope: KillSwitchScope, targetId: string): string {
    return `${scope}:${scope === 'global' ? '*' : targetId.trim()}`;
  }

  activate(params: {
    scope: KillSwitchScope;
    targetId?: string;
    reason: string;
    activatedBy: string;
    decisionReceiptDigest?: string;
    activatedAt?: string;
  }): KillSwitchEntry {
    const targetId = params.scope === 'global' ? '*' : (params.targetId ?? '').trim();
    if (params.scope !== 'global' && !targetId) {
      throw new Error(`targetId is required for kill-switch scope "${params.scope}".`);
    }
    const entry: KillSwitchEntry = {
      scope: params.scope,
      targetId,
      reason: params.reason.trim() || 'Emergency kill-switch activated',
      activatedBy: params.activatedBy.trim() || 'operator',
      activatedAt: params.activatedAt ?? new Date().toISOString(),
      ...(params.decisionReceiptDigest ? { decisionReceiptDigest: params.decisionReceiptDigest } : {}),
    };
    this.activeEntries.set(KillSwitchController.makeKey(entry.scope, entry.targetId), entry);
    for (const listener of this.listeners) {
      try {
        listener({ type: 'activated', entry });
      } catch {
        // Isolate subscriber errors so kill-switch broadcast never stalls
      }
    }
    return entry;
  }

  clear(scope: KillSwitchScope, targetId = '*'): boolean {
    const key = KillSwitchController.makeKey(scope, targetId);
    const existing = this.activeEntries.get(key);
    if (!existing) return false;
    this.activeEntries.delete(key);
    for (const listener of this.listeners) {
      try {
        listener({ type: 'cleared', entry: existing });
      } catch {
        // Isolate subscriber errors
      }
    }
    return true;
  }

  subscribe(listener: KillSwitchEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  listActive(): KillSwitchEntry[] {
    return [...this.activeEntries.values()];
  }

  /**
   * O(1) fail-closed check evaluated before every governed tool call or settlement.
   */
  check(ctx: KillSwitchCheckContext = {}): KillSwitchCheckResult {
    const globalEntry = this.activeEntries.get('global:*');
    if (globalEntry) {
      return {
        allowed: false,
        code: KILL_SWITCH_ACTIVE_CODE,
        entry: globalEntry,
        reason: `Global fleet kill-switch active: ${globalEntry.reason}`,
      };
    }
    if (ctx.agentId) {
      const agentEntry = this.activeEntries.get(KillSwitchController.makeKey('agent', ctx.agentId));
      if (agentEntry) {
        return {
          allowed: false,
          code: KILL_SWITCH_ACTIVE_CODE,
          entry: agentEntry,
          reason: `Agent "${ctx.agentId}" kill-switch active: ${agentEntry.reason}`,
        };
      }
    }
    if (ctx.mandateRef) {
      const mandateEntry = this.activeEntries.get(
        KillSwitchController.makeKey('mandate', ctx.mandateRef),
      );
      if (mandateEntry) {
        return {
          allowed: false,
          code: KILL_SWITCH_ACTIVE_CODE,
          entry: mandateEntry,
          reason: `Mandate "${ctx.mandateRef}" revoked via kill-switch: ${mandateEntry.reason}`,
        };
      }
    }
    if (ctx.delegationGrantIds) {
      for (const gid of ctx.delegationGrantIds) {
        const delEntry = this.activeEntries.get(KillSwitchController.makeKey('delegation', gid));
        if (delEntry) {
          return {
            allowed: false,
            code: KILL_SWITCH_ACTIVE_CODE,
            entry: delEntry,
            reason: `Delegation "${gid}" revoked via kill-switch: ${delEntry.reason}`,
          };
        }
      }
    }
    return { allowed: true };
  }

  snapshotDigest(): string {
    return createHash('sha256')
      .update(canonicalDecisionJson(this.listActive()), 'utf8')
      .digest('hex');
  }
}

export interface BehavioralCircuitBreakerConfig {
  /** Sliding window duration in milliseconds (default: 60_000 ms). */
  windowMs?: number;
  /** Maximum tool calls permitted per agent inside `windowMs` before tripping (default: 30). */
  maxCallsPerWindow?: number;
  /** Maximum consecutive refused calls before tripping (default: 3). */
  maxConsecutiveRefusals?: number;
  /** Maximum cumulative USD spend permitted inside `windowMs` before tripping (default: 100). */
  maxSpendUsdPerWindow?: number;
  /** Optional clock override for deterministic tests. */
  nowMs?: () => number;
}

export interface CircuitBreakerTripInfo {
  agentId: string;
  trigger: 'CALL_VELOCITY_EXCEEDED' | 'CONSECUTIVE_REFUSALS_EXCEEDED' | 'SPEND_VELOCITY_EXCEEDED';
  trippedAt: string;
  reason: string;
  observedValue: number;
  thresholdValue: number;
}

export type CircuitBreakerCheckResult =
  | { allowed: true; state: 'CLOSED' }
  | {
      allowed: false;
      state: 'OPEN';
      code: typeof CIRCUIT_BREAKER_TRIPPED_CODE;
      trip: CircuitBreakerTripInfo;
      reason: string;
    };

interface AgentWindowState {
  callTimestampsMs: number[];
  spendEntries: Array<{ tsMs: number; usd: number }>;
  consecutiveRefusals: number;
  trip?: CircuitBreakerTripInfo;
}

/**
 * Deterministic zero-LLM-token behavioral anomaly circuit breaker.
 * Trips fail-closed into `OPEN` state (`CIRCUIT_BREAKER_TRIPPED`) on runaway tool velocity,
 * consecutive policy refusals, or spend-rate spikes until explicitly reset by a human operator.
 */
export class BehavioralCircuitBreaker {
  readonly windowMs: number;
  readonly maxCallsPerWindow: number;
  readonly maxConsecutiveRefusals: number;
  readonly maxSpendUsdPerWindow: number;
  private readonly nowMs: () => number;
  private readonly agents = new Map<string, AgentWindowState>();

  constructor(config: BehavioralCircuitBreakerConfig = {}) {
    this.windowMs = Math.max(1_000, config.windowMs ?? 60_000);
    this.maxCallsPerWindow = Math.max(1, config.maxCallsPerWindow ?? 30);
    this.maxConsecutiveRefusals = Math.max(1, config.maxConsecutiveRefusals ?? 3);
    this.maxSpendUsdPerWindow =
      typeof config.maxSpendUsdPerWindow === 'number' && Number.isFinite(config.maxSpendUsdPerWindow)
        ? Math.max(0, config.maxSpendUsdPerWindow)
        : 100;
    this.nowMs = config.nowMs ?? (() => Date.now());
  }

  private getState(agentId: string): AgentWindowState {
    const key = agentId.trim() || 'default-agent';
    let st = this.agents.get(key);
    if (!st) {
      st = { callTimestampsMs: [], spendEntries: [], consecutiveRefusals: 0 };
      this.agents.set(key, st);
    }
    return st;
  }

  private prune(st: AgentWindowState, now: number): void {
    const cutoff = now - this.windowMs;
    st.callTimestampsMs = st.callTimestampsMs.filter((t) => t > cutoff);
    st.spendEntries = st.spendEntries.filter((e) => e.tsMs > cutoff);
  }

  /**
   * Evaluates and records an attempted agent invocation (and optional USD spend).
   * Trips fail-closed immediately if velocity, spend rate, or refusal thresholds are breached.
   */
  checkAndRecordAttempt(agentId: string, spendUsd = 0): CircuitBreakerCheckResult {
    const key = agentId.trim() || 'default-agent';
    const st = this.getState(key);
    if (st.trip) {
      return {
        allowed: false,
        state: 'OPEN',
        code: CIRCUIT_BREAKER_TRIPPED_CODE,
        trip: st.trip,
        reason: st.trip.reason,
      };
    }

    const now = this.nowMs();
    this.prune(st, now);

    const nextCallCount = st.callTimestampsMs.length + 1;
    if (nextCallCount > this.maxCallsPerWindow) {
      st.trip = {
        agentId: key,
        trigger: 'CALL_VELOCITY_EXCEEDED',
        trippedAt: new Date(now).toISOString(),
        reason: `Agent "${key}" exceeded ${this.maxCallsPerWindow} calls within ${this.windowMs}ms (observed ${nextCallCount}).`,
        observedValue: nextCallCount,
        thresholdValue: this.maxCallsPerWindow,
      };
      return {
        allowed: false,
        state: 'OPEN',
        code: CIRCUIT_BREAKER_TRIPPED_CODE,
        trip: st.trip,
        reason: st.trip.reason,
      };
    }

    const safeSpend = Number.isFinite(spendUsd) && spendUsd > 0 ? spendUsd : 0;
    const windowSpend = st.spendEntries.reduce((sum, e) => sum + e.usd, 0) + safeSpend;
    if (safeSpend > 0 && windowSpend > this.maxSpendUsdPerWindow + 1e-9) {
      st.trip = {
        agentId: key,
        trigger: 'SPEND_VELOCITY_EXCEEDED',
        trippedAt: new Date(now).toISOString(),
        reason: `Agent "${key}" exceeded $${this.maxSpendUsdPerWindow} spend velocity within ${this.windowMs}ms (observed $${windowSpend.toFixed(2)}).`,
        observedValue: Number(windowSpend.toFixed(6)),
        thresholdValue: this.maxSpendUsdPerWindow,
      };
      return {
        allowed: false,
        state: 'OPEN',
        code: CIRCUIT_BREAKER_TRIPPED_CODE,
        trip: st.trip,
        reason: st.trip.reason,
      };
    }

    st.callTimestampsMs.push(now);
    if (safeSpend > 0) {
      st.spendEntries.push({ tsMs: now, usd: safeSpend });
    }
    return { allowed: true, state: 'CLOSED' };
  }

  /** Records an invocation outcome so consecutive refusals trip the breaker fail-closed. */
  recordOutcome(agentId: string, outcome: 'allowed' | 'refused'): CircuitBreakerCheckResult {
    const key = agentId.trim() || 'default-agent';
    const st = this.getState(key);
    if (st.trip) {
      return {
        allowed: false,
        state: 'OPEN',
        code: CIRCUIT_BREAKER_TRIPPED_CODE,
        trip: st.trip,
        reason: st.trip.reason,
      };
    }
    if (outcome === 'allowed') {
      st.consecutiveRefusals = 0;
      return { allowed: true, state: 'CLOSED' };
    }
    st.consecutiveRefusals += 1;
    if (st.consecutiveRefusals >= this.maxConsecutiveRefusals) {
      const now = this.nowMs();
      st.trip = {
        agentId: key,
        trigger: 'CONSECUTIVE_REFUSALS_EXCEEDED',
        trippedAt: new Date(now).toISOString(),
        reason: `Agent "${key}" hit ${st.consecutiveRefusals} consecutive refusals (threshold ${this.maxConsecutiveRefusals}); paused for human review.`,
        observedValue: st.consecutiveRefusals,
        thresholdValue: this.maxConsecutiveRefusals,
      };
      return {
        allowed: false,
        state: 'OPEN',
        code: CIRCUIT_BREAKER_TRIPPED_CODE,
        trip: st.trip,
        reason: st.trip.reason,
      };
    }
    return { allowed: true, state: 'CLOSED' };
  }

  /** Resets a tripped agent breaker explicitly after operator review. */
  reset(agentId: string): boolean {
    const key = agentId.trim() || 'default-agent';
    const st = this.agents.get(key);
    if (!st) return false;
    st.callTimestampsMs = [];
    st.spendEntries = [];
    st.consecutiveRefusals = 0;
    st.trip = undefined;
    return true;
  }

  listTripped(): CircuitBreakerTripInfo[] {
    const out: CircuitBreakerTripInfo[] = [];
    for (const st of this.agents.values()) {
      if (st.trip) out.push(st.trip);
    }
    return out;
  }
}
