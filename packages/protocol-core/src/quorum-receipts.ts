// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Multi-User Org RBAC & M-of-N Cryptographic DecisionReceipt Quorum Engine
 * (`@agent-os-protocol/protocol-core` — Phase 14 / AO-14A).
 *
 * Enables teams and organizations to enforce role-based access control
 * (`owner` | `approver` | `operator` | `viewer`) and require M distinct,
 * cryptographically verified human `DecisionReceipt`s over the exact same
 * canonical `terms_digest` before committing high-risk approvals.
 */

import {
  validateDecisionReceiptBinding,
  verifyDecisionReceipt,
  type DecisionOutcome,
  type DecisionReceipt,
  type DecisionReceiptSignerScheme,
} from './decision-receipts.js';

export type OrgMemberRole = 'owner' | 'approver' | 'operator' | 'viewer';

export type OrgPermission =
  | 'view_lobby'
  | 'dispatch_task'
  | 'sign_standard'
  | 'cosign_quorum'
  | 'manage_org';

export const ORG_MEMBER_ROLES: readonly OrgMemberRole[] = [
  'owner',
  'approver',
  'operator',
  'viewer',
] as const;

const ROLE_PERMISSIONS: Record<OrgMemberRole, ReadonlySet<OrgPermission>> = {
  viewer: new Set<OrgPermission>(['view_lobby']),
  operator: new Set<OrgPermission>(['view_lobby', 'dispatch_task']),
  approver: new Set<OrgPermission>([
    'view_lobby',
    'dispatch_task',
    'sign_standard',
    'cosign_quorum',
  ]),
  owner: new Set<OrgPermission>([
    'view_lobby',
    'dispatch_task',
    'sign_standard',
    'cosign_quorum',
    'manage_org',
  ]),
};

/**
 * Map both canonical Phase 14 org roles and legacy lobby member roles into the
 * 4-tier RBAC hierarchy (`owner` | `approver` | `operator` | `viewer`).
 */
export function normalizeOrgMemberRole(raw?: string | null): OrgMemberRole {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  switch (value) {
    case 'owner':
    case 'admin':
      return 'owner';
    case 'approver':
      return 'approver';
    case 'operator':
    case 'boss':
    case 'contributor':
      return 'operator';
    case 'viewer':
    case 'observer':
    case 'agent':
    default:
      return 'viewer';
  }
}

export function isValidOrgMemberRole(raw: unknown): raw is OrgMemberRole {
  return typeof raw === 'string' && (ORG_MEMBER_ROLES as readonly string[]).includes(raw);
}

export function canOrgRolePerform(role: OrgMemberRole, permission: OrgPermission): boolean {
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}

export interface QuorumApprovalPolicy {
  enabled: boolean;
  /** Minimum distinct human signers required (`M >= 1`; multi-human quorum uses `M >= 2`). */
  requiredSignatures: number;
  /** Roles eligible to co-sign. Defaults to `['owner', 'approver']`. */
  allowedRoles?: OrgMemberRole[];
  /** Optional list of request categories that require quorum. When empty/omitted, applies to all requests (unless amountThresholdUsd is set). */
  categories?: string[];
  /** Optional monetary threshold (USD) above which quorum applies even outside `categories`. */
  amountThresholdUsd?: number;
  /** Human-readable policy label for audit logs. */
  label?: string;
}

export interface QuorumCoSignatureRecord {
  signer_id: string;
  signer_role: OrgMemberRole;
  signer_scheme: DecisionReceiptSignerScheme;
  signed_at: string;
  terms_digest: string;
  receipt: DecisionReceipt;
}

export type QuorumStatus = 'quorum_pending' | 'quorum_met' | 'rejected' | 'deferred';

export interface QuorumState {
  required_signatures: number;
  collected_signatures: number;
  status: QuorumStatus;
  terms_digest: string;
  signatures: QuorumCoSignatureRecord[];
}

export interface QuorumRequirementEvaluation {
  required: boolean;
  requiredSignatures: number;
  reason?: string;
}

