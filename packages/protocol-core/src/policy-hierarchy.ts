// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.4 (T14) — 3-Tier Monotonic Policy Hierarchy (`Organization ∩ Workspace ∩ Thread/Agent`).
 *
 * Guarantee:
 * - Lower tiers (`Workspace`, `Thread/Agent`) can ONLY tighten restrictions relative to their
 *   parent tier — NEVER widen a parent spend cap, capability level, deny list, allowlist,
 *   local-only requirement, or human-receipt gate.
 * - Missing spend cap defaults fail-closed to Browse-Only `$0`.
 * - Malformed/negative/NaN caps fail closed with `POLICY_HIERARCHY_INVALID_CAP`.
 */

export type PolicyTierName = 'organization' | 'workspace' | 'thread_agent';

export type AgentCapabilityLevel = 'read-only' | 'supervised' | 'policy-auto' | 'full-access';

export const CAPABILITY_LADDER: readonly AgentCapabilityLevel[] = Object.freeze([
  'read-only',
  'supervised',
  'policy-auto',
  'full-access',
]);

export function capabilityRank(level: AgentCapabilityLevel): number {
  const idx = CAPABILITY_LADDER.indexOf(level);
  if (idx === -1) {
    throw new PolicyHierarchyError('POLICY_HIERARCHY_INVALID_INPUT', `Unknown capability level "${String(level)}".`, 400);
  }
  return idx;
}

export function stepDownCapability(level: AgentCapabilityLevel, steps = 1): AgentCapabilityLevel {
  const idx = capabilityRank(level);
  return CAPABILITY_LADDER[Math.max(0, idx - Math.max(1, Math.round(steps)))];
}

export type PolicyHierarchyErrorCode =
  | 'POLICY_HIERARCHY_INVALID_CAP'
  | 'POLICY_HIERARCHY_INVALID_INPUT'
  | 'POLICY_HIERARCHY_WIDENING_DENIED';

export class PolicyHierarchyError extends Error {
  constructor(
    public readonly code: PolicyHierarchyErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PolicyHierarchyError';
  }
}

export interface PolicyTierSpec {
  tier: PolicyTierName;
  maxSpendUsd?: number;
  maxCapability?: AgentCapabilityLevel;
  deniedTools?: string[];
  /** `undefined` means no allowlist constraint from this tier; an explicit array restricts to those tools. */
  allowedTools?: string[];
  deniedPaths?: string[];
  /** `undefined` means no domain allowlist constraint from this tier; an explicit array restricts to those domains. */
  allowedDomains?: string[];
  localOnly?: boolean;
  requireHumanReceiptFor?: string[];
}

export interface PolicyWideningAttempt {
  tier: PolicyTierName;
  field: string;
  requested: unknown;
  enforced: unknown;
  detail: string;
}

export interface EffectiveMonotonicPolicy {
  maxSpendUsd: number;
  maxCapability: AgentCapabilityLevel;
  deniedTools: string[];
  allowedTools: string[] | null;
  deniedPaths: string[];
  allowedDomains: string[] | null;
  localOnly: boolean;
  requireHumanReceiptFor: string[];
  wideningAttemptsBlocked: PolicyWideningAttempt[];
  tiersApplied: PolicyTierName[];
}

function validateSpendCap(value: unknown, tier: PolicyTierName): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1_000_000) {
    throw new PolicyHierarchyError(
      'POLICY_HIERARCHY_INVALID_CAP',
      `Tier "${tier}" maxSpendUsd must be a finite number between 0 and 1,000,000.`,
      400,
      { tier, value },
    );
  }
  return value;
}

function cleanSet(items?: readonly string[]): string[] {
  return [...new Set((items ?? []).map((s) => String(s ?? '').trim().toLowerCase()).filter(Boolean))].sort();
}

/**
 * Computes the strict monotonic intersection `Organization ∩ Workspace ∩ Thread/Agent`.
 * If `rejectWidening: true`, any attempted widening by a child tier throws `403 POLICY_HIERARCHY_WIDENING_DENIED`.
 */
