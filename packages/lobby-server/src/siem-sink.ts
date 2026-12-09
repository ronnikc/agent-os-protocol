// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Secret-Redacted Enterprise SIEM & Live OTLP Event Streaming Sink
 * (`@agent-os/lobby-server` — Phase 15 / AO-15D).
 *
 * Streams governance events (`request_decided`, `capability_refused`,
 * `verification_verdict`, `escrow_settled`, `compliance_pack_exported`) to
 * OTLP HTTP, Splunk HEC, Datadog Logs, or HMAC-signed SIEM webhooks with
 * fail-closed secret & raw PII redaction and bounded retries.
 */

import { createHmac } from 'node:crypto';
import {
  redactSensitiveText,
  validateFederationEndpointUrl,
} from '@agent-os-protocol/protocol-core';

export type SiemSinkFormat = 'otlp-http' | 'splunk-hec' | 'datadog-logs' | 'signed-webhook';

export interface SiemSinkTarget {
  id: string;
  format: SiemSinkFormat;
  url: string;
  /** Optional auth token (Splunk HEC token, Datadog API key, or webhook HMAC signing secret). */
  token?: string;
  allowLoopback?: boolean;
  maxRetries?: number;
  retryDelayMs?: number;
}

export interface SiemGovernanceEvent {
  eventType:
    | 'request_decided'
    | 'capability_refused'
    | 'verification_verdict'
    | 'escrow_settled'
    | 'compliance_pack_exported';
  organizationId: string;
  actorId: string;
  timestamp: string;
  summary: string;
  attributes?: Record<string, unknown>;
}

const SIEM_FORBIDDEN_KEY_RE =
  /(api[_-]?key|secret|password|private[_-]?key|mnemonic|seed[_-]?phrase|vault|bearer|authorization|given_name|family_name|birth_date|personal_administrative_number|national_id|ssn|cpr)/i;

const SIEM_SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
];

function scrubString(raw: string): string {
  let out = redactSensitiveText(raw).text;
  for (const pat of SIEM_SECRET_VALUE_PATTERNS) {
    out = out.replace(pat, '[REDACTED]');
  }
  return out;
}

export function sanitizeSiemPayload(value: unknown): unknown {
  if (typeof value === 'string') return scrubString(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeSiemPayload(item));
  if (value && typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SIEM_FORBIDDEN_KEY_RE.test(k)) continue;
      clean[k] = sanitizeSiemPayload(v);
    }
    return clean;
  }
  return value;
}

function formatSiemBody(format: SiemSinkFormat, event: SiemGovernanceEvent): string {
  const cleanEvent = sanitizeSiemPayload(event) as SiemGovernanceEvent;
  if (format === 'splunk-hec') {
    return JSON.stringify({
      time: Math.floor(Date.parse(cleanEvent.timestamp) / 1000) || Math.floor(Date.now() / 1000),
      sourcetype: 'agent-os:governance',
      event: cleanEvent,
    });
  }
  if (format === 'datadog-logs') {
    return JSON.stringify([
      {
        ddsource: 'agent-os-protocol',
        service: cleanEvent.organizationId,
        message: cleanEvent.summary,
        agent_os: cleanEvent,
      },
    ]);
  }
  if (format === 'otlp-http') {
    return JSON.stringify({
      resourceLogs: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'agent-os-protocol' } },
              { key: 'org.id', value: { stringValue: cleanEvent.organizationId } },
            ],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: String((Date.parse(cleanEvent.timestamp) || Date.now()) * 1_000_000),
                  body: { stringValue: cleanEvent.summary },
                  attributes: [
                    { key: 'event.type', value: { stringValue: cleanEvent.eventType } },
                    { key: 'actor.id', value: { stringValue: cleanEvent.actorId } },
                    { key: 'payload.json', value: { stringValue: JSON.stringify(cleanEvent.attributes ?? {}) } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
  }
  return JSON.stringify(cleanEvent);
}

export class EnterpriseSiemDispatcher {
  private readonly fetchFn: typeof fetch;
  private readonly targets: SiemSinkTarget[];

  constructor(targets: SiemSinkTarget[], options: { fetchFn?: typeof fetch } = {}) {
    this.targets = [...targets];
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async emit(event: SiemGovernanceEvent): Promise<
    Array<{ targetId: string; ok: boolean; status?: number; attempts: number; error?: string }>
  > {
    const results: Array<{ targetId: string; ok: boolean; status?: number; attempts: number; error?: string }> = [];

    for (const target of this.targets) {
      const urlCheck = validateFederationEndpointUrl(target.url, { allowLoopback: target.allowLoopback });
      if (!urlCheck.ok) {
        results.push({ targetId: target.id, ok: false, attempts: 0, error: urlCheck.error });
        continue;
      }

      const body = formatSiemBody(target.format, event);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (target.format === 'splunk-hec' && target.token) {
        headers.Authorization = `Splunk ${target.token}`;
      } else if (target.format === 'datadog-logs' && target.token) {
        headers['DD-API-KEY'] = target.token;
      } else if (target.format === 'signed-webhook' && target.token) {
        headers['X-Agent-OS-Signature'] = `sha256=${createHmac('sha256', target.token).update(body, 'utf8').digest('hex')}`;
      } else if (target.token) {
        headers.Authorization = `Bearer ${target.token}`;
      }

      const maxAttempts = Math.max(1, Math.min(5, (target.maxRetries ?? 2) + 1));
      const delayMs = Math.max(10, target.retryDelayMs ?? 50);
      let delivered = false;
      let lastStatus: number | undefined;
      let lastError: string | undefined;
      let attempts = 0;

      for (let i = 0; i < maxAttempts; i++) {
        attempts++;
        try {
          const res = await this.fetchFn(urlCheck.url.toString(), {
            method: 'POST',
            redirect: 'error',
            headers,
            body,
          });
          lastStatus = res.status;
          if (res.ok) {
            delivered = true;
            break;
          }
          lastError = `HTTP ${res.status}`;
          if (res.status < 500 && res.status !== 429) break;
        } catch (err: any) {
          lastError = err?.message ?? 'network error';
        }
        if (i + 1 < maxAttempts) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }

      results.push({
        targetId: target.id,
        ok: delivered,
        ...(lastStatus !== undefined ? { status: lastStatus } : {}),
        attempts,
        ...(!delivered && lastError ? { error: lastError } : {}),
      });
    }

    return results;
  }
}
