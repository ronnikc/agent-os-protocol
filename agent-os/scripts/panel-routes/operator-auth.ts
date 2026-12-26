// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Human-presence ("operator") factor for the isolation controllers (Sprint 37.4.0 fix wave, B1/B4/B5).
 *
 * Threat model: an agent (or any other local process) can reach the loopback Panel API, can GET every
 * unauthenticated page, and can run its own HTTP server on another loopback port that the human's
 * browser may visit (an app preview, a dev server). Human-only mutations (Lite confirm, Hand Back,
 * allowlist widening, audit deletion, session start) must therefore need something such a process
 * does not have.
 *
 * Two alternatives satisfy the factor:
 *
 * 1. Operator session header. At boot the Panel mints a single-use pairing code (10 min TTL) and
 *    prints a pairing URL to its OWN stdout only (`/workbench/pair#code=…`; the fragment never reaches
 *    the server, logs or referrers). The pair page POSTs the code; the Panel consumes it and returns
 *    the per-boot operator session secret (distinct from the code) ONCE, in that POST's JSON body. The
 *    page keeps it in origin-scoped `localStorage` (the origin includes the port, so a page served from
 *    another loopback port cannot read it) and sends it as the `X-Agent-OS-Operator-Session` request
 *    header on same-origin Panel requests only. There is deliberately NO cookie: cookies are not
 *    port-isolated (RFC 6265 §8.5), so any other 127.0.0.1 server the browser visits would receive one.
 *    A human mutation needs: that header (constant-time compare) AND a loopback Host AND an `Origin`
 *    equal to `http://<Host>` AND, when present, `Sec-Fetch-Site: same-origin` (the Origin checks are
 *    browser-side defence in depth; the secret is the factor). The secret and code are NEVER placed in
 *    any HTML/JS/GET response body, error body, log line, on disk or in process.env.
 *    Desktop (Tauri): the code travels in the private sidecar stdout pipe (`AGENT_OS_READY`); the
 *    bootstrap page puts it in the URL fragment of the desktop-token-authenticated first load, where the
 *    legacy Panel page POSTs it once and stores the returned secret in the Panel origin's localStorage.
 *
 * 2. A trusted-signer DecisionReceipt bound to a server-issued nonce: `payload.request_id` must be a
 *    live nonce from `POST /api/controllers/operator/nonce` (5 min TTL, single use), `terms_digest`
 *    must equal {@link operatorAuthTermsDigest} over `{action, sessionId, nonce, …binding}` (the
 *    confirmation id for `confirm`, the request-body digest for `allowlist` / `session_start`),
 *    `decided_at` must be within 5 min of server time and not before the nonce was issued, and the
 *    nonce plus `payload_digest` are consumed on first successful use (replay → 403). Nonce issuance is
 *    rate limited per client (every loopback address counts as ONE client) and globally, and live
 *    nonces are never evicted to make room (429 instead). A request carrying the paired operator
 *    session bypasses those limits (and has reserved slots), so a paired human is never locked out;
 *    receipt-only use can be rate limited by a local process (denial of service, never a bypass).
 *
 * Re-pairing: SIGUSR2 (POSIX) prints a fresh code. It is rate limited, it supersedes only the previous
 * UNUSED code, and it never rotates or revokes the session secret already held by paired browsers.
 *
 * Residual (documented in docs/security.md): a same-user process that can read the Panel's terminal
 * output (scrollback, a journald unit, a tmux log) or the browser profile's localStorage (or Panel
 * memory) can still pair or reuse the secret. This factor raises the bar from "any HTTP request from
 * loopback" to "read the human's terminal or browser profile".
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  canonicalDecisionJson,
  verifyDecisionReceipt,
  type DecisionReceipt,
  type ExecutionSurface,
} from '@agent-os-protocol/protocol-core';
import type { PanelRouteContext } from './types.js';

