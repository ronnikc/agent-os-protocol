// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Request Decision Hook Runner (`@agent-os/lobby-server`).
 *
 * Shared pre-commit decision pipeline used by both the standalone/hosted Lobby Server
 * and the Local Panel Server. Supports three non-custodial signing & verification seams:
 *   1. Direct client-signed `decision_receipt` on `POST .../requests/:id/decide`
 *   2. Programmatic in-process `onRequestDecision` hook (`LobbyServerOptions`)
 *   3. Out-of-process HTTP hook (`AGENT_OS_DECISION_HOOK_URL`, loopback-only by default,
 *      with explicit `AGENT_OS_DECISION_HOOK_ALLOW_REMOTE=1` opt-in requiring HTTPS)
 */

import {
  buildDecisionReceiptPayload,
  canonicalDecisionReceiptBytes,
  computeDecisionReceiptPayloadDigest,
  computeRequestTermsDigest,
  extractRequestMandateRef,
  extractRequestTerms,
  validateDecisionReceiptBinding,
  verifyDecisionReceiptEd25519,
  verifyDecisionReceiptEs256,
  type DecisionOutcome,
  type DecisionReceipt,
  type DecisionReceiptPayload,
  type LobbyRequest,
} from '@agent-os-protocol/protocol-core';

export interface RequestDecisionHookContext {
  lobby_id: string;
  request: LobbyRequest;
  decision: DecisionOutcome;
  decided_by: string;
  decided_at: string;
  decision_notes: string;
  mandate_ref?: string;
  terms?: Record<string, unknown>;
  terms_digest: string;
  receipt_payload: DecisionReceiptPayload;
  /** Base64 of `canonicalDecisionReceiptBytes(receipt_payload)` ready for direct signing. */
  canonical_bytes_base64: string;
  /** Hex SHA-256 of `canonicalDecisionReceiptBytes(receipt_payload)`. */
  payload_digest: string;
  /** Client-submitted receipt, if the caller included one on `/decide`. */
  client_receipt?: DecisionReceipt;
}

export interface RequestDecisionHookResult {
  /** Return `false` to veto recording the decision (defaults to `true`). */
  allow?: boolean;
  /** Human-readable error returned to the caller if `allow === false`. */
  reason?: string;
  /** Optional HTTP status when vetoed (default: 403). */
  status?: number;
  /** Optional operator-signed receipt to persist on the decided `LobbyRequest`. */
  decision_receipt?: DecisionReceipt;
}

export type RequestDecisionHook = (
  ctx: RequestDecisionHookContext,
) => Promise<RequestDecisionHookResult | void> | RequestDecisionHookResult | void;

export type DecisionHookFailureMode = 'fail-closed' | 'advisory';

