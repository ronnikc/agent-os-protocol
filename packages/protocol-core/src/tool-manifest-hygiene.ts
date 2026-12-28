// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 49 / Sprint 49.0.2 (`P23`) — Task-Scoped Dynamic Tool-Manifest Hygiene.
 *
 * Injects only active, task-relevant AOS and MCP tools per turn so multi-provider
 * runtimes (`claude-cli`, `codex-cli`, `antigravity-agy`, `gemini-cli`, local models)
 * do not drown in irrelevant tool schemas while maintaining two strict invariants:
 *
 * 1. Core AOS governance gates (`DecisionReceipt`, `DelegationChain`,
 *    `InboundPromptFirewall`, `PayeeVerificationGate`, `PayOnceIdempotencyLedger`,
 *    `TaskVerifierContract`) are permanently non-removable (`removable: false`).
 *    Attempting to denylist or omit them throws `GOVERNANCE_GATE_NON_REMOVABLE`.
 * 2. Out-of-scope, missing-parameter, or unknown tool calls return structured
 *    recovery hints (`TOOL_NOT_IN_SCOPE_HINT`, `TOOL_INVALID_PARAMS_HINT`,
 *    `TOOL_UNKNOWN_HINT`) without ever bypassing execution policy or silently
 *    expanding tool scope.
 */

import { createHash } from 'node:crypto';

export const TOOL_MANIFEST_SCHEMA_VERSION = 'agent-os/tool-manifest/v1' as const;

export type ToolTaskCategory =
  | 'governance'
  | 'code_edit'
  | 'git_worktree'
  | 'verification'
  | 'pr_review'
  | 'docs_analysis'
  | 'security_scan'
  | 'wallet_payment'
  | 'consultation'
  | 'mcp_integration';

export type ToolManifestSource =
  | 'aos_governance'
  | 'aos_core'
  | 'mcp_server'
  | 'workspace_skill';

export interface ToolManifestEntry {
  name: string;
  source: ToolManifestSource;
  description: string;
  categories: readonly ToolTaskCategory[];
  requiredParams: readonly string[];
  optionalParams?: readonly string[];
  /** Governance gates are ALWAYS forced to `removable: false`. */
  removable: boolean;
  /** Whether the tool is safe to expose on `local_only: true` Projects (default false). */
  localOnlyCompatible?: boolean;
  /** Optional approximate schema token footprint for honest savings estimation. */
  estimatedSchemaTokens?: number;
}

export const IMMUTABLE_GOVERNANCE_TOOLS: readonly ToolManifestEntry[] = Object.freeze([
  {
    name: 'aos_decision_receipt_gate',
    source: 'aos_governance',
    description: 'Verify single-use human-signed DecisionReceipt before high-impact mutations.',
    categories: ['governance'],
    requiredParams: ['receipt_id', 'terms_digest'],
    optionalParams: ['project_id'],
    removable: false,
    localOnlyCompatible: true,
    estimatedSchemaTokens: 64,
  },
  {
    name: 'aos_delegation_chain_gate',
    source: 'aos_governance',
    description: 'Enforce monotonic Org/Workspace/Thread delegation scope attenuation.',
    categories: ['governance'],
    requiredParams: ['principal_id', 'requested_scope'],
    optionalParams: ['thread_id'],
    removable: false,
    localOnlyCompatible: true,
    estimatedSchemaTokens: 64,
  },
  {
    name: 'aos_inbound_prompt_firewall',
    source: 'aos_governance',
    description: 'Scan and defang untrusted external text before entering prompt context.',
    categories: ['governance'],
    requiredParams: ['content', 'source_label'],
    removable: false,
    localOnlyCompatible: true,
    estimatedSchemaTokens: 56,
  },
  {
    name: 'aos_payee_verification_gate',
    source: 'aos_governance',
    description: 'Verify payee identity and spend ceiling before authorizing monetary actions.',
    categories: ['governance', 'wallet_payment'],
    requiredParams: ['payee_id', 'amount_usd'],
    removable: false,
    localOnlyCompatible: true,
    estimatedSchemaTokens: 60,
  },
  {
    name: 'aos_pay_once_idempotency_ledger',
    source: 'aos_governance',
    description: 'Prevent duplicate settlement or metered charges across retries and reconnects.',
    categories: ['governance', 'wallet_payment'],
    requiredParams: ['idempotency_key', 'operation_digest'],
    removable: false,
    localOnlyCompatible: true,
    estimatedSchemaTokens: 60,
  },
  {
    name: 'aos_task_verifier_contract',
    source: 'aos_governance',
    description: 'Run independent AOS worktree verifiers pinned to exact testedTreeSha256.',
    categories: ['governance', 'verification'],
    requiredParams: ['task_id', 'worktree_dir'],
    optionalParams: ['verifier_ids'],
    removable: false,
    localOnlyCompatible: true,
    estimatedSchemaTokens: 68,
  },
]);

