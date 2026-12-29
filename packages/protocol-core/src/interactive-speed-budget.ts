// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 / Sprint 54.0.3 (`P27`) — Laptop (1440px) & Mobile (390px) Interactive Speed Budgets.
 *
 * Evaluates real host-measured interactive responsiveness budgets without stripping
 * core governance controls or publishing unverified universal latency claims:
 * - Every metric requires a finite non-negative measured number (no fabricated zeros/defaults).
 * - Reports exact cold/warm host timings, viewport overflow (`0px`), and CSP/console error counts.
 * - Explicitly sets `measuredOnHost: true`, `noUniversalSpeedClaim: true`, and `coreControlsPreserved: true`.
 */

export const INTERACTIVE_SPEED_BUDGET_SCHEMA_VERSION = 'agent-os/interactive-speed-budget/v1' as const;

export interface InteractiveSpeedThresholds {
  maxDesktopThreadSwitchWarmMs: number;
  maxDesktopStreamBatchRenderMs: number;
  maxDesktopInlineMarkupRenderMs: number;
  maxMobileQuotaRenderMs: number;
  maxMobileThreadSwitchWarmMs: number;
}

export const DEFAULT_INTERACTIVE_SPEED_THRESHOLDS: Readonly<InteractiveSpeedThresholds> = Object.freeze({
  maxDesktopThreadSwitchWarmMs: 500,
  maxDesktopStreamBatchRenderMs: 300,
  maxDesktopInlineMarkupRenderMs: 400,
  maxMobileQuotaRenderMs: 500,
  maxMobileThreadSwitchWarmMs: 500,
});

export interface InteractiveSpeedMeasurementInput {
  hostPlatform: string;
  hostArch: string;
  desktopThreadSwitchColdMs: number;
  desktopThreadSwitchWarmMs: number;
  desktopStreamBatchRenderMs: number;
  desktopInlineMarkupRenderMs: number;
  mobileQuotaRenderColdMs: number;
  mobileQuotaRenderWarmMs: number;
  mobileThreadSwitchWarmMs: number;
  desktopHorizontalOverflowPx: number;
  mobileHorizontalOverflowPx: number;
  consoleErrorCount: number;
  cspErrorCount: number;
  coreControlsPreserved: boolean;
  thresholds?: Partial<InteractiveSpeedThresholds>;
  now?: string;
}

export interface InteractiveSpeedBudgetCheck {
  metric: string;
  measured: number;
  budget: number;
  unit: 'ms' | 'px' | 'count';
  passed: boolean;
}

export interface InteractiveSpeedBudgetReport {
  schemaVersion: typeof INTERACTIVE_SPEED_BUDGET_SCHEMA_VERSION;
  evaluatedAt: string;
  hostPlatform: string;
  hostArch: string;
  measuredOnHost: true;
  noUniversalSpeedClaim: true;
  coreControlsPreserved: boolean;
  overallPassed: boolean;
  coldReferenceTimingsMs: {
    desktopThreadSwitchColdMs: number;
    mobileQuotaRenderColdMs: number;
  };
  checks: InteractiveSpeedBudgetCheck[];
  failures: string[];
}

function assertNonNegativeFinite(val: unknown, name: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    throw new Error(`INVALID_BENCHMARK_MEASUREMENT: "${name}" must be a finite non-negative number.`);
  }
  return Math.round(val * 100) / 100;
}

