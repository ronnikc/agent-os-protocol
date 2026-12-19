// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Optional NVIDIA NOCA / OpenShell Isolated Target Adapter
 * (Phase 37 / Sprint 37.3.0 / AO-37C).
 *
 * Connects to a user-provisioned NVIDIA NOCA / OpenShell endpoint strictly over
 * verified HTTPS/mTLS with SSRF/redirect guards. Preserves governance invariants:
 * - Connectivity loss immediately pauses automation (`NOCA_DISCONNECTED_PAUSED`)
 *   and keeps it paused even after reconnection until `resumeWithFreshGrant` is
 *   called with a brand-new grant id.
 * - `killSession` separates local suspension (`localSuspendedAt`) from remote
 *   acknowledgment (`remoteAcknowledged`: `true` | `'pending'` | `'unknown'`)
 *   and records in-flight operation outcomes honestly.
 * - Emits Open Protocol v2.0-compatible redacted audit entries referencing
 *   `receiptId` / `receiptDigest`, never storing raw tokens or credentials.
 */

import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';

export const NOCA_SSRF_BLOCKED_CODE = 'NOCA_SSRF_BLOCKED' as const;
export const NOCA_TLS_REQUIRED_CODE = 'NOCA_TLS_REQUIRED' as const;
export const NOCA_MTLS_INVALID_CODE = 'NOCA_MTLS_INVALID' as const;
export const NOCA_DISCONNECTED_PAUSED_CODE = 'NOCA_DISCONNECTED_PAUSED' as const;
export const NOCA_GRANT_REQUIRED_CODE = 'NOCA_GRANT_REQUIRED' as const;
export const NOCA_ACTION_FAILED_CODE = 'NOCA_ACTION_FAILED' as const;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', 'fd00:ec2::254']);
const PRIVATE_IP_RE = /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|::1$|fc00:|fd00:|fe80:)/i;

export class NocaAdapterError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'NocaAdapterError';
  }
}

export interface NocaMtlsConfig {
  clientCertPem: string;
  clientKeyPem: string;
  caCertPem?: string;
}

export type NocaConnectionState = 'connected' | 'disconnected' | 'paused_on_disconnect';
export type NocaControllerKind = 'computer' | 'browser' | 'terminal';

export interface NocaTransportResponse {
  status: number;
  headers?: Record<string, string | string[] | undefined>;
  body: string;
}

export type NocaTransportFn = (req: {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  mtls?: NocaMtlsConfig;
}) => Promise<NocaTransportResponse>;

export interface NocaOpenShellAdapterOptions {
  endpointUrl: string;
  mtls?: NocaMtlsConfig;
  allowLoopbackHttp?: boolean;
  timeoutMs?: number;
  initialGrantId?: string;
  transportImpl?: NocaTransportFn;
  now?: () => number;
}

export interface NocaActionAuditRecord {
  auditId: string;
  schema: 'agent-os-noca-audit/v2';
  sessionId: string;
  grantId: string;
  controller: NocaControllerKind;
  action: string;
  receiptId?: string;
  receiptDigest?: string;
  outcome: 'ok' | 'pending' | 'unknown' | 'failed' | 'killed';
  detail?: string;
  timestamp: string;
}

export interface NocaKillResult {
  sessionId: string;
  localSuspendedAt: string;
  remoteAcknowledged: boolean | 'pending' | 'unknown';
  inFlightOutcomes: Array<{ opId: string; action: string; outcome: 'pending' | 'unknown' | 'killed' }>;
  alreadyKilled: boolean;
}

/**
 * Validates an external NVIDIA NOCA / OpenShell endpoint URL against TLS and SSRF invariants.
 */