for (const gate of IMMUTABLE_GOVERNANCE_TOOLS) {
  Object.freeze(gate.requiredParams);
  Object.freeze(gate.categories);
  if (gate.optionalParams) Object.freeze(gate.optionalParams);
  Object.freeze(gate);
}

export const IMMUTABLE_GOVERNANCE_TOOL_NAMES: ReadonlySet<string> = new Set(
  IMMUTABLE_GOVERNANCE_TOOLS.map((t) => t.name),
);

export type ToolManifestHygieneErrorCode =
  | 'GOVERNANCE_GATE_NON_REMOVABLE'
  | 'INVALID_TOOL_MANIFEST_INPUT';

export class ToolManifestHygieneError extends Error {
  public readonly status: number;
  public readonly code: ToolManifestHygieneErrorCode;

  constructor(status: number, code: ToolManifestHygieneErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ToolManifestHygieneError';
    this.status = status;
    this.code = code;
  }
}

export interface SelectToolManifestInput {
  runtimeProfile: string;
  taskKind: string;
  categories: readonly ToolTaskCategory[];
  catalog: readonly ToolManifestEntry[];
  localOnly?: boolean;
  /** Maximum number of non-governance tools injected in a single turn (default 8). */
  maxNonGovernanceTools?: number;
  /** Optional explicit allowlist of non-governance tool names to include if policy-compatible. */
  explicitIncludeNames?: readonly string[];
  /** Optional explicit denylist; attempting to denylist a governance gate fails closed (403). */
  denylistNames?: readonly string[];
}

export interface ScopedToolManifest {
  schemaVersion: typeof TOOL_MANIFEST_SCHEMA_VERSION;
  runtimeProfile: string;
  taskKind: string;
  localOnly: boolean;
  requestedCategories: ToolTaskCategory[];
  governanceGatesLocked: string[];
  activeTools: ToolManifestEntry[];
  omittedTools: Array<{
    name: string;
    source: ToolManifestSource;
    reason: 'out_of_task_scope' | 'local_only_incompatible' | 'denylisted' | 'budget_trimmed';
    categories: ToolTaskCategory[];
  }>;
  estimatedSchemaTokensActive: number;
  estimatedSchemaTokensSaved: number;
  manifestDigest: string;
}

export type ToolCallEvaluationResult =
  | {
      allowed: true;
      toolName: string;
      policyBypassed: false;
      isGovernanceGate: boolean;
    }
  | {
      allowed: false;
      toolName: string;
      code:
        | 'TOOL_INVALID_PARAMS_HINT'
        | 'TOOL_NOT_IN_SCOPE_HINT'
        | 'TOOL_LOCAL_ONLY_BLOCKED_HINT'
        | 'TOOL_UNKNOWN_HINT';
      policyBypassed: false;
      hint: string;
      missingParams?: string[];
      expectedParams?: { required: string[]; optional: string[] };
      suggestedActiveAlternatives: string[];
      requestScopeExpansionAction?: 'request_operator_tool_scope_expansion';
    };

function canonicalizeDescription(raw: string): string {
  const collapsed = String(raw || '').replace(/\s+/g, ' ').trim();
  return collapsed.length > 160 ? `${collapsed.slice(0, 157)}...` : collapsed;
}

function estimateTokens(entry: ToolManifestEntry): number {
  if (typeof entry.estimatedSchemaTokens === 'number' && entry.estimatedSchemaTokens > 0) {
    return Math.round(entry.estimatedSchemaTokens);
  }
  const paramCount = entry.requiredParams.length + (entry.optionalParams?.length ?? 0);
  return 40 + Math.ceil(entry.description.length / 4) + paramCount * 14;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
    }
  }
  return dp[m]![n]!;
}

/**
 * Selects a concise, task-scoped tool manifest for the active turn while locking
 * all core AOS governance gates as permanently non-removable.
 */
