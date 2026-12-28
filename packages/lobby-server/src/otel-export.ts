// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * OpenTelemetry (OTLP/JSON) Trace Exporter (Phase 7 Sprint 7.5.0)
 *
 * Emits standards-compliant OTLP/JSON `resourceSpans` from Agent OS Run Traces,
 * Outcome Telemetry records, and Automation Execution history — with automatic
 * secret redaction so traces are safe to ship to Datadog, Grafana Tempo, Honeycomb,
 * Jaeger, or local OTel Collectors.
 */

import { createHash } from 'node:crypto';
import { redactSensitiveText, type DecisionReceipt } from '@agent-os-protocol/protocol-core';
import type { TaskRunTrace } from './hosted/run-trace.js';
import type { AutomationExecutionRecord } from './automations.js';
import type { TenantResidencyPolicy } from './postgres-governance-plane.js';

export interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
}

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number; // 1 = SPAN_KIND_INTERNAL, 2 = SERVER, 3 = CLIENT
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  status: {
    code: number; // 0 = UNSET, 1 = OK, 2 = ERROR
    message?: string;
  };
}

export interface OtlpResourceSpans {
  resource: {
    attributes: OtlpKeyValue[];
  };
  scopeSpans: Array<{
    scope: {
      name: string;
      version: string;
    };
    spans: OtlpSpan[];
  }>;
}

export interface OtlpTraceExportPayload {
  resourceSpans: OtlpResourceSpans[];
  meta: {
    exportedAt: string;
    spanCount: number;
    serviceName: string;
    serviceVersion: string;
  };
}

export interface OtelOutcomeInput {
  id?: string;
  runId?: string;
  taskId?: string;
  agentSlug: string;
  skillSlugs?: string[];
  model?: string;
  provider?: string;
  status: string;
  tokensUsed?: number;
  costUsd?: number;
  latencyMs?: number;
  createdAt?: string;
  decisionReceiptDigest?: string;
  termsDigest?: string;
  mandateRef?: string;
}

export interface OtelExportInput {
  serviceName?: string;
  serviceVersion?: string;
  workspaceName?: string;
  taskTraces?: TaskRunTrace[];
  outcomes?: OtelOutcomeInput[];
  automations?: AutomationExecutionRecord[];
  decisionReceipts?: DecisionReceipt[];
}

function deterministicHex(seed: string, bytes: number): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, bytes * 2);
}

function toUnixNano(isoOrMs: string | number | undefined, fallbackMs: number): bigint {
  if (typeof isoOrMs === 'number' && Number.isFinite(isoOrMs)) {
    return BigInt(Math.max(0, Math.floor(isoOrMs))) * 1_000_000n;
  }
  if (typeof isoOrMs === 'string' && isoOrMs.trim()) {
    const parsed = Date.parse(isoOrMs);
    if (!Number.isNaN(parsed)) {
      return BigInt(Math.max(0, Math.floor(parsed))) * 1_000_000n;
    }
  }
  return BigInt(Math.max(0, Math.floor(fallbackMs))) * 1_000_000n;
}

function safeText(value: string): string {
  return redactSensitiveText(value).text;
}

function strAttr(key: string, value: string): OtlpKeyValue {
  return { key, value: { stringValue: safeText(value) } };
}

function intAttr(key: string, value: number): OtlpKeyValue {
  return { key, value: { intValue: String(Math.round(value)) } };
}

function dblAttr(key: string, value: number): OtlpKeyValue {
  return { key, value: { doubleValue: Number(value) } };
}

function boolAttr(key: string, value: boolean): OtlpKeyValue {
  return { key, value: { boolValue: Boolean(value) } };
}