export function validateNocaEndpointUrl(
  rawUrl: string,
  options: { allowLoopbackHttp?: boolean } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, `Malformed NOCA endpoint URL: '${rawUrl}'.`);
  }
  if (parsed.username || parsed.password) {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, 'NOCA endpoint URL must not include embedded credentials.');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || METADATA_HOSTS.has(hostname)) {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, `NOCA endpoint host '${hostname}' is blocked by SSRF policy.`);
  }
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (parsed.protocol === 'http:') {
    if (!options.allowLoopbackHttp || !isLoopback) {
      throw new NocaAdapterError(NOCA_TLS_REQUIRED_CODE, 'NOCA endpoint requires verified HTTPS (loopback HTTP allowed only with allowLoopbackHttp: true).');
    }
  } else if (parsed.protocol !== 'https:') {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, `Unsupported NOCA endpoint protocol '${parsed.protocol}'.`);
  }
  if (!isLoopback && (PRIVATE_IP_RE.test(hostname) || (isIP(hostname) !== 0 && hostname === '0.0.0.0'))) {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, `Private or link-local NOCA host '${hostname}' is blocked by SSRF policy.`);
  }
  return parsed;
}

function validateMtlsConfig(mtls: NocaMtlsConfig | undefined): void {
  if (!mtls) return;
  const hasCert = typeof mtls.clientCertPem === 'string' && mtls.clientCertPem.includes('-----BEGIN CERTIFICATE-----');
  const hasKey = typeof mtls.clientKeyPem === 'string' && /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(mtls.clientKeyPem);
  if (!hasCert || !hasKey) {
    throw new NocaAdapterError(NOCA_MTLS_INVALID_CODE, 'mTLS configuration requires valid clientCertPem and clientKeyPem PEM blocks.');
  }
  if (mtls.caCertPem !== undefined && !mtls.caCertPem.includes('-----BEGIN CERTIFICATE-----')) {
    throw new NocaAdapterError(NOCA_MTLS_INVALID_CODE, 'mTLS caCertPem must be a valid PEM certificate block.');
  }
}

