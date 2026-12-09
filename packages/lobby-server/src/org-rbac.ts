// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Multi-User Organization RBAC, Signed Invite Tokens, Live Presence & Org FinOps Budgets
 * (`@agent-os/lobby-server` — Phase 14 / AO-14A).
 *
 * Strictly non-custodial:
 * - Invite tokens are HMAC-SHA256 signed, time-bounded, single-use (by default), and only their
 *   SHA-256 hash is retained in memory/storage after issuance.
 * - Roles (`owner` | `approver` | `operator` | `viewer`) are anchored to verified human identities
 *   (`did:ccd:` Concordium account, Derived Passkey thumbprint, or verified EUDI credential).
 */

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  canOrgRolePerform,
  isValidOrgMemberRole,
  normalizeOrgMemberRole,
  type OrgMemberRole,
  type OrgPermission,
  type QuorumApprovalPolicy,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from './store.js';
import { lobbyOwnerRef } from './auth/lobbyAuthz.js';
import { liveTestAdminAllowsLobby, TEST_ADMIN_IDENTITY } from './auth/identityProof.js';

export interface OrgInviteRecord {
  invite_id: string;
  lobby_id: string;
  role: OrgMemberRole;
  /** SHA-256 hex hash of the signed raw invite token (raw token is never stored). */
  token_hash: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  single_use: boolean;
  label?: string;
  used_by?: string;
  used_at?: string;
  revoked_at?: string;
  revoked_by?: string;
}

export interface IssuedOrgInvite {
  invite: OrgInviteRecord;
  /** Raw signed invite token — returned once to the creator for sharing. */
  invite_token: string;
}

export interface OrgFinOpsBudget {
  lobby_id: string;
  monthly_limit_usd: number;
  spent_usd: number;
  alert_threshold_pct: number;
  hard_stop: boolean;
  updated_by: string;
  updated_at: string;
}

export interface OrgMemberPresence {
  identity_ref: string;
  role: OrgMemberRole;
  signer_provider?: string;
  last_seen_at: string;
  online: boolean;
}

export interface OrgRbacOptions {
  /** Optional HMAC secret for invite token signing (falls back to env or ephemeral CSPRNG secret). */
  inviteSecret?: string;
  /** Optional initial quorum policy keyed by lobbyId. */
  initialQuorumPolicies?: Record<string, QuorumApprovalPolicy>;
  /** Optional initial org budgets keyed by lobbyId. */
  initialBudgets?: Record<string, OrgFinOpsBudget>;
}

