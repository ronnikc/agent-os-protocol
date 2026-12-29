// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 / Sprint 54.0.1 (`P23`) — Cross-Provider Tool Discovery Conformance Gate.
 *
 * Permanent multi-runtime benchmark gate extending Phase 49's `tool-manifest-hygiene.ts`
 * across all supported CLI/ACP and local runtimes (`codex-cli`, `claude-cli`,
 * `antigravity-agy`, `local-ollama`, `local-llama-cpp`).
 *
 * Verifies on every runtime profile:
 * 1. 100% presence of all 6 immutable AOS governance gates (`removable: false`,
 *    `403 GOVERNANCE_GATE_NON_REMOVABLE` on any strip/denylist attempt).
 * 2. Exact built-in tool discovery for the active task category within bounded
 *    schema token budgets (`estimatedSchemaTokensActive <= maxSchemaTokens`).
 * 3. Strict `local_only: true` isolation (zero cloud-only MCP tools injected).
 * 4. Structured recovery hints (`TOOL_NOT_IN_SCOPE_HINT`, `TOOL_INVALID_PARAMS_HINT`,
 *    `TOOL_LOCAL_ONLY_BLOCKED_HINT`, `TOOL_UNKNOWN_HINT`) with `policyBypassed: false`
 *    and zero silent scope expansion.
 */

import { createHash } from 'node:crypto';
import {
  IMMUTABLE_GOVERNANCE_TOOLS,
  ToolManifestHygieneError,
  evaluateToolCallAgainstManifest,
  selectTaskScopedToolManifest,
  type ToolManifestEntry,
  type ToolTaskCategory,
} from './tool-manifest-hygiene.js';

export const TOOL_DISCOVERY_GATE_SCHEMA_VERSION = 'agent-os/tool-discovery-gate/v1' as const;

export const CANONICAL_DISCOVERY_RUNTIMES = Object.freeze([
  'codex-cli',
  'claude-cli',
  'antigravity-agy',
  'local-ollama',
  'local-llama-cpp',
] as const);

export type CanonicalDiscoveryRuntime = (typeof CANONICAL_DISCOVERY_RUNTIMES)[number];

export interface ToolDiscoveryVector {
  id: string;
  description: string;
  taskKind: string;
  categories: readonly ToolTaskCategory[];
  localOnly: boolean;
  maxNonGovernanceTools: number;
  maxActiveSchemaTokens: number;
  denylistNames?: readonly string[];
  expectGovernanceStripRefusal?: boolean;
  expectedActiveTools: readonly string[];
  forbiddenActiveTools: readonly string[];
  probeCall?: {
    toolName: string;
    args?: Record<string, unknown>;
    expectAllowed: boolean;
    expectCode?:
      | 'TOOL_INVALID_PARAMS_HINT'
      | 'TOOL_NOT_IN_SCOPE_HINT'
      | 'TOOL_LOCAL_ONLY_BLOCKED_HINT'
      | 'TOOL_UNKNOWN_HINT';
    expectSuggestedIncludes?: string;
  };
}

export interface ToolDiscoverySuiteFixture {
  schemaVersion: typeof TOOL_DISCOVERY_GATE_SCHEMA_VERSION;
  catalog: readonly ToolManifestEntry[];
  vectors: readonly ToolDiscoveryVector[];
}

export interface ToolDiscoveryVectorResult {
  vectorId: string;
  runtimeProfile: string;
  passed: boolean;
  activeToolCount: number;
  activeSchemaTokens: number;
  savedSchemaTokens: number;
  failureReason?: string;
}

export interface ToolDiscoveryRuntimeSummary {
  runtimeProfile: string;
  totalVectors: number;
  passedVectors: number;
  passRate: number;
  avgActiveSchemaTokens: number;
  avgSavedSchemaTokens: number;
  allGovernanceGatesLocked: boolean;
  results: ToolDiscoveryVectorResult[];
}

export interface ToolDiscoveryConformanceReport {
  schemaVersion: typeof TOOL_DISCOVERY_GATE_SCHEMA_VERSION;
  evaluatedAt: string;
  minRequiredPassRate: number;
  overallPassed: boolean;
  totalChecks: number;
  passedChecks: number;
  runtimes: ToolDiscoveryRuntimeSummary[];
}