const defaultTransport: NocaTransportFn = (req) =>
  new Promise<NocaTransportResponse>((resolveReq, rejectReq) => {
    const parsed = new URL(req.url);
    const fn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
    const nodeReq = fn(
      parsed,
      {
        method: req.method,
        headers: req.headers,
        timeout: req.timeoutMs,
        ...(parsed.protocol === 'https:'
          ? {
              rejectUnauthorized: true,
              ...(req.mtls
                ? {
                    cert: req.mtls.clientCertPem,
                    key: req.mtls.clientKeyPem,
                    ...(req.mtls.caCertPem ? { ca: req.mtls.caCertPem } : {}),
                  }
                : {}),
            }
          : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          rejectReq(new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, 'NOCA endpoint redirect refused by SSRF policy.'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size <= 2 * 1024 * 1024) chunks.push(c);
        });
        res.on('end', () => {
          resolveReq({
            status,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', rejectReq);
      },
    );
    nodeReq.on('timeout', () => {
      nodeReq.destroy(new Error('NOCA transport timeout'));
    });
    nodeReq.on('error', rejectReq);
    if (req.body !== undefined) {
      nodeReq.write(req.body);
    }
    nodeReq.end();
  });

export class NocaOpenShellAdapter {
  readonly baseUrl: URL;
  private readonly mtls?: NocaMtlsConfig;
  private readonly timeoutMs: number;
  private readonly transportImpl: NocaTransportFn;
  private readonly now: () => number;
  private connectionState: NocaConnectionState = 'connected';
  private pausedOnDisconnect = false;
  private activeGrantId: string | null;
  private lastGrantId: string | null;
  private readonly revokedGrantIds = new Set<string>();
  private readonly killedSessions = new Map<string, string>();
  private readonly inFlightOps = new Map<string, { opId: string; sessionId: string; action: string; outcome: 'pending' | 'unknown' | 'killed' }>();
  private readonly auditRecords: NocaActionAuditRecord[] = [];

  constructor(options: NocaOpenShellAdapterOptions) {
    this.baseUrl = validateNocaEndpointUrl(options.endpointUrl, { allowLoopbackHttp: options.allowLoopbackHttp });
    validateMtlsConfig(options.mtls);
    this.mtls = options.mtls;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.transportImpl = options.transportImpl ?? defaultTransport;
    this.now = options.now ?? (() => Date.now());
    this.activeGrantId = options.initialGrantId ?? null;
    this.lastGrantId = options.initialGrantId ?? null;
  }

  getConnectionState(): NocaConnectionState {
    return this.connectionState;
  }

  isPaused(): boolean {
    return this.pausedOnDisconnect;
  }

  getActiveGrantId(): string | null {
    return this.activeGrantId;
  }

  getAuditRecords(): NocaActionAuditRecord[] {
    return this.auditRecords.map((r) => ({ ...r }));
  }

  setActiveGrant(grantId: string): void {
    const trimmed = grantId.trim();
    if (!trimmed) throw new NocaAdapterError(NOCA_GRANT_REQUIRED_CODE, 'grantId is required.');
    if (this.revokedGrantIds.has(trimmed)) {
      throw new NocaAdapterError(NOCA_GRANT_REQUIRED_CODE, 'Revoked grant cannot be reused.');
    }
    this.activeGrantId = trimmed;
    this.lastGrantId = trimmed;
  }

  /**
   * Explicitly resumes automation after a disconnect or kill, strictly requiring a fresh grantId.
   */
  resumeWithFreshGrant(newGrantId: string): void {
    const trimmed = newGrantId.trim();
    if (!trimmed) {
      throw new NocaAdapterError(NOCA_GRANT_REQUIRED_CODE, 'A fresh grantId is required to resume automation.');
    }
    if (trimmed === this.lastGrantId || this.revokedGrantIds.has(trimmed)) {
      throw new NocaAdapterError(NOCA_GRANT_REQUIRED_CODE, 'Stale or previously revoked grant cannot resume automation.');
    }
    this.activeGrantId = trimmed;
    this.lastGrantId = trimmed;
    this.pausedOnDisconnect = false;
    this.connectionState = 'connected';
  }

  private pushAudit(entry: Omit<NocaActionAuditRecord, 'auditId' | 'schema' | 'timestamp'>): void {
    this.auditRecords.push({
      auditId: `na_${randomUUID().slice(0, 12)}`,
      schema: 'agent-os-noca-audit/v2',
      timestamp: new Date(this.now()).toISOString(),
      ...entry,
      ...(entry.detail ? { detail: redactSensitiveText(entry.detail).text.slice(0, 400) } : {}),
    });
    if (this.auditRecords.length > 2000) {
      this.auditRecords.splice(0, this.auditRecords.length - 2000);
    }
  }

  async dispatchAction(input: {
    sessionId: string;
    grantId: string;
    controller: NocaControllerKind;
    action: string;
    payload?: Record<string, unknown>;
    receiptId?: string;
    receiptDigest?: string;
  }): Promise<{ ok: true; opId: string; status: number; response: unknown }> {
    if (this.killedSessions.has(input.sessionId)) {
      throw new NocaAdapterError(NOCA_DISCONNECTED_PAUSED_CODE, `Session '${input.sessionId}' is killed and suspended.`);
    }
    if (this.pausedOnDisconnect) {
      throw new NocaAdapterError(NOCA_DISCONNECTED_PAUSED_CODE, 'Automation is paused after disconnect; explicit resumeWithFreshGrant() required.');
    }
    if (!this.activeGrantId || input.grantId !== this.activeGrantId || this.revokedGrantIds.has(input.grantId)) {
      throw new NocaAdapterError(NOCA_GRANT_REQUIRED_CODE, 'Active matching grant is required for NOCA action dispatch.');
    }

    const opId = `nop_${randomUUID().slice(0, 12)}`;
    this.inFlightOps.set(opId, { opId, sessionId: input.sessionId, action: input.action, outcome: 'pending' });
    const targetUrl = new URL(`/v1/sessions/${encodeURIComponent(input.sessionId)}/actions`, this.baseUrl).toString();

    try {
      const res = await this.transportImpl({
        url: targetUrl,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          opId,
          controller: input.controller,
          action: input.action,
          payload: input.payload ?? {},
          ...(input.receiptId ? { receiptId: input.receiptId } : {}),
          ...(input.receiptDigest ? { receiptDigest: input.receiptDigest } : {}),
        }),
        timeoutMs: this.timeoutMs,
        ...(this.mtls ? { mtls: this.mtls } : {}),
      });

      this.inFlightOps.delete(opId);
      if (res.status < 200 || res.status >= 300) {
        this.pushAudit({
          sessionId: input.sessionId,
          grantId: input.grantId,
          controller: input.controller,
          action: input.action,
          receiptId: input.receiptId,
          receiptDigest: input.receiptDigest,
          outcome: 'failed',
          detail: `HTTP ${res.status}`,
        });
        throw new NocaAdapterError(NOCA_ACTION_FAILED_CODE, `NOCA action returned HTTP ${res.status}.`);
      }

      this.connectionState = 'connected';
      this.pushAudit({
        sessionId: input.sessionId,
        grantId: input.grantId,
        controller: input.controller,
        action: input.action,
        receiptId: input.receiptId,
        receiptDigest: input.receiptDigest,
        outcome: 'ok',
      });
      let parsed: unknown = res.body;
      try {
        parsed = res.body ? JSON.parse(res.body) : null;
      } catch {
        parsed = res.body;
      }
      return { ok: true, opId, status: res.status, response: parsed };
    } catch (err) {
      if (err instanceof NocaAdapterError) throw err;
      // Connectivity failure or timeout: pause automation and mark in-flight op unknown.
      const existing = this.inFlightOps.get(opId);
      if (existing) existing.outcome = 'unknown';
      this.pausedOnDisconnect = true;
      this.connectionState = 'paused_on_disconnect';
      if (this.activeGrantId) {
        this.revokedGrantIds.add(this.activeGrantId);
        this.activeGrantId = null;
      }
      this.pushAudit({
        sessionId: input.sessionId,
        grantId: input.grantId,
        controller: input.controller,
        action: input.action,
        receiptId: input.receiptId,
        receiptDigest: input.receiptDigest,
        outcome: 'unknown',
        detail: err instanceof Error ? err.message : String(err),
      });
      throw new NocaAdapterError(
        NOCA_DISCONNECTED_PAUSED_CODE,
        `NOCA transport error; automation paused and grant revoked (${redactSensitiveText(err instanceof Error ? err.message : String(err)).text}).`,
      );
    }
  }

  /**
   * Immediately suspends local execution and revokes the active grant, then attempts
   * remote kill acknowledgment independently.
   */
  async killSession(sessionId: string): Promise<NocaKillResult> {
    const existingSuspended = this.killedSessions.get(sessionId);
    const localSuspendedAt = existingSuspended ?? new Date(this.now()).toISOString();
    const alreadyKilled = Boolean(existingSuspended);
    this.killedSessions.set(sessionId, localSuspendedAt);
    this.pausedOnDisconnect = true;
    const revokedGrant = this.activeGrantId;
    if (this.activeGrantId) {
      this.revokedGrantIds.add(this.activeGrantId);
      this.activeGrantId = null;
    }

    const inFlightOutcomes: NocaKillResult['inFlightOutcomes'] = [];
    for (const op of this.inFlightOps.values()) {
      if (op.sessionId === sessionId) {
        inFlightOutcomes.push({ opId: op.opId, action: op.action, outcome: op.outcome });
      }
    }

    let remoteAcknowledged: NocaKillResult['remoteAcknowledged'] = 'pending';
    const targetUrl = new URL(`/v1/sessions/${encodeURIComponent(sessionId)}/kill`, this.baseUrl).toString();
    try {
      const res = await this.transportImpl({
        url: targetUrl,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, localSuspendedAt }),
        timeoutMs: this.timeoutMs,
        ...(this.mtls ? { mtls: this.mtls } : {}),
      });
      if (res.status >= 200 && res.status < 300) {
        remoteAcknowledged = true;
        for (const item of inFlightOutcomes) {
          item.outcome = 'killed';
          this.inFlightOps.delete(item.opId);
        }
      } else {
        remoteAcknowledged = 'unknown';
      }
    } catch {
      remoteAcknowledged = 'unknown';
      this.connectionState = 'disconnected';
    }

    this.pushAudit({
      sessionId,
      grantId: revokedGrant ?? 'none',
      controller: 'terminal',
      action: 'kill_session',
      outcome: remoteAcknowledged === true ? 'killed' : 'unknown',
      detail: `localSuspendedAt=${localSuspendedAt}; remoteAcknowledged=${String(remoteAcknowledged)}`,
    });

    return {
      sessionId,
      localSuspendedAt,
      remoteAcknowledged,
      inFlightOutcomes,
      alreadyKilled,
    };
  }
}
