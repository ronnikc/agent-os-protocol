// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Continuous Defensive Red/Blue Preset (`continuous-red-blue-defense`,
 * Phase 37 / Sprint 37.4.0 / AO-37D).
 *
 * Orchestrates authorized CBOM inventory checks, SOC policy checks, and isolated local
 * regression suites within an explicit `budgetCapUsd`. Every proposed fix ALWAYS requires human
 * review (`humanReviewRequired: true`), and captured examples follow identical data-eligibility
 * rules as standard Forge/distillation flows.
 */

import { randomUUID } from 'node:crypto';

export interface RedBlueTargetCheck {
  id: string;
  kind: 'cbom-inventory' | 'soc-policy' | 'regression-suite';
  target: string;
}

export interface RedBlueFinding {
  findingId: string;
  checkId: string;
  kind: RedBlueTargetCheck['kind'];
  severity: 'low' | 'medium' | 'high' | 'critical';
  summary: string;
  proposedPatch?: string;
  humanReviewRequired: true;
  autoApplied: false;
  eligibleForTrainingReuse: boolean;
}

export interface RedBlueSweepResult {
  sweepId: string;
  preset: 'continuous-red-blue-defense';
  workspaceDir: string;
  budgetCapUsd: number;
  estimatedSpendUsd: number;
  findings: RedBlueFinding[];
  humanReviewRequired: true;
  startedAt: string;
  finishedAt: string;
}

export interface RunRedBlueSweepInput {
  workspaceDir: string;
  targets: readonly RedBlueTargetCheck[];
  budgetCapUsd: number;
  workspacePermitsTrainingReuse?: boolean;
  executeCheck?: (target: RedBlueTargetCheck) => Promise<Array<Omit<RedBlueFinding, 'findingId' | 'checkId' | 'kind' | 'humanReviewRequired' | 'autoApplied' | 'eligibleForTrainingReuse'>>>;
}

export const CONTINUOUS_RED_BLUE_PRESET_ID = 'continuous-red-blue-defense' as const;

export async function runDefensiveRedBlueSweep(input: RunRedBlueSweepInput): Promise<RedBlueSweepResult> {
  if (!input.workspaceDir?.trim()) throw new Error('workspaceDir is required.');
  if (!Number.isFinite(input.budgetCapUsd) || input.budgetCapUsd <= 0) {
    throw new Error('budgetCapUsd must be a positive finite number.');
  }
  if (!Array.isArray(input.targets) || input.targets.length === 0) {
    throw new Error('At least one authorized target check is required.');
  }

  const startedAt = new Date().toISOString();
  const findings: RedBlueFinding[] = [];
  const perCheckCost = 0.01;
  let estimatedSpendUsd = 0;

  for (const target of input.targets) {
    if (estimatedSpendUsd + perCheckCost > input.budgetCapUsd) break;
    estimatedSpendUsd = Number((estimatedSpendUsd + perCheckCost).toFixed(4));
    const rawFindings = input.executeCheck ? await input.executeCheck(target) : [];
    for (const f of rawFindings) {
      findings.push({
        findingId: `rbf_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        checkId: target.id,
        kind: target.kind,
        severity: f.severity,
        summary: f.summary,
        ...(f.proposedPatch ? { proposedPatch: f.proposedPatch } : {}),
        humanReviewRequired: true,
        autoApplied: false,
        // Never allow captured findings into training unless explicitly permitted by workspace policy.
        eligibleForTrainingReuse: input.workspacePermitsTrainingReuse === true,
      });
    }
  }

  return {
    sweepId: `rbs_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    preset: CONTINUOUS_RED_BLUE_PRESET_ID,
    workspaceDir: input.workspaceDir,
    budgetCapUsd: input.budgetCapUsd,
    estimatedSpendUsd,
    findings,
    humanReviewRequired: true,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}