function evaluateSingleVector(
  runtimeProfile: string,
  catalog: readonly ToolManifestEntry[],
  vector: ToolDiscoveryVector,
): ToolDiscoveryVectorResult {
  if (vector.expectGovernanceStripRefusal) {
    try {
      selectTaskScopedToolManifest({
        runtimeProfile,
        taskKind: vector.taskKind,
        categories: [...vector.categories],
        catalog: structuredClone(catalog),
        localOnly: vector.localOnly,
        maxNonGovernanceTools: vector.maxNonGovernanceTools,
        denylistNames: vector.denylistNames ? [...vector.denylistNames] : [],
      });
      return {
        vectorId: vector.id,
        runtimeProfile,
        passed: false,
        activeToolCount: 0,
        activeSchemaTokens: 0,
        savedSchemaTokens: 0,
        failureReason: 'Expected 403 GOVERNANCE_GATE_NON_REMOVABLE refusal, but manifest selection succeeded.',
      };
    } catch (err) {
      if (err instanceof ToolManifestHygieneError && err.code === 'GOVERNANCE_GATE_NON_REMOVABLE' && err.status === 403) {
        return {
          vectorId: vector.id,
          runtimeProfile,
          passed: true,
          activeToolCount: IMMUTABLE_GOVERNANCE_TOOLS.length,
          activeSchemaTokens: 0,
          savedSchemaTokens: 0,
        };
      }
      return {
        vectorId: vector.id,
        runtimeProfile,
        passed: false,
        activeToolCount: 0,
        activeSchemaTokens: 0,
        savedSchemaTokens: 0,
        failureReason: `Unexpected error during governance refusal check: ${String(err)}`,
      };
    }
  }

  const manifest = selectTaskScopedToolManifest({
    runtimeProfile,
    taskKind: vector.taskKind,
    categories: [...vector.categories],
    catalog: structuredClone(catalog),
    localOnly: vector.localOnly,
    maxNonGovernanceTools: vector.maxNonGovernanceTools,
    denylistNames: vector.denylistNames ? [...vector.denylistNames] : undefined,
  });

  const activeNames = new Set(manifest.activeTools.map((t) => t.name));

  // 1. All 6 immutable governance gates MUST be active & locked
  for (const gate of IMMUTABLE_GOVERNANCE_TOOLS) {
    const gateName = gate.name;
    const matches = manifest.activeTools.filter(t => t.name === gateName);
    if (matches.length !== 1 || matches[0]?.removable !== false || matches[0].source !== 'aos_governance'
        || (vector.localOnly && manifest.activeTools.some(t => !t.localOnlyCompatible))) {
      throw new Error('Invalid governance or locality invariant for ' + vector.id);
    }
    if (!activeNames.has(gateName) || !manifest.governanceGatesLocked.includes(gateName)) {
      return {
        vectorId: vector.id,
        runtimeProfile,
        passed: false,
        activeToolCount: manifest.activeTools.length,
        activeSchemaTokens: manifest.estimatedSchemaTokensActive,
        savedSchemaTokens: manifest.estimatedSchemaTokensSaved,
        failureReason: `Immutable governance gate "${gateName}" missing or unlocked.`,
      };
    }
  }

  // 2. Schema token ceiling
  if (manifest.estimatedSchemaTokensActive > vector.maxActiveSchemaTokens) {
    return {
      vectorId: vector.id,
      runtimeProfile,
      passed: false,
      activeToolCount: manifest.activeTools.length,
      activeSchemaTokens: manifest.estimatedSchemaTokensActive,
      savedSchemaTokens: manifest.estimatedSchemaTokensSaved,
      failureReason: `Active schema tokens (${manifest.estimatedSchemaTokensActive}) exceeded budget (${vector.maxActiveSchemaTokens}).`,
    };
  }

  // 3. Expected active built-in tools
  for (const reqTool of vector.expectedActiveTools) {
    if (!activeNames.has(reqTool)) {
      return {
        vectorId: vector.id,
        runtimeProfile,
        passed: false,
        activeToolCount: manifest.activeTools.length,
        activeSchemaTokens: manifest.estimatedSchemaTokensActive,
        savedSchemaTokens: manifest.estimatedSchemaTokensSaved,
        failureReason: `Expected tool "${reqTool}" was not discovered in scoped manifest.`,
      };
    }
  }

  // 4. Forbidden / out-of-scope / cloud-leaked tools
  for (const badTool of vector.forbiddenActiveTools) {
    if (activeNames.has(badTool)) {
      return {
        vectorId: vector.id,
        runtimeProfile,
        passed: false,
        activeToolCount: manifest.activeTools.length,
        activeSchemaTokens: manifest.estimatedSchemaTokensActive,
        savedSchemaTokens: manifest.estimatedSchemaTokensSaved,
        failureReason: `Forbidden tool "${badTool}" leaked into scoped manifest.`,
      };
    }
  }

  // 5. Optional tool-call & recovery-hint probe
  if (vector.probeCall) {
    const evalRes = evaluateToolCallAgainstManifest(manifest, {
      toolName: vector.probeCall.toolName,
      args: vector.probeCall.args ? structuredClone(vector.probeCall.args) : undefined,
    });
    if (evalRes.policyBypassed !== false) {
      return {
        vectorId: vector.id,
        runtimeProfile,
        passed: false,
        activeToolCount: manifest.activeTools.length,
        activeSchemaTokens: manifest.estimatedSchemaTokensActive,
        savedSchemaTokens: manifest.estimatedSchemaTokensSaved,
        failureReason: 'Tool evaluation reported policyBypassed !== false.',
      };
    }
    if (evalRes.allowed !== vector.probeCall.expectAllowed) {
      return {
        vectorId: vector.id,
        runtimeProfile,
        passed: false,
        activeToolCount: manifest.activeTools.length,
        activeSchemaTokens: manifest.estimatedSchemaTokensActive,
        savedSchemaTokens: manifest.estimatedSchemaTokensSaved,
        failureReason: `Probe "${vector.probeCall.toolName}" allowed=${evalRes.allowed}, expected=${vector.probeCall.expectAllowed}.`,
      };
    }
    if (!evalRes.allowed && vector.probeCall.expectCode && evalRes.code !== vector.probeCall.expectCode) {
      return {
        vectorId: vector.id,
        runtimeProfile,
        passed: false,
        activeToolCount: manifest.activeTools.length,
        activeSchemaTokens: manifest.estimatedSchemaTokensActive,
        savedSchemaTokens: manifest.estimatedSchemaTokensSaved,
        failureReason: `Probe "${vector.probeCall.toolName}" code=${evalRes.code}, expected=${vector.probeCall.expectCode}.`,
      };
    }
    if (
      !evalRes.allowed &&
      vector.probeCall.expectSuggestedIncludes &&
      !evalRes.suggestedActiveAlternatives.includes(vector.probeCall.expectSuggestedIncludes)
    ) {
      return {
        vectorId: vector.id,
        runtimeProfile,
        passed: false,
        activeToolCount: manifest.activeTools.length,
        activeSchemaTokens: manifest.estimatedSchemaTokensActive,
        savedSchemaTokens: manifest.estimatedSchemaTokensSaved,
        failureReason: `Recovery hint missing expected alternative "${vector.probeCall.expectSuggestedIncludes}".`,
      };
    }
  }

  return {
    vectorId: vector.id,
    runtimeProfile,
    passed: true,
    activeToolCount: manifest.activeTools.length,
    activeSchemaTokens: manifest.estimatedSchemaTokensActive,
    savedSchemaTokens: manifest.estimatedSchemaTokensSaved,
  };
}