export function evaluateInteractiveSpeedBudgets(
  input: InteractiveSpeedMeasurementInput,
): InteractiveSpeedBudgetReport {
  const thresholds: InteractiveSpeedThresholds = {
    maxDesktopThreadSwitchWarmMs:
      input.thresholds?.maxDesktopThreadSwitchWarmMs ??
      DEFAULT_INTERACTIVE_SPEED_THRESHOLDS.maxDesktopThreadSwitchWarmMs,
    maxDesktopStreamBatchRenderMs:
      input.thresholds?.maxDesktopStreamBatchRenderMs ??
      DEFAULT_INTERACTIVE_SPEED_THRESHOLDS.maxDesktopStreamBatchRenderMs,
    maxDesktopInlineMarkupRenderMs:
      input.thresholds?.maxDesktopInlineMarkupRenderMs ??
      DEFAULT_INTERACTIVE_SPEED_THRESHOLDS.maxDesktopInlineMarkupRenderMs,
    maxMobileQuotaRenderMs:
      input.thresholds?.maxMobileQuotaRenderMs ??
      DEFAULT_INTERACTIVE_SPEED_THRESHOLDS.maxMobileQuotaRenderMs,
    maxMobileThreadSwitchWarmMs:
      input.thresholds?.maxMobileThreadSwitchWarmMs ??
      DEFAULT_INTERACTIVE_SPEED_THRESHOLDS.maxMobileThreadSwitchWarmMs,
  };

  for (const [key, value] of Object.entries(thresholds)) {
    if (!Number.isFinite(value) || value <= 0 || value > DEFAULT_INTERACTIVE_SPEED_THRESHOLDS[key as keyof InteractiveSpeedThresholds]) {
      throw new Error('Invalid or weakened interactive threshold: ' + key);
    }
  }
  const coldDesk = assertNonNegativeFinite(input.desktopThreadSwitchColdMs, 'desktopThreadSwitchColdMs');
  const warmDesk = assertNonNegativeFinite(input.desktopThreadSwitchWarmMs, 'desktopThreadSwitchWarmMs');
  const streamDesk = assertNonNegativeFinite(input.desktopStreamBatchRenderMs, 'desktopStreamBatchRenderMs');
  const markupDesk = assertNonNegativeFinite(input.desktopInlineMarkupRenderMs, 'desktopInlineMarkupRenderMs');
  const coldMob = assertNonNegativeFinite(input.mobileQuotaRenderColdMs, 'mobileQuotaRenderColdMs');
  const warmMob = assertNonNegativeFinite(input.mobileQuotaRenderWarmMs, 'mobileQuotaRenderWarmMs');
  const switchMob = assertNonNegativeFinite(input.mobileThreadSwitchWarmMs, 'mobileThreadSwitchWarmMs');
  const overflowDesk = assertNonNegativeFinite(input.desktopHorizontalOverflowPx, 'desktopHorizontalOverflowPx');
  const overflowMob = assertNonNegativeFinite(input.mobileHorizontalOverflowPx, 'mobileHorizontalOverflowPx');
  const consoleErrs = assertNonNegativeFinite(input.consoleErrorCount, 'consoleErrorCount');
  const cspErrs = assertNonNegativeFinite(input.cspErrorCount, 'cspErrorCount');

  const checks: InteractiveSpeedBudgetCheck[] = [
    {
      metric: 'desktopThreadSwitchWarmMs',
      measured: warmDesk,
      budget: thresholds.maxDesktopThreadSwitchWarmMs,
      unit: 'ms',
      passed: warmDesk <= thresholds.maxDesktopThreadSwitchWarmMs,
    },
    {
      metric: 'desktopStreamBatchRenderMs',
      measured: streamDesk,
      budget: thresholds.maxDesktopStreamBatchRenderMs,
      unit: 'ms',
      passed: streamDesk <= thresholds.maxDesktopStreamBatchRenderMs,
    },
    {
      metric: 'desktopInlineMarkupRenderMs',
      measured: markupDesk,
      budget: thresholds.maxDesktopInlineMarkupRenderMs,
      unit: 'ms',
      passed: markupDesk <= thresholds.maxDesktopInlineMarkupRenderMs,
    },
    {
      metric: 'mobileQuotaRenderWarmMs',
      measured: warmMob,
      budget: thresholds.maxMobileQuotaRenderMs,
      unit: 'ms',
      passed: warmMob <= thresholds.maxMobileQuotaRenderMs,
    },
    {
      metric: 'mobileThreadSwitchWarmMs',
      measured: switchMob,
      budget: thresholds.maxMobileThreadSwitchWarmMs,
      unit: 'ms',
      passed: switchMob <= thresholds.maxMobileThreadSwitchWarmMs,
    },
    {
      metric: 'desktopHorizontalOverflowPx',
      measured: overflowDesk,
      budget: 0,
      unit: 'px',
      passed: overflowDesk === 0,
    },
    {
      metric: 'mobileHorizontalOverflowPx',
      measured: overflowMob,
      budget: 0,
      unit: 'px',
      passed: overflowMob === 0,
    },
    {
      metric: 'consoleErrorCount',
      measured: consoleErrs,
      budget: 0,
      unit: 'count',
      passed: consoleErrs === 0,
    },
    {
      metric: 'cspErrorCount',
      measured: cspErrs,
      budget: 0,
      unit: 'count',
      passed: cspErrs === 0,
    },
  ];

  const failures = checks
    .filter((c) => !c.passed)
    .map((c) => `${c.metric}: measured ${c.measured}${c.unit} > budget ${c.budget}${c.unit}`);
  if (input.coreControlsPreserved !== true) {
    failures.push('coreControlsPreserved must be true (responsive optimization must not strip core controls)');
  }

  return {
    schemaVersion: INTERACTIVE_SPEED_BUDGET_SCHEMA_VERSION,
    evaluatedAt: input.now ?? new Date().toISOString(),
    hostPlatform: String(input.hostPlatform || 'unknown'),
    hostArch: String(input.hostArch || 'unknown'),
    measuredOnHost: true,
    noUniversalSpeedClaim: true,
    coreControlsPreserved: input.coreControlsPreserved === true,
    overallPassed: failures.length === 0,
    coldReferenceTimingsMs: {
      desktopThreadSwitchColdMs: coldDesk,
      mobileQuotaRenderColdMs: coldMob,
    },
    checks,
    failures,
  };
}
