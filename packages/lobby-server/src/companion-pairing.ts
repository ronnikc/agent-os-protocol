// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Mobile Companion PWA Short-Lived QR Pairing, Push Alerts & Remote M-of-N Co-Signing
 * (`@agent-os/lobby-server` — Phase 16 / AO-16E).
 *
 * Security invariants:
 *  - Pairing QR tokens are HMAC-SHA256 signed, single-use (409 on replay), and short-lived (default 5 min, 410 on expiry).
 *  - Paired sessions grant approval inspection + cryptographic DecisionReceipt co-signing ONLY
 *    (`allowRemoteExecution: false`, `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` preserved).
 *  - Voice-originated signing (`403 VOICE_CANNOT_SIGN`), stale digests (`409 TERMS_DIGEST_MISMATCH`),
 *    and non-approver roles (`403 ROLE_CANNOT_SIGN`) fail closed.
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  redactSensitiveText,
  verifyDecisionReceipt,
  type DecisionReceipt,
  type OrgMemberRole,
} from '@agent-os-protocol/protocol-core';

interface CompanionApprovalScope {
  requestId: string;
  termsDigest: string;
  agentId: string;
  threadId?: string;
}

export interface CompanionPairingTokenRecord {
  pairingId: string;
  token: string;
  qrUrl: string;
  lobbyId: string;
  memberDid: string;
  memberRole: OrgMemberRole;
  expiresAt: string;
}

export interface CompanionSession {
  sessionId: string;
  sessionToken: string;
  lobbyId: string;
  memberDid: string;
  memberRole: OrgMemberRole;
  deviceLabel: string;
  canSign: boolean;
  allowRemoteExecution: false;
  pairedAt: string;
  expiresAt: string;
  approval?: CompanionApprovalScope;
}

export interface CompanionCoSignRequest {
  sessionToken: string;
  requestId: string;
  expectedTermsDigest: string;
  decisionReceipt: DecisionReceipt;
  voiceOriginated?: boolean;
  executeImmediately?: boolean;
  headers?: Record<string, string | string[] | undefined>;
}

export type CompanionCoSignResult =
  | { ok: true; session: CompanionSession; signerDid: string; receiptDigest: string }
  | {
      ok: false;
      status: 401 | 403 | 409 | 503;
      code:
        | 'INVALID_COMPANION_SESSION'
        | 'VOICE_CANNOT_SIGN'
        | 'REMOTE_EXECUTION_DISABLED'
        | 'ROLE_CANNOT_SIGN'
        | 'REQUEST_ID_MISMATCH'
        | 'TERMS_DIGEST_MISMATCH'
        | 'COMPANION_STORE_UNAVAILABLE'
        | 'COMPANION_DECISION_ALREADY_COMPLETED'
        | 'INVALID_DECISION_RECEIPT';
      error: string;
    };

export class CompanionPairingManager {
  private readonly signingSecret: string;
  private readonly pendingTokens = new Map<
    string,
    {
      pairingId: string;
      lobbyId: string;
      memberDid: string;
      memberRole: OrgMemberRole;
      expiresAtMs: number;
      claimed: boolean;
      approval?: CompanionApprovalScope;
    }
  >();
  private readonly sessions = new Map<string, CompanionSession>();
  private readonly completedDecisionDigests = new Set<string>();

  constructor(signingSecret?: string) {
    this.signingSecret = signingSecret?.trim() || randomBytes(32).toString('hex');
  }

  private signPayload(body: string): string {
    return createHmac('sha256', this.signingSecret).update(body, 'utf8').digest('base64url');
  }