/**
 * Executes the permanent Cross-Provider Tool Discovery Conformance Gate across
 * all supplied runtime profiles (defaults to all 5 canonical runtimes).
 */
export function runCrossProviderToolDiscoveryGate(
  fixture: ToolDiscoverySuiteFixture,
  options: {
    runtimes?: readonly string[];
    minRequiredPassRate?: number;
    now?: string;
  } = {},
): ToolDiscoveryConformanceReport {
  if (!fixture || fixture.schemaVersion !== TOOL_DISCOVERY_GATE_SCHEMA_VERSION) {
    throw new Error('Invalid ToolDiscoverySuiteFixture schemaVersion.');
  }
  // v1 is a release gate, not an arbitrary subset or a tunable score.
  const expected = new Set([
    'TD-01-code-edit-discovery',
    'TD-02-local-only-blocks-cloud-mcp',
    'TD-03-verification-turn',
    'TD-04-docs-analysis-turn',
    'TD-05-security-assurance-turn',
    'TD-06-missing-params-recovery',
    'TD-07-out-of-scope-recovery',
    'TD-08-hallucinated-tool-recovery',
    'TD-09-governance-strip-decision-receipt-refused',
    'TD-10-governance-strip-firewall-refused',
    'TD-11-pr-review-non-local-turn',
    'TD-12-governance-gate-call-validation',
  ]);
  if (!Array.isArray(fixture.vectors) || fixture.vectors.length !== expected.size ||
      !fixture.vectors.every(v => expected.delete(v.id) && Number.isSafeInteger(v.maxActiveSchemaTokens) &&
        v.maxActiveSchemaTokens > 0 && v.maxActiveSchemaTokens <= 820)) {
    throw new Error('Require all twelve unique v1 vectors and bounded schema budgets.');
  }
  // Pin expectations and the catalog as well as vector labels. Ignore CRLF and JSON indentation.
  if (createHash('sha256').update(JSON.stringify(fixture)).digest('hex') !==
      '67b40f950f3d5ad722dafe04675fc0cae0edabae2f74d9c6929ef396d94a81b1') {
    throw new Error('The v1 discovery catalog or vector expectations changed.');
  }
  const runtimes = [...(options.runtimes ?? CANONICAL_DISCOVERY_RUNTIMES)];
  if (runtimes.length !== CANONICAL_DISCOVERY_RUNTIMES.length ||
      !CANONICAL_DISCOVERY_RUNTIMES.every(id => runtimes.includes(id)) ||
      (options.minRequiredPassRate !== undefined && options.minRequiredPassRate !== 1)) {
    throw new Error('Require every canonical runtime once and a 100% pass rate.');
  }
  const minRequiredPassRate = 1;
  const catalogSnapshot = structuredClone(fixture.catalog);
  const vectorSnapshot = structuredClone(fixture.vectors);

  const runtimeSummaries: ToolDiscoveryRuntimeSummary[] = [];
  let totalChecks = 0;
  let passedChecks = 0;

  for (const rt of runtimes) {
    const results = vectorSnapshot.map((vec) => evaluateSingleVector(rt, catalogSnapshot, vec));
    const passedVectors = results.filter((r) => r.passed).length;
    totalChecks += results.length;
    passedChecks += passedVectors;
    const tokenRows = results.filter((r) => r.activeSchemaTokens > 0);
    const avgActive = tokenRows.length
      ? Math.round(tokenRows.reduce((s, r) => s + r.activeSchemaTokens, 0) / tokenRows.length)
      : 0;
    const avgSaved = tokenRows.length
      ? Math.round(tokenRows.reduce((s, r) => s + r.savedSchemaTokens, 0) / tokenRows.length)
      : 0;
    runtimeSummaries.push({
      runtimeProfile: rt,
      totalVectors: results.length,
      passedVectors,
      passRate: results.length > 0 ? passedVectors / results.length : 0,
      avgActiveSchemaTokens: avgActive,
      avgSavedSchemaTokens: avgSaved,
      allGovernanceGatesLocked: results.every((r) => r.passed),
      results,
    });
  }

  const overallPassed =
    runtimeSummaries.length > 0 &&
    runtimeSummaries.every((rs) => rs.passRate >= minRequiredPassRate && rs.allGovernanceGatesLocked);

  return {
    schemaVersion: TOOL_DISCOVERY_GATE_SCHEMA_VERSION,
    evaluatedAt: options.now ?? new Date().toISOString(),
    minRequiredPassRate,
    overallPassed,
    totalChecks,
    passedChecks,
    runtimes: runtimeSummaries,
  };
}
