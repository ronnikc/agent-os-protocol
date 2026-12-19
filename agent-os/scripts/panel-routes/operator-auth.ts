// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Human-presence ("operator") factor for the isolation controllers (Sprint 37.4.0 fix wave, B1/B4/B5).
 *
 * Threat model: an agent (or any other local process) can reach the loopback Panel API and can
 * GET every unauthenticated page. Human-only mutations (Lite confirm, Hand Back, allowlist widening,
 * audit deletion, session start) must therefore need something such a process does not have.
 *
 * Two alternatives satisfy the factor:
 *
 * 1. Operator session cookie. At boot the Panel mints a single-use pairing code (10 min TTL) and
 *    prints a pairing URL to its OWN stdout only (`/workbench/pair#code=…`; the fragment never reaches
 *    the server, logs or referrers). The pair page POSTs the code; the Panel consumes it and sets an
 *    HttpOnly, SameSite=Strict, Path=/ cookie carrying a per-boot operator session secret (distinct
 *    from the code). A human mutation then needs: that cookie (constant-time compare) AND a loopback
 *    Host AND an `Origin` header equal to `http://<Host>` AND, when present, `Sec-Fetch-Site: same-origin`.
 *    The secret and code are NEVER placed in any HTML/JS/GET response body, on disk or in process.env.
 *    Desktop (Tauri): the code travels in the private sidecar stdout pipe (`AGENT_OS_READY`) and is
 *    consumed once on the desktop-token-authenticated first page load.
 *
 * 2. A trusted-signer DecisionReceipt bound to a server-issued nonce: `payload.request_id` must be a
 *    live nonce from `POST /api/controllers/operator/nonce` (5 min TTL, single use), `terms_digest`
 *    must equal {@link operatorAuthTermsDigest} over `{action, sessionId, nonce, …binding}` (the
 *    confirmation id for `confirm`, the request-body digest for `allowlist` / `session_start`),
 *    `decided_at` must be within 5 min of server time and not before the nonce was issued, and the
 *    nonce plus `payload_digest` are consumed on first successful use (replay → 403).
 *
 * Residual (documented in docs/security.md): a same-user process that can read the Panel's terminal
 * output (scrollback, a journald unit, a tmux log) or the browser's cookie store can still pair or
 * reuse the cookie. This factor raises the bar from "any HTTP GET" to "read the human's terminal".
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  canonicalDecisionJson,
  parseCookieHeader,
  verifyDecisionReceipt,
  type DecisionReceipt,
  type ExecutionSurface,
} from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';

export const OPERATOR_COOKIE_NAME = 'agent_os_op' as const;
export const OPERATOR_PAIR_CODE_TTL_MS = 10 * 60_000;
export const OPERATOR_NONCE_TTL_MS = 5 * 60_000;
export const OPERATOR_RECEIPT_MAX_AGE_MS = 5 * 60_000;
export const OPERATOR_RECEIPT_CLOCK_SKEW_MS = 30_000;
export const OPERATOR_AUTH_TERMS_PREFIX = 'agent-os-controller-operator-auth-v2' as const;
export const OPERATOR_PAIR_PATH = '/workbench/pair' as const;

/** 403 when neither a paired operator session nor a valid bound receipt is presented. */
export const CONTROLLER_OPERATOR_TOKEN_REQUIRED_CODE = 'CONTROLLER_OPERATOR_TOKEN_REQUIRED' as const;
export const OPERATOR_PAIR_REFUSED_CODE = 'OPERATOR_PAIR_REFUSED' as const;
export const OPERATOR_INVALID_REQUEST_CODE = 'OPERATOR_INVALID_REQUEST' as const;
export const OPERATOR_INVALID_JSON_CODE = 'OPERATOR_INVALID_JSON' as const;
export const OPERATOR_BODY_TOO_LARGE_CODE = 'OPERATOR_BODY_TOO_LARGE' as const;
export const OPERATOR_HOSTED_DENIED_CODE = 'OPERATOR_HOSTED_DENIED' as const;
export const OPERATOR_LOOPBACK_REQUIRED_CODE = 'OPERATOR_LOOPBACK_REQUIRED' as const;

export type OperatorAction = 'confirm' | 'handback' | 'allowlist' | 'audit_delete' | 'session_start';

/** Exact terms a receipt must sign (canonical JSON, keys sorted by `canonicalDecisionJson`). */
export interface OperatorAuthTerms {
  action: OperatorAction;
  /** Target session id; `null` for `session_start`. */
  sessionId: string | null;
  /** Server-issued nonce; must also be the receipt's `payload.request_id`. */
  nonce: string;
  /** `confirm` only: the Lite confirmation id being approved. */
  confirmationId?: string;
  /** `allowlist` / `session_start` only: {@link operatorRequestDigest} of the request body. */
  requestDigest?: string;
}

