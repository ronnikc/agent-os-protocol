// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Revocable Per-Thread Companion Grants (Sprint 37.1.0 / PR 3 of 3).
 *
 * Existing QR pairing permits approval inspection and co-signing only.
 * Live redacted stream viewing and pause/steer requests require distinct,
 * revocable per-thread grants with `allowRemoteExecution: false`.
 * Steering is always a policy-evaluated request with zero PTY, signing,
 * or direct execution authority.
 */

import { randomUUID } from 'node:crypto';

export type CompanionThreadScope = 'view_redacted_stream' | 'request_pause_steer';

export const COMPANION_GRANT_ERROR_CODES = {
  COMPANION_EXECUTION_FORBIDDEN: 'COMPANION_EXECUTION_FORBIDDEN',
  COMPANION_GRANT_NOT_FOUND: 'COMPANION_GRANT_NOT_FOUND',
  COMPANION_GRANT_REVOKED: 'COMPANION_GRANT_REVOKED',
  COMPANION_GRANT_EXPIRED: 'COMPANION_GRANT_EXPIRED',
  COMPANION_PRINCIPAL_MISMATCH: 'COMPANION_PRINCIPAL_MISMATCH',
  COMPANION_SCOPE_DENIED: 'COMPANION_SCOPE_DENIED',
} as const;

export interface CompanionThreadGrant {
  grantId: string;
  threadId: string;
  pairedPrincipal: string;
  scopes: CompanionThreadScope[];
  allowRemoteExecution: false;
  directPtyAllowed: false;
  directSigningAllowed: false;
  localAuthorizationGrantId: string;
  createdAt: string;
  expiresAt: string;
  expiresAtMs: number;
  revokedAt: string | null;
}

export interface CompanionScopeCheckResult {
  allowed: boolean;
  code:
    | 'ALLOWED'
    | (typeof COMPANION_GRANT_ERROR_CODES)[keyof typeof COMPANION_GRANT_ERROR_CODES];
  reason: string;
  grant?: CompanionThreadGrant;
}

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const MAX_TTL_MS = 60 * 60 * 1000;

/**
 * Checks that the desktop-side authorization a companion grant was issued under is still
 * valid for the thread and scope (for example a live ExecutionPolicyStore grant).
 */
export type CompanionLocalAuthorizer = (localAuthorizationGrantId: string, threadId: string, scope: CompanionThreadScope) => boolean;

export class CompanionThreadGrantStore {
  private readonly grants = new Map<string, CompanionThreadGrant>();
  private readonly revokeListeners = new Set<(threadId: string, grantId: string) => void>();
  private readonly localAuthorizer?: CompanionLocalAuthorizer;

  constructor(options: { localAuthorizer?: CompanionLocalAuthorizer } = {}) {
    this.localAuthorizer = options.localAuthorizer;
  }

  onRevoke(listener: (threadId: string, grantId: string) => void): () => void {
    this.revokeListeners.add(listener);
    return () => this.revokeListeners.delete(listener);
  }

  createGrant(input: {
    threadId: string;
    pairedPrincipal: string;
    scopes: CompanionThreadScope[];
    localAuthorizationGrantId: string;
    ttlMs?: number;
    nowMs?: number;
  }): CompanionThreadGrant {
    const allowedScopes = Array.from(
      new Set(
        input.scopes.filter(
          (s): s is CompanionThreadScope => s === 'view_redacted_stream' || s === 'request_pause_steer',
        ),
      ),
    );
    if (!input.threadId.trim() || !input.pairedPrincipal.trim() || allowedScopes.length === 0) {
      throw new Error('COMPANION_SCOPE_DENIED: Grant requires threadId, pairedPrincipal, and at least one valid scope.');
    }
    if (this.localAuthorizer) {
      for (const scope of allowedScopes) {
        if (!this.localAuthorizer(input.localAuthorizationGrantId.trim(), input.threadId.trim(), scope)) {
          throw new Error(
            `COMPANION_SCOPE_DENIED: Local authorization "${input.localAuthorizationGrantId}" does not permit "${scope}" on thread "${input.threadId}".`,
          );
        }
      }
    }

    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = Math.max(5_000, Math.min(input.ttlMs ?? DEFAULT_TTL_MS, MAX_TTL_MS));
    const expiresAtMs = nowMs + ttlMs;

    const grant: CompanionThreadGrant = {
      grantId: `ctg_${randomUUID().slice(0, 12)}`,
      threadId: input.threadId.trim(),
      pairedPrincipal: input.pairedPrincipal.trim(),
      scopes: allowedScopes,
      allowRemoteExecution: false,
      directPtyAllowed: false,
      directSigningAllowed: false,
      localAuthorizationGrantId: input.localAuthorizationGrantId.trim(),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      revokedAt: null,
    };

    this.grants.set(grant.grantId, grant);
    return { ...grant, scopes: [...grant.scopes] };
  }