function extractRequestAmountUsd(request: {
  context?: Record<string, unknown>;
  terms?: Record<string, unknown>;
}): number | undefined {
  const candidates = [
    request.terms?.amount_usd,
    request.terms?.amountUsd,
    request.context?.amount_usd,
    request.context?.amountUsd,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  return undefined;
}

/**
 * Determine whether a `LobbyRequest` requires M-of-N quorum co-signing under `policy`.
 */
export function evaluateQuorumRequirement(
  policy: QuorumApprovalPolicy | undefined | null,
  request: {
    category?: string;
    context?: Record<string, unknown>;
    terms?: Record<string, unknown>;
  },
): QuorumRequirementEvaluation {
  if (!policy || !policy.enabled) {
    return { required: false, requiredSignatures: 1 };
  }
  const requiredSignatures = Math.max(1, Math.floor(Number(policy.requiredSignatures) || 1));
  if (requiredSignatures < 2) {
    return { required: false, requiredSignatures: 1 };
  }

  const categories = Array.isArray(policy.categories)
    ? policy.categories.map((c) => String(c).trim().toLowerCase()).filter(Boolean)
    : [];
  const hasThreshold = typeof policy.amountThresholdUsd === 'number' && Number.isFinite(policy.amountThresholdUsd);

  if (categories.length === 0 && !hasThreshold) {
    return { required: true, requiredSignatures, reason: 'policy_applies_to_all_requests' };
  }

  const reqCategory = String(request.category ?? 'general').trim().toLowerCase();
  if (categories.length > 0 && categories.includes(reqCategory)) {
    return { required: true, requiredSignatures, reason: `category:${reqCategory}` };
  }

  if (hasThreshold) {
    const amountUsd = extractRequestAmountUsd(request);
    if (amountUsd !== undefined && amountUsd >= (policy.amountThresholdUsd as number)) {
      return { required: true, requiredSignatures, reason: `amount_usd:${amountUsd}` };
    }
  }

  return { required: false, requiredSignatures: 1 };
}

export interface EvaluateQuorumCoSignatureInput {
  policy: QuorumApprovalPolicy;
  existingSignatures: QuorumCoSignatureRecord[];
  incomingReceipt: DecisionReceipt;
  signerRole: OrgMemberRole;
  expectedRequestId: string;
  expectedLobbyId: string;
  expectedAgentId: string;
  expectedTermsDigest: string;
  expectedMandateRef?: string;
  expectedDecision: DecisionOutcome;
  /** Verify Ed25519 / ES256 cryptographic signature. Default: true. */
  verifyCrypto?: boolean;
  /** Max allowed clock skew between receipt `decided_at` and `nowIso`. Default: 5 minutes. */
  maxClockSkewMs?: number;
  nowIso?: string;
}

export type EvaluateQuorumCoSignatureResult =
  | {
      ok: true;
      committed: boolean;
      quorumState: QuorumState;
      addedSignature: QuorumCoSignatureRecord;
    }
  | {
      ok: false;
      status: number;
      code:
        | 'ROLE_CANNOT_SIGN'
        | 'TERMS_DIGEST_MISMATCH'
        | 'DUPLICATE_QUORUM_SIGNER'
        | 'INVALID_RECEIPT_BINDING'
        | 'INVALID_RECEIPT_SIGNATURE';
      error: string;
    };

/**
 * Validate and append a single human co-signature to an M-of-N approval quorum.
 *
 * Fail-closed invariants:
 * - Only `owner` / `approver` (and roles allowed by `policy.allowedRoles`) may co-sign (`403`).
 * - Receipt must bind exact `request_id`, `lobby_id`, `agent_id`, `mandate_ref`, `decision`,
 *   and `terms_digest` (`409` on digest mismatch, `400` on other binding mismatch).
 * - Built-in `ed25519` and `es256` signatures are cryptographically verified (`403` on failure).
 * - Duplicate `signer.id` co-signatures are rejected (`409 DUPLICATE_QUORUM_SIGNER`).
 * - Transitions to `quorum_met` only once `M` distinct valid receipts are collected.
 */
export function evaluateQuorumCoSignature(
  input: EvaluateQuorumCoSignatureInput,
): EvaluateQuorumCoSignatureResult {
  const allowedRoles = new Set<OrgMemberRole>(
    input.policy.allowedRoles && input.policy.allowedRoles.length > 0
      ? input.policy.allowedRoles
      : ['owner', 'approver'],
  );

  if (!canOrgRolePerform(input.signerRole, 'cosign_quorum') || !allowedRoles.has(input.signerRole)) {
    return {
      ok: false,
      status: 403,
      code: 'ROLE_CANNOT_SIGN',
      error: `Role "${input.signerRole}" is not authorized to co-sign M-of-N approvals.`,
    };
  }

  const normalizedTermsDigest = input.expectedTermsDigest.toLowerCase();
  const receiptDigest = input.incomingReceipt?.payload?.terms_digest?.toLowerCase();
  if (!receiptDigest || receiptDigest !== normalizedTermsDigest) {
    return {
      ok: false,
      status: 409,
      code: 'TERMS_DIGEST_MISMATCH',
      error: 'Co-signature terms_digest does not match the authoritative request terms_digest.',
    };
  }

  // Ensure every previously collected co-signature also matches the exact same terms_digest.
  for (const prev of input.existingSignatures) {
    if (prev.terms_digest.toLowerCase() !== normalizedTermsDigest) {
      return {
        ok: false,
        status: 409,
        code: 'TERMS_DIGEST_MISMATCH',
        error: 'Existing quorum co-signatures are bound to a stale terms_digest.',
      };
    }
  }

  const nowIso = input.nowIso ?? new Date().toISOString();
  const binding = validateDecisionReceiptBinding(
    input.incomingReceipt,
    {
      version: 1,
      request_id: input.expectedRequestId,
      lobby_id: input.expectedLobbyId,
      decision: input.expectedDecision,
      agent_id: input.expectedAgentId,
      ...(input.expectedMandateRef ? { mandate_ref: input.expectedMandateRef } : {}),
      terms_digest: normalizedTermsDigest,
      decided_by: input.incomingReceipt.payload.decided_by || input.incomingReceipt.signer?.id || '',
      decided_at: nowIso,
    },
    {
      requireExactDecidedBy: false,
      maxClockSkewMs: input.maxClockSkewMs ?? 5 * 60_000,
    },
  );

  if (!binding.valid) {
    const isDigest = binding.reason === 'TERMS_DIGEST_MISMATCH' || binding.reason === 'INVALID_TERMS_DIGEST';
    return {
      ok: false,
      status: isDigest ? 409 : 400,
      code: isDigest ? 'TERMS_DIGEST_MISMATCH' : 'INVALID_RECEIPT_BINDING',
      error: `Quorum receipt binding failed: ${binding.reason ?? 'unknown'}`,
    };
  }

  const scheme = input.incomingReceipt.signer.scheme;
  if (input.verifyCrypto !== false && (scheme === 'ed25519' || scheme === 'es256')) {
    const cryptoResult = verifyDecisionReceipt(input.incomingReceipt, {
      expectedTermsDigest: normalizedTermsDigest,
    });
    if (!cryptoResult.valid) {
      return {
        ok: false,
        status: 403,
        code: 'INVALID_RECEIPT_SIGNATURE',
        error: `Quorum receipt cryptographic verification failed: ${cryptoResult.reason ?? 'invalid'}`,
      };
    }
  }

  const signerId = input.incomingReceipt.signer.id.trim();
  const duplicate = input.existingSignatures.some(
    (entry) => entry.signer_id.trim().toLowerCase() === signerId.toLowerCase(),
  );
  if (duplicate) {
    return {
      ok: false,
      status: 409,
      code: 'DUPLICATE_QUORUM_SIGNER',
      error: `Signer "${signerId}" has already co-signed this request; M-of-N quorum requires distinct human signers.`,
    };
  }

  const addedSignature: QuorumCoSignatureRecord = {
    signer_id: signerId,
    signer_role: input.signerRole,
    signer_scheme: scheme,
    signed_at: input.incomingReceipt.payload.decided_at || nowIso,
    terms_digest: normalizedTermsDigest,
    receipt: input.incomingReceipt,
  };

  const nextSignatures = [...input.existingSignatures, addedSignature];
  const required = Math.max(1, Math.floor(Number(input.policy.requiredSignatures) || 1));
  const committed = nextSignatures.length >= required;

  return {
    ok: true,
    committed,
    addedSignature,
    quorumState: {
      required_signatures: required,
      collected_signatures: nextSignatures.length,
      status: committed ? 'quorum_met' : 'quorum_pending',
      terms_digest: normalizedTermsDigest,
      signatures: nextSignatures,
    },
  };
}