  createPairingToken(params: {
    lobbyId: string;
    memberDid: string;
    memberRole: OrgMemberRole;
    lobbyOrigin: string;
    approval?: CompanionApprovalScope;
    ttlMs?: number;
    nowMs?: number;
  }): CompanionPairingTokenRecord {
    const nowMs = params.nowMs ?? Date.now();
    const ttlMs = Math.max(10_000, Math.min(params.ttlMs ?? 300_000, 900_000));
    const expiresAtMs = nowMs + ttlMs;
    const pairingId = `pair_${randomUUID().slice(0, 12)}`;
    const body = Buffer.from(
      JSON.stringify({
        pairingId,
        lobbyId: params.lobbyId,
        memberDid: params.memberDid,
        memberRole: params.memberRole,
        exp: expiresAtMs,
      }),
      'utf8',
    ).toString('base64url');
    const sig = this.signPayload(body);
    const token = `${body}.${sig}`;

    this.pendingTokens.set(pairingId, {
      pairingId,
      lobbyId: params.lobbyId,
      memberDid: params.memberDid,
      memberRole: params.memberRole,
      expiresAtMs,
      claimed: false,
      ...(params.approval && { approval: { ...params.approval } }),
    });

    const cleanOrigin = params.lobbyOrigin.replace(/\/+$/, '');
    const qrUrl = `${cleanOrigin}/companion.html#pair=${encodeURIComponent(token)}&lobby=${encodeURIComponent(params.lobbyId)}`;
    return {
      pairingId,
      token,
      qrUrl,
      lobbyId: params.lobbyId,
      memberDid: params.memberDid,
      memberRole: params.memberRole,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  claimPairingToken(
    token: string,
    deviceLabel: string,
    nowMs = Date.now(),
  ):
    | { ok: true; session: CompanionSession }
    | { ok: false; status: 401 | 409 | 410; code: 'INVALID_PAIRING_TOKEN' | 'PAIRING_TOKEN_REPLAYED' | 'PAIRING_TOKEN_EXPIRED'; error: string } {
    const parts = token.trim().split('.');
    if (parts.length !== 2) {
      return { ok: false, status: 401, code: 'INVALID_PAIRING_TOKEN', error: 'Malformed pairing token.' };
    }
    const [body, sig] = parts;
    const expectedSig = this.signPayload(body);
    const sigBuf = Buffer.from(sig, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, status: 401, code: 'INVALID_PAIRING_TOKEN', error: 'Invalid pairing token signature.' };
    }

    let parsed: { pairingId?: string };
    try {
      parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { pairingId?: string };
    } catch {
      return { ok: false, status: 401, code: 'INVALID_PAIRING_TOKEN', error: 'Corrupt pairing token payload.' };
    }
    const record = parsed.pairingId ? this.pendingTokens.get(parsed.pairingId) : undefined;
    if (!record) {
      return { ok: false, status: 401, code: 'INVALID_PAIRING_TOKEN', error: 'Unknown pairing token.' };
    }
    if (record.claimed) {
      return { ok: false, status: 409, code: 'PAIRING_TOKEN_REPLAYED', error: 'Pairing token has already been claimed (single-use).' };
    }
    if (nowMs >= record.expiresAtMs) {
      return { ok: false, status: 410, code: 'PAIRING_TOKEN_EXPIRED', error: 'Pairing QR token expired; generate a fresh QR code.' };
    }

    record.claimed = true;
    const sessionToken = `cmp_${randomBytes(24).toString('base64url')}`;
    const session: CompanionSession = {
      sessionId: `csess_${randomUUID().slice(0, 10)}`,
      sessionToken,
      lobbyId: record.lobbyId,
      memberDid: record.memberDid,
      memberRole: record.memberRole,
      deviceLabel: redactSensitiveText(deviceLabel || 'Mobile Companion').text.slice(0, 80),
      canSign: record.memberRole === 'owner' || record.memberRole === 'approver',
      allowRemoteExecution: false,
      pairedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(record.expiresAtMs).toISOString(),
      ...(record.approval && { approval: record.approval }),
    };
    this.sessions.set(sessionToken, session);
    return { ok: true, session };
  }

  getSession(sessionToken: string, nowMs = Date.now()): CompanionSession | undefined {
    const session = this.sessions.get(sessionToken);
    if (session && nowMs >= Date.parse(session.expiresAt)) {
      this.sessions.delete(sessionToken);
      return undefined;
    }
    return session;
  }

  /** Sprint 37.6.10: revoke an active companion session by token or sessionId (blocks reconnects). */
  revokeSession(sessionTokenOrId: string): boolean {
    if (this.sessions.delete(sessionTokenOrId)) return true;
    for (const [tok, sess] of this.sessions.entries()) {
      if (sess.sessionId === sessionTokenOrId) {
        this.sessions.delete(tok);
        return true;
      }
    }
    return false;
  }

  listSessions(lobbyId?: string): Array<Omit<CompanionSession, 'sessionToken'>> {
    const out: Array<Omit<CompanionSession, 'sessionToken'>> = [];
    for (const token of this.sessions.keys()) {
      const s = this.getSession(token);
      if (!s) continue;
      if (lobbyId && s.lobbyId !== lobbyId) continue;
      const { sessionToken: _secret, ...safe } = s;
      out.push(safe);
    }
    return out;
  }

  async verifyCoSignSubmission(
    req: CompanionCoSignRequest,
    record?: (digest: string) => 'recorded' | 'duplicate' | 'stale',
  ): Promise<CompanionCoSignResult> {
    const session = this.getSession(req.sessionToken);
    if (!session) {
      return {
        ok: false,
        status: 401,
        code: 'INVALID_COMPANION_SESSION',
        error: 'Unknown or expired Mobile Companion session token.',
      };
    }

    // Preserve AGENT_OS_ALLOW_REMOTE_EXECUTION=0 invariant
    if (req.executeImmediately) {
      return {
        ok: false,
        status: 403,
        code: 'REMOTE_EXECUTION_DISABLED',
        error: 'Mobile Companion can inspect and co-sign approvals only; direct remote workstation execution is forbidden.',
      };
    }

    // Preserve VOICE_CANNOT_SIGN invariant
    const headerSource = String(req.headers?.['x-agent-os-input-source'] ?? '').toLowerCase();
    if (req.voiceOriginated || headerSource === 'voice') {
      return {
        ok: false,
        status: 403,
        code: 'VOICE_CANNOT_SIGN',
        error: 'Voice input cannot sign approvals; complete physical Passkey or WalletConnect confirmation on your phone.',
      };
    }

    if (!session.canSign) {
      return {
        ok: false,
        status: 403,
        code: 'ROLE_CANNOT_SIGN',
        error: `Paired role '${session.memberRole}' is read-only and cannot co-sign approvals.`,
      };
    }

    if (req.decisionReceipt.payload.terms_digest !== req.expectedTermsDigest) {
      return {
        ok: false,
        status: 409,
        code: 'TERMS_DIGEST_MISMATCH',
        error: 'DecisionReceipt terms_digest does not match current approval terms (TOCTOU guard).',
      };
    }

    if (!req.requestId || req.decisionReceipt.payload.request_id !== req.requestId) {
      return { ok: false, status: 409, code: 'REQUEST_ID_MISMATCH', error: 'Decision does not match this approval.' };
    }
    if (req.decisionReceipt.payload.lobby_id !== session.lobbyId || req.decisionReceipt.payload.decided_by !== session.memberDid) {
      return { ok: false, status: 403, code: 'INVALID_DECISION_RECEIPT', error: 'Decision must match the paired lobby and member.' };
    }
    if (session.approval && (session.approval.requestId !== req.requestId ||
        session.approval.termsDigest !== req.expectedTermsDigest ||
        session.approval.agentId !== req.decisionReceipt.payload.agent_id)) {
      return { ok: false, status: 409, code: 'TERMS_DIGEST_MISMATCH', error: 'Pair again for the new decision.' };
    }
    const decisionKey = createHash('sha256').update(JSON.stringify([
      session.lobbyId, req.requestId, req.expectedTermsDigest, session.memberDid,
    ])).digest('hex');
    const receiptCheck = await verifyDecisionReceipt(req.decisionReceipt);
    if (!receiptCheck.valid) {
      return {
        ok: false,
        status: 403,
        code: 'INVALID_DECISION_RECEIPT',
        error: `DecisionReceipt signature invalid: ${receiptCheck.reason || 'verification failed'}`,
      };
    }

    // A revoke or a competing confirmation may have completed during verification.
    // Consume once per signer so different quorum members can still confirm.
    if (this.getSession(req.sessionToken) !== session) {
      return { ok: false, status: 401, code: 'INVALID_COMPANION_SESSION', error: 'Companion session was revoked.' };
    }
    let result: 'recorded' | 'duplicate' | 'stale';
    try {
      result = this.completedDecisionDigests.has(decisionKey) ? 'duplicate' : record ? record(decisionKey) : 'recorded';
    } catch {
      return { ok: false, status: 503, code: 'COMPANION_STORE_UNAVAILABLE', error: 'Could not save this confirmation.' };
    }
    if (result === 'stale') {
      return { ok: false, status: 409, code: 'TERMS_DIGEST_MISMATCH', error: 'Refresh the pending approval.' };
    }
    if (result === 'duplicate') {
      return {
        ok: false,
        status: 409,
        code: 'COMPANION_DECISION_ALREADY_COMPLETED',
        error: 'This companion decision receipt has already been completed and cannot be replayed.',
      };
    }

    this.completedDecisionDigests.add(decisionKey);
    return {
      ok: true,
      session,
      signerDid: req.decisionReceipt.payload.decided_by,
      receiptDigest: req.decisionReceipt.payload_digest,
    };
  }
}

const PUSH_PRIVATE_HOST_RE =
  /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1|.*\.local)$/i;