export function selectTaskScopedToolManifest(input: SelectToolManifestInput): ScopedToolManifest {
  const runtimeProfile = String(input.runtimeProfile || '').trim();
  const taskKind = String(input.taskKind || '').trim();
  if (!runtimeProfile || !taskKind) {
    throw new ToolManifestHygieneError(400, 'INVALID_TOOL_MANIFEST_INPUT', 'runtimeProfile and taskKind are required.');
  }

  const localOnly = input.localOnly === true;
  const maxNonGov = Math.max(0, Math.min(32, Math.floor(input.maxNonGovernanceTools ?? 8)));
  const requestedCategories = [...new Set(input.categories)];
  const categorySet = new Set<ToolTaskCategory>(requestedCategories);
  const explicitInclude = new Set((input.explicitIncludeNames ?? []).map((n) => n.trim()).filter(Boolean));
  const denylist = new Set((input.denylistNames ?? []).map((n) => n.trim()).filter(Boolean));

  // Fail closed if caller tries to denylist any core AOS governance gate
  for (const denied of denylist) {
    if (IMMUTABLE_GOVERNANCE_TOOLS.some(gate => gate.name === denied)) {
      throw new ToolManifestHygieneError(
        403,
        'GOVERNANCE_GATE_NON_REMOVABLE',
        `Core governance gate "${denied}" cannot be removed or denylisted from any tool manifest.`,
      );
    }
  }

  // Only the implementation can define non-removable tools. An MCP catalog
  // cannot bypass policy or the turn budget by declaring itself governance.
  if (!Array.isArray(input.catalog) || input.catalog.length > 2048) {
    throw new ToolManifestHygieneError(400, 'INVALID_TOOL_MANIFEST_INPUT', 'Expected a bounded tool catalog.');
  }

  // Always inject all canonical immutable governance tools first
  const activeByName = new Map<string, ToolManifestEntry>();
  for (const gov of IMMUTABLE_GOVERNANCE_TOOLS) {
    activeByName.set(gov.name, {
      ...gov,
      description: canonicalizeDescription(gov.description),
      removable: false,
    });
  }

  // All catalog entries pass through the same locality, scope and budget checks.
  const nonGovCandidates: ToolManifestEntry[] = [];
  const seenNames = new Set<string>(activeByName.keys());
  for (const raw of input.catalog) {
    const name = String(raw.name || '').trim();
    if (!name || name.length > 160 || !/^[a-zA-Z0-9_./:-]+$/.test(name) || seenNames.has(name) || raw.source === 'aos_governance' ||
        !Array.isArray(raw.categories) || !Array.isArray(raw.requiredParams)) {
      throw new ToolManifestHygieneError(400, 'INVALID_TOOL_MANIFEST_INPUT', 'Invalid, duplicate or reserved tool declaration.');
    }
    seenNames.add(name);
    const normalized: ToolManifestEntry = {
      name, source: raw.source,
      estimatedSchemaTokens: raw.estimatedSchemaTokens,
      description: canonicalizeDescription(raw.description),
      removable: true,
      localOnlyCompatible: raw.localOnlyCompatible === true,
      categories: [...raw.categories],
      requiredParams: [...raw.requiredParams],
      optionalParams: [...(raw.optionalParams ?? [])],
    };
    nonGovCandidates.push(normalized);
  }

  const omittedTools: ScopedToolManifest['omittedTools'] = [];
  const scoredEligible: Array<{ entry: ToolManifestEntry; score: number }> = [];

  for (const entry of nonGovCandidates) {
    if (denylist.has(entry.name)) {
      omittedTools.push({
        name: entry.name,
        source: entry.source,
        reason: 'denylisted',
        categories: [...entry.categories],
      });
      continue;
    }
    if (localOnly && entry.localOnlyCompatible === false) {
      omittedTools.push({
        name: entry.name,
        source: entry.source,
        reason: 'local_only_incompatible',
        categories: [...entry.categories],
      });
      continue;
    }
    const overlap = entry.categories.filter((c) => categorySet.has(c)).length;
    const pinned = explicitInclude.has(entry.name);
    if (overlap === 0 && !pinned) {
      omittedTools.push({
        name: entry.name,
        source: entry.source,
        reason: 'out_of_task_scope',
        categories: [...entry.categories],
      });
      continue;
    }
    // Prefer explicitly included tools, then higher category overlap, then aos_core over generic mcp
    const sourceBonus = entry.source === 'aos_core' ? 2 : entry.source === 'workspace_skill' ? 1 : 0;
    scoredEligible.push({ entry, score: (pinned ? 100 : 0) + overlap * 10 + sourceBonus });
  }

  scoredEligible.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));

  let addedNonGov = 0;
  for (const { entry } of scoredEligible) {
    if (addedNonGov < maxNonGov) {
      activeByName.set(entry.name, entry);
      addedNonGov++;
    } else {
      omittedTools.push({
        name: entry.name,
        source: entry.source,
        reason: 'budget_trimmed',
        categories: [...entry.categories],
      });
    }
  }

  const activeTools = [...activeByName.values()];
  const governanceGatesLocked = activeTools.filter((t) => !t.removable).map((t) => t.name);
  const activeTokens = activeTools.reduce((sum, t) => sum + estimateTokens(t), 0);

  // Lookup map to estimate tokens saved from omitted catalog tools
  const catalogByName = new Map(nonGovCandidates.map((c) => [c.name, c]));
  const savedTokens = omittedTools.reduce((sum, o) => {
    const entry = catalogByName.get(o.name);
    return sum + (entry ? estimateTokens(entry) : 64);
  }, 0);

  const manifestDigest = createHash('sha256')
    .update(
      JSON.stringify({
        schemaVersion: TOOL_MANIFEST_SCHEMA_VERSION,
        runtimeProfile,
        taskKind,
        localOnly,
        activeTools: activeTools.map((t) => ({
          name: t.name,
          source: t.source,
          categories: t.categories,
          localOnlyCompatible: t.localOnlyCompatible,
          description: t.description,
          removable: t.removable,
          requiredParams: t.requiredParams,
          optionalParams: t.optionalParams ?? [],
        })),
      }),
    )
    .digest('hex');

  return {
    schemaVersion: TOOL_MANIFEST_SCHEMA_VERSION,
    runtimeProfile,
    taskKind,
    localOnly,
    requestedCategories,
    governanceGatesLocked,
    activeTools,
    omittedTools,
    estimatedSchemaTokensActive: activeTokens,
    estimatedSchemaTokensSaved: savedTokens,
    manifestDigest,
  };
}