const DEFAULT_INVITE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_PRESENCE_WINDOW_MS = 2 * 60 * 1000; // 2 minutes

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export class OrgRbacManager {
  private readonly inviteSecret: Buffer;
  private readonly invites = new Map<string, OrgInviteRecord>(); // invite_id -> record
  private readonly quorumPolicies = new Map<string, QuorumApprovalPolicy>(); // lobby_id -> policy
  private readonly orgBudgets = new Map<string, OrgFinOpsBudget>(); // lobby_id -> budget
  private readonly presence = new Map<string, Map<string, { role: OrgMemberRole; signer_provider?: string; last_seen_ms: number }>>();

  constructor(options: OrgRbacOptions = {}) {
    const rawSecret = options.inviteSecret?.trim() || process.env.AGENT_OS_INVITE_SECRET?.trim();
    this.inviteSecret = rawSecret ? Buffer.from(rawSecret, 'utf8') : randomBytes(32);

    if (options.initialQuorumPolicies) {
      for (const [lobbyId, policy] of Object.entries(options.initialQuorumPolicies)) {
        this.quorumPolicies.set(lobbyId, { ...policy });
      }
    }
    if (options.initialBudgets) {
      for (const [lobbyId, budget] of Object.entries(options.initialBudgets)) {
        this.orgBudgets.set(lobbyId, { ...budget });
      }
    }
  }

  private signInvitePayload(payloadB64: string): string {
    return createHmac('sha256', this.inviteSecret).update(payloadB64, 'utf8').digest('base64url');
  }

  /**
   * Create a time-bounded, HMAC-signed invite token scoped to one lobby and org role.
   */
  createInvite(params: {
    lobbyId: string;
    role: OrgMemberRole;
    createdBy: string;
    ttlMs?: number;
    singleUse?: boolean;
    label?: string;
    nowMs?: number;
  }): IssuedOrgInvite {
    if (!isValidOrgMemberRole(params.role)) {
      throw new Error(`Invalid org role: ${String(params.role)}`);
    }
    const nowMs = params.nowMs ?? Date.now();
    const ttlMs = Math.max(
      1_000,
      Math.min(MAX_INVITE_TTL_MS, Math.floor(params.ttlMs ?? DEFAULT_INVITE_TTL_MS)),
    );
    const inviteId = `inv_${randomUUID()}`;
    const expiresAtMs = nowMs + ttlMs;
    const nonce = randomBytes(12).toString('base64url');
    const payload = {
      v: 1,
      id: inviteId,
      lobby_id: params.lobbyId,
      role: params.role,
      exp: expiresAtMs,
      nonce,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = this.signInvitePayload(payloadB64);
    const inviteToken = `aosinv1.${payloadB64}.${sig}`;

    const record: OrgInviteRecord = {
      invite_id: inviteId,
      lobby_id: params.lobbyId,
      role: params.role,
      token_hash: sha256Hex(inviteToken),
      created_by: params.createdBy,
      created_at: new Date(nowMs).toISOString(),
      expires_at: new Date(expiresAtMs).toISOString(),
      single_use: params.singleUse !== false,
      ...(params.label?.trim() ? { label: params.label.trim() } : {}),
    };
    this.invites.set(inviteId, record);
    return { invite: { ...record }, invite_token: inviteToken };
  }

  listInvites(lobbyId: string): OrgInviteRecord[] {
    const out: OrgInviteRecord[] = [];
    for (const inv of this.invites.values()) {
      if (inv.lobby_id === lobbyId) out.push({ ...inv });
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  revokeInvite(lobbyId: string, inviteId: string, revokedBy: string, nowMs = Date.now()): OrgInviteRecord | null {
    const inv = this.invites.get(inviteId);
    if (!inv || inv.lobby_id !== lobbyId) return null;
    if (!inv.revoked_at) {
      inv.revoked_at = new Date(nowMs).toISOString();
      inv.revoked_by = revokedBy;
    }
    return { ...inv };
  }

  /**
   * Verify and consume a signed invite token, activating the member in `store` with the
   * invite's bound role and syncing the lobby allowlist. Fails closed on forged, expired,
   * revoked, cross-lobby, or already-used single-use tokens.
   */
  async redeemInvite(
    store: LobbyStore,
    params: {
      lobbyId: string;
      inviteToken: string;
      identityRef: string;
      nowMs?: number;
    },
  ): Promise<
    | { ok: true; role: OrgMemberRole; invite: OrgInviteRecord; memberId: string }
    | { ok: false; status: number; code: string; error: string }
  > {
    const token = typeof params.inviteToken === 'string' ? params.inviteToken.trim() : '';
    const identityRef = typeof params.identityRef === 'string' ? params.identityRef.trim() : '';
    if (!token || !identityRef) {
      return { ok: false, status: 400, code: 'INVALID_INVITE_INPUT', error: 'invite_token and identity_ref are required' };
    }

    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'aosinv1') {
      return { ok: false, status: 403, code: 'INVALID_INVITE_TOKEN', error: 'Malformed invite token' };
    }

    const [, payloadB64, providedSig] = parts;
    const expectedSig = this.signInvitePayload(payloadB64);
    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, status: 403, code: 'INVALID_INVITE_SIGNATURE', error: 'Invite token signature verification failed' };
    }

    let parsed: { id?: string; lobby_id?: string; role?: string; exp?: number };
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        id?: string;
        lobby_id?: string;
        role?: string;
        exp?: number;
      };
    } catch {
      return { ok: false, status: 403, code: 'INVALID_INVITE_TOKEN', error: 'Invite token payload is corrupted' };
    }

    if (!parsed.id || parsed.lobby_id !== params.lobbyId) {
      return { ok: false, status: 403, code: 'INVITE_LOBBY_MISMATCH', error: 'Invite token is not valid for this lobby' };
    }

    const record = this.invites.get(parsed.id);
    if (!record || record.lobby_id !== params.lobbyId) {
      return { ok: false, status: 404, code: 'INVITE_NOT_FOUND', error: 'Invite token not found' };
    }
    if (record.token_hash !== sha256Hex(token)) {
      return { ok: false, status: 403, code: 'INVALID_INVITE_TOKEN', error: 'Invite token digest mismatch' };
    }
    if (record.revoked_at) {
      return { ok: false, status: 403, code: 'INVITE_REVOKED', error: 'Invite token has been revoked' };
    }

    const nowMs = params.nowMs ?? Date.now();
    if (Date.parse(record.expires_at) <= nowMs || (typeof parsed.exp === 'number' && parsed.exp <= nowMs)) {
      return { ok: false, status: 410, code: 'INVITE_EXPIRED', error: 'Invite token has expired' };
    }
    if (record.single_use && record.used_at) {
      return { ok: false, status: 409, code: 'INVITE_ALREADY_USED', error: 'Single-use invite token has already been redeemed' };
    }

    const lobby = await store.getLobby(params.lobbyId);
    if (!lobby) {
      return { ok: false, status: 404, code: 'LOBBY_NOT_FOUND', error: 'Lobby not found' };
    }

    // Consume single-use invite atomically before mutating membership.
    if (record.single_use) {
      record.used_by = identityRef;
      record.used_at = new Date(nowMs).toISOString();
    }

    const existing = await store.getMember(params.lobbyId, identityRef);
    let memberId: string;
    if (existing) {
      await store.updateMember(params.lobbyId, existing.id, {
        role: record.role,
        status: 'active',
        invited_by_identity_ref: record.created_by,
      });
      memberId = existing.id;
    } else {
      const added = await store.addMember({
        id: `mem_${randomUUID()}`,
        lobby_id: params.lobbyId,
        identity_ref: identityRef,
        role: record.role,
        status: 'active',
        invited_by_identity_ref: record.created_by,
      });
      memberId = added.id;
    }

    // Keep lobby allowlist synchronized so private lobbies admit the verified member.
    const allowlist = new Set(lobby.allowlist ?? []);
    allowlist.add(identityRef);
    await store.updateLobby(params.lobbyId, { allowlist: [...allowlist] });

    this.touchPresence(params.lobbyId, identityRef, record.role, undefined, nowMs);
    return { ok: true, role: record.role, invite: { ...record }, memberId };
  }

  /**
   * Resolve the normalized Phase 14 RBAC role (`owner` | `approver` | `operator` | `viewer`)
   * for `identityRef` in `lobbyId`, or `null` if not an active member/owner.
   */
  async resolveMemberRole(
    store: LobbyStore,
    lobbyId: string,
    identityRef: string,
  ): Promise<OrgMemberRole | null> {
    if (!identityRef) return null;
    const lobby = await store.getLobby(lobbyId);
    if (!lobby) return null;

    const member = await store.getMember(lobbyId, identityRef);
    if (
      member &&
      (member.status === 'revoked' ||
        (member.expires_at && Date.parse(member.expires_at) <= Date.now()))
    ) {
      return null;
    }

    if (identityRef === TEST_ADMIN_IDENTITY && liveTestAdminAllowsLobby(lobbyId)) {
      return 'owner';
    }

    const owner = lobbyOwnerRef(lobby);
    if (owner && owner === identityRef) return 'owner';

    if (member && member.status === 'active') {
      return normalizeOrgMemberRole(member.role);
    }

    return null;
  }

  async assertPermission(
    store: LobbyStore,
    lobbyId: string,
    identityRef: string | null | undefined,
    permission: OrgPermission,
  ): Promise<
    | { ok: true; role: OrgMemberRole }
    | { ok: false; status: 401 | 403; error: string; role?: OrgMemberRole | null }
  > {
    if (!identityRef) {
      return { ok: false, status: 401, error: 'authentication required' };
    }
    const role = await this.resolveMemberRole(store, lobbyId, identityRef);
    if (!role) {
      return { ok: false, status: 403, error: 'active organization lobby membership required', role: null };
    }
    if (!canOrgRolePerform(role, permission)) {
      return {
        ok: false,
        status: 403,
        error: `role "${role}" is not authorized for "${permission}"`,
        role,
      };
    }
    return { ok: true, role };
  }

  // ── Quorum Policies ──

  setQuorumPolicy(lobbyId: string, policy: QuorumApprovalPolicy): QuorumApprovalPolicy {
    const normalized: QuorumApprovalPolicy = {
      enabled: Boolean(policy.enabled),
      requiredSignatures: Math.max(1, Math.floor(Number(policy.requiredSignatures) || 1)),
      allowedRoles:
        Array.isArray(policy.allowedRoles) && policy.allowedRoles.length > 0
          ? policy.allowedRoles.filter(isValidOrgMemberRole)
          : ['owner', 'approver'],
      ...(Array.isArray(policy.categories)
        ? { categories: policy.categories.map((c) => String(c).trim()).filter(Boolean) }
        : {}),
      ...(typeof policy.amountThresholdUsd === 'number' && Number.isFinite(policy.amountThresholdUsd)
        ? { amountThresholdUsd: Math.max(0, policy.amountThresholdUsd) }
        : {}),
      ...(policy.label?.trim() ? { label: policy.label.trim() } : {}),
    };
    this.quorumPolicies.set(lobbyId, normalized);
    return { ...normalized };
  }

  getQuorumPolicy(lobbyId: string): QuorumApprovalPolicy | undefined {
    const policy = this.quorumPolicies.get(lobbyId);
    return policy ? { ...policy } : undefined;
  }

  // ── Org FinOps Budgets ──

  setOrgBudget(
    lobbyId: string,
    input: {
      monthly_limit_usd: number;
      alert_threshold_pct?: number;
      hard_stop?: boolean;
      updated_by: string;
      reset_spent?: boolean;
    },
  ): OrgFinOpsBudget {
    const existing = this.orgBudgets.get(lobbyId);
    const budget: OrgFinOpsBudget = {
      lobby_id: lobbyId,
      monthly_limit_usd: Math.max(0, Number(input.monthly_limit_usd) || 0),
      spent_usd: input.reset_spent ? 0 : (existing?.spent_usd ?? 0),
      alert_threshold_pct: Math.min(100, Math.max(1, Number(input.alert_threshold_pct ?? 80))),
      hard_stop: input.hard_stop !== false,
      updated_by: input.updated_by,
      updated_at: new Date().toISOString(),
    };
    this.orgBudgets.set(lobbyId, budget);
    return { ...budget };
  }

  getOrgBudget(lobbyId: string): OrgFinOpsBudget | undefined {
    const b = this.orgBudgets.get(lobbyId);
    return b ? { ...b } : undefined;
  }

  checkAndRecordOrgSpend(
    lobbyId: string,
    estimatedUsd: number,
  ):
    | { allowed: true; budget: OrgFinOpsBudget | null; alertTriggered: boolean }
    | { allowed: false; status: 402; code: 'ORG_BUDGET_EXCEEDED'; error: string; budget: OrgFinOpsBudget } {
    const budget = this.orgBudgets.get(lobbyId);
    if (!budget) {
      return { allowed: true, budget: null, alertTriggered: false };
    }
    const delta = Math.max(0, Number(estimatedUsd) || 0);
    const projected = Number((budget.spent_usd + delta).toFixed(6));
    if (budget.hard_stop && projected > budget.monthly_limit_usd) {
      return {
        allowed: false,
        status: 402,
        code: 'ORG_BUDGET_EXCEEDED',
        error: `Org FinOps budget exceeded: projected $${projected.toFixed(2)} > limit $${budget.monthly_limit_usd.toFixed(2)}.`,
        budget: { ...budget },
      };
    }
    budget.spent_usd = projected;
    budget.updated_at = new Date().toISOString();
    const pct = budget.monthly_limit_usd > 0 ? (budget.spent_usd / budget.monthly_limit_usd) * 100 : 100;
    return {
      allowed: true,
      budget: { ...budget },
      alertTriggered: pct >= budget.alert_threshold_pct,
    };
  }

  // ── Live Member Presence ──

  touchPresence(
    lobbyId: string,
    identityRef: string,
    role: OrgMemberRole,
    signerProvider?: string,
    nowMs = Date.now(),
  ): void {
    let bucket = this.presence.get(lobbyId);
    if (!bucket) {
      bucket = new Map();
      this.presence.set(lobbyId, bucket);
    }
    bucket.set(identityRef, {
      role,
      ...(signerProvider ? { signer_provider: signerProvider } : {}),
      last_seen_ms: nowMs,
    });
  }

  listPresence(lobbyId: string, windowMs = DEFAULT_PRESENCE_WINDOW_MS, nowMs = Date.now()): OrgMemberPresence[] {
    const bucket = this.presence.get(lobbyId);
    if (!bucket) return [];
    const out: OrgMemberPresence[] = [];
    for (const [identityRef, entry] of bucket.entries()) {
      out.push({
        identity_ref: identityRef,
        role: entry.role,
        ...(entry.signer_provider ? { signer_provider: entry.signer_provider } : {}),
        last_seen_at: new Date(entry.last_seen_ms).toISOString(),
        online: nowMs - entry.last_seen_ms <= windowMs,
      });
    }
    return out.sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at));
  }
}
