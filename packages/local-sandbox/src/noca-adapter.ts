// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Optional NVIDIA NOCA / OpenShell Isolated Target Adapter
 * (Phase 37 / Sprint 37.3.0 / AO-37C).
 *
 * Connects to a user-provisioned NVIDIA NOCA / OpenShell endpoint strictly over
 * verified HTTPS/mTLS with SSRF/redirect guards. Preserves governance invariants:
 * - SSRF: real IP parsing (WHATWG-normalised host → `BlockList`, IPv4-mapped IPv6 unwrapped,
 *   metadata names incl. trailing dot), loopback only with explicit `allowLoopback`, and the
 *   RESOLVED address is re-checked at connect time (custom `lookup`).
 * - Total request deadline (not idle) and a response size cap that errors (never truncates).
 *   mTLS is never silently dropped: mTLS + plaintext endpoint is refused.
 * - Connectivity loss or a transport policy violation (redirect, size cap, TLS) immediately
 *   pauses automation (`NOCA_DISCONNECTED_PAUSED`), settles the in-flight op, revokes the grant,
 *   and keeps it paused until `resumeWithFreshGrant` is called with a brand-new grant id.
 * - Grants are bound to one sessionId. Killed / paused / superseded state is re-checked after
 *   every await: a response that arrives after Kill or pause is recorded as `stale_discarded`,
 *   never as success, and never flips the connection state back to connected.
 * - Irreversible / financial / external actions REQUIRE a verified, trusted-signer
 *   `DecisionReceipt` bound to the exact action terms (replay refused).
 * - `killSession` separates local suspension (`localSuspendedAt`) from remote acknowledgment
 *   (`remoteAcknowledged`) and reports in-flight outcomes honestly (`unknown` unless the remote
 *   confirms each op).
 * - Emits a hash-chained, redacted `agent-os-noca-audit/v2` record for every action (Open
 *   Protocol v2.0-compatible receipt references), never storing raw tokens or credentials.
 */

import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  canonicalDecisionJson,
  redactSensitiveText,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  classifyIpAddress,
  createGuardedLookup,
  isIpAllowedByPolicy,
  isLoopbackHostname,
  isMetadataHostname,
  normalizeHostname,
  type NetGuardPolicy,
} from './net-guard.js';

export const NOCA_SSRF_BLOCKED_CODE = 'NOCA_SSRF_BLOCKED' as const;
export const NOCA_TLS_REQUIRED_CODE = 'NOCA_TLS_REQUIRED' as const;
export const NOCA_MTLS_INVALID_CODE = 'NOCA_MTLS_INVALID' as const;
export const NOCA_DISCONNECTED_PAUSED_CODE = 'NOCA_DISCONNECTED_PAUSED' as const;
export const NOCA_GRANT_REQUIRED_CODE = 'NOCA_GRANT_REQUIRED' as const;
export const NOCA_ACTION_FAILED_CODE = 'NOCA_ACTION_FAILED' as const;
export const NOCA_SESSION_KILLED_CODE = 'NOCA_SESSION_KILLED' as const;
export const NOCA_STALE_RESPONSE_DISCARDED_CODE = 'NOCA_STALE_RESPONSE_DISCARDED' as const;
export const NOCA_RECEIPT_REQUIRED_CODE = 'NOCA_RECEIPT_REQUIRED' as const;
export const NOCA_RESPONSE_TOO_LARGE_CODE = 'NOCA_RESPONSE_TOO_LARGE' as const;
export const NOCA_TIMEOUT_CODE = 'NOCA_TIMEOUT' as const;

const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_AUDIT_RECORDS = 2000;
const MAX_USED_RECEIPTS = 5000;

/**
 * Actions that are irreversible, financial, or reach outside the target (send/publish/deploy).
 * Matched against `${controller}.${action}` word segments.
 */