/** Binding the route supplies (everything except the nonce, which comes from the receipt). */
export type OperatorAuthBinding = Omit<OperatorAuthTerms, 'nonce'>;

export function operatorAuthTermsDigest(terms: OperatorAuthTerms): string {
  const canonical: Record<string, unknown> = { action: terms.action, sessionId: terms.sessionId, nonce: terms.nonce };
  if (terms.confirmationId !== undefined) canonical.confirmationId = terms.confirmationId;
  if (terms.requestDigest !== undefined) canonical.requestDigest = terms.requestDigest;
  return createHash('sha256').update(`${OPERATOR_AUTH_TERMS_PREFIX}:${canonicalDecisionJson(canonical)}`).digest('hex');
}

/** SHA-256 over the canonical JSON of a request body without its `decisionReceipt` field. */
export function operatorRequestDigest(body: Record<string, unknown>): string {
  const { decisionReceipt: _ignored, ...rest } = body;
  void _ignored;
  return createHash('sha256').update(canonicalDecisionJson(rest)).digest('hex');
}

export class OperatorAuthError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length === 0 || ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

function headerString(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' ? v : undefined;
}

/**
 * Same-origin browser request to a loopback Host: Origin MUST be present and equal `http://<Host>`;
 * `Sec-Fetch-Site`, when sent, must be `same-origin`. (Desktop-shell origins such as `tauri://localhost`
 * are deliberately NOT accepted here: the Workbench and legacy Panel are served from the Panel origin.)
 */
export function isSameOriginLoopbackRequest(req: IncomingMessage): boolean {
  const host = headerString(req, 'host');
  if (!host || !LOOPBACK_HOST_RE.test(host)) return false;
  const origin = headerString(req, 'origin');
  if (!origin || origin.toLowerCase() !== `http://${host.toLowerCase()}`) return false;
  const site = headerString(req, 'sec-fetch-site');
  if (site !== undefined && site !== 'same-origin') return false;
  return true;
}

export interface OperatorAuthorityOptions {
  now?: () => number;
  pairCodeTtlMs?: number;
  nonceTtlMs?: number;
  receiptMaxAgeMs?: number;
  /** Upper bound on outstanding nonces (oldest evicted first). */
  maxNonces?: number;
}

/**
 * Strictly in-memory per-boot operator authority. Nothing it holds is ever persisted, logged by it,
 * put into process.env or returned in a response body (the nonce excepted: it is anti-replay only).
 */
export class OperatorAuthority {
  private readonly now: () => number;
  private readonly pairCodeTtlMs: number;
  private readonly nonceTtlMs: number;
  private readonly receiptMaxAgeMs: number;
  private readonly maxNonces: number;
  /** Per-boot operator session secret carried by the HttpOnly cookie. */
  private readonly sessionSecret = `aosop_${randomBytes(32).toString('hex')}`;
  private pairCode: { code: string; expiresAtMs: number } | null = null;
  private readonly nonces = new Map<string, { issuedAtMs: number; expiresAtMs: number }>();
  private readonly usedReceiptDigests = new Map<string, number>();

  constructor(options: OperatorAuthorityOptions = {}) {
    this.now = options.now ?? Date.now;
    this.pairCodeTtlMs = options.pairCodeTtlMs ?? OPERATOR_PAIR_CODE_TTL_MS;
    this.nonceTtlMs = options.nonceTtlMs ?? OPERATOR_NONCE_TTL_MS;
    this.receiptMaxAgeMs = Math.min(options.receiptMaxAgeMs ?? OPERATOR_RECEIPT_MAX_AGE_MS, OPERATOR_RECEIPT_MAX_AGE_MS);
    this.maxNonces = options.maxNonces ?? 1024;
  }

  // ----- pairing ---------------------------------------------------------------

