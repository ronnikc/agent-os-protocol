// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Teacher-Student Distillation Capture (`@agent-os/forge`, Phase 37 / Sprint 37.4.0 / AO-37D).
 *
 * Strictly separates:
 *  - operational use of a frontier review (allowed independently),
 *  - training reuse (requires ALL 4 permissions + verified source lineage), and
 *  - dataset export (requires independent export permission).
 *
 * Re-checks live permissions on capture, training, AND export. Unknown or revoked permissions
 * immediately throw `DISTILLATION_PERMISSION_DENIED`.
 */

import { randomUUID } from 'node:crypto';
import { ForgeError } from './forge-errors.js';
import { forgeRedactText } from './forge-redaction.js';

export const DISTILLATION_PERMISSION_DENIED_CODE = 'DISTILLATION_PERMISSION_DENIED' as const;

export interface DistillationEligibilityContext {
  workspaceId: string;
  captureEnabled: boolean;
  workspacePermitsTrainingReuse: boolean;
  workspacePermitsExport: boolean;
  providerId: string;
  modelId: string;
  providerTermsPermitTraining: boolean | 'unknown';
  providerTermsPermitExport: boolean | 'unknown';
  sourceLineageId?: string;
}

export interface DistillationPairInput {
  context: DistillationEligibilityContext;
  prompt: string;
  localAttempt: string;
  frontierRescue: string;
  format: 'dpo' | 'sft';
  verifiedOutcome: boolean;
}

export interface StoredDistillationPair {
  pairId: string;
  workspaceId: string;
  providerId: string;
  modelId: string;
  sourceLineageId: string;
  format: 'dpo' | 'sft';
  prompt: string;
  chosen: string;
  rejected?: string;
  createdAt: string;
}

export class TeacherStudentDistiller {
  private readonly pairs = new Map<string, StoredDistillationPair>();
  private readonly revokedWorkspaces = new Set<string>();
  private readonly revokedProviders = new Set<string>();

  revokeWorkspaceTraining(workspaceId: string): void {
    this.revokedWorkspaces.add(workspaceId);
  }

  revokeProviderTerms(providerId: string): void {
    this.revokedProviders.add(providerId.toLowerCase());
  }

  private assertCommonEligibility(ctx: DistillationEligibilityContext, intent: 'training' | 'export'): void {
    if (!ctx.captureEnabled) {
      throw new ForgeError(DISTILLATION_PERMISSION_DENIED_CODE, 'Background capture is disabled for this workspace.', 403);
    }
    if (!ctx.sourceLineageId?.trim()) {
      throw new ForgeError(DISTILLATION_PERMISSION_DENIED_CODE, 'Verified sourceLineageId is required for distillation.', 403);
    }
    if (this.revokedWorkspaces.has(ctx.workspaceId)) {
      throw new ForgeError(DISTILLATION_PERMISSION_DENIED_CODE, `Training reuse permission revoked for workspace '${ctx.workspaceId}'.`, 403);
    }
    if (this.revokedProviders.has(ctx.providerId.toLowerCase())) {
      throw new ForgeError(DISTILLATION_PERMISSION_DENIED_CODE, `Provider terms revoked for '${ctx.providerId}'.`, 403);
    }
    if (!ctx.workspacePermitsTrainingReuse) {
      throw new ForgeError(DISTILLATION_PERMISSION_DENIED_CODE, 'Workspace does not expressly permit training reuse.', 403);
    }
    if (ctx.providerTermsPermitTraining !== true) {
      throw new ForgeError(
        DISTILLATION_PERMISSION_DENIED_CODE,
        `Provider '${ctx.providerId}' terms do not expressly permit training reuse (status: ${String(ctx.providerTermsPermitTraining)}).`,
        403,
      );
    }
    if (intent === 'export') {
      if (!ctx.workspacePermitsExport) {
        throw new ForgeError(DISTILLATION_PERMISSION_DENIED_CODE, 'Workspace does not expressly permit dataset export.', 403);
      }
      if (ctx.providerTermsPermitExport !== true) {
        throw new ForgeError(
          DISTILLATION_PERMISSION_DENIED_CODE,
          `Provider '${ctx.providerId}' terms do not expressly permit dataset export (status: ${String(ctx.providerTermsPermitExport)}).`,
          403,
        );
      }
    }
  }

  /**
   * Captures a redacted DPO/SFT pair ONLY when all 4 eligibility checks pass.
   * Returns `{ captured: false, code }` without storing any row when ineligible.
   */
  captureDistillationPair(input: DistillationPairInput): {
    captured: boolean;
    pair?: StoredDistillationPair;
    code?: typeof DISTILLATION_PERMISSION_DENIED_CODE;
    reason?: string;
  } {
    if (!input.verifiedOutcome) {
      return { captured: false, code: DISTILLATION_PERMISSION_DENIED_CODE, reason: 'Unverified frontier outcome cannot enter distillation vault.' };
    }
    try {
      this.assertCommonEligibility(input.context, 'training');
    } catch (err) {
      return {
        captured: false,
        code: DISTILLATION_PERMISSION_DENIED_CODE,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    const pair: StoredDistillationPair = {
      pairId: `dp_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      workspaceId: input.context.workspaceId,
      providerId: input.context.providerId,
      modelId: input.context.modelId,
      sourceLineageId: input.context.sourceLineageId!.trim(),
      format: input.format,
      prompt: forgeRedactText(input.prompt).text,
      chosen: forgeRedactText(input.frontierRescue).text,
      ...(input.format === 'dpo' ? { rejected: forgeRedactText(input.localAttempt).text } : {}),
      createdAt: new Date().toISOString(),
    };
    this.pairs.set(pair.pairId, pair);
    return { captured: true, pair };
  }

  /** Re-checks eligibility at training time. Throws `DISTILLATION_PERMISSION_DENIED` if revoked or unknown. */
  assertEligibleForTraining(pairId: string, liveContext: DistillationEligibilityContext): StoredDistillationPair {
    const pair = this.pairs.get(pairId);
    if (!pair) {
      throw new ForgeError(DISTILLATION_PERMISSION_DENIED_CODE, `Distillation pair '${pairId}' not found.`, 404);
    }
    this.assertCommonEligibility(liveContext, 'training');
    return pair;
  }

  /** Re-checks eligibility at export time. Throws `DISTILLATION_PERMISSION_DENIED` if revoked or unknown. */
  assertEligibleForExport(pairId: string, liveContext: DistillationEligibilityContext): StoredDistillationPair {
    const pair = this.pairs.get(pairId);
    if (!pair) {
      throw new ForgeError(DISTILLATION_PERMISSION_DENIED_CODE, `Distillation pair '${pairId}' not found.`, 404);
    }
    this.assertCommonEligibility(liveContext, 'export');
    return pair;
  }

  listPairs(workspaceId?: string): StoredDistillationPair[] {
    const all = [...this.pairs.values()];
    return workspaceId ? all.filter((p) => p.workspaceId === workspaceId) : all;
  }
}
