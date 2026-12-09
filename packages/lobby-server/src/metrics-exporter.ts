// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * OpenMetrics / Prometheus Exporter (`@agent-os/lobby-server` — Phase 19 / AO-19B).
 *
 * Exposes zero-PII, low-cardinality operational telemetry for SRE scrapers on
 * both the Hosted Lobby (`GET /metrics`) and the Local Desktop Panel (`GET /metrics`):
 *   - `agent_os_pipeline_executions_total{caller_kind,outcome}`
 *   - `agent_os_capability_refusals_total{reason}`
 *   - `agent_os_decision_receipts_total{status}`
 *   - `agent_os_x402_settlements_total{facilitator,status}`
 *   - `agent_os_pipeline_duration_ms` (histogram: `_bucket`, `_sum`, `_count`)
 *
 * Security / Privacy invariant:
 *   - NEVER includes user IDs, email addresses, DIDs, prompts, file paths,
 *     URLs, repository names, or secret values in any metric label.
 */

import type {
  ExecutionEvidenceSink,
  ExecutionTraceRecord,
} from '@agent-os-protocol/protocol-core';

export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export const DEFAULT_DURATION_BUCKETS_MS = [
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000,
] as const;

const ALLOWED_CALLER_KINDS = new Set([
  'local-tool',
  'local-api',
  'background-agent',
  'governance-bridge',
  'mcp-proxy',
  'github-connector',
  'slack-relay',
  'discord-relay',
  'custom',
]);

const ALLOWED_OUTCOMES = new Set([
  'allowed',
  'denied',
  'refused',
  'error',
]);

const ALLOWED_RECEIPT_STATUSES = new Set([
  'verified',
  'rejected',
  'missing',
  'quorum_satisfied',
  'quorum_pending',
]);

const ALLOWED_SETTLEMENT_STATUSES = new Set([
  'settled',
  'sponsored',
  'cap_refused',
  'failed',
  'pending',
]);

/**
 * Normalizes a low-cardinality label value, guaranteeing zero PII or
 * Prometheus exposition escaping hazards.
 */
export function sanitizeMetricLabelValue(
  raw: string | undefined | null,
  fallback = 'other',
  allowlist?: ReadonlySet<string>,
): string {
  const normalized = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  if (!normalized) return fallback;
  if (allowlist && !allowlist.has(normalized)) return fallback;
  return normalized;
}

function escapePrometheusLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export interface MetricsSnapshot {
  pipelineExecutions: Record<string, number>;
  capabilityRefusals: Record<string, number>;
  decisionReceipts: Record<string, number>;
  x402Settlements: Record<string, number>;
  pipelineDurationMs: {
    buckets: Array<{ le: number; count: number }>;
    sum: number;
    count: number;
  };
}

export class AgentOsMetricsRegistry {
  private readonly pipelineExecutions = new Map<string, number>();
  private readonly capabilityRefusals = new Map<string, number>();
  private readonly decisionReceipts = new Map<string, number>();
  private readonly x402Settlements = new Map<string, number>();
  private readonly bucketBounds: number[];
  private readonly bucketCounts: number[];
  private durationSum = 0;
  private durationCount = 0;

  constructor(durationBucketsMs: readonly number[] = DEFAULT_DURATION_BUCKETS_MS) {
    this.bucketBounds = [...durationBucketsMs].filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    this.bucketCounts = new Array<number>(this.bucketBounds.length).fill(0);
  }

  recordPipelineExecution(params: {
    callerKind: string;
    outcome: string;
    durationMs?: number;
  }): void {
    const callerKind = sanitizeMetricLabelValue(params.callerKind, 'custom', ALLOWED_CALLER_KINDS);
    const outcome = sanitizeMetricLabelValue(params.outcome, 'error', ALLOWED_OUTCOMES);
    const key = `${callerKind}|${outcome}`;
    this.pipelineExecutions.set(key, (this.pipelineExecutions.get(key) ?? 0) + 1);

    if (typeof params.durationMs === 'number' && Number.isFinite(params.durationMs) && params.durationMs >= 0) {
      this.observePipelineDuration(params.durationMs);
    }
  }

  recordCapabilityRefusal(reason: string): void {
    const safeReason = sanitizeMetricLabelValue(reason, 'policy_denied');
    this.capabilityRefusals.set(safeReason, (this.capabilityRefusals.get(safeReason) ?? 0) + 1);
  }

  recordDecisionReceipt(status: string): void {
    const safeStatus = sanitizeMetricLabelValue(status, 'rejected', ALLOWED_RECEIPT_STATUSES);
    this.decisionReceipts.set(safeStatus, (this.decisionReceipts.get(safeStatus) ?? 0) + 1);
  }

  recordX402Settlement(params: { facilitator: string; status: string }): void {
    const facilitator = sanitizeMetricLabelValue(params.facilitator, 'unknown');
    const status = sanitizeMetricLabelValue(params.status, 'failed', ALLOWED_SETTLEMENT_STATUSES);
    const key = `${facilitator}|${status}`;
    this.x402Settlements.set(key, (this.x402Settlements.get(key) ?? 0) + 1);
  }

  observePipelineDuration(durationMs: number): void {
    const clamped = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
    this.durationSum += clamped;
    this.durationCount += 1;
    for (let i = 0; i < this.bucketBounds.length; i += 1) {
      if (clamped <= this.bucketBounds[i]) {
        this.bucketCounts[i] += 1;
      }
    }
  }