  /** Mint a fresh single-use pairing code (any previous code is invalidated). Terminal/sidecar use only. */
  issuePairingCode(): { code: string; expiresAt: string } {
    const code = `aosop_${randomBytes(16).toString('hex')}`;
    const expiresAtMs = this.now() + this.pairCodeTtlMs;
    this.pairCode = { code, expiresAtMs };
    return { code, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /** Constant-time, single-use, TTL-bound pairing code consumption. */
  consumePairingCode(candidate: unknown): boolean {
    const current = this.pairCode;
    if (!current || typeof candidate !== 'string' || candidate.length > 256) return false;
    if (current.expiresAtMs <= this.now()) {
      this.pairCode = null;
      return false;
    }
    if (!safeEqual(current.code, candidate.trim())) return false;
    this.pairCode = null;
    return true;
  }

  /** `Set-Cookie` value for a freshly paired operator browser/webview. */
  sessionCookie(): string {
    return `${OPERATOR_COOKIE_NAME}=${this.sessionSecret}; HttpOnly; SameSite=Strict; Path=/`;
  }

  hasOperatorCookie(req: IncomingMessage): boolean {
    const value = parseCookieHeader(headerString(req, 'cookie'))[OPERATOR_COOKIE_NAME];
    return typeof value === 'string' && safeEqual(this.sessionSecret, value);
  }

  /** Paired cookie AND loopback Host AND same-origin Origin (AND Sec-Fetch-Site same-origin if sent). */
  isOperatorBrowserRequest(req: IncomingMessage): boolean {
    return isSameOriginLoopbackRequest(req) && this.hasOperatorCookie(req);
  }

  // ----- receipt alternative --------------------------------------------------------

  issueNonce(): { nonce: string; expiresAt: string } {
    const nowMs = this.now();
    this.pruneNonces(nowMs);
    while (this.nonces.size >= this.maxNonces) {
      const oldest = this.nonces.keys().next().value;
      if (oldest === undefined) break;
      this.nonces.delete(oldest);
    }
    const nonce = `aosn_${randomBytes(16).toString('hex')}`;
    const expiresAtMs = nowMs + this.nonceTtlMs;
    this.nonces.set(nonce, { issuedAtMs: nowMs, expiresAtMs });
    return { nonce, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  private pruneNonces(nowMs: number): void {
    for (const [k, v] of this.nonces) if (v.expiresAtMs <= nowMs) this.nonces.delete(k);
    const horizon = nowMs - (this.receiptMaxAgeMs + 2 * OPERATOR_RECEIPT_CLOCK_SKEW_MS);
    for (const [k, at] of this.usedReceiptDigests) if (at < horizon) this.usedReceiptDigests.delete(k);
  }

  /** Verify a bound receipt and consume its nonce. Returns a refusal reason, or null on success. */
  verifyAndConsumeReceipt(receipt: unknown, binding: OperatorAuthBinding, trustedPublicKeys: string[]): string | null {
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return 'no DecisionReceipt presented';
    if (trustedPublicKeys.length === 0) return 'no trusted signer keys are configured';
    const dr = receipt as DecisionReceipt;
    const payload = dr.payload;
    if (!payload || typeof payload !== 'object' || typeof payload.request_id !== 'string') return 'receipt payload is malformed';
    const nowMs = this.now();
    this.pruneNonces(nowMs);
    const nonce = payload.request_id;
    const issued = this.nonces.get(nonce);
    if (!issued) return 'receipt request_id is not a live server nonce (unknown, expired or already used)';
    const expectedTermsDigest = operatorAuthTermsDigest({ ...binding, nonce });
    const check = verifyDecisionReceipt(dr, { trustedPublicKeys, requireTrustedSigner: true, expectedTermsDigest });
    if (!check.valid) return `receipt verification failed (${check.reason ?? 'VERIFICATION_FAILED'})`;
    if (payload.decision !== 'approved') return `receipt decision is '${String(payload.decision)}', not 'approved'`;
    const decidedAt = Date.parse(payload.decided_at);
    if (
      !Number.isFinite(decidedAt)
      || decidedAt > nowMs + OPERATOR_RECEIPT_CLOCK_SKEW_MS
      || nowMs - decidedAt > this.receiptMaxAgeMs
      || decidedAt < issued.issuedAtMs - OPERATOR_RECEIPT_CLOCK_SKEW_MS
    ) {
      return 'receipt decided_at is stale, in the future or predates its nonce';
    }
    if (this.usedReceiptDigests.has(dr.payload_digest)) return 'receipt has already been used (replay refused)';
    this.nonces.delete(nonce);
    this.usedReceiptDigests.set(dr.payload_digest, nowMs);
    return null;
  }

  /**
   * Enforce the human factor. Throws {@link OperatorAuthError} (403) unless the request is a paired
   * same-origin operator browser request or carries a valid, fresh, bound, unused receipt.
   */
  requireOperator(req: IncomingMessage, binding: OperatorAuthBinding, receipt: unknown, trustedPublicKeys: string[]): void {
    if (this.isOperatorBrowserRequest(req)) return;
    const reason = receipt === undefined ? null : this.verifyAndConsumeReceipt(receipt, binding, trustedPublicKeys);
    if (receipt !== undefined && reason === null) return;
    throw new OperatorAuthError(
      403,
      CONTROLLER_OPERATOR_TOKEN_REQUIRED_CODE,
      `Controller ${binding.action.replace('_', ' ')} needs the human operator: pair this browser with the link printed in the Panel's terminal`
      + ` (same-origin request with the operator session cookie), or attach a trusted-signer DecisionReceipt bound to a fresh server nonce`
      + `${reason ? ` — ${reason}` : ''}.`,
    );
  }
}

// ----- routes ---------------------------------------------------------------------

export interface OperatorRouteDeps {
  authority: OperatorAuthority;
  getSurface?: () => ExecutionSurface;
}

/**
 * `POST /api/workbench/operator/pair {code}` — consume the pairing code, set the operator cookie.
 * `GET  /api/workbench/operator/status`      — `{ paired }` for this browser (never any secret).
 */
export async function handleOperatorRoutes(ctx: PanelRouteContext, deps: OperatorRouteDeps): Promise<boolean> {
  const { req, res, path, method, sendJson } = ctx;
  if (path !== '/api/workbench/operator/pair' && path !== '/api/workbench/operator/status') return false;
  const surface: ExecutionSurface = deps.getSurface?.() ?? 'local';
  if (surface === 'hosted') {
    sendJson(res, { error: 'Operator pairing is only available on the local Panel.', code: OPERATOR_HOSTED_DENIED_CODE }, 403, req);
    return true;
  }
  const host = headerString(req, 'host');
  if (!host || !LOOPBACK_HOST_RE.test(host)) {
    sendJson(res, { error: 'Operator pairing requires a loopback Host.', code: OPERATOR_LOOPBACK_REQUIRED_CODE }, 403, req);
    return true;
  }

  if (path === '/api/workbench/operator/status') {
    if (method !== 'GET') {
      sendJson(res, { error: `Method ${method} not allowed.`, code: OPERATOR_INVALID_REQUEST_CODE }, 405, req);
      return true;
    }
    const origin = headerString(req, 'origin');
    if (origin !== undefined && origin.toLowerCase() !== `http://${host.toLowerCase()}`) {
      sendJson(res, { error: 'Cross-origin operator status requests are refused.', code: OPERATOR_LOOPBACK_REQUIRED_CODE }, 403, req);
      return true;
    }
    sendJson(res, { paired: deps.authority.hasOperatorCookie(req), pairPath: OPERATOR_PAIR_PATH }, 200, req);
    return true;
  }

  if (method !== 'POST') {
    sendJson(res, { error: `Method ${method} not allowed.`, code: OPERATOR_INVALID_REQUEST_CODE }, 405, req);
    return true;
  }
  if (!isSameOriginLoopbackRequest(req)) {
    sendJson(
      res,
      { error: 'Pairing must come from the Panel page itself (same-origin Origin on a loopback Host).', code: OPERATOR_PAIR_REFUSED_CODE },
      403,
      req,
    );
    return true;
  }
  const body = (await ctx.parseBody(req)) as unknown;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    sendJson(res, { error: 'Request body must be a JSON object.', code: OPERATOR_INVALID_REQUEST_CODE }, 400, req);
    return true;
  }
  const rec = body as Record<string, unknown>;
  if (rec.__invalid_json === true || rec.__read_error === true) {
    sendJson(res, { error: 'Request body is not valid JSON.', code: OPERATOR_INVALID_JSON_CODE }, 400, req);
    return true;
  }
  if (rec.__body_too_large === true) {
    sendJson(res, { error: 'Request body is too large.', code: OPERATOR_BODY_TOO_LARGE_CODE }, 413, req);
    return true;
  }
  const unknown = Object.keys(rec).filter((k) => k !== 'code');
  if (unknown.length > 0) {
    sendJson(res, { error: `Unknown field(s): ${unknown.slice(0, 5).join(', ')}.`, code: OPERATOR_INVALID_REQUEST_CODE }, 400, req);
    return true;
  }
  if (typeof rec.code !== 'string' || !rec.code.trim()) {
    sendJson(res, { error: 'code is required.', code: OPERATOR_INVALID_REQUEST_CODE }, 400, req);
    return true;
  }
  if (!deps.authority.consumePairingCode(rec.code)) {
    sendJson(
      res,
      {
        error: 'Pairing code is invalid, expired or already used. Restart the Panel (or send it SIGUSR2 on macOS/Linux) to print a new pairing link.',
        code: OPERATOR_PAIR_REFUSED_CODE,
      },
      403,
      req,
    );
    return true;
  }
  res.setHeader('Set-Cookie', deps.authority.sessionCookie());
  sendJson(res, { paired: true }, 200, req);
  return true;
}