export interface HttpDecisionHookConfig {
  url: string;
  token?: string;
  mode?: DecisionHookFailureMode;
  allowRemote?: boolean;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const PRIVATE_IPV4_RE = /^(?:10\.|127\.|169\.254\.|192\.168\.|0\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const PRIVATE_IPV6_RE = /^\[?(?:fe[89ab][0-9a-f]:|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|::1|::)/i;

export function validateDecisionHookUrl(
  rawUrl: string,
  options: { allowRemote?: boolean } = {},
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Decision hook URL must not be empty.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid decision hook URL: ${trimmed}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Decision hook URL must not contain embedded credentials.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Decision hook URL must use http:// or https://.' };
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(host) || host.startsWith('127.');
  if (isLoopback) {
    return { ok: true, url: parsed };
  }

  if (!options.allowRemote) {
    return {
      ok: false,
      error:
        `Non-loopback decision hook URL "${parsed.origin}" is blocked by default (SSRF guard). ` +
        'Use localhost/127.0.0.1 or set AGENT_OS_DECISION_HOOK_ALLOW_REMOTE=1 with an https:// URL.',
    };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Remote decision hook URLs must use https://.' };
  }
  if (PRIVATE_IPV4_RE.test(host) || PRIVATE_IPV6_RE.test(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, error: `Private or link-local remote decision hook host "${host}" is not allowed.` };
  }

  return { ok: true, url: parsed };
}

/**
 * Create an out-of-process HTTP decision hook for local or remote operator signers.
 * Validates the target URL eagerly and fails closed on network/error responses by default.
 */
export function createHttpDecisionHook(config: HttpDecisionHookConfig): RequestDecisionHook {
  const checked = validateDecisionHookUrl(config.url, { allowRemote: config.allowRemote });
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const targetUrl = checked.url.href;
  const mode: DecisionHookFailureMode = config.mode === 'advisory' ? 'advisory' : 'fail-closed';
  const timeoutMs = Math.max(500, Math.min(config.timeoutMs ?? 5_000, 30_000));
  const fetchImpl = config.fetchFn ?? fetch;

  return async (ctx: RequestDecisionHookContext): Promise<RequestDecisionHookResult> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Agent-OS-Hook-Event': 'request.decide',
    };
    if (config.token) {
      headers.Authorization = `Bearer ${config.token}`;
    }

    let res: Response;
    try {
      res = await fetchImpl(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          event: 'request.decide',
          ...ctx,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (mode === 'advisory') {
        console.warn(`[decision-hook] advisory hook unreachable (${targetUrl}): ${msg}`);
        return { allow: true };
      }
      return {
        allow: false,
        status: 502,
        reason: `Operator decision hook unreachable: ${msg}`,
      };
    }

    let body: Record<string, unknown> = {};
    try {
      const text = await res.text();
      if (text.trim()) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      }
    } catch {
      if (mode === 'advisory') {
        console.warn(`[decision-hook] advisory hook returned invalid JSON (${targetUrl})`);
        return { allow: true };
      }
      return {
        allow: false,
        status: 502,
        reason: 'Operator decision hook returned invalid JSON.',
      };
    }

    if (!res.ok) {
      const reason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim()
          : typeof body.error === 'string' && body.error.trim()
            ? body.error.trim()
            : `Operator decision hook rejected decision (HTTP ${res.status}).`;
      if (mode === 'advisory') {
        console.warn(`[decision-hook] advisory hook error (${res.status}): ${reason}`);
        return { allow: true };
      }
      const status = res.status >= 400 && res.status < 500 ? res.status : 502;
      return { allow: false, status, reason };
    }

    if (body.allow === false) {
      return {
        allow: false,
        status: typeof body.status === 'number' && body.status >= 400 && body.status < 600 ? body.status : 403,
        reason:
          typeof body.reason === 'string' && body.reason.trim()
            ? body.reason.trim()
            : 'Decision vetoed by operator decision hook.',
      };
    }

    const receipt = body.decision_receipt as DecisionReceipt | undefined;
    return {
      allow: true,
      ...(receipt !== undefined ? { decision_receipt: receipt } : {}),
    };
  };
}

/**
 * Build a `RequestDecisionHook` from environment variables (if `AGENT_OS_DECISION_HOOK_URL` is set).
 */
export function resolveDecisionHookFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: { url?: string; token?: string; mode?: DecisionHookFailureMode; allowRemote?: boolean; fetchFn?: typeof fetch } = {},
): RequestDecisionHook | undefined {
  const url = (overrides.url ?? env.AGENT_OS_DECISION_HOOK_URL ?? '').trim();
  if (!url) return undefined;

  const rawMode = (overrides.mode ?? env.AGENT_OS_DECISION_HOOK_MODE ?? 'fail-closed').trim().toLowerCase();
  const mode: DecisionHookFailureMode = rawMode === 'advisory' ? 'advisory' : 'fail-closed';
  const allowRemote =
    overrides.allowRemote ??
    (env.AGENT_OS_DECISION_HOOK_ALLOW_REMOTE === '1' || env.AGENT_OS_DECISION_HOOK_ALLOW_REMOTE === 'true');
  const token = (overrides.token ?? env.AGENT_OS_DECISION_HOOK_TOKEN ?? '').trim() || undefined;
  const timeoutRaw = Number(env.AGENT_OS_DECISION_HOOK_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 500 ? timeoutRaw : 5_000;

  return createHttpDecisionHook({
    url,
    token,
    mode,
    allowRemote,
    timeoutMs,
    fetchFn: overrides.fetchFn,
  });
}

export interface ResolveRequestDecisionInput {
  lobbyId: string;
  request: LobbyRequest;
  decision: DecisionOutcome;
  decidedBy: string;
  decisionNotes: string;
  decidedAt?: string;
  expectedTermsDigest?: string;
  clientReceipt?: DecisionReceipt;
  hook?: RequestDecisionHook;
}

export type ResolveRequestDecisionResult =
  | {
      ok: true;
      patch: Partial<LobbyRequest>;
      terms_digest: string;
      mandate_ref?: string;
      decision_receipt?: DecisionReceipt;
    }
  | {
      ok: false;
      status: number;
      error: string;
      terms_digest?: string;
    };

function verifyCandidateReceipt(
  receipt: unknown,
  expected: DecisionReceiptPayload,
  maxClockSkewMs: number,
): { ok: true; receipt: DecisionReceipt } | { ok: false; error: string } {
  const binding = validateDecisionReceiptBinding(receipt, expected, {
    maxClockSkewMs,
    requireExactDecidedBy: false,
  });
  if (!binding.valid) {
    return { ok: false, error: `Invalid decision_receipt binding: ${binding.reason}` };
  }
  const typed = receipt as DecisionReceipt;
  if (typed.signer.scheme === 'ed25519') {
    const sigCheck = verifyDecisionReceiptEd25519(typed, {
      expectedTermsDigest: expected.terms_digest,
    });
    if (!sigCheck.valid) {
      return { ok: false, error: `Invalid Ed25519 decision_receipt signature: ${sigCheck.reason}` };
    }
  } else if (typed.signer.scheme === 'es256') {
    const sigCheck = verifyDecisionReceiptEs256(typed, {
      expectedTermsDigest: expected.terms_digest,
    });
    if (!sigCheck.valid) {
      return { ok: false, error: `Invalid ES256 decision_receipt signature: ${sigCheck.reason}` };
    }
  }
  return { ok: true, receipt: typed };
}

/**
 * Execute the full pre-commit decision pipeline:
 *   1. Compute/verify canonical `terms_digest` and enforce optional TOCTOU `expected_terms_digest` (`409`).
 *   2. Build canonical `DecisionReceiptPayload` and signing bytes.
 *   3. Validate any client-submitted `decision_receipt` (`400` on invalid binding or Ed25519 signature).
 *   4. Invoke configured `RequestDecisionHook` (programmatic or loopback/HTTPS HTTP hook) before commit.
 *   5. Validate any hook-returned `decision_receipt` (`422` on mismatch/tamper) and return the commit patch.
 */
export async function resolveRequestDecisionWithHook(
  input: ResolveRequestDecisionInput,
): Promise<ResolveRequestDecisionResult> {
  const mandateRef = extractRequestMandateRef(input.request);
  const terms = extractRequestTerms(input.request);
  const termsDigest = (input.request.terms_digest || computeRequestTermsDigest(input.request)).toLowerCase();

  if (typeof input.expectedTermsDigest === 'string' && input.expectedTermsDigest.trim()) {
    if (input.expectedTermsDigest.trim().toLowerCase() !== termsDigest) {
      return {
        ok: false,
        status: 409,
        error: 'Request terms_digest mismatch — refresh the request before deciding.',
        terms_digest: termsDigest,
      };
    }
  }

  const decidedAt = input.decidedAt || new Date().toISOString();
  const receiptPayload = buildDecisionReceiptPayload({
    request_id: input.request.request_id,
    lobby_id: input.lobbyId,
    decision: input.decision,
    agent_id: input.request.agent_id,
    mandate_ref: mandateRef,
    terms_digest: termsDigest,
    decided_by: input.decidedBy,
    decided_at: decidedAt,
  });
  const canonicalBytes = canonicalDecisionReceiptBytes(receiptPayload);
  const payloadDigest = computeDecisionReceiptPayloadDigest(receiptPayload);

  let validatedClientReceipt: DecisionReceipt | undefined;
  if (input.clientReceipt !== undefined) {
    const check = verifyCandidateReceipt(input.clientReceipt, receiptPayload, 15 * 60_000);
    if (!check.ok) {
      return { ok: false, status: 400, error: check.error, terms_digest: termsDigest };
    }
    validatedClientReceipt = check.receipt;
  }

  let finalReceipt: DecisionReceipt | undefined = validatedClientReceipt;

  if (input.hook) {
    const ctx: RequestDecisionHookContext = {
      lobby_id: input.lobbyId,
      request: input.request,
      decision: input.decision,
      decided_by: input.decidedBy,
      decided_at: decidedAt,
      decision_notes: input.decisionNotes,
      ...(mandateRef ? { mandate_ref: mandateRef } : {}),
      ...(terms ? { terms } : {}),
      terms_digest: termsDigest,
      receipt_payload: receiptPayload,
      canonical_bytes_base64: canonicalBytes.toString('base64'),
      payload_digest: payloadDigest,
      ...(validatedClientReceipt ? { client_receipt: validatedClientReceipt } : {}),
    };

    let hookOutcome: RequestDecisionHookResult | void;
    try {
      hookOutcome = await input.hook(ctx);
    } catch (err) {
      return {
        ok: false,
        status: 502,
        error: `Operator decision hook failed: ${err instanceof Error ? err.message : String(err)}`,
        terms_digest: termsDigest,
      };
    }

    if (hookOutcome && hookOutcome.allow === false) {
      return {
        ok: false,
        status: hookOutcome.status ?? 403,
        error: hookOutcome.reason || 'Decision rejected by operator decision hook.',
        terms_digest: termsDigest,
      };
    }

    if (hookOutcome?.decision_receipt !== undefined) {
      const hookCheck = verifyCandidateReceipt(hookOutcome.decision_receipt, receiptPayload, 60_000);
      if (!hookCheck.ok) {
        return { ok: false, status: 422, error: hookCheck.error, terms_digest: termsDigest };
      }
      finalReceipt = hookCheck.receipt;
    }
  }

  const patch: Partial<LobbyRequest> = {
    status: input.decision,
    decided_by: finalReceipt?.payload.decided_by || input.decidedBy,
    decision_notes: input.decisionNotes,
    decided_at: finalReceipt?.payload.decided_at || decidedAt,
    updated_at: new Date().toISOString(),
    terms_digest: termsDigest,
    ...(mandateRef ? { mandate_ref: mandateRef } : {}),
    ...(terms ? { terms } : {}),
    ...(finalReceipt ? { decision_receipt: finalReceipt } : {}),
  };

  return {
    ok: true,
    patch,
    terms_digest: termsDigest,
    ...(mandateRef ? { mandate_ref: mandateRef } : {}),
    ...(finalReceipt ? { decision_receipt: finalReceipt } : {}),
  };
}