  listGrantsForThread(threadId: string): CompanionThreadGrant[] {
    return Array.from(this.grants.values())
      .filter((g) => g.threadId === threadId)
      .map((g) => ({ ...g, scopes: [...g.scopes] }));
  }

  /** Revoke every companion grant issued under a given local authorization. */
  revokeByLocalAuthorization(localAuthorizationGrantId: string): number {
    let n = 0;
    for (const grant of this.grants.values()) {
      if (grant.localAuthorizationGrantId === localAuthorizationGrantId && !grant.revokedAt) {
        this.revokeGrant(grant.threadId, grant.grantId);
        n += 1;
      }
    }
    return n;
  }

  revokeGrant(threadId: string, grantId: string): boolean {
    const grant = this.grants.get(grantId);
    if (!grant || grant.threadId !== threadId) return false;
    if (!grant.revokedAt) {
      grant.revokedAt = new Date().toISOString();
    }
    for (const listener of this.revokeListeners) {
      try {
        listener(threadId, grantId);
      } catch {
        // Isolate listener errors
      }
    }
    return true;
  }

  verifyScope(params: {
    threadId: string;
    grantId: string;
    pairedPrincipal?: string;
    scope: CompanionThreadScope;
    requestedAction?: string;
    nowMs?: number;
  }): CompanionScopeCheckResult {
    // Hard block any attempt to request PTY, shell execution, or signing through a companion grant.
    if (
      params.requestedAction
      && /^(?:pty|exec|shell|sign|cli-config|write|delete|spend)/i.test(params.requestedAction)
    ) {
      return {
        allowed: false,
        code: COMPANION_GRANT_ERROR_CODES.COMPANION_EXECUTION_FORBIDDEN,
        reason: `Companion grants cannot perform "${params.requestedAction}" (allowRemoteExecution: false).`,
      };
    }

    const grant = this.grants.get(params.grantId);
    if (!grant || grant.threadId !== params.threadId) {
      return {
        allowed: false,
        code: COMPANION_GRANT_ERROR_CODES.COMPANION_GRANT_NOT_FOUND,
        reason: `Companion grant "${params.grantId}" not found for thread "${params.threadId}".`,
      };
    }
    if (grant.revokedAt) {
      return {
        allowed: false,
        code: COMPANION_GRANT_ERROR_CODES.COMPANION_GRANT_REVOKED,
        reason: `Companion grant "${grant.grantId}" was revoked at ${grant.revokedAt}.`,
      };
    }
    const nowMs = params.nowMs ?? Date.now();
    if (nowMs >= grant.expiresAtMs) {
      return {
        allowed: false,
        code: COMPANION_GRANT_ERROR_CODES.COMPANION_GRANT_EXPIRED,
        reason: `Companion grant "${grant.grantId}" expired at ${grant.expiresAt}.`,
      };
    }
    if (!params.pairedPrincipal || grant.pairedPrincipal !== params.pairedPrincipal) {
      return {
        allowed: false,
        code: COMPANION_GRANT_ERROR_CODES.COMPANION_PRINCIPAL_MISMATCH,
        reason: 'Companion principal does not match grant.',
      };
    }
    // Recheck the desktop-side authorization on every use: revoking or expiring the local
    // execution grant behind a companion grant ends the companion's access too.
    if (this.localAuthorizer && !this.localAuthorizer(grant.localAuthorizationGrantId, grant.threadId, params.scope)) {
      return {
        allowed: false,
        code: COMPANION_GRANT_ERROR_CODES.COMPANION_GRANT_REVOKED,
        reason: `Local authorization "${grant.localAuthorizationGrantId}" behind companion grant "${grant.grantId}" is no longer valid.`,
      };
    }
    if (!grant.scopes.includes(params.scope)) {
      return {
        allowed: false,
        code: COMPANION_GRANT_ERROR_CODES.COMPANION_SCOPE_DENIED,
        reason: `Companion grant "${grant.grantId}" does not include scope "${params.scope}".`,
      };
    }
    return {
      allowed: true,
      code: 'ALLOWED',
      reason: 'Companion scope verified.',
      grant: { ...grant, scopes: [...grant.scopes] },
    };
  }
}
