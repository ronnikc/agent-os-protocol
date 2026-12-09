// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Per-Workspace FinOps Spend Cap & Tool Policy Guard (`@agent-os-protocol/protocol-core`).
 *
 * Enforces hard daily/monthly USD caps, single-call anomaly ceilings, privacy-local rules,
 * and tool allow/deny lists with deterministic actions (`allow`, `downgrade_to_local`,
 * `pause_for_approval`, `deny`).
 */

export interface WorkspaceFinOpsPolicy {
  workspaceId: string;
  dailyBudgetUsd: number;
  monthlyBudgetUsd: number;
  maxSingleCallUsd: number;
  requireLocalForSensitive?: boolean;
  allowedTools?: string[];
  deniedTools?: string[];
}

export interface FinOpsCallContext {
  estimatedCostUsd: number;
  toolName?: string;
  privacySensitive?: boolean;
  isLocal?: boolean;
  localAvailable?: boolean;
}

export type FinOpsAction = 'allow' | 'downgrade_to_local' | 'pause_for_approval' | 'deny';

export interface FinOpsDecision {
  allowed: boolean;
  action: FinOpsAction;
  reason?: string;
  remainingDailyUsd: number;
  remainingMonthlyUsd: number;
}

export interface FinOpsSummary {
  policy: WorkspaceFinOpsPolicy;
  dailySpentUsd: number;
  monthlySpentUsd: number;
  remainingDailyUsd: number;
  remainingMonthlyUsd: number;
  localSavingsUsd: number;
  callCount: number;
}

function roundUsd(n: number): number {
  return Math.round(n * 100000) / 100000;
}

export class WorkspaceFinOpsGuard {
  private policy: WorkspaceFinOpsPolicy;
  private dailySpentUsd = 0;
  private monthlySpentUsd = 0;
  private localSavingsUsd = 0;
  private callCount = 0;
  private currentDayKey: string;
  private currentMonthKey: string;

  constructor(policy: WorkspaceFinOpsPolicy, now = new Date()) {
    this.policy = { ...policy };
    this.currentDayKey = now.toISOString().slice(0, 10);
    this.currentMonthKey = now.toISOString().slice(0, 7);
  }

  private rolloverIfNeeded(now = new Date()): void {
    const dayKey = now.toISOString().slice(0, 10);
    const monthKey = now.toISOString().slice(0, 7);
    if (dayKey !== this.currentDayKey) {
      this.dailySpentUsd = 0;
      this.currentDayKey = dayKey;
    }
    if (monthKey !== this.currentMonthKey) {
      this.monthlySpentUsd = 0;
      this.currentMonthKey = monthKey;
    }
  }

  public updatePolicy(patch: Partial<WorkspaceFinOpsPolicy>): WorkspaceFinOpsPolicy {
    this.policy = { ...this.policy, ...patch };
    return { ...this.policy };
  }

  public evaluateCall(ctx: FinOpsCallContext, now = new Date()): FinOpsDecision {
    this.rolloverIfNeeded(now);
    const remainingDailyUsd = roundUsd(Math.max(0, this.policy.dailyBudgetUsd - this.dailySpentUsd));
    const remainingMonthlyUsd = roundUsd(Math.max(0, this.policy.monthlyBudgetUsd - this.monthlySpentUsd));

    // 1. Tool policy check
    if (ctx.toolName) {
      const tool = ctx.toolName.trim();
      if (this.policy.deniedTools?.includes(tool)) {
        return {
          allowed: false,
          action: 'deny',
          reason: `Tool "${tool}" is blocked by workspace policy.`,
          remainingDailyUsd,
          remainingMonthlyUsd,
        };
      }
      if (this.policy.allowedTools && this.policy.allowedTools.length > 0 && !this.policy.allowedTools.includes(tool)) {
        return {
          allowed: false,
          action: 'deny',
          reason: `Tool "${tool}" is not on workspace allowedTools list.`,
          remainingDailyUsd,
          remainingMonthlyUsd,
        };
      }
    }

    // 2. Privacy-sensitive local-only rule
    if (ctx.privacySensitive && this.policy.requireLocalForSensitive && !ctx.isLocal) {
      return {
        allowed: false,
        action: ctx.localAvailable ? 'downgrade_to_local' : 'deny',
        reason: ctx.localAvailable
          ? 'Privacy-sensitive task routed to local offline model by workspace policy.'
          : 'Privacy-sensitive cloud call denied: no local offline model available.',
        remainingDailyUsd,
        remainingMonthlyUsd,
      };
    }

    // Local \$0 calls always pass spend gates
    if (ctx.isLocal || ctx.estimatedCostUsd <= 0) {
      return { allowed: true, action: 'allow', remainingDailyUsd, remainingMonthlyUsd };
    }

    // 3. Hard daily/monthly budget caps
    if (this.dailySpentUsd + ctx.estimatedCostUsd > this.policy.dailyBudgetUsd) {
      return {
        allowed: false,
        action: ctx.localAvailable ? 'downgrade_to_local' : 'deny',
        reason: `Daily workspace budget (\$${this.policy.dailyBudgetUsd}) would be exceeded.`,
        remainingDailyUsd,
        remainingMonthlyUsd,
      };
    }
    if (this.monthlySpentUsd + ctx.estimatedCostUsd > this.policy.monthlyBudgetUsd) {
      return {
        allowed: false,
        action: ctx.localAvailable ? 'downgrade_to_local' : 'deny',
        reason: `Monthly workspace budget (\$${this.policy.monthlyBudgetUsd}) would be exceeded.`,
        remainingDailyUsd,
        remainingMonthlyUsd,
      };
    }

    // 4. Single-call anomaly pause gate
    if (ctx.estimatedCostUsd > this.policy.maxSingleCallUsd) {
      return {
        allowed: false,
        action: 'pause_for_approval',
        reason: `Estimated call cost (\$${ctx.estimatedCostUsd}) exceeds single-call approval cap (\$${this.policy.maxSingleCallUsd}).`,
        remainingDailyUsd,
        remainingMonthlyUsd,
      };
    }

    return { allowed: true, action: 'allow', remainingDailyUsd, remainingMonthlyUsd };
  }

  public recordSpend(actualCostUsd: number, savedLocalUsd = 0, now = new Date()): FinOpsSummary {
    this.rolloverIfNeeded(now);
    this.dailySpentUsd = roundUsd(this.dailySpentUsd + Math.max(0, actualCostUsd));
    this.monthlySpentUsd = roundUsd(this.monthlySpentUsd + Math.max(0, actualCostUsd));
    this.localSavingsUsd = roundUsd(this.localSavingsUsd + Math.max(0, savedLocalUsd));
    this.callCount += 1;
    return this.getSummary(now);
  }

  public getSummary(now = new Date()): FinOpsSummary {
    this.rolloverIfNeeded(now);
    return {
      policy: { ...this.policy },
      dailySpentUsd: this.dailySpentUsd,
      monthlySpentUsd: this.monthlySpentUsd,
      remainingDailyUsd: roundUsd(Math.max(0, this.policy.dailyBudgetUsd - this.dailySpentUsd)),
      remainingMonthlyUsd: roundUsd(Math.max(0, this.policy.monthlyBudgetUsd - this.monthlySpentUsd)),
      localSavingsUsd: this.localSavingsUsd,
      callCount: this.callCount,
    };
  }
}