/** Request header carrying the per-boot operator session secret (lower-case, as Node exposes it). */
export const OPERATOR_SESSION_HEADER = 'x-agent-os-operator-session' as const;
export const OPERATOR_SESSION_HEADER_DISPLAY = 'X-Agent-OS-Operator-Session' as const;
export const OPERATOR_PAIR_CODE_TTL_MS = 10 * 60_000;
export const OPERATOR_NONCE_TTL_MS = 5 * 60_000;
export const OPERATOR_RECEIPT_MAX_AGE_MS = 5 * 60_000;
export const OPERATOR_RECEIPT_CLOCK_SKEW_MS = 30_000;
export const OPERATOR_AUTH_TERMS_PREFIX = 'agent-os-controller-operator-auth-v2' as const;
export const OPERATOR_PAIR_PATH = '/workbench/pair' as const;
/** Minimum spacing between terminal re-issues (SIGUSR2) of the pairing code. */
export const OPERATOR_PAIR_REISSUE_MIN_INTERVAL_MS = 30_000;
/** Nonce issuance token bucket (per client address): burst and steady refill. */
export const OPERATOR_NONCE_BURST = 20;
export const OPERATOR_NONCE_REFILL_PER_SEC = 0.5;
export const OPERATOR_MAX_LIVE_NONCES = 1024;
/**
 * Live-nonce slots only a paired operator request can use: a flood of receipt-path nonces from other
 * local processes can fill {@link OPERATOR_MAX_LIVE_NONCES} but never these.
 */
export const OPERATOR_RESERVED_NONCES = 64;
/** Global (all-clients) nonce bucket: burst and steady refill, on top of the per-client bucket. */
export const OPERATOR_NONCE_GLOBAL_BURST = 60;
export const OPERATOR_NONCE_GLOBAL_REFILL_PER_SEC = 1;

const LOOPBACK_V4_RE = /^(?:::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i;

/**
 * Rate-limit key for a socket's remote address. Every loopback address (all of 127.0.0.0/8, `::1`,
 * and their IPv4-mapped forms) is ONE client: a local process can bind any of them, so keying on the
 * literal address would let it rotate through 16M buckets.
 */
export function operatorNonceClientKey(remoteAddress: string | undefined | null): string {
  const addr = (remoteAddress ?? '').trim();
  if (!addr || addr === '::1' || addr === '0:0:0:0:0:0:0:1' || LOOPBACK_V4_RE.test(addr)) return 'loopback';
  return addr.slice(0, 64);
}

/** 403 when neither a paired operator session nor a valid bound receipt is presented. */
export const CONTROLLER_OPERATOR_TOKEN_REQUIRED_CODE = 'CONTROLLER_OPERATOR_TOKEN_REQUIRED' as const;
export const OPERATOR_PAIR_REFUSED_CODE = 'OPERATOR_PAIR_REFUSED' as const;
export const OPERATOR_INVALID_REQUEST_CODE = 'OPERATOR_INVALID_REQUEST' as const;
export const OPERATOR_INVALID_JSON_CODE = 'OPERATOR_INVALID_JSON' as const;
export const OPERATOR_BODY_TOO_LARGE_CODE = 'OPERATOR_BODY_TOO_LARGE' as const;
export const OPERATOR_HOSTED_DENIED_CODE = 'OPERATOR_HOSTED_DENIED' as const;
export const OPERATOR_LOOPBACK_REQUIRED_CODE = 'OPERATOR_LOOPBACK_REQUIRED' as const;
export const OPERATOR_NONCE_RATE_LIMITED_CODE = 'OPERATOR_NONCE_RATE_LIMITED' as const;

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
  /** Upper bound on live (unexpired) nonces; beyond it issuance answers 429, never evicts. */
  maxNonces?: number;
  /** Per-client nonce token bucket. */
  nonceBurst?: number;
  nonceRefillPerSec?: number;
  /** Global nonce token bucket shared by every client. */
  nonceGlobalBurst?: number;
  nonceGlobalRefillPerSec?: number;
  /** Extra live-nonce slots usable only by paired operator requests. */
  reservedOperatorNonces?: number;
  /** Minimum spacing between terminal re-issues of the pairing code. */
  pairReissueMinIntervalMs?: number;
}

/** Outcome of a nonce request: either a fresh nonce or a rate-limit refusal (nothing evicted). */
export type OperatorNonceIssue =
  | { ok: true; nonce: string; expiresAt: string }
  | { ok: false; retryAfterMs: number; reason: 'rate_limited' | 'store_full' };

