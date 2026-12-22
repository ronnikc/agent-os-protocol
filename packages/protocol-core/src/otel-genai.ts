// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * OpenTelemetry GenAI Semantic Conventions (`gen_ai.*` + `agent_os.governance.*`)
 * & Zero-Dep OTLP/JSON + Prometheus Governance Telemetry (`AO-30E`).
 */

import { randomBytes } from 'node:crypto';

export const OTEL_GENAI_ATTR = {
  SYSTEM: 'gen_ai.system',
  OPERATION_NAME: 'gen_ai.operation.name',
  REQUEST_MODEL: 'gen_ai.request.model',
  USAGE_INPUT_TOKENS: 'gen_ai.usage.input_tokens',
  USAGE_OUTPUT_TOKENS: 'gen_ai.usage.output_tokens',
  RESPONSE_FINISH_REASONS: 'gen_ai.response.finish_reasons',
} as const;

export const AGENT_OS_GOV_ATTR = {
  RECEIPT_DIGEST: 'agent_os.governance.receipt_digest',
  REFUSAL_CODE: 'agent_os.governance.refusal_code',
  PQ_ALGORITHM: 'agent_os.governance.pq_algorithm',
  DELEGATION_DEPTH: 'agent_os.governance.delegation_depth',
  KILL_SWITCH_ACTIVE: 'agent_os.governance.kill_switch_active',
  REACTIVE_TOKENS_SAVED: 'agent_os.governance.reactive_tokens_saved',
  AGENT_SLUG: 'agent_os.agent.slug',
  SESSION_ID: 'agent_os.swarm.session_id',
} as const;

const SECRET_SCRUB_RE =
  /(?:-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+ PRIVATE KEY-----|sk-[A-Za-z0-9_-]{18,}|sk-ant-[A-Za-z0-9_-]{16,}|(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})/g;

function scrubSecretString(raw: string): string {
  return raw.replace(SECRET_SCRUB_RE, '[REDACTED_SECRET]');
}

export interface GenAiGovernanceSpanInput {
  name: string;
  system: string;
  operationName: 'chat' | 'execute_tool' | 'governance_gate' | 'swarm_node' | 'pq_verify';
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  durationMs: number;
  agentSlug?: string;
  sessionId?: string;
  receiptDigest?: string;
  refusalCode?: string;
  pqAlgorithm?: string;
  delegationDepth?: number;
  killSwitchActive?: boolean;
  reactiveTokensSaved?: number;
  note?: string;
}

export interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: string; boolValue?: boolean };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: 1 | 2; message?: string };
}

export interface OtlpExportTraceServiceRequest {
  resourceSpans: Array<{
    resource: { attributes: OtlpAttribute[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: OtlpSpan[];
    }>;
  }>;
}

export class OtelGenAiTelemetryRecorder {
  private readonly spans: OtlpSpan[] = [];
  private receiptsVerifiedTotal = 0;
  private killSwitchHaltsTotal = 0;
  private reactiveTokensSavedTotal = 0;
  private pqVerifyDurationMsSum = 0;
  private pqVerifyCount = 0;
  private readonly refusalsByCode = new Map<string, number>();

  constructor(
    private readonly serviceName = 'agent-os-protocol',
    private readonly serviceVersion = '6.2.0',
  ) {}

