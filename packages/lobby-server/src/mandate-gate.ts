// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Mandate-Aware Policy Gate & Unified Approval Receipt Store (`@agent-os/lobby-server`).
 *
 * Bridges `mandate_ref` on approval requests to live `@agent-os/identity-derived`
 * `AgentDelegationManager` grants (expiry, revocation, authority-fingerprint rotation,
 * allowed actions, and spending caps) and persists verified `DecisionReceipt` records
 * across all 6 Unified Approvals Inbox gates.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AgentDelegationManager, DelegationAction } from '@agent-os/identity-derived';
import type { DecisionReceipt, UnifiedApprovalSource } from '@agent-os-protocol/protocol-core';
import type { RequestDecisionHook, RequestDecisionHookContext, RequestDecisionHookResult } from './decision-hooks.js';

export interface MandatePolicyHookOptions {
  delegationManager: AgentDelegationManager;
  /** Optional tenant boundary enforced when resolving delegation grants. */
  tenant?: string;
  /** Categories that MUST carry a valid `mandate_ref` before approval can be recorded. */
  requireMandateForCategories?: string[];
  /** Action checked against `grant.allowedActions` (default: `'request-human-approval'`). */
  requiredAction?: DelegationAction;
  /** Only enforce mandate checks on `approved` decisions (default: `true`; rejections remain allowed). */
  enforceOnlyOnApprove?: boolean;
  /** Optional inner hook (e.g. loopback operator signer) invoked once mandate policy passes. */
  innerHook?: RequestDecisionHook;
}

function extractGrantId(mandateRef: string | undefined): string | undefined {
  const trimmed = mandateRef?.trim() ?? '';
  if (!trimmed) return undefined;
  if (trimmed.startsWith('grant:')) return trimmed.slice('grant:'.length).trim() || undefined;
  return trimmed;
}

function extractTermsAmountAndAsset(terms: Record<string, unknown> | undefined): {
  amount?: string | number;
  asset?: string;
} {
  if (!terms) return {};
  const rawAmount = terms.amount ?? terms.price ?? terms.total ?? terms.maxAmount;
  const amount =
    typeof rawAmount === 'number' || typeof rawAmount === 'string' ? rawAmount : undefined;
  const rawAsset = terms.asset ?? terms.currency;
  const asset = typeof rawAsset === 'string' && rawAsset.trim() ? rawAsset.trim() : undefined;
  return { amount, asset };
}

/**
 * Compose a fail-closed Mandate Policy Gate as a `RequestDecisionHook`.
 *
 * When a request cites a delegation grant via `mandate_ref` (or belongs to a category
 * listed in `requireMandateForCategories`), the gate verifies active status, expiry,
 * live `accountAuthorityFingerprint`, allowed action, and `spendingCap` BEFORE commit.
 */
export function createMandatePolicyHook(options: MandatePolicyHookOptions): RequestDecisionHook {
  const requiredCategories = new Set((options.requireMandateForCategories ?? []).map((c) => c.trim()));
  const enforceOnlyOnApprove = options.enforceOnlyOnApprove !== false;
  const requiredAction: DelegationAction = options.requiredAction ?? 'request-human-approval';

  return async (ctx: RequestDecisionHookContext): Promise<RequestDecisionHookResult | void> => {
    const shouldCheck = !enforceOnlyOnApprove || ctx.decision === 'approved';
    if (shouldCheck) {
      const grantId = extractGrantId(ctx.mandate_ref);
      const categoryRequiresMandate = requiredCategories.has(ctx.request.category);

      if (categoryRequiresMandate && !grantId) {
        return {
          allow: false,
          status: 403,
          reason: `Mandate policy requires a valid mandate_ref for category "${ctx.request.category}".`,
        };
      }

      if (grantId) {
        const isExplicitGrantRef = Boolean(ctx.mandate_ref?.trim().startsWith('grant:'));
        const knownGrant = options.delegationManager.getGrant(grantId);
        if (knownGrant || isExplicitGrantRef || categoryRequiresMandate) {
          const { amount, asset } = extractTermsAmountAndAsset(ctx.terms);
          const check = await options.delegationManager.checkMandateGrant({
            grantId,
            tenant: options.tenant,
            action: requiredAction,
            amount,
            asset,
          });
          if (!check.valid) {
            return {
              allow: false,
              status: 403,
              reason: `Mandate policy rejected (${grantId}): ${check.reason}`,
            };
          }
        }
      }
    }

    if (options.innerHook) {
      return options.innerHook(ctx);
    }
    return { allow: true };
  };
}

export interface UnifiedDecisionReceiptRecord {
  id: string;
  source: UnifiedApprovalSource;
  sourceId: string;
  decision: 'approved' | 'rejected' | 'deferred';
  decided_by: string;
  decided_at: string;
  terms_digest: string;
  mandate_ref?: string;
  decision_receipt?: DecisionReceipt;
}

/**
 * Durable JSON-backed ledger of verified decision receipts across all 6 Unified Approvals
 * Inbox gates (`lobby`, `loop`, `skill`, `handoff`, `sandbox`, `finops`).
 */
export class UnifiedDecisionReceiptStore {
  private readonly records = new Map<string, UnifiedDecisionReceiptRecord>();
  private readonly filePath?: string;

  constructor(filePath?: string) {
    this.filePath = filePath;
    if (filePath && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as UnifiedDecisionReceiptRecord[];
        if (Array.isArray(parsed)) {
          for (const rec of parsed) {
            if (rec?.id) this.records.set(rec.id, rec);
          }
        }
      } catch { /* ignore corrupt/empty seed */ }
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.records.values()], null, 2) + '\n', 'utf8');
      renameSync(tmp, this.filePath);
    } catch { /* non-fatal persistence failure */ }
  }

  record(entry: UnifiedDecisionReceiptRecord): UnifiedDecisionReceiptRecord {
    this.records.set(entry.id, entry);
    this.persist();
    return entry;
  }

  get(id: string): UnifiedDecisionReceiptRecord | undefined {
    return this.records.get(id);
  }

  list(source?: UnifiedApprovalSource): UnifiedDecisionReceiptRecord[] {
    const all = [...this.records.values()];
    const filtered = source ? all.filter((r) => r.source === source) : all;
    return filtered.sort((a, b) => b.decided_at.localeCompare(a.decided_at));
  }
}
