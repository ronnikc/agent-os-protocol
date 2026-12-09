// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Fail-Closed Signed Execution Gate for Durable Loops & Local Sandbox (`@agent-os/lobby-server`).
 *
 * When `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1` (or `requireSigned: true`), high-impact
 * local execution gates (Durable Loop checkpoint resumptions and Local Sandbox diff
 * applies) MUST present a cryptographically valid, approved `DecisionReceipt` (Ed25519
 * or ES256/WebAuthn) whose `terms_digest` matches the exact live checkpoint or file diff.
 */

import {
  computeUnifiedApprovalTermsDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';

export type SignedExecutionActionKind = 'loop_checkpoint' | 'sandbox_apply';

export interface SignedExecutionGateInput {
  actionKind: SignedExecutionActionKind;
  sourceId: string;
  expectedTermsDigest: string;
  receipt?: DecisionReceipt | null;
  requireSigned?: boolean;
  env?: Record<string, string | undefined>;
}

export type SignedExecutionGateResult =
  | {
      ok: true;
      enforced: boolean;
      terms_digest: string;
      receipt?: DecisionReceipt;
    }
  | {
      ok: false;
      status: 400 | 403 | 409;
      error: string;
      expected_terms_digest: string;
    };

/**
 * Returns true when `AGENT_OS_REQUIRE_SIGNED_APPROVALS` is enabled (`1` or `true`).
 */
export function isSignedExecutionRequired(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.AGENT_OS_REQUIRE_SIGNED_APPROVALS?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * Computes the canonical `terms_digest` for a Durable Loop checkpoint approval so
 * `/api/approvals/unified/decide` and `/api/loop/v2/runs/:id/approve` verify against
 * the exact same digest.
 */
export function computeLoopCheckpointTermsDigest(input: {
  runId: string;
  action: string;
  goal?: string;
  mandateRef?: string;
}): string {
  return computeUnifiedApprovalTermsDigest({
    source: 'loop',
    sourceId: input.runId,
    title: `Loop Checkpoint: ${input.action}`,
    summary: input.goal || `Durable loop ${input.runId} awaiting ${input.action} approval.`,
    agent: 'loop-driver',
    actionLabel: input.action,
    ...(input.mandateRef ? { mandate_ref: input.mandateRef } : {}),
    metadata: { pendingAction: input.action },
  });
}

/**
 * Computes the canonical `terms_digest` for a Local Sandbox diff apply action, sorting
 * changed file paths so the digest is deterministic regardless of filesystem traversal order.
 */
export function computeSandboxApplyTermsDigest(input: {
  taskId: string;
  changedFiles: readonly string[];
  summary?: string;
  mandateRef?: string;
}): string {
  const sortedFiles = [...new Set(input.changedFiles)].sort();
  return computeUnifiedApprovalTermsDigest({
    source: 'sandbox',
    sourceId: input.taskId,
    title: `Sandbox Diff: ${input.taskId}`,
    summary:
      input.summary ||
      `${sortedFiles.length} file(s) staged for workspace apply: ${sortedFiles.slice(0, 5).join(', ')}`,
    agent: 'sandbox',
    actionLabel: 'apply',
    ...(input.mandateRef ? { mandate_ref: input.mandateRef } : {}),
    metadata: {
      changedFiles: sortedFiles,
      fileCount: sortedFiles.length,
    },
  });
}

/**
 * Evaluates a signed execution gate for Loop checkpoint approval or Sandbox diff apply.
 *
 * - Default mode (`requireSigned: false` and no receipt provided): allows execution seamlessly.
 * - Strict mode (`requireSigned: true`): rejects missing receipts with HTTP 403 fail-closed.
 * - Whenever a `DecisionReceipt` is supplied (in either mode), it MUST be `'approved'`,
 *   cryptographically valid, and bound to `expectedTermsDigest`.
 */
export function verifySignedExecutionGate(
  input: SignedExecutionGateInput,
): SignedExecutionGateResult {
  const enforced = input.requireSigned ?? isSignedExecutionRequired(input.env);
  const receipt = input.receipt ?? undefined;

  if (!receipt) {
    if (!enforced) {
      return { ok: true, enforced: false, terms_digest: input.expectedTermsDigest };
    }
    return {
      ok: false,
      status: 403,
      error: `SIGNED_DECISION_RECEIPT_REQUIRED: ${input.actionKind} (${input.sourceId}) requires a signed operator DecisionReceipt when AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`,
      expected_terms_digest: input.expectedTermsDigest,
    };
  }

  if (receipt.payload?.decision !== 'approved') {
    return {
      ok: false,
      status: 403,
      error: `SIGNED_RECEIPT_NOT_APPROVED: receipt decision is '${String(receipt.payload?.decision ?? 'unknown')}'`,
      expected_terms_digest: input.expectedTermsDigest,
    };
  }

  if (receipt.payload.terms_digest !== input.expectedTermsDigest.toLowerCase()) {
    return {
      ok: false,
      status: 409,
      error: `SIGNED_RECEIPT_TERMS_MISMATCH: receipt terms_digest does not match current ${input.actionKind} state`,
      expected_terms_digest: input.expectedTermsDigest,
    };
  }

  const check = verifyDecisionReceipt(receipt, {
    expectedTermsDigest: input.expectedTermsDigest,
  });
  if (!check.valid) {
    return {
      ok: false,
      status: 400,
      error: `SIGNED_RECEIPT_INVALID: ${check.reason ?? 'signature_verification_failed'}`,
      expected_terms_digest: input.expectedTermsDigest,
    };
  }

  return {
    ok: true,
    enforced,
    terms_digest: input.expectedTermsDigest,
    receipt,
  };
}