export const NOCA_IRREVERSIBLE_ACTION_RE =
  /(?:^|[._:\-\s])(?:submit|pay|payment|purchase|checkout|buy|order|transfer|withdraw|wire|sign|approve|delete|remove|rm|drop|truncate|destroy|wipe|format|send|email|post|publish|deploy|release|merge|push|upload|install|exec_privileged|sudo)(?:$|[._:\-\s_])/i;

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
  /** TOTAL deadline for connect + response (not an idle timeout). */
  timeoutMs: number;
  maxResponseBytes: number;
  mtls?: NocaMtlsConfig;
  netPolicy: NetGuardPolicy;
  /** DNS resolver used by the connect-time guard (test seam; default `dns.lookup`). */
  resolver?: typeof dnsLookup;
}) => Promise<NocaTransportResponse>;

export interface NocaOpenShellAdapterOptions {
  endpointUrl: string;
  mtls?: NocaMtlsConfig;
  /** Permit a loopback endpoint (any scheme still needs TLS unless `allowLoopbackHttp`). */
  allowLoopback?: boolean;
  /** Permit plaintext http: for a loopback endpoint (implies `allowLoopback`). Never with mTLS. */
  allowLoopbackHttp?: boolean;
  /** Permit RFC 1918 / CGNAT / ULA endpoints (e.g. a LAN-provisioned target). Never metadata. */
  allowPrivateNetwork?: boolean;
  /** Total per-request deadline. Default 10 s. */
  timeoutMs?: number;
  /** Response size cap; larger responses fail with `NOCA_RESPONSE_TOO_LARGE`. Default 2 MiB. */
  maxResponseBytes?: number;
  /** Grant to start with, optionally pre-bound to a session (otherwise bound on first use). */
  initialGrantId?: string;
  initialGrantSessionId?: string;
  /** Trusted approver public keys for DecisionReceipt verification (empty ⇒ gated actions refused). */
  getTrustedSignerKeys?: () => readonly string[];
  /** Override the irreversible/financial/external action classifier. */
  requiresReceipt?: (controller: NocaControllerKind, action: string) => boolean;
  transportImpl?: NocaTransportFn;
  /** DNS resolver for the connect-time SSRF guard (test seam). */
  lookupImpl?: typeof dnsLookup;
  now?: () => number;
}

export type NocaAuditOutcome = 'ok' | 'pending' | 'unknown' | 'failed' | 'killed' | 'refused' | 'stale_discarded';

export interface NocaActionAuditRecord {
  auditId: string;
  schema: 'agent-os-noca-audit/v2';
  sessionId: string;
  /** Short non-reversible reference of the grant (never the grant id itself). */
  grantRef: string;
  controller: NocaControllerKind;
  action: string;
  /** Verified DecisionReceipt `request_id` (only ever set from a verified receipt). */
  receiptId?: string;
  /** Verified DecisionReceipt `payload_digest`. */
  receiptDigest?: string;
  outcome: NocaAuditOutcome;
  detail?: string;
  timestamp: string;
  /** Hash chain: digest of the previous record (or 64 zeros) and of this record. */
  prevRecordDigest: string;
  recordDigest: string;
}

export type NocaInFlightOutcome = 'pending' | 'unknown' | 'killed' | 'completed_before_kill';

export interface NocaKillResult {
  sessionId: string;
  localSuspendedAt: string;
  remoteAcknowledged: boolean | 'pending' | 'unknown';
  inFlightOutcomes: Array<{ opId: string; action: string; outcome: NocaInFlightOutcome }>;
  alreadyKilled: boolean;
}

