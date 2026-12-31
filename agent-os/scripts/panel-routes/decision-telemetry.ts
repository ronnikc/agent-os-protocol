// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderQuotaInput, TaggedMetricInput } from '@agent-os-protocol/protocol-core';

interface DecisionTelemetrySnapshot {
  backgroundPaused?: boolean;
  confirmedSpendUsd?: TaggedMetricInput<number>;
  reservedSpendUsd?: TaggedMetricInput<number>;
  providerQuotas?: ProviderQuotaInput[];
  gpuThermal?: TaggedMetricInput<string>;
  stalledThresholdMs?: number;
}

export function readOptionalTelemetry(stateDir: string): DecisionTelemetrySnapshot {
  const telemetryPath = join(stateDir, 'decision-telemetry.json');
  if (!existsSync(telemetryPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(telemetryPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const metric = <T extends string | number>(input: TaggedMetricInput<T> | undefined, kind: 'string' | 'number') => {
      if (!input || typeof input.source !== 'string' || !input.source.trim()
          || !['reported', 'estimated', 'stale', 'unavailable'].includes(input.freshness)
          || (input.value != null && typeof input.value !== kind)
          || (typeof input.value === 'number' && (!Number.isFinite(input.value) || input.value < 0))
          || (input.observed_at != null && (typeof input.observed_at !== 'string' || !Number.isFinite(Date.parse(input.observed_at))))) return undefined;
      return input;
    };
    const snapshot = parsed as DecisionTelemetrySnapshot;
    return {
      confirmedSpendUsd: metric(snapshot.confirmedSpendUsd, 'number'),
      reservedSpendUsd: metric(snapshot.reservedSpendUsd, 'number'),
      gpuThermal: metric(snapshot.gpuThermal, 'string'),
      stalledThresholdMs: typeof snapshot.stalledThresholdMs === 'number' && snapshot.stalledThresholdMs > 0
        ? snapshot.stalledThresholdMs : undefined,
      backgroundPaused: snapshot.backgroundPaused === true,
      providerQuotas: Array.isArray(snapshot.providerQuotas) ? snapshot.providerQuotas
        .filter(q => typeof q?.label === 'string' && typeof q.provider_id === 'string')
        .map(q => ({
          provider_id: q.provider_id,
          label: q.label,
          limit_status: metric(q.limit_status, 'string'),
          remaining: metric(q.remaining, 'number'),
          ...(q.limit ? { limit: metric(q.limit, 'number') } : {}),
          ...(typeof q.remaining_unit === 'string' ? { remaining_unit: q.remaining_unit } : {}),
          ...(typeof q.limit_unit === 'string' ? { limit_unit: q.limit_unit } : {}),
          ...(q.used_pct ? { used_pct: metric(q.used_pct, 'number') } : {}),
          ...(typeof q.window_label === 'string' ? { window_label: q.window_label } : {}),
          reset_at: metric(q.reset_at, 'string'),
          ...(Array.isArray(q.windows)
            ? {
                windows: q.windows
                  .filter((w) => w && typeof w.window_label === 'string' && w.window_label.trim().length > 0)
                  .map((w) => ({
                    window_label: w.window_label,
                    remaining: metric(w.remaining, 'number'),
                    ...(w.limit ? { limit: metric(w.limit, 'number') } : {}),
                    ...(typeof w.remaining_unit === 'string' ? { remaining_unit: w.remaining_unit } : {}),
                    ...(typeof w.limit_unit === 'string' ? { limit_unit: w.limit_unit } : {}),
                    ...(w.used_pct ? { used_pct: metric(w.used_pct, 'number') } : {}),
                    reset_at: metric(w.reset_at, 'string'),
                  })),
              }
            : {}),
        })) : [],
    };
  } catch {
    return {};
  }
}
