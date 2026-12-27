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
        .map(q => ({ provider_id: q.provider_id, label: q.label, limit_status: metric(q.limit_status, 'string'),
          remaining: metric(q.remaining, 'number'), reset_at: metric(q.reset_at, 'string') })) : [],
    };
  } catch {
    return {};
  }
}