/** Outcome of a terminal re-issue request. */
export type OperatorPairReissue =
  | { ok: true; code: string; expiresAt: string }
  | { ok: false; retryAfterMs: number };

/**
 * Strictly in-memory per-boot operator authority. Nothing it holds is ever persisted, logged by it,
 * put into process.env or returned in a response body, except: the nonce (anti-replay only) and the
 * session secret in the body of the one POST that consumes a valid single-use pairing code.
 */
export class OperatorAuthority {
  private readonly now: () => number;
  private readonly pairCodeTtlMs: number;
  private readonly nonceTtlMs: number;
  private readonly receiptMaxAgeMs: number;
  private readonly maxNonces: number;
  private readonly nonceBurst: number;
  private readonly nonceRefillPerSec: number;
  private readonly nonceGlobalBurst: number;
  private readonly nonceGlobalRefillPerSec: number;
  private readonly reservedOperatorNonces: number;
  private readonly pairReissueMinIntervalMs: number;
  /**
   * Per-boot operator session secret, handed out only in the response to a successful pairing POST.
   * Re-issuing a pairing code never rotates it (paired browsers stay paired until the Panel restarts).
   */
  private readonly sessionSecret = `aosop_${randomBytes(32).toString('hex')}`;
  private pairCode: { code: string; expiresAtMs: number } | null = null;
  private lastReissueAtMs: number | null = null;
  private readonly nonces = new Map<string, { issuedAtMs: number; expiresAtMs: number }>();
  private readonly nonceBuckets = new Map<string, { tokens: number; atMs: number }>();
  private globalNonceBucket: { tokens: number; atMs: number } | null = null;
  private readonly usedReceiptDigests = new Map<string, number>();

  constructor(options: OperatorAuthorityOptions = {}) {
    this.now = options.now ?? Date.now;
    this.pairCodeTtlMs = options.pairCodeTtlMs ?? OPERATOR_PAIR_CODE_TTL_MS;
    this.nonceTtlMs = options.nonceTtlMs ?? OPERATOR_NONCE_TTL_MS;
    this.receiptMaxAgeMs = Math.min(options.receiptMaxAgeMs ?? OPERATOR_RECEIPT_MAX_AGE_MS, OPERATOR_RECEIPT_MAX_AGE_MS);
    this.maxNonces = options.maxNonces ?? OPERATOR_MAX_LIVE_NONCES;
    this.nonceBurst = options.nonceBurst ?? OPERATOR_NONCE_BURST;
    this.nonceRefillPerSec = options.nonceRefillPerSec ?? OPERATOR_NONCE_REFILL_PER_SEC;
    this.nonceGlobalBurst = options.nonceGlobalBurst ?? OPERATOR_NONCE_GLOBAL_BURST;
    this.nonceGlobalRefillPerSec = options.nonceGlobalRefillPerSec ?? OPERATOR_NONCE_GLOBAL_REFILL_PER_SEC;
    this.reservedOperatorNonces = options.reservedOperatorNonces ?? OPERATOR_RESERVED_NONCES;
    this.pairReissueMinIntervalMs = options.pairReissueMinIntervalMs ?? OPERATOR_PAIR_REISSUE_MIN_INTERVAL_MS;
  }

  // ----- pairing ---------------------------------------------------------------

