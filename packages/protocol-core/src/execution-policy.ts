// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared Execution Policy & Minimal Child Environment (Sprint 37.1.0 / PR 3 of 3).
 *
 * Binds local operations (PTY, CLI config writes, companion thread grants, workers)
 * to explicit principal, surface, workspace, thread, target, action, and expiry.
 * Hosted and legacy surfaces strictly deny local execution authority.
 */

import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

export type ExecutionSurface = 'desktop' | 'local' | 'hosted' | 'legacy';

export type ExecutionAction =
  | 'pty:attach'
  | 'pty:write'
  | 'cli-config:preview'
  | 'cli-config:apply'
  | 'cli-config:restore'
  | 'companion:view'
  | 'companion:steer'
  | 'worker:spawn';

export const EXECUTION_POLICY_ERROR_CODES = {
  HOSTED_EXECUTION_FORBIDDEN: 'HOSTED_EXECUTION_FORBIDDEN',
  LEGACY_SURFACE_FORBIDDEN: 'LEGACY_SURFACE_FORBIDDEN',
  GRANT_NOT_FOUND: 'GRANT_NOT_FOUND',
  GRANT_REVOKED: 'GRANT_REVOKED',
  GRANT_EXPIRED: 'GRANT_EXPIRED',
  SCOPE_MISMATCH: 'SCOPE_MISMATCH',
  ACTION_DENIED: 'ACTION_DENIED',
} as const;

export interface ExecutionGrant {
  grantId: string;
  principal: string;
  surface: Exclude<ExecutionSurface, 'hosted' | 'legacy'>;
  workspaceDir: string;
  threadId?: string;
  target: string;
  actions: ExecutionAction[];
  issuedAt: string;
  expiresAt: string;
  expiresAtMs: number;
  revokedAt: string | null;
}

export interface ExecutionPolicyDecision {
  allowed: boolean;
  code:
    | 'ALLOWED'
    | (typeof EXECUTION_POLICY_ERROR_CODES)[keyof typeof EXECUTION_POLICY_ERROR_CODES];
  reason: string;
  grant?: ExecutionGrant;
}

export interface IssueExecutionGrantInput {
  principal: string;
  surface: ExecutionSurface;
  workspaceDir: string;
  threadId?: string;
  target: string;
  actions: ExecutionAction[];
  ttlMs?: number;
  nowMs?: number;
}

export class ExecutionPolicyError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ExecutionPolicyError';
    this.status = status;
    this.code = code;
  }
}

const DEFAULT_GRANT_TTL_MS = 15 * 60 * 1000;
const MAX_GRANT_TTL_MS = 60 * 60 * 1000;