/**
 * Validates an agent's tool call against the active `ScopedToolManifest` and produces
 * deterministic, structured recovery hints without ever bypassing policy or widening scope.
 */
export function evaluateToolCallAgainstManifest(
  manifest: ScopedToolManifest,
  call: { toolName: string; args?: Record<string, unknown> },
): ToolCallEvaluationResult {
  const toolName = String(call.toolName || '').trim().slice(0, 161);
  const active = manifest.activeTools.find((t) => t.name === toolName);
  if (active) {
    const args = call.args && typeof call.args === 'object' ? call.args : {};
    const missingParams = active.requiredParams.filter(
      (p) => !Object.prototype.hasOwnProperty.call(args, p) || args[p] === undefined || args[p] === null || args[p] === '',
    );
    if (missingParams.length > 0) {
      return {
        allowed: false,
        toolName,
        code: 'TOOL_INVALID_PARAMS_HINT',
        policyBypassed: false,
        missingParams,
        expectedParams: {
          required: [...active.requiredParams],
          optional: [...(active.optionalParams ?? [])],
        },
        suggestedActiveAlternatives: [active.name],
        hint: `Tool "${toolName}" is active in this turn, but missing required parameter(s): ${missingParams.join(', ')}. Required: [${active.requiredParams.join(', ')}].`,
      };
    }
    return {
      allowed: true,
      toolName,
      policyBypassed: false,
      isGovernanceGate: !active.removable,
    };
  }

  const omitted = manifest.omittedTools.find((o) => o.name === toolName);
  const activeAlternatives = manifest.activeTools
    .filter((t) => t.removable)
    .slice(0, 4)
    .map((t) => t.name);

  if (omitted) {
    if (omitted.reason === 'local_only_incompatible') {
      return {
        allowed: false,
        toolName,
        code: 'TOOL_LOCAL_ONLY_BLOCKED_HINT',
        policyBypassed: false,
        suggestedActiveAlternatives: activeAlternatives,
        hint: `Tool "${toolName}" is blocked because this Project runs in local_only mode and the tool is not local-only compatible. Use an active local tool instead (${activeAlternatives.join(', ') || 'none'}).`,
      };
    }
    return {
      allowed: false,
      toolName,
      code: 'TOOL_NOT_IN_SCOPE_HINT',
      policyBypassed: false,
      suggestedActiveAlternatives: activeAlternatives,
      requestScopeExpansionAction: 'request_operator_tool_scope_expansion',
      hint: `Tool "${toolName}" exists in the catalog (${omitted.reason}) but is not in this turn's scoped manifest for "${manifest.taskKind}". Policy was NOT bypassed. Use an active tool (${activeAlternatives.join(', ') || 'governance gates only'}) or request explicit operator tool-scope expansion.`,
    };
  }

  // Unknown / hallucinated tool name across runtimes -> suggest closest active matches
  const ranked = manifest.activeTools
    .map((t) => ({ name: t.name, dist: levenshtein(toolName.toLowerCase(), t.name.toLowerCase()) }))
    .sort((a, b) => a.dist - b.dist || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map((r) => r.name);

  return {
    allowed: false,
    toolName,
    code: 'TOOL_UNKNOWN_HINT',
    policyBypassed: false,
    suggestedActiveAlternatives: ranked,
    hint: `Tool "${toolName}" is not registered in this turn's manifest (${manifest.activeTools.length} active tools). Closest active tools: ${ranked.join(', ')}.`,
  };
}