export interface CompanionPushAlert {
  alertId: string;
  lobbyId: string;
  requestId: string;
  title: string;
  summary: string;
  termsDigest: string;
  quorumProgress: string;
  companionUrl: string;
  createdAt: string;
}

/**
 * Dispatch an SSRF-guarded, secret-redacted, HMAC-SHA256 signed approval alert
 * to a Mobile Companion Web Push / webhook relay.
 */
export async function dispatchCompanionPushAlert(
  endpointUrl: string,
  alert: CompanionPushAlert,
  options?: { hmacSecret?: string; allowLoopback?: boolean; fetchImpl?: typeof fetch },
): Promise<{ ok: boolean; status?: number; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl.trim());
  } catch {
    return { ok: false, error: `Invalid push endpoint URL: ${endpointUrl}` };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  if (parsed.protocol !== 'https:' && !(options?.allowLoopback && parsed.protocol === 'http:' && isLoopback)) {
    return { ok: false, error: 'Push alert endpoint must use HTTPS.' };
  }
  if (PUSH_PRIVATE_HOST_RE.test(host) && !(options?.allowLoopback && isLoopback)) {
    return { ok: false, error: `SSRF guard blocked private/metadata push host: ${host}` };
  }

  const safeAlert: CompanionPushAlert = {
    ...alert,
    title: redactSensitiveText(alert.title).text,
    summary: redactSensitiveText(alert.summary).text,
  };
  const body = JSON.stringify(safeAlert);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options?.hmacSecret) {
    headers['X-Agent-OS-Signature'] = `sha256=${createHmac('sha256', options.hmacSecret).update(body, 'utf8').digest('hex')}`;
  }

  const fetchFn = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(parsed.toString(), {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(5_000),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: `Push alert delivery failed: ${(err as Error).message}` };
  }
}