function normalizePath(p: string): string {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export class ExecutionPolicyStore {
  private readonly grants = new Map<string, ExecutionGrant>();
  private readonly revokeListeners = new Set<(grantId: string) => void>();

  onRevoke(listener: (grantId: string) => void): () => void {
    this.revokeListeners.add(listener);
    return () => this.revokeListeners.delete(listener);
  }

  issueGrant(input: IssueExecutionGrantInput): ExecutionGrant {
    if (input.surface === 'hosted') {
      throw new ExecutionPolicyError(
        403,
        EXECUTION_POLICY_ERROR_CODES.HOSTED_EXECUTION_FORBIDDEN,
        'Hosted surfaces cannot issue local execution grants.',
      );
    }
    if (input.surface === 'legacy') {
      throw new ExecutionPolicyError(
        403,
        EXECUTION_POLICY_ERROR_CODES.LEGACY_SURFACE_FORBIDDEN,
        'Legacy panel surface cannot issue local execution grants.',
      );
    }
    const principal = input.principal.trim();
    const target = input.target.trim();
    if (!principal || !target || !input.workspaceDir.trim() || input.actions.length === 0) {
      throw new ExecutionPolicyError(
        400,
        EXECUTION_POLICY_ERROR_CODES.ACTION_DENIED,
        'Grant requires principal, workspaceDir, target, and at least one action.',
      );
    }

    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = Math.max(5_000, Math.min(input.ttlMs ?? DEFAULT_GRANT_TTL_MS, MAX_GRANT_TTL_MS));
    const expiresAtMs = nowMs + ttlMs;

    const grant: ExecutionGrant = {
      grantId: `exg_${randomUUID().slice(0, 12)}`,
      principal,
      surface: input.surface,
      workspaceDir: resolve(input.workspaceDir),
      ...(input.threadId?.trim() ? { threadId: input.threadId.trim() } : {}),
      target,
      actions: Array.from(new Set(input.actions)),
      issuedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      revokedAt: null,
    };

    this.grants.set(grant.grantId, grant);
    return { ...grant, actions: [...grant.actions] };
  }

  getGrant(grantId: string): ExecutionGrant | undefined {
    const g = this.grants.get(grantId);
    return g ? { ...g, actions: [...g.actions] } : undefined;
  }

  listGrants(): ExecutionGrant[] {
    return Array.from(this.grants.values()).map((g) => ({ ...g, actions: [...g.actions] }));
  }

  evaluate(params: {
    grantId: string | undefined | null;
    surface: ExecutionSurface;
    workspaceDir: string;
    threadId?: string;
    target?: string;
    action: ExecutionAction;
    nowMs?: number;
  }): ExecutionPolicyDecision {
    if (params.surface === 'hosted') {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.HOSTED_EXECUTION_FORBIDDEN,
        reason: 'Hosted surfaces have zero local execution authority.',
      };
    }
    if (params.surface === 'legacy') {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.LEGACY_SURFACE_FORBIDDEN,
        reason: 'Legacy surface cannot execute scoped PTY, CLI config write, or worker actions.',
      };
    }
    if (!params.grantId) {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.GRANT_NOT_FOUND,
        reason: 'Missing execution grantId.',
      };
    }
    const grant = this.grants.get(params.grantId);
    if (!grant) {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.GRANT_NOT_FOUND,
        reason: `Unknown execution grant "${params.grantId}".`,
      };
    }
    if (grant.revokedAt) {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.GRANT_REVOKED,
        reason: `Execution grant "${grant.grantId}" was revoked at ${grant.revokedAt}.`,
      };
    }
    const nowMs = params.nowMs ?? Date.now();
    if (nowMs >= grant.expiresAtMs) {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.GRANT_EXPIRED,
        reason: `Execution grant "${grant.grantId}" expired at ${grant.expiresAt}.`,
      };
    }
    if (grant.surface !== params.surface) {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.SCOPE_MISMATCH,
        reason: `Execution grant was issued for the "${grant.surface}" surface, not "${params.surface}".`,
      };
    }
    if (!params.workspaceDir || normalizePath(grant.workspaceDir) !== normalizePath(params.workspaceDir)) {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.SCOPE_MISMATCH,
        reason: 'Execution grant workspaceDir does not match requested workspace.',
      };
    }
    // A thread-scoped grant only ever authorizes requests that name that exact thread;
    // omitting threadId is a mismatch, never a bypass.
    if (grant.threadId && grant.threadId !== params.threadId) {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.SCOPE_MISMATCH,
        reason: `Execution grant is scoped to thread "${grant.threadId}", not "${params.threadId ?? '(none)'}".`,
      };
    }
    if (!params.target) {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.SCOPE_MISMATCH,
        reason: 'Execution request must name its target.',
      };
    }
    if (grant.target !== '*' && grant.target !== params.target) {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.SCOPE_MISMATCH,
        reason: `Execution grant target "${grant.target}" does not permit "${params.target}".`,
      };
    }
    if (!grant.actions.includes(params.action)) {
      return {
        allowed: false,
        code: EXECUTION_POLICY_ERROR_CODES.ACTION_DENIED,
        reason: `Execution grant "${grant.grantId}" does not permit action "${params.action}".`,
      };
    }
    return {
      allowed: true,
      code: 'ALLOWED',
      reason: `Allowed under grant "${grant.grantId}".`,
      grant: { ...grant, actions: [...grant.actions] },
    };
  }

  revokeGrant(grantId: string): boolean {
    const grant = this.grants.get(grantId);
    if (!grant) return false;
    if (!grant.revokedAt) {
      grant.revokedAt = new Date().toISOString();
    }
    for (const listener of this.revokeListeners) {
      try {
        listener(grantId);
      } catch {
        // Isolate listener failures
      }
    }
    return true;
  }
}

const ALLOWED_MINIMAL_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'TERM',
  'SHELL',
  'NODE_ENV',
]);

const SENSITIVE_ENV_RE = /(?:_KEY|_TOKEN|_SECRET|_PASSWORD|CREDENTIAL|CONCORDIUM_|ANTHROPIC_|OPENAI_|GEMINI_|GITHUB_|AWS_|STRIPE_|PRIVATE)/i;

/**
 * Construct a minimal allowlisted environment for spawned local PTY/CLI processes,
 * explicitly stripping all API keys, tokens, wallet material, and credentials.
 */
export function buildMinimalChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (ALLOWED_MINIMAL_ENV_KEYS.has(upper) && !SENSITIVE_ENV_RE.test(key)) {
      out[key] = value;
    }
  }
  if (!out.TERM) out.TERM = 'xterm-256color';
  return out;
}