export function exportOpenTelemetryTraces(input: OtelExportInput = {}): OtlpTraceExportPayload {
  const serviceName = input.serviceName || 'agent-os-protocol';
  const serviceVersion = input.serviceVersion || '1.5.0';
  const nowMs = Date.now();
  const spans: OtlpSpan[] = [];

  // 1. Convert TaskRunTrace records (root span + timeline child spans)
  for (const trace of input.taskTraces ?? []) {
    const traceId = deterministicHex(`task-trace:${trace.taskId}`, 16);
    const rootSpanId = deterministicHex(`task-root:${trace.taskId}`, 8);
    const timelineMs = trace.timeline
      .map((e) => Date.parse(e.at))
      .filter((ms) => !Number.isNaN(ms))
      .sort((a, b) => a - b);
    const startMs = timelineMs[0] ?? nowMs - 1000;
    const endMs = Math.max(startMs + 1, timelineMs[timelineMs.length - 1] ?? nowMs);
    const failed = trace.status === 'failed' || trace.status === 'rejected' || trace.status === 'cancelled';

    spans.push({
      traceId,
      spanId: rootSpanId,
      name: safeText(`agent_os.task ${trace.title || trace.taskId}`),
      kind: 1,
      startTimeUnixNano: toUnixNano(startMs, nowMs).toString(),
      endTimeUnixNano: toUnixNano(endMs, nowMs).toString(),
      attributes: [
        strAttr('agent_os.task.id', trace.taskId),
        strAttr('agent_os.task.status', trace.status),
        strAttr('agent_os.agent.slug', trace.assignedTo || 'unassigned'),
        intAttr('gen_ai.usage.total_tokens', trace.tokens?.total ?? 0),
        dblAttr('agent_os.cost_usd', trace.tokens?.estimatedCostUsd ?? 0),
        strAttr('agent_os.recalled_skills', (trace.recalledSkills ?? []).join(',')),
      ],
      status: { code: failed ? 2 : 1, ...(failed ? { message: `Task ${trace.status}` } : {}) },
    });

    trace.timeline.forEach((entry, idx) => {
      const childStart = toUnixNano(entry.at, startMs + idx * 10);
      const childEnd = childStart + 5_000_000n;
      spans.push({
        traceId,
        spanId: deterministicHex(`task-event:${trace.taskId}:${idx}:${entry.at}`, 8),
        parentSpanId: rootSpanId,
        name: safeText(`agent_os.event.${entry.kind}`),
        kind: 1,
        startTimeUnixNano: childStart.toString(),
        endTimeUnixNano: childEnd.toString(),
        attributes: [
          strAttr('agent_os.event.kind', entry.kind),
          strAttr('agent_os.event.summary', entry.summary),
          ...(entry.actor ? [strAttr('agent_os.actor', entry.actor)] : []),
        ],
        status: { code: entry.kind === 'guardrail' ? 2 : 1 },
      });
    });
  }

  // 2. Convert Outcome Telemetry records
  (input.outcomes ?? []).forEach((outcome, idx) => {
    const key = outcome.id || outcome.runId || `${outcome.agentSlug}:${idx}:${outcome.createdAt ?? nowMs}`;
    const traceId = deterministicHex(`outcome-trace:${outcome.runId || outcome.taskId || key}`, 16);
    const spanId = deterministicHex(`outcome-span:${key}`, 8);
    const endNs = toUnixNano(outcome.createdAt, nowMs);
    const latencyNs = BigInt(Math.max(1, Math.round(outcome.latencyMs ?? 50))) * 1_000_000n;
    const startNs = endNs > latencyNs ? endNs - latencyNs : 0n;
    const isError = outcome.status === 'failed' || outcome.status === 'error' || outcome.status === 'rolled_back';

    const attrs: OtlpKeyValue[] = [
      strAttr('agent_os.agent.slug', outcome.agentSlug),
      strAttr('agent_os.outcome.status', outcome.status),
      intAttr('gen_ai.usage.total_tokens', outcome.tokensUsed ?? 0),
      dblAttr('agent_os.cost_usd', outcome.costUsd ?? 0),
      intAttr('agent_os.latency_ms', outcome.latencyMs ?? 0),
    ];
    if (outcome.model) attrs.push(strAttr('gen_ai.request.model', outcome.model));
    if (outcome.provider) attrs.push(strAttr('gen_ai.system', outcome.provider));
    if (outcome.skillSlugs?.length) attrs.push(strAttr('agent_os.skills', outcome.skillSlugs.join(',')));
    if (outcome.decisionReceiptDigest) {
      attrs.push(strAttr('agent_os.decision_receipt.payload_digest', outcome.decisionReceiptDigest));
    }
    if (outcome.termsDigest) {
      attrs.push(strAttr('agent_os.terms_digest', outcome.termsDigest));
    }
    if (outcome.mandateRef) {
      attrs.push(strAttr('agent_os.mandate_ref', outcome.mandateRef));
    }

    spans.push({
      traceId,
      spanId,
      name: safeText(`agent_os.outcome ${outcome.agentSlug}`),
      kind: 3,
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes: attrs,
      status: { code: isError ? 2 : 1, ...(isError ? { message: outcome.status } : {}) },
    });
  });

  // 3. Convert Automation Execution records
  (input.automations ?? []).forEach((exec) => {
    const traceId = deterministicHex(`automation-trace:${exec.ruleId}:${exec.execId}`, 16);
    const spanId = deterministicHex(`automation-span:${exec.execId}`, 8);
    const startNs = toUnixNano(exec.at, nowMs);
    const endNs = startNs + 10_000_000n;
    const isSkipped = exec.status !== 'dispatched';

    spans.push({
      traceId,
      spanId,
      name: safeText(`agent_os.automation ${exec.ruleName}`),
      kind: 1,
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes: [
        strAttr('agent_os.automation.rule_id', exec.ruleId),
        strAttr('agent_os.automation.trigger', exec.triggerKind),
        strAttr('agent_os.agent.slug', exec.targetAgent),
        strAttr('agent_os.automation.status', exec.status),
        boolAttr('agent_os.automation.skipped', isSkipped),
        ...(exec.renderedPrompt ? [strAttr('agent_os.automation.prompt', exec.renderedPrompt)] : []),
      ],
      status: { code: 1 },
    });
  });

  // 4. Convert Signed Operator DecisionReceipts (Phase 10 Sprint 10.3.0)
  (input.decisionReceipts ?? []).forEach((receipt) => {
    const traceId = deterministicHex(`decision-trace:${receipt.payload.request_id}`, 16);
    const spanId = deterministicHex(`decision-span:${receipt.payload_digest}`, 8);
    const startNs = toUnixNano(receipt.payload.decided_at, nowMs);
    const endNs = startNs + 5_000_000n;
    const isRejected = receipt.payload.decision === 'rejected';
    const attrs: OtlpKeyValue[] = [
      strAttr('agent_os.decision_receipt.request_id', receipt.payload.request_id),
      strAttr('agent_os.decision_receipt.decision', receipt.payload.decision),
      strAttr('agent_os.decision_receipt.payload_digest', receipt.payload_digest),
      strAttr('agent_os.terms_digest', receipt.payload.terms_digest),
      strAttr('agent_os.agent.slug', receipt.payload.agent_id),
      strAttr('agent_os.decision_receipt.signer_id', receipt.signer.id),
      strAttr('agent_os.decision_receipt.signer_scheme', receipt.signer.scheme),
    ];
    if (receipt.payload.mandate_ref) {
      attrs.push(strAttr('agent_os.mandate_ref', receipt.payload.mandate_ref));
    }

    spans.push({
      traceId,
      spanId,
      name: safeText(`agent_os.decision_receipt ${receipt.payload.request_id}`),
      kind: 1,
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes: attrs,
      status: { code: isRejected ? 2 : 1, ...(isRejected ? { message: 'Decision rejected' } : {}) },
    });
  });

  const resourceAttributes: OtlpKeyValue[] = [
    strAttr('service.name', serviceName),
    strAttr('service.version', serviceVersion),
    strAttr('telemetry.sdk.name', 'agent-os-protocol'),
    strAttr('telemetry.sdk.language', 'nodejs'),
  ];
  if (input.workspaceName) {
    resourceAttributes.push(strAttr('agent_os.workspace.name', input.workspaceName));
  }

  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes },
        scopeSpans: [
          {
            scope: {
              name: '@agent-os/lobby-server.otel-export',
              version: serviceVersion,
            },
            spans,
          },
        ],
      },
    ],
    meta: {
      exportedAt: new Date().toISOString(),
      spanCount: spans.length,
      serviceName,
      serviceVersion,
    },
  };
}