  recordSpan(input: GenAiGovernanceSpanInput): OtlpSpan {
    const endNs = BigInt(Date.now()) * 1_000_000n;
    const durNs = BigInt(Math.max(0, Math.round(input.durationMs * 1_000_000)));
    const startNs = endNs - durNs;

    const attrs: OtlpAttribute[] = [
      { key: OTEL_GENAI_ATTR.SYSTEM, value: { stringValue: scrubSecretString(input.system) } },
      { key: OTEL_GENAI_ATTR.OPERATION_NAME, value: { stringValue: input.operationName } },
    ];
    if (input.model) {
      attrs.push({ key: OTEL_GENAI_ATTR.REQUEST_MODEL, value: { stringValue: scrubSecretString(input.model) } });
    }
    if (typeof input.inputTokens === 'number') {
      attrs.push({ key: OTEL_GENAI_ATTR.USAGE_INPUT_TOKENS, value: { intValue: String(Math.max(0, Math.round(input.inputTokens))) } });
    }
    if (typeof input.outputTokens === 'number') {
      attrs.push({ key: OTEL_GENAI_ATTR.USAGE_OUTPUT_TOKENS, value: { intValue: String(Math.max(0, Math.round(input.outputTokens))) } });
    }
    if (input.agentSlug) {
      attrs.push({ key: AGENT_OS_GOV_ATTR.AGENT_SLUG, value: { stringValue: scrubSecretString(input.agentSlug) } });
    }
    if (input.sessionId) {
      attrs.push({ key: AGENT_OS_GOV_ATTR.SESSION_ID, value: { stringValue: scrubSecretString(input.sessionId) } });
    }
    if (input.receiptDigest) {
      attrs.push({ key: AGENT_OS_GOV_ATTR.RECEIPT_DIGEST, value: { stringValue: scrubSecretString(input.receiptDigest) } });
      this.receiptsVerifiedTotal += 1;
    }
    if (input.refusalCode) {
      const safeCode = scrubSecretString(input.refusalCode);
      attrs.push({ key: AGENT_OS_GOV_ATTR.REFUSAL_CODE, value: { stringValue: safeCode } });
      this.refusalsByCode.set(safeCode, (this.refusalsByCode.get(safeCode) ?? 0) + 1);
    }
    if (input.pqAlgorithm) {
      attrs.push({ key: AGENT_OS_GOV_ATTR.PQ_ALGORITHM, value: { stringValue: scrubSecretString(input.pqAlgorithm) } });
      this.pqVerifyDurationMsSum += Math.max(0, input.durationMs);
      this.pqVerifyCount += 1;
    }
    if (typeof input.delegationDepth === 'number') {
      attrs.push({ key: AGENT_OS_GOV_ATTR.DELEGATION_DEPTH, value: { intValue: String(Math.max(0, input.delegationDepth)) } });
    }
    if (input.killSwitchActive) {
      attrs.push({ key: AGENT_OS_GOV_ATTR.KILL_SWITCH_ACTIVE, value: { boolValue: true } });
      this.killSwitchHaltsTotal += 1;
    }
    if (typeof input.reactiveTokensSaved === 'number' && input.reactiveTokensSaved > 0) {
      attrs.push({ key: AGENT_OS_GOV_ATTR.REACTIVE_TOKENS_SAVED, value: { intValue: String(Math.round(input.reactiveTokensSaved)) } });
      this.reactiveTokensSavedTotal += Math.round(input.reactiveTokensSaved);
    }
    if (input.note) {
      attrs.push({ key: 'agent_os.note', value: { stringValue: scrubSecretString(input.note) } });
    }

    const span: OtlpSpan = {
      traceId: randomBytes(16).toString('hex'),
      spanId: randomBytes(8).toString('hex'),
      name: scrubSecretString(input.name),
      kind: 1,
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes: attrs,
      status: input.refusalCode ? { code: 2, message: scrubSecretString(input.refusalCode) } : { code: 1 },
    };
    this.spans.push(span);
    return span;
  }

  exportOtlpJson(): OtlpExportTraceServiceRequest {
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: this.serviceName } },
              { key: 'service.version', value: { stringValue: this.serviceVersion } },
            ],
          },
          scopeSpans: [
            {
              scope: { name: '@agent-os-protocol/protocol-core', version: this.serviceVersion },
              spans: [...this.spans],
            },
          ],
        },
      ],
    };
  }

  renderPrometheusGovernanceMetrics(): string {
    const lines: string[] = [
      '# HELP agent_os_receipts_verified_total Total cryptographic DecisionReceipts verified',
      '# TYPE agent_os_receipts_verified_total counter',
      `agent_os_receipts_verified_total ${this.receiptsVerifiedTotal}`,
      '# HELP agent_os_kill_switch_halts_total Total sub-50ms fleet kill-switch halts',
      '# TYPE agent_os_kill_switch_halts_total counter',
      `agent_os_kill_switch_halts_total ${this.killSwitchHaltsTotal}`,
      '# HELP agent_os_reactive_tokens_saved_total Total LLM tokens avoided by zero-token reactive rules',
      '# TYPE agent_os_reactive_tokens_saved_total counter',
      `agent_os_reactive_tokens_saved_total ${this.reactiveTokensSavedTotal}`,
      '# HELP agent_os_pq_verify_duration_ms_sum Cumulative Hybrid PQ verification latency (ms)',
      '# TYPE agent_os_pq_verify_duration_ms_sum counter',
      `agent_os_pq_verify_duration_ms_sum ${this.pqVerifyDurationMsSum.toFixed(3)}`,
      '# HELP agent_os_pq_verify_duration_ms_count Total Hybrid PQ verifications performed',
      '# TYPE agent_os_pq_verify_duration_ms_count counter',
      `agent_os_pq_verify_duration_ms_count ${this.pqVerifyCount}`,
      '# HELP agent_os_refusals_total Total fail-closed governance refusals by machine-readable code',
      '# TYPE agent_os_refusals_total counter',
    ];
    for (const [code, count] of [...this.refusalsByCode.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const safe = code.replace(/[^A-Z0-9_]/gi, '_');
      lines.push(`agent_os_refusals_total{code="${safe}"} ${count}`);
    }
    return `${lines.join('\n')}\n`;
  }
}