  recordPipelineTrace(trace: ExecutionTraceRecord): void {
    const outcome =
      trace.status === 'allowed'
        ? 'allowed'
        : trace.status === 'denied'
          ? 'refused'
          : 'error';
    this.recordPipelineExecution({
      callerKind: trace.callerKind,
      outcome,
      durationMs: trace.durationMs,
    });
    if (trace.status !== 'allowed') {
      this.recordCapabilityRefusal(trace.errorCode || trace.stageFailed || 'policy_denied');
    }
    if (trace.receiptDigest) {
      this.recordDecisionReceipt('verified');
    } else if (trace.stageFailed === 'decision_gate') {
      this.recordDecisionReceipt('missing');
    }
  }

  snapshot(): MetricsSnapshot {
    return {
      pipelineExecutions: Object.fromEntries(this.pipelineExecutions.entries()),
      capabilityRefusals: Object.fromEntries(this.capabilityRefusals.entries()),
      decisionReceipts: Object.fromEntries(this.decisionReceipts.entries()),
      x402Settlements: Object.fromEntries(this.x402Settlements.entries()),
      pipelineDurationMs: {
        buckets: this.bucketBounds.map((le, idx) => ({ le, count: this.bucketCounts[idx] })),
        sum: Number(this.durationSum.toFixed(3)),
        count: this.durationCount,
      },
    };
  }

  renderPrometheusMetrics(): string {
    const lines: string[] = [];

    lines.push('# HELP agent_os_pipeline_executions_total Total ExecutionGovernancePipeline runs by caller kind and outcome.');
    lines.push('# TYPE agent_os_pipeline_executions_total counter');
    if (this.pipelineExecutions.size === 0) {
      lines.push('agent_os_pipeline_executions_total{caller_kind="custom",outcome="allowed"} 0');
    } else {
      for (const [key, count] of [...this.pipelineExecutions.entries()].sort()) {
        const [callerKind, outcome] = key.split('|');
        lines.push(
          `agent_os_pipeline_executions_total{caller_kind="${escapePrometheusLabelValue(callerKind)}",outcome="${escapePrometheusLabelValue(outcome)}"} ${count}`,
        );
      }
    }

    lines.push('# HELP agent_os_capability_refusals_total Total fail-closed capability, policy, and receipt refusals by reason.');
    lines.push('# TYPE agent_os_capability_refusals_total counter');
    if (this.capabilityRefusals.size === 0) {
      lines.push('agent_os_capability_refusals_total{reason="none"} 0');
    } else {
      for (const [reason, count] of [...this.capabilityRefusals.entries()].sort()) {
        lines.push(
          `agent_os_capability_refusals_total{reason="${escapePrometheusLabelValue(reason)}"} ${count}`,
        );
      }
    }

    lines.push('# HELP agent_os_decision_receipts_total Total cryptographic DecisionReceipt verification outcomes.');
    lines.push('# TYPE agent_os_decision_receipts_total counter');
    if (this.decisionReceipts.size === 0) {
      lines.push('agent_os_decision_receipts_total{status="verified"} 0');
    } else {
      for (const [status, count] of [...this.decisionReceipts.entries()].sort()) {
        lines.push(
          `agent_os_decision_receipts_total{status="${escapePrometheusLabelValue(status)}"} ${count}`,
        );
      }
    }

    lines.push('# HELP agent_os_x402_settlements_total Total x402 payment and facilitator sponsorship outcomes.');
    lines.push('# TYPE agent_os_x402_settlements_total counter');
    if (this.x402Settlements.size === 0) {
      lines.push('agent_os_x402_settlements_total{facilitator="default",status="settled"} 0');
    } else {
      for (const [key, count] of [...this.x402Settlements.entries()].sort()) {
        const [facilitator, status] = key.split('|');
        lines.push(
          `agent_os_x402_settlements_total{facilitator="${escapePrometheusLabelValue(facilitator)}",status="${escapePrometheusLabelValue(status)}"} ${count}`,
        );
      }
    }

    lines.push('# HELP agent_os_pipeline_duration_ms ExecutionGovernancePipeline end-to-end duration in milliseconds.');
    lines.push('# TYPE agent_os_pipeline_duration_ms histogram');
    for (let i = 0; i < this.bucketBounds.length; i += 1) {
      lines.push(`agent_os_pipeline_duration_ms_bucket{le="${this.bucketBounds[i]}"} ${this.bucketCounts[i]}`);
    }
    lines.push(`agent_os_pipeline_duration_ms_bucket{le="+Inf"} ${this.durationCount}`);
    lines.push(`agent_os_pipeline_duration_ms_sum ${Number(this.durationSum.toFixed(3))}`);
    lines.push(`agent_os_pipeline_duration_ms_count ${this.durationCount}`);

    return `${lines.join('\n')}\n`;
  }
}

export function createPipelineMetricsSink(
  registry: AgentOsMetricsRegistry,
): ExecutionEvidenceSink {
  return {
    onTrace: (trace) => {
      registry.recordPipelineTrace(trace);
    },
    onRefusal: (refusal) => {
      registry.recordCapabilityRefusal(refusal.reasonCode || 'policy_denied');
    },
    onReceipt: () => {
      registry.recordDecisionReceipt('verified');
    },
  };
}