export type ResidencyCheckedOtlpExportResult =
  | {
      ok: true;
      status: 200;
      collectorRegion: string;
      collectorHost: string;
      promptsRedacted: boolean;
      payload: OtlpTraceExportPayload;
    }
  | {
      ok: false;
      status: 403;
      code: 'RESIDENCY_VIOLATION';
      error: string;
    };

/**
 * Phase 53 (P15) — End-to-end residency-checked & prompt-redacted OTLP trace exporter.
 * Fails closed (`403 RESIDENCY_VIOLATION`) if the target OTLP collector region or hostname
 * violates the tenant's authoritative residency policy, and scrubs prompt payloads when
 * `requirePromptRedactionInTraces` is enabled.
 */
export function exportResidencyCheckedOtlpTraces(input: {
  exportInput: OtelExportInput;
  residencyPolicy: TenantResidencyPolicy;
  collectorUrl: string;
  collectorRegion: string;
}): ResidencyCheckedOtlpExportResult {
  const region = String(input.collectorRegion ?? '').trim().toLowerCase();
  const allowedRegions = input.residencyPolicy.allowedRegions.map((r) => r.trim().toLowerCase());
  if (!region || !allowedRegions.includes(region)) {
    return {
      ok: false,
      status: 403,
      code: 'RESIDENCY_VIOLATION',
      error: `OTLP collector region "${region}" violates tenant "${input.residencyPolicy.tenantId}" allowed regions (${allowedRegions.join(', ')}).`,
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.collectorUrl.trim());
  } catch {
    return {
      ok: false,
      status: 403,
      code: 'RESIDENCY_VIOLATION',
      error: 'Invalid OTLP collector URL.',
    };
  }
  const host = parsedUrl.hostname.toLowerCase();
  const allowedHosts = input.residencyPolicy.allowedCollectorHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password ||
      parsedUrl.port || parsedUrl.search || parsedUrl.hash || parsedUrl.pathname !== '/v1/traces' ||
      !allowedHosts.includes(host) || typeof input.residencyPolicy.requirePromptRedactionInTraces !== 'boolean') {
    return {
      ok: false,
      status: 403,
      code: 'RESIDENCY_VIOLATION',
      error: 'A pinned HTTPS trace endpoint and an explicit redaction policy are required.',
    };
  }

  const payload = exportOpenTelemetryTraces(input.exportInput);
  const promptsRedacted = Boolean(input.residencyPolicy.requirePromptRedactionInTraces);

  for (const rs of payload.resourceSpans) {
    // Free text can also occur in resource names, status messages and labels.
    const marker = '[PROMPT_REDACTED_BY_RESIDENCY_POLICY]';
    if (promptsRedacted) {
      for (const attr of rs.resource.attributes) {
        if (!attr.key.startsWith('telemetry.sdk.') && attr.value.stringValue !== undefined) attr.value.stringValue = marker;
      }
    }
    rs.resource.attributes.push(
      strAttr('agent_os.residency.tenant_id', input.residencyPolicy.tenantId),
      strAttr('agent_os.residency.region', region),
      boolAttr('agent_os.residency.prompts_redacted', promptsRedacted),
    );
    if (promptsRedacted) {
      for (const ss of rs.scopeSpans) {
        ss.scope.version = marker;
        for (const span of ss.spans) {
          span.name = 'agent_os.redacted';
          delete span.status.message;
          for (const attr of span.attributes) {
            if (attr.value.stringValue !== undefined) {
              attr.value.stringValue = marker;
            }
          }
        }
      }
    }
  }

  return {
    ok: true,
    status: 200,
    collectorRegion: region,
    collectorHost: host,
    promptsRedacted,
    payload,
  };
}
