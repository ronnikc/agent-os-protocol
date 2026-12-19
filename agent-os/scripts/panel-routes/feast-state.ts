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
 * - provider / model terms attestations (the fixed deterministic local-tools entry excepted).
 *
 * On load every entry is re-validated: a policy is re-applied through
 * `HybridFeastRouter.setRoutingPolicy` (unknown data / cost policy ids, bad destinations, …
 * → dropped with a warning) and an attestation through `ProviderTermsRegistry.attest` (unknown
 * providers → dropped). A malformed or foreign file is ignored with a warning, never trusted.
 */

import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFile, LOCAL_DETERMINISTIC_PROVIDER_ID, type ProviderTermsRegistry } from '@agent-os/forge';
import {
  isFeastFrontierProviderId,
  normalizeFeastWorkspaceId,
  type FeastRoutingPolicy,
  type HybridFeastRouter,
} from '@agent-os/lobby-server';

export const FEAST_STATE_SCHEMA = 'agent-os-feast-state/v1' as const;
export const FEAST_STATE_FILENAME = 'feast-state.json';
const MAX_STATE_BYTES = 2 * 1024 * 1024;

export interface FeastStateLoadReport {
  loaded: boolean;
  policies: number;
  attestations: number;
  daySpend: number;
  warnings: string[];
}

type Warn = (message: string) => void;

export class FeastStateStore {
  private readonly explicit = new Set<string>();
  private loading = false;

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
    const report: FeastStateLoadReport = { loaded: false, policies: 0, attestations: 0, daySpend: 0, warnings: [] };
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
    const body = JSON.stringify({ schema: FEAST_STATE_SCHEMA, savedAt: new Date().toISOString(), policies, daySpend, providerTerms }, null, 2);
    try {
      atomicWriteFile(this.filePath, body);
    } catch (err) {
      this.warn(`Could not persist Feast state to ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