/** URL rendered for messages: scheme + host + port + path only (no userinfo, query, fragment). */
export function describeUrlForMessage(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`.slice(0, 200);
  } catch {
    return '[unparseable URL]';
  }
}

function netPolicyFor(options: { allowLoopback?: boolean; allowLoopbackHttp?: boolean; allowPrivateNetwork?: boolean }): NetGuardPolicy {
  return {
    allowLoopback: Boolean(options.allowLoopback || options.allowLoopbackHttp),
    allowPrivate: Boolean(options.allowPrivateNetwork),
  };
}

/**
 * Validates an external NVIDIA NOCA / OpenShell endpoint URL against TLS and SSRF invariants.
 * (The resolved address is checked again at connect time by the default transport.)
 */
export function validateNocaEndpointUrl(
  rawUrl: string,
  options: { allowLoopback?: boolean; allowLoopbackHttp?: boolean; allowPrivateNetwork?: boolean } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    // Never echo the raw URL: it may embed credentials.
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, 'Malformed NOCA endpoint URL.');
  }
  if (parsed.username || parsed.password) {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, 'NOCA endpoint URL must not include embedded credentials.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, `Unsupported NOCA endpoint protocol '${parsed.protocol.slice(0, 16)}'.`);
  }
  // WHATWG URL has already normalised decimal / hex / short IPv4 forms to dotted quads.
  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname || isMetadataHostname(hostname)) {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, 'NOCA endpoint host is a cloud metadata address and is blocked by SSRF policy.');
  }
  const policy = netPolicyFor(options);
  const isLoopback = isLoopbackHostname(hostname);
  if (isLoopback && !policy.allowLoopback) {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, 'Loopback NOCA endpoints require explicit allowLoopback: true.');
  }
  const ipClass = classifyIpAddress(hostname);
  if (ipClass !== null && !isIpAllowedByPolicy(hostname, policy)) {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, `NOCA endpoint address class '${ipClass}' is blocked by SSRF policy.`);
  }
  if (parsed.protocol === 'http:' && !(options.allowLoopbackHttp && isLoopback)) {
    throw new NocaAdapterError(NOCA_TLS_REQUIRED_CODE, 'NOCA endpoint requires verified HTTPS (loopback HTTP allowed only with allowLoopbackHttp: true).');
  }
  if (parsed.search || parsed.hash) {
    throw new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, 'NOCA endpoint URL must not include a query or fragment.');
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

/** Default transport: guarded DNS lookup, TOTAL deadline, size cap that errors, no redirects, strict TLS. */
export const defaultNocaTransport: NocaTransportFn = (req) =>
  new Promise<NocaTransportResponse>((resolveReq, rejectReq) => {
    const parsed = new URL(req.url);
    const isHttps = parsed.protocol === 'https:';
    if (req.mtls && !isHttps) {
      rejectReq(new NocaAdapterError(NOCA_MTLS_INVALID_CODE, 'mTLS is configured but the request is not https:; refusing rather than dropping mTLS.'));
      return;
    }
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn();
    };
    const fn = isHttps ? httpsRequest : httpRequest;
    const nodeReq = fn(
      parsed,
      {
        method: req.method,
        headers: req.headers,
        lookup: createGuardedLookup(req.netPolicy, req.resolver ?? dnsLookup),
        ...(isHttps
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
          nodeReq.destroy();
          settle(() => rejectReq(new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, 'NOCA endpoint redirect refused by SSRF policy.')));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > req.maxResponseBytes) {
            res.destroy();
            nodeReq.destroy();
            settle(() => rejectReq(new NocaAdapterError(NOCA_RESPONSE_TOO_LARGE_CODE, `NOCA response exceeds ${req.maxResponseBytes} bytes.`)));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          settle(() => resolveReq({ status, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        res.on('error', (e) => settle(() => rejectReq(e)));
      },
    );
    const deadline = setTimeout(() => {
      nodeReq.destroy();
      settle(() => rejectReq(new Error(`${NOCA_TIMEOUT_CODE}: NOCA request exceeded ${req.timeoutMs} ms total deadline`)));
    }, req.timeoutMs);
    nodeReq.on('error', (e) => {
      if (e && (e as Error).name === 'NetGuardError') {
        settle(() => rejectReq(new NocaAdapterError(NOCA_SSRF_BLOCKED_CODE, `NOCA endpoint resolved to a blocked address (${(e as Error).message}).`)));
        return;
      }
      settle(() => rejectReq(e));
    });
    if (req.body !== undefined) nodeReq.write(req.body);
    nodeReq.end();
  });

/** Canonical terms a DecisionReceipt must sign for a gated NOCA action. */
export function buildNocaActionTerms(input: {
  endpointOrigin: string;
  sessionId: string;
  controller: NocaControllerKind;
  action: string;
  payload?: Record<string, unknown>;
}): { terms: Record<string, unknown>; termsDigest: string; actionSummary: string } {
  const payloadDigest = createHash('sha256').update(canonicalDecisionJson(input.payload ?? {})).digest('hex');
  const terms = {
    schema: 'agent-os-noca-action-terms/v1',
    endpointOrigin: input.endpointOrigin,
    sessionId: input.sessionId,
    controller: input.controller,
    action: input.action,
    payloadDigest,
  };
  const termsDigest = createHash('sha256').update(`agent-os-noca-action-terms-v1:${canonicalDecisionJson(terms)}`).digest('hex');
  return { terms, termsDigest, actionSummary: `${input.controller}.${input.action} on ${input.endpointOrigin} (session ${input.sessionId})` };
}

function grantRef(grantId: string | null | undefined): string {
  if (!grantId) return 'none';
  return `g_${createHash('sha256').update(`agent-os-noca-grant-ref:${grantId}`).digest('hex').slice(0, 12)}`;
}

interface NocaGrant {
  id: string;
  sessionId: string | null;
}

interface NocaInFlightOp {
  opId: string;
  sessionId: string;
  action: string;
  outcome: NocaInFlightOutcome;
}

export class NocaOpenShellAdapter {
  readonly baseUrl: URL;
  private readonly mtls?: NocaMtlsConfig;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly netPolicy: NetGuardPolicy;
  private readonly transportImpl: NocaTransportFn;
  private readonly lookupImpl?: typeof dnsLookup;
  private readonly getTrustedSignerKeys: () => readonly string[];
  private readonly requiresReceipt: (controller: NocaControllerKind, action: string) => boolean;
  private readonly now: () => number;
  private connectionState: NocaConnectionState = 'connected';
  private pausedOnDisconnect = false;
  /** Bumped on every pause / kill / grant change; in-flight results from an older generation are stale. */
  private generation = 0;
  private activeGrant: NocaGrant | null;
  private readonly usedGrantIds = new Set<string>();
  private readonly revokedGrantIds = new Set<string>();
  private readonly killedSessions = new Map<string, string>();
  private readonly inFlightOps = new Map<string, NocaInFlightOp>();
  private readonly usedReceiptIds = new Set<string>();
  private readonly auditRecords: NocaActionAuditRecord[] = [];
  private lastRecordDigest = '0'.repeat(64);

  constructor(options: NocaOpenShellAdapterOptions) {
    this.baseUrl = validateNocaEndpointUrl(options.endpointUrl, options);
    validateMtlsConfig(options.mtls);
    if (options.mtls && this.baseUrl.protocol !== 'https:') {
      throw new NocaAdapterError(NOCA_MTLS_INVALID_CODE, 'mTLS requires an https: NOCA endpoint; refusing rather than silently dropping mTLS.');
    }
    this.mtls = options.mtls;
    this.timeoutMs = Math.max(100, options.timeoutMs ?? 10_000);
    this.maxResponseBytes = Math.max(1024, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
    this.netPolicy = netPolicyFor(options);
    this.transportImpl = options.transportImpl ?? defaultNocaTransport;
    this.lookupImpl = options.lookupImpl;
    this.getTrustedSignerKeys = options.getTrustedSignerKeys ?? (() => []);
    this.requiresReceipt = options.requiresReceipt ?? ((controller, action) => NOCA_IRREVERSIBLE_ACTION_RE.test(`${controller}.${action}`));
    this.now = options.now ?? (() => Date.now());
    const initial = options.initialGrantId?.trim();
    this.activeGrant = initial ? { id: initial, sessionId: options.initialGrantSessionId?.trim() || null } : null;
    if (initial) this.usedGrantIds.add(initial);
  }

  getConnectionState(): NocaConnectionState {
    return this.connectionState;
  }

  isPaused(): boolean {
    return this.pausedOnDisconnect;
  }

  getActiveGrantId(): string | null {
    return this.activeGrant?.id ?? null;
  }

  getAuditRecords(): NocaActionAuditRecord[] {
    return this.auditRecords.map((r) => ({ ...r }));
  }

  /** Recomputes the audit hash chain; false if any retained record was altered or reordered. */
  verifyAuditChain(): boolean {
    for (let i = 0; i < this.auditRecords.length; i += 1) {
      const r = this.auditRecords[i]!;
      const { recordDigest, ...rest } = r;
      if (i > 0 && r.prevRecordDigest !== this.auditRecords[i - 1]!.recordDigest) return false;
      if (createHash('sha256').update(`agent-os-noca-audit-v2:${canonicalDecisionJson(rest)}`).digest('hex') !== recordDigest) return false;
    }
    return true;
  }

  getInFlightCount(sessionId?: string): number {
    let n = 0;
    for (const op of this.inFlightOps.values()) if (!sessionId || op.sessionId === sessionId) n += 1;
    return n;
  }

  private revokeActiveGrant(): string | null {
    const g = this.activeGrant;
    if (g) this.revokedGrantIds.add(g.id);
    this.activeGrant = null;
    return g?.id ?? null;
  }

  private installGrant(grantId: string, sessionId?: string): void {
    const trimmed = grantId.trim();
    if (!trimmed) throw new NocaAdapterError(NOCA_GRANT_REQUIRED_CODE, 'grantId is required.');
    if (this.revokedGrantIds.has(trimmed) || this.usedGrantIds.has(trimmed)) {
      throw new NocaAdapterError(NOCA_GRANT_REQUIRED_CODE, 'Stale or previously revoked grant cannot be reused.');
    }
    if (this.activeGrant) this.revokedGrantIds.add(this.activeGrant.id);
    this.usedGrantIds.add(trimmed);
    this.activeGrant = { id: trimmed, sessionId: sessionId?.trim() || null };
    this.generation += 1;
  }

  /** Installs a brand-new grant (optionally bound to `sessionId`; otherwise bound on first use). */
  setActiveGrant(grantId: string, sessionId?: string): void {
    this.installGrant(grantId, sessionId);
  }

  /**
   * Explicitly resumes automation after a disconnect, strictly requiring a fresh grantId.
   * Killed sessions stay killed.
   */
  resumeWithFreshGrant(newGrantId: string, sessionId?: string): void {
    if (!newGrantId || !newGrantId.trim()) {
      throw new NocaAdapterError(NOCA_GRANT_REQUIRED_CODE, 'A fresh grantId is required to resume automation.');
    }
    this.installGrant(newGrantId, sessionId);
    this.pausedOnDisconnect = false;
    this.connectionState = 'connected';
  }

  private pushAudit(entry: Omit<NocaActionAuditRecord, 'auditId' | 'schema' | 'timestamp' | 'prevRecordDigest' | 'recordDigest'>): void {
    const clip = (v: string, max: number) => {
      const r = redactSensitiveText(String(v).slice(0, max * 4)).text;
      return r.length > max ? `${r.slice(0, max - 1)}…` : r;
    };
    const body: Omit<NocaActionAuditRecord, 'recordDigest'> = {
      auditId: `na_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      schema: 'agent-os-noca-audit/v2',
      timestamp: new Date(this.now()).toISOString(),
      sessionId: clip(entry.sessionId, 128),
      grantRef: entry.grantRef,
      controller: entry.controller,
      action: clip(entry.action, 128),
      ...(entry.receiptId ? { receiptId: clip(entry.receiptId, 128) } : {}),
      ...(entry.receiptDigest ? { receiptDigest: clip(entry.receiptDigest, 128) } : {}),
      outcome: entry.outcome,
      ...(entry.detail ? { detail: clip(entry.detail, 400) } : {}),
      prevRecordDigest: this.lastRecordDigest,
    };
    const recordDigest = createHash('sha256').update(`agent-os-noca-audit-v2:${canonicalDecisionJson(body)}`).digest('hex');
    this.auditRecords.push({ ...body, recordDigest });
    this.lastRecordDigest = recordDigest;
    if (this.auditRecords.length > MAX_AUDIT_RECORDS) {
      this.auditRecords.splice(0, this.auditRecords.length - MAX_AUDIT_RECORDS);
    }
  }

  private pauseAndRevoke(): void {
    this.pausedOnDisconnect = true;
    this.connectionState = 'paused_on_disconnect';
    this.revokeActiveGrant();
    this.generation += 1;
  }

  private verifyReceipt(
    input: { sessionId: string; controller: NocaControllerKind; action: string; payload?: Record<string, unknown>; decisionReceipt?: DecisionReceipt },
  ): { receiptId: string; receiptDigest: string } {
    const trusted = this.getTrustedSignerKeys();
    if (!trusted || trusted.length === 0) {
      throw new NocaAdapterError(NOCA_RECEIPT_REQUIRED_CODE, 'No trusted approver public keys configured; receipt-gated NOCA action refused.');
    }
    const receipt = input.decisionReceipt;
    if (!receipt) {
      throw new NocaAdapterError(NOCA_RECEIPT_REQUIRED_CODE, `Signed DecisionReceipt required for irreversible/financial/external action ${input.controller}.${input.action}.`);
    }
    const receiptId = receipt.payload?.request_id;
    if (typeof receiptId !== 'string' || !receiptId) {
      throw new NocaAdapterError(NOCA_RECEIPT_REQUIRED_CODE, 'DecisionReceipt missing request_id.');
    }
    if (this.usedReceiptIds.has(receiptId)) {
      throw new NocaAdapterError(NOCA_RECEIPT_REQUIRED_CODE, 'DecisionReceipt has already been used (replay refused).');
    }
    const { termsDigest } = buildNocaActionTerms({
      endpointOrigin: this.baseUrl.origin,
      sessionId: input.sessionId,
      controller: input.controller,
      action: input.action,
      payload: input.payload,
    });
    const check = verifyDecisionReceipt(receipt, {
      trustedPublicKeys: [...trusted],
      requireTrustedSigner: true,
      expectedTermsDigest: termsDigest,
    });
    if (!check.valid) {
      throw new NocaAdapterError(NOCA_RECEIPT_REQUIRED_CODE, `Invalid DecisionReceipt: ${check.reason ?? 'VERIFICATION_FAILED'}`);
    }
    if (receipt.payload.decision !== 'approved') {
      throw new NocaAdapterError(NOCA_RECEIPT_REQUIRED_CODE, `DecisionReceipt decision is '${receipt.payload.decision}', not 'approved'.`);
    }
    this.usedReceiptIds.add(receiptId);
    if (this.usedReceiptIds.size > MAX_USED_RECEIPTS) {
      const first = this.usedReceiptIds.values().next().value;
      if (first !== undefined) this.usedReceiptIds.delete(first);
    }
    return { receiptId, receiptDigest: receipt.payload_digest };
  }

  async dispatchAction(input: {
    sessionId: string;
    grantId: string;
    controller: NocaControllerKind;
    action: string;
    payload?: Record<string, unknown>;
    /** Required (verified, trusted signer, exact terms) for irreversible/financial/external actions. */
    decisionReceipt?: DecisionReceipt;
  }): Promise<{ ok: true; opId: string; status: number; response: unknown; receiptId?: string }> {
    const sessionId = String(input.sessionId ?? '').trim();
    const action = String(input.action ?? '').trim();
    if (!sessionId || !action) {
      throw new NocaAdapterError(NOCA_ACTION_FAILED_CODE, 'sessionId and action are required.');
    }
    const refuse = (code: string, message: string, ref = grantRef(input.grantId)): never => {
      this.pushAudit({ sessionId, grantRef: ref, controller: input.controller, action, outcome: 'refused', detail: code });
      throw new NocaAdapterError(code, message);
    };
    if (this.killedSessions.has(sessionId)) {
      refuse(NOCA_SESSION_KILLED_CODE, `Session '${sessionId.slice(0, 64)}' is killed and suspended.`);
    }
    if (this.pausedOnDisconnect) {
      refuse(NOCA_DISCONNECTED_PAUSED_CODE, 'Automation is paused after disconnect; explicit resumeWithFreshGrant() required.');
    }
    const grant = this.activeGrant;
    if (!grant || input.grantId !== grant.id || this.revokedGrantIds.has(input.grantId)) {
      refuse(NOCA_GRANT_REQUIRED_CODE, 'Active matching grant is required for NOCA action dispatch.');
    }
    if (grant!.sessionId !== null && grant!.sessionId !== sessionId) {
      refuse(NOCA_GRANT_REQUIRED_CODE, 'Grant is bound to a different session.');
    }

    let verified: { receiptId: string; receiptDigest: string } | undefined;
    const gated = this.requiresReceipt(input.controller, action);
    if (gated || input.decisionReceipt) {
      try {
        verified = this.verifyReceipt({ ...input, sessionId, action });
      } catch (err) {
        refuse(err instanceof NocaAdapterError ? err.code : NOCA_RECEIPT_REQUIRED_CODE, err instanceof Error ? err.message : String(err));
      }
    }

    // Bind-on-first-use: the grant belongs to this session from now on.
    if (grant!.sessionId === null) grant!.sessionId = sessionId;
    const generationAtDispatch = this.generation;
    const ref = grantRef(grant!.id);
    const opId = `nop_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    this.inFlightOps.set(opId, { opId, sessionId, action, outcome: 'pending' });
    const targetUrl = new URL(`/v1/sessions/${encodeURIComponent(sessionId)}/actions`, this.baseUrl).toString();
    const auditBase = {
      sessionId,
      grantRef: ref,
      controller: input.controller,
      action,
      ...(verified ? { receiptId: verified.receiptId, receiptDigest: verified.receiptDigest } : {}),
    };
    const isStale = (): string | null => {
      if (this.killedSessions.has(sessionId)) return 'session killed while the action was in flight';
      if (this.pausedOnDisconnect) return 'automation paused while the action was in flight';
      if (this.generation !== generationAtDispatch) return 'grant superseded while the action was in flight';
      return null;
    };

    let res: NocaTransportResponse;
    try {
      res = await this.transportImpl({
        url: targetUrl,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          opId,
          controller: input.controller,
          action,
          payload: input.payload ?? {},
          ...(verified ? { receiptId: verified.receiptId, receiptDigest: verified.receiptDigest } : {}),
        }),
        timeoutMs: this.timeoutMs,
        maxResponseBytes: this.maxResponseBytes,
        netPolicy: this.netPolicy,
        ...(this.lookupImpl ? { resolver: this.lookupImpl } : {}),
        ...(this.mtls ? { mtls: this.mtls } : {}),
      });
    } catch (err) {
      const op = this.inFlightOps.get(opId);
      this.inFlightOps.delete(opId);
      const msg = redactSensitiveText(err instanceof Error ? err.message : String(err)).text;
      const stale = isStale();
      if (stale) {
        // Already killed/paused: do not re-pause, do not flip state; record honestly.
        this.pushAudit({ ...auditBase, outcome: op?.outcome === 'killed' ? 'killed' : 'unknown', detail: `${stale}; transport error after suspension: ${msg}` });
        throw new NocaAdapterError(NOCA_STALE_RESPONSE_DISCARDED_CODE, `NOCA action result discarded: ${stale}.`);
      }
      // Transport policy violation (redirect / TLS / size cap / SSRF) or connectivity loss:
      // fail closed — pause, revoke the grant, settle the op, and audit.
      this.pauseAndRevoke();
      const policyViolation = err instanceof NocaAdapterError;
      this.pushAudit({ ...auditBase, outcome: policyViolation ? 'failed' : 'unknown', detail: msg });
      throw new NocaAdapterError(
        policyViolation ? err.code : NOCA_DISCONNECTED_PAUSED_CODE,
        `NOCA transport ${policyViolation ? 'policy violation' : 'error'}; automation paused and grant revoked (${msg}).`,
      );
    }

    // Re-check AFTER the await: a response that arrives after Kill / pause / grant change is stale.
    const stale = isStale();
    const op = this.inFlightOps.get(opId);
    this.inFlightOps.delete(opId);
    if (stale) {
      this.pushAudit({ ...auditBase, outcome: 'stale_discarded', detail: `${stale}; late HTTP ${res.status} discarded` });
      if (op) op.outcome = op.outcome === 'killed' ? 'killed' : 'unknown';
      throw new NocaAdapterError(NOCA_STALE_RESPONSE_DISCARDED_CODE, `NOCA action result discarded: ${stale}.`);
    }

    if (res.status < 200 || res.status >= 300) {
      this.pushAudit({ ...auditBase, outcome: 'failed', detail: `HTTP ${res.status}` });
      throw new NocaAdapterError(NOCA_ACTION_FAILED_CODE, `NOCA action returned HTTP ${res.status}.`);
    }

    this.connectionState = 'connected';
    this.pushAudit({ ...auditBase, outcome: 'ok' });
    let parsed: unknown = res.body;
    try {
      parsed = res.body ? JSON.parse(res.body) : null;
    } catch {
      parsed = res.body;
    }
    return { ok: true, opId, status: res.status, response: parsed, ...(verified ? { receiptId: verified.receiptId } : {}) };
  }

  /**
   * Immediately suspends local execution and revokes the active grant (BEFORE any remote call),
   * then attempts remote kill acknowledgment independently, bounded by the total deadline.
   */
  async killSession(sessionId: string): Promise<NocaKillResult> {
    const existingSuspended = this.killedSessions.get(sessionId);
    const localSuspendedAt = existingSuspended ?? new Date(this.now()).toISOString();
    const alreadyKilled = Boolean(existingSuspended);
    this.killedSessions.set(sessionId, localSuspendedAt);
    this.pausedOnDisconnect = true;
    this.generation += 1;
    const revokedGrant = this.revokeActiveGrant();

    const ops = [...this.inFlightOps.values()].filter((op) => op.sessionId === sessionId);
    let remoteAcknowledged: NocaKillResult['remoteAcknowledged'] = 'pending';
    const targetUrl = new URL(`/v1/sessions/${encodeURIComponent(sessionId)}/kill`, this.baseUrl).toString();
    try {
      const res = await this.transportImpl({
        url: targetUrl,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, localSuspendedAt, opIds: ops.map((o) => o.opId) }),
        timeoutMs: this.timeoutMs,
        maxResponseBytes: this.maxResponseBytes,
        netPolicy: this.netPolicy,
        ...(this.lookupImpl ? { resolver: this.lookupImpl } : {}),
        ...(this.mtls ? { mtls: this.mtls } : {}),
      });
      if (res.status >= 200 && res.status < 300) {
        remoteAcknowledged = true;
        // Only ops the remote explicitly confirms are reported as killed / completed.
        let body: { killedOpIds?: unknown; completedOpIds?: unknown } = {};
        try {
          body = res.body ? (JSON.parse(res.body) as typeof body) : {};
        } catch {
          body = {};
        }
        const killed = new Set(Array.isArray(body.killedOpIds) ? body.killedOpIds.map(String) : []);
        const completed = new Set(Array.isArray(body.completedOpIds) ? body.completedOpIds.map(String) : []);
        for (const op of ops) {
          op.outcome = killed.has(op.opId) ? 'killed' : completed.has(op.opId) ? 'completed_before_kill' : 'unknown';
        }
      } else {
        remoteAcknowledged = 'unknown';
        for (const op of ops) if (op.outcome === 'pending') op.outcome = 'unknown';
      }
    } catch {
      remoteAcknowledged = 'unknown';
      this.connectionState = 'disconnected';
      for (const op of ops) if (op.outcome === 'pending') op.outcome = 'unknown';
    }

    this.pushAudit({
      sessionId,
      grantRef: grantRef(revokedGrant),
      controller: 'terminal',
      action: 'kill_session',
      outcome: remoteAcknowledged === true ? 'killed' : 'unknown',
      detail: `localSuspendedAt=${localSuspendedAt}; remoteAcknowledged=${String(remoteAcknowledged)}; inFlight=${ops.length}`,
    });

    return {
      sessionId,
      localSuspendedAt,
      remoteAcknowledged,
      inFlightOutcomes: ops.map((op) => ({ opId: op.opId, action: op.action, outcome: op.outcome })),
      alreadyKilled,
    };
  }
}