export function resolveMonotonicPolicyHierarchy(input: {
  organization?: Omit<PolicyTierSpec, 'tier'>;
  workspace?: Omit<PolicyTierSpec, 'tier'>;
  threadAgent?: Omit<PolicyTierSpec, 'tier'>;
  rejectWidening?: boolean;
}): EffectiveMonotonicPolicy {
  const tiers: PolicyTierSpec[] = [
    { tier: 'organization', ...(input.organization ?? {}) },
    { tier: 'workspace', ...(input.workspace ?? {}) },
    { tier: 'thread_agent', ...(input.threadAgent ?? {}) },
  ];

  // Defaults are fail-closed Browse-Only $0, supervised ceiling unless explicitly specified at Organization tier.
  const orgCap = validateSpendCap(tiers[0].maxSpendUsd, 'organization');
  let maxSpendUsd = orgCap ?? 0; // Browse-Only $0 default when absent!

  const orgCapability: AgentCapabilityLevel = tiers[0].maxCapability ?? 'supervised';
  capabilityRank(orgCapability);
  let maxCapability: AgentCapabilityLevel = orgCapability;

  const deniedToolsSet = new Set<string>(cleanSet(tiers[0].deniedTools));
  let allowedToolsSet: Set<string> | null =
    tiers[0].allowedTools !== undefined ? new Set<string>(cleanSet(tiers[0].allowedTools)) : null;
  const deniedPathsSet = new Set<string>(cleanSet(tiers[0].deniedPaths));
  let allowedDomainsSet: Set<string> | null =
    tiers[0].allowedDomains !== undefined ? new Set<string>(cleanSet(tiers[0].allowedDomains)) : null;
  let localOnly = tiers[0].localOnly === true;
  const receiptReqSet = new Set<string>(cleanSet(tiers[0].requireHumanReceiptFor));

  const wideningAttemptsBlocked: PolicyWideningAttempt[] = [];

  for (const child of tiers.slice(1)) {
    const childCap = validateSpendCap(child.maxSpendUsd, child.tier);
    if (childCap !== undefined) {
      if (childCap > maxSpendUsd) {
        wideningAttemptsBlocked.push({
          tier: child.tier,
          field: 'maxSpendUsd',
          requested: childCap,
          enforced: maxSpendUsd,
          detail: `${child.tier} requested maxSpendUsd=$${childCap} which exceeds parent ceiling $${maxSpendUsd}.`,
        });
      } else {
        maxSpendUsd = childCap;
      }
    }

    if (child.maxCapability !== undefined) {
      const childRank = capabilityRank(child.maxCapability);
      const curRank = capabilityRank(maxCapability);
      if (childRank > curRank) {
        wideningAttemptsBlocked.push({
          tier: child.tier,
          field: 'maxCapability',
          requested: child.maxCapability,
          enforced: maxCapability,
          detail: `${child.tier} requested capability "${child.maxCapability}" wider than parent ceiling "${maxCapability}".`,
        });
      } else {
        maxCapability = child.maxCapability;
      }
    }

    // Denies monotonically accumulate (union)
    for (const d of cleanSet(child.deniedTools)) deniedToolsSet.add(d);
    for (const p of cleanSet(child.deniedPaths)) deniedPathsSet.add(p);
    for (const r of cleanSet(child.requireHumanReceiptFor)) receiptReqSet.add(r);

    // Local-only is sticky once enabled by any parent
    if (child.localOnly === false && localOnly) {
      wideningAttemptsBlocked.push({
        tier: child.tier,
        field: 'localOnly',
        requested: false,
        enforced: true,
        detail: `${child.tier} attempted to disable parent localOnly ($0 local execution) restriction.`,
      });
    } else if (child.localOnly === true) {
      localOnly = true;
    }

    // Tool allowlist monotonically narrows (intersection)
    if (child.allowedTools !== undefined) {
      const childAllowed = cleanSet(child.allowedTools);
      if (allowedToolsSet === null) {
        allowedToolsSet = new Set(childAllowed);
      } else {
        const extra = childAllowed.filter((t) => !allowedToolsSet!.has(t));
        if (extra.length > 0) {
          wideningAttemptsBlocked.push({
            tier: child.tier,
            field: 'allowedTools',
            requested: extra,
            enforced: [...allowedToolsSet].sort(),
            detail: `${child.tier} attempted to add tools outside parent allowlist: ${extra.join(', ')}.`,
          });
        }
        allowedToolsSet = new Set(childAllowed.filter((t) => allowedToolsSet!.has(t)));
      }
      // Also flag if child tried to allow a tool explicitly denied by parent
      const deniedOverrides = childAllowed.filter((t) => deniedToolsSet.has(t));
      if (deniedOverrides.length > 0) {
        wideningAttemptsBlocked.push({
          tier: child.tier,
          field: 'deniedTools',
          requested: deniedOverrides,
          enforced: [...deniedToolsSet].sort(),
          detail: `${child.tier} attempted to re-allow parent-denied tools: ${deniedOverrides.join(', ')}.`,
        });
      }
    }

    // Domain allowlist monotonically narrows (intersection)
    if (child.allowedDomains !== undefined) {
      const childDomains = cleanSet(child.allowedDomains);
      if (allowedDomainsSet === null) {
        allowedDomainsSet = new Set(childDomains);
      } else {
        const extra = childDomains.filter((d) => !allowedDomainsSet!.has(d));
        if (extra.length > 0) {
          wideningAttemptsBlocked.push({
            tier: child.tier,
            field: 'allowedDomains',
            requested: extra,
            enforced: [...allowedDomainsSet].sort(),
            detail: `${child.tier} attempted to add domains outside parent allowlist: ${extra.join(', ')}.`,
          });
        }
        allowedDomainsSet = new Set(childDomains.filter((d) => allowedDomainsSet!.has(d)));
      }
    }
  }

  // Always strip explicitly denied tools from effective allowlist
  const effectiveAllowedTools =
    allowedToolsSet === null ? null : [...allowedToolsSet].filter((t) => !deniedToolsSet.has(t)).sort();

  if (input.rejectWidening && wideningAttemptsBlocked.length > 0) {
    throw new PolicyHierarchyError(
      'POLICY_HIERARCHY_WIDENING_DENIED',
      `Child policy tier attempted to widen parent restrictions (${wideningAttemptsBlocked.map((w) => `${w.tier}.${w.field}`).join(', ')}).`,
      403,
      { wideningAttemptsBlocked },
    );
  }

  return {
    maxSpendUsd,
    maxCapability,
    deniedTools: [...deniedToolsSet].sort(),
    allowedTools: effectiveAllowedTools,
    deniedPaths: [...deniedPathsSet].sort(),
    allowedDomains: allowedDomainsSet === null ? null : [...allowedDomainsSet].sort(),
    localOnly,
    requireHumanReceiptFor: [...receiptReqSet].sort(),
    wideningAttemptsBlocked,
    tiersApplied: ['organization', 'workspace', 'thread_agent'],
  };
}