  /**
   * Mint a fresh single-use pairing code (any previous UNUSED code is superseded; the session secret
   * held by already-paired browsers is untouched). Boot / sidecar handshake use only.
   */
  issuePairingCode(): { code: string; expiresAt: string } {
    const code = `aosop_${randomBytes(16).toString('hex')}`;
    const expiresAtMs = this.now() + this.pairCodeTtlMs;
    this.pairCode = { code, expiresAtMs };
    return { code, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /**
   * Terminal re-issue (SIGUSR2). Rate limited so a same-user process cannot keep superseding the
   * human's outstanding link; never affects paired browsers.
   */
  reissuePairingCode(): OperatorPairReissue {
    const nowMs = this.now();
    if (this.lastReissueAtMs !== null && nowMs - this.lastReissueAtMs < this.pairReissueMinIntervalMs) {
      return { ok: false, retryAfterMs: this.pairReissueMinIntervalMs - (nowMs - this.lastReissueAtMs) };
    }
    this.lastReissueAtMs = nowMs;
    return { ok: true, ...this.issuePairingCode() };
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

  /**
   * Consume a pairing code and, on success, return the per-boot session secret. The ONLY place the
   * secret ever leaves this object; callers must put it in exactly one response body and nowhere else.
   */
  pairWithCode(candidate: unknown): string | null {
    return this.consumePairingCode(candidate) ? this.sessionSecret : null;
  }

  /** True when the request carries the operator session header with the current secret. */
  hasOperatorSession(req: IncomingMessage): boolean {
    const value = headerString(req, OPERATOR_SESSION_HEADER);
    return typeof value === 'string' && value.length <= 256 && safeEqual(this.sessionSecret, value.trim());
  }

  /** Session header AND loopback Host AND same-origin Origin (AND Sec-Fetch-Site same-origin if sent). */
  isOperatorBrowserRequest(req: IncomingMessage): boolean {
    return isSameOriginLoopbackRequest(req) && this.hasOperatorSession(req);
  }

  // ----- receipt alternative --------------------------------------------------------

  /**
   * Issue an anti-replay nonce for the receipt alternative. Rate limited by a per-client token bucket
   * (all loopback addresses are ONE client, see {@link operatorNonceClientKey}) AND a global bucket;
   * when either is empty or the live-nonce store is full the answer is a refusal (429): live nonces are
   * never evicted, so a local process cannot flush the nonce a human is about to sign.
   *
   * `operator: true` (the request carries the paired operator session) bypasses both buckets and may
   * use {@link OPERATOR_RESERVED_NONCES} extra slots, so a paired human is never locked out. Unpaired
   * (receipt-only) use can still be rate limited by a local process: denial of service only, never a
   * bypass (a nonce authorizes nothing without a trusted-signer receipt).
   */
  issueNonce(clientKey = 'local', opts: { operator?: boolean } = {}): OperatorNonceIssue {
    const nowMs = this.now();
    this.pruneNonces(nowMs);
    const operator = opts.operator === true;
    const key = operatorNonceClientKey(clientKey === 'local' ? '127.0.0.1' : clientKey);
    const refill = (b: { tokens: number; atMs: number }, burst: number, perSec: number): void => {
      b.tokens = Math.min(burst, b.tokens + ((nowMs - b.atMs) / 1000) * perSec);
      b.atMs = nowMs;
    };
    const bucket = this.nonceBuckets.get(key) ?? { tokens: this.nonceBurst, atMs: nowMs };
    refill(bucket, this.nonceBurst, this.nonceRefillPerSec);
    const global = this.globalNonceBucket ?? { tokens: this.nonceGlobalBurst, atMs: nowMs };
    refill(global, this.nonceGlobalBurst, this.nonceGlobalRefillPerSec);
    this.globalNonceBucket = global;
    if (!operator) {
      if (bucket.tokens < 1) {
        this.nonceBuckets.set(key, bucket);
        return { ok: false, reason: 'rate_limited', retryAfterMs: Math.ceil(((1 - bucket.tokens) / this.nonceRefillPerSec) * 1000) };
      }
      if (global.tokens < 1) {
        this.nonceBuckets.set(key, bucket);
        return { ok: false, reason: 'rate_limited', retryAfterMs: Math.ceil(((1 - global.tokens) / this.nonceGlobalRefillPerSec) * 1000) };
      }
    }
    const capacity = this.maxNonces + (operator ? this.reservedOperatorNonces : 0);
    if (this.nonces.size >= capacity) {
      let soonest = Number.POSITIVE_INFINITY;
      for (const v of this.nonces.values()) soonest = Math.min(soonest, v.expiresAtMs);
      return { ok: false, reason: 'store_full', retryAfterMs: Math.max(1, soonest - nowMs) };
    }
    if (!operator) {
      bucket.tokens -= 1;
      global.tokens -= 1;
      this.nonceBuckets.set(key, bucket);
    }
    if (this.nonceBuckets.size > 4096) {
      // Bounded: drop buckets that have fully refilled (they carry no state).
      for (const [k, v] of this.nonceBuckets) {
        if (v.tokens + ((nowMs - v.atMs) / 1000) * this.nonceRefillPerSec >= this.nonceBurst) this.nonceBuckets.delete(k);
      }
    }
    const nonce = `aosn_${randomBytes(16).toString('hex')}`;
    const expiresAtMs = nowMs + this.nonceTtlMs;
    this.nonces.set(nonce, { issuedAtMs: nowMs, expiresAtMs });
    return { ok: true, nonce, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /** True while `nonce` is live (issued, unexpired, unused). Diagnostics/tests only. */
  isLiveNonce(nonce: string): boolean {
    const v = this.nonces.get(nonce);
    return v !== undefined && v.expiresAtMs > this.now();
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
      + ` (same-origin request carrying the X-Agent-OS-Operator-Session header from pairing), or attach a trusted-signer DecisionReceipt bound to a fresh server nonce`
      + `${reason ? ` — ${reason}` : ''}.`,
    );
  }
}

// ----- owner-consent gate for non-controller routes ---------------------------------

/** What a route needs from the authority to gate a human-consent mutation (and optional read check). */
export type OperatorRequestCheck = Pick<OperatorAuthority, 'isOperatorBrowserRequest'> & Partial<Pick<OperatorAuthority, 'hasOperatorSession'>>;

/**
 * Owner-consent gate for routes that record human consent or authorise spend / permissions (Forge
 * capture grants and dataset permits, Feast routing policy, provider-terms attestation, human-review
 * distillation capture, dataset materialize/export, unified approval decisions, execution grants…).
 *
 * Loopback is NOT the owner: every agent can reach these routes with any HTTP client. They therefore
 * need the paired operator session (same-origin request carrying `X-Agent-OS-Operator-Session`).
 * Fails closed when no authority is wired. Returns true when the request was refused (a JSON 403
 * `{ ok: false, code: CONTROLLER_OPERATOR_TOKEN_REQUIRED, error }` has been sent).
 */
export function refuseWithoutOperator(
  ctx: Pick<PanelRouteContext, 'req' | 'res' | 'sendJson'>,
  operator: OperatorRequestCheck | undefined,
  what: string,
): boolean {
  if (operator?.isOperatorBrowserRequest(ctx.req)) return false;
  ctx.sendJson(
    ctx.res,
    {
      ok: false,
      code: CONTROLLER_OPERATOR_TOKEN_REQUIRED_CODE,
      error:
        `${what} needs the human operator: pair this browser with the link printed in the Panel's terminal`
        + ` (same-origin request carrying the ${OPERATOR_SESSION_HEADER_DISPLAY} header from pairing). Loopback access alone is not owner consent.`,
    },
    403,
    ctx.req,
  );
  return true;
}

// ----- routes ---------------------------------------------------------------------

export interface OperatorRouteDeps {
  authority: OperatorAuthority;
  getSurface?: () => ExecutionSurface;
}

/**
 * `POST /api/workbench/operator/pair {code}` — consume the single-use pairing code and return the
 *                                              per-boot operator session secret ONCE in the JSON body
 *                                              (`Cache-Control: no-store`; no cookie is ever set).
 * `GET  /api/workbench/operator/status`      — `{ paired, pairPath }` for the session header the request
 *                                              carries (never any secret).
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
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, { paired: deps.authority.hasOperatorSession(req), pairPath: OPERATOR_PAIR_PATH }, 200, req);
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
  const secret = deps.authority.pairWithCode(rec.code);
  if (secret === null) {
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
  // The only response that ever carries the secret. The page stores it in origin-scoped localStorage
  // and sends it back as the X-Agent-OS-Operator-Session header; nothing here is cached or logged.
  res.setHeader('Cache-Control', 'no-store');
  sendJson(res, { paired: true, operatorSession: secret, header: OPERATOR_SESSION_HEADER_DISPLAY }, 200, req);
  return true;
}
