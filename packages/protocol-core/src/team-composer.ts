// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 25 Sprint 25.1.0 (`AO-25B`) — Dynamic Team Composer & Governed DAG Orchestrator.
 *
 * Transforms any plain-English multi-domain goal into a cycle-free, Maker-Checker-verified,
 * budget-bounded, `DelegationChain`-scoped execution DAG over the 100-agent Century Roster.
 *
 * Fail-closed invariants:
 *  - `COMPOSER_MISSING_REVIEWER`: High/critical plans MUST include an independent auditing reviewer.
 *  - `COMPOSER_BUDGET_OVERFLOW`: Sum of per-node USD / micro-CCD budgets MUST NOT exceed plan caps.
 *  - `COMPOSER_DAG_CYCLE_DETECTED`: Kahn topological sort rejects any circular dependency.
 *  - `COMPOSER_UNKNOWN_AGENT`: Every node slug MUST exist in the provided roster.
 */

import { createHash } from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';
import type { ApprovalRiskTier } from './policy-simulator.js';
import { routeTaskAcrossRoster, type ParsedRosterAgent } from './roster-auditor.js';

export type TeamComposerErrorCode =
  | 'COMPOSER_MISSING_REVIEWER'
  | 'COMPOSER_BUDGET_OVERFLOW'
  | 'COMPOSER_DAG_CYCLE_DETECTED'
  | 'COMPOSER_UNKNOWN_AGENT';

export class TeamComposerError extends Error {
  readonly code: TeamComposerErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: TeamComposerErrorCode, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = 'TeamComposerError';
    this.code = code;
    this.details = details;
  }
}

export type ComposedNodeRole = 'lead' | 'builder' | 'reviewer' | 'verifier';

export interface ComposedDelegationScope {
  allowedTools: string[];
  allowedPaths: string[];
  maxDepth: number;
}

export interface ComposedTeamNode {
  id: string;
  agentSlug: string;
  title: string;
  role: ComposedNodeRole;
  dependsOn: string[];
  delegationScope: ComposedDelegationScope;
  budgetCapUsd: number;
  budgetCapMicroCcd: string;
  verifierGate: string;
}

export interface ComposedTeamEdge {
  from: string;
  to: string;
  handoffArtifact: string;
}

export interface ComposedTeamPlan {
  schemaVersion: 'agent-os-team-plan/v1';
  goal: string;
  riskTier: ApprovalRiskTier;
  maxBudgetUsd: number;
  maxBudgetMicroCcd: string;
  allocatedBudgetUsd: number;
  allocatedBudgetMicroCcd: string;
  requiresHumanReceipt: boolean;
  requiresMakerChecker: boolean;
  nodes: ComposedTeamNode[];
  edges: ComposedTeamEdge[];
  planSha256: string;
}

export interface ComposeTeamPlanInput {
  goal: string;
  roster: ParsedRosterAgent[];
  maxAgents?: number;
  maxBudgetUsd?: number;
  maxBudgetMicroCcd?: string;
  riskOverride?: ApprovalRiskTier;
}

const AUDITING_REVIEWER_SLUGS = new Set([
  'security',
  'concordium-contract-auditor',
  'code-audit-falsifier',
  'red-team-adversarial-tester',
  'eu-ai-act-compliance-auditor',
  'supply-chain-sbom-auditor',
  'threat-modeling-architect',
  'enterprise-sso-rbac-architect',
  'code-review',
  'product-qa',
  'reality-checker',
  'compliance',
  'accessibility',
  'verification-gate',
  'security-hardening',
]);

const CRITICAL_GOAL_PATTERNS = [
  /\b(concordium|cis-2|cis-4|smart\s+contract|escrow|x402|vop|payment|wallet|passkey|private\s+key|mainnet|post-quantum|ml-dsa|wag|oauth-wag)\b/i,
  /\b(production\s+deploy|prod\s+deploy|kubernetes|helm|rbac|sso|compliance|eu\s+ai\s+act|iso\s*27001|soc\s*2)\b/i,
];

const HIGH_RISK_GOAL_PATTERNS = [
  /\b(security|audit|vulnerability|penetration|red-team|sandbox|sbom|slsa|migration|auth|delegation|receipt|firewall)\b/i,
];

const MEDIUM_RISK_GOAL_PATTERNS = [
  /\b(api|backend|database|ci\/cd|workflow|release|desktop|tauri|mcp|acp|bridge|sdk|sync|rag)\b/i,
];

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function jaccardSimilarity(tokensA: string[], tokensB: string[]): number {
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function classifyGoalRisk(goal: string): ApprovalRiskTier {
  if (CRITICAL_GOAL_PATTERNS.some((rx) => rx.test(goal))) return 'critical';
  if (HIGH_RISK_GOAL_PATTERNS.some((rx) => rx.test(goal))) return 'high';
  if (MEDIUM_RISK_GOAL_PATTERNS.some((rx) => rx.test(goal))) return 'medium';
  return 'low';
}

function extractGoalFacets(goal: string): string[] {
  const trimmed = goal.trim();
  const parts = trimmed
    .split(/\s*(?:,|\+|;|\band\b|\bwith\b|\bthen\b)\s*/i)
    .map((p) => p.trim())
    .filter((p) => p.length >= 6);
  const unique = new Set<string>([trimmed, ...parts]);
  return [...unique].slice(0, 6);
}

function selectVerifierGateForAgent(agent: ParsedRosterAgent, goal: string): string {
  const text = `${agent.slug} ${agent.keywords.join(' ')} ${goal}`.toLowerCase();
  if (/concordium.*contract|cis-2|cis-4|concordium-std/.test(text)) {
    return 'npm run verify-concordium-contract-toolkit';
  }
  if (/x402|vop|payonce|fizzl|escrow/.test(text)) {
    return 'npm run verify-payee-vop-and-delivery';
  }
  if (/wag|oauth-wag/.test(text)) {
    return 'npm run verify-wag-verifier';
  }
  if (/audit|security|red-team|attack|falsif/.test(text)) {
    return 'npm run verify-code-audit-harness';
  }
  if (/sbom|slsa|supply-chain|marketplace/.test(text)) {
    return 'npm run verify-sdk-packages';
  }
  if (/desktop|tauri|packaging/.test(text)) {
    return 'npm run verify-desktop-packaging';
  }
  if (/helm|kubernetes|fleet|enterprise/.test(text)) {
    return 'npm run verify-enterprise-fleet';
  }
  if (/ui|frontend|accessibility|website|panel/.test(text)) {
    return 'npm run verify-ui';
  }
  if (/rag|memory|knowledge/.test(text)) {
    return 'npm run verify-knowledge-rag';
  }
  return 'npm run verify-launch';
}

function buildDelegationScope(role: ComposedNodeRole, agent: ParsedRosterAgent): ComposedDelegationScope {
  if (role === 'reviewer' || role === 'verifier') {
    return {
      allowedTools: ['read_file', 'search_code', 'run_verify_gate'],
      allowedPaths: ['packages/**', 'agent-os/**', 'apps/**', 'docs/**'],
      maxDepth: 1,
    };
  }
  const paths = new Set<string>(['packages/**', 'agent-os/**']);
  if (/website|frontend|ui|panel|accessibility|design/.test(agent.slug)) {
    paths.add('apps/website/**');
    paths.add('agent-os-panel/**');
  }
  if (/deploy|helm|kubernetes|docker|ci|release/.test(agent.slug)) {
    paths.add('deploy/**');
    paths.add('.github/workflows/**');
  }
  if (/doc|spec|standard|comms/.test(agent.slug)) {
    paths.add('docs/**');
  }
  return {
    allowedTools: ['read_file', 'edit_file', 'write_file', 'run_tests'],
    allowedPaths: [...paths],
    maxDepth: role === 'lead' ? 2 : 1,
  };
}

function allocateBudgets(
  nodeCount: number,
  maxBudgetUsd: number,
  maxBudgetMicroCcd: bigint,
): Array<{ usd: number; microCcd: string }> {
  const totalCents = Math.max(0, Math.floor(maxBudgetUsd * 100));
  const baseCents = nodeCount > 0 ? Math.floor(totalCents / nodeCount) : 0;
  let remCents = totalCents - baseCents * nodeCount;

  const baseMicro = nodeCount > 0 ? maxBudgetMicroCcd / BigInt(nodeCount) : 0n;
  let remMicro = maxBudgetMicroCcd - baseMicro * BigInt(nodeCount);

  const out: Array<{ usd: number; microCcd: string }> = [];
  for (let i = 0; i < nodeCount; i++) {
    const cents = baseCents + (remCents > 0 ? 1 : 0);
    if (remCents > 0) remCents--;
    const micro = baseMicro + (remMicro > 0n ? 1n : 0n);
    if (remMicro > 0n) remMicro -= 1n;
    out.push({
      usd: Number((cents / 100).toFixed(2)),
      microCcd: micro.toString(),
    });
  }
  return out;
}

/**
 * Validates any composed team plan against all fail-closed structural, roster, Maker-Checker,
 * DAG acyclicity, and FinOps budget conservation invariants.
 */
export function validateComposedTeamPlan(
  plan: Omit<ComposedTeamPlan, 'planSha256'> | ComposedTeamPlan,
  roster: ParsedRosterAgent[],
): void {
  const rosterBySlug = new Map(roster.map((a) => [a.slug, a]));
  const nodeIds = new Set<string>();
  let sumUsdCents = 0;
  let sumMicro = 0n;
  const builderSlugs = new Set<string>();
  const reviewerSlugs = new Set<string>();

  for (const node of plan.nodes) {
    if (!rosterBySlug.has(node.agentSlug)) {
      throw new TeamComposerError(
        'COMPOSER_UNKNOWN_AGENT',
        `Node "${node.id}" references unknown agent slug "${node.agentSlug}".`,
        { nodeId: node.id, agentSlug: node.agentSlug },
      );
    }
    nodeIds.add(node.id);
    sumUsdCents += Math.round(node.budgetCapUsd * 100);
    sumMicro += BigInt(node.budgetCapMicroCcd || '0');
    if (node.role === 'builder' || node.role === 'lead') builderSlugs.add(node.agentSlug);
    if (node.role === 'reviewer' || node.role === 'verifier') reviewerSlugs.add(node.agentSlug);
  }

  // Budget conservation check (integer cents & BigInt microCCD).
  const capCents = Math.round(plan.maxBudgetUsd * 100);
  const capMicro = BigInt(plan.maxBudgetMicroCcd || '0');
  if (sumUsdCents > capCents || sumMicro > capMicro) {
    throw new TeamComposerError(
      'COMPOSER_BUDGET_OVERFLOW',
      `Allocated node budgets ($${(sumUsdCents / 100).toFixed(2)} / ${sumMicro} microCCD) exceed plan cap ($${plan.maxBudgetUsd} / ${capMicro} microCCD).`,
      { sumUsd: sumUsdCents / 100, maxBudgetUsd: plan.maxBudgetUsd },
    );
  }

  // Maker-Checker invariant for high/critical plans.
  const needsReviewer = plan.riskTier === 'high' || plan.riskTier === 'critical' || plan.requiresMakerChecker;
  if (needsReviewer) {
    const independentReviewers = [...reviewerSlugs].filter((slug) => !builderSlugs.has(slug));
    if (independentReviewers.length === 0) {
      throw new TeamComposerError(
        'COMPOSER_MISSING_REVIEWER',
        `High/critical plan (${plan.riskTier}) requires at least one independent Maker-Checker reviewer node.`,
        { riskTier: plan.riskTier },
      );
    }
  }

  // Kahn topological sort to guarantee an acyclic DAG.
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of nodeIds) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }
  for (const node of plan.nodes) {
    for (const dep of node.dependsOn) {
      if (!nodeIds.has(dep)) continue;
      adj.get(dep)!.push(node.id);
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
    }
  }
  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited++;
    for (const nxt of adj.get(cur) || []) {
      const nextDeg = (inDegree.get(nxt) ?? 1) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }
  if (visited !== nodeIds.size) {
    throw new TeamComposerError(
      'COMPOSER_DAG_CYCLE_DETECTED',
      `Composed team DAG contains a circular dependency (visited ${visited}/${nodeIds.size} nodes).`,
      { visited, total: nodeIds.size },
    );
  }
}

/**
 * Dynamically composes a minimal, non-overlapping specialist squad and governed DAG from the
 * 100-agent roster for any plain-English multi-domain goal.
 */
export function composeTeamPlan(input: ComposeTeamPlanInput): ComposedTeamPlan {
  const goal = input.goal.trim();
  if (!goal) {
    throw new Error('Goal must be a non-empty string.');
  }
  if (!Array.isArray(input.roster) || input.roster.length < 2) {
    throw new Error('Roster must contain at least 2 agents.');
  }

  const rosterBySlug = new Map(input.roster.map((a) => [a.slug, a]));
  const riskTier = input.riskOverride ?? classifyGoalRisk(goal);
  const requiresMakerChecker = riskTier === 'high' || riskTier === 'critical';
  const maxAgents = Math.max(2, Math.min(6, Math.floor(input.maxAgents ?? 5)));
  const maxBudgetUsd = Math.max(0.5, Number(input.maxBudgetUsd ?? 5));
  const maxBudgetMicroCcd = BigInt(input.maxBudgetMicroCcd ?? '10000000');

  const facets = extractGoalFacets(goal);
  const builderSlots = requiresMakerChecker ? Math.max(1, maxAgents - 1) : maxAgents;

  // Score candidates across every facet using cached IDF routing.
  const selectedBuilders: ParsedRosterAgent[] = [];
  const selectedSlugs = new Set<string>();

  for (const facet of facets) {
    if (selectedBuilders.length >= builderSlots) break;
    const ranked = routeTaskAcrossRoster(facet, input.roster, 8);
    for (const cand of ranked) {
      if (selectedSlugs.has(cand.slug)) continue;
      if (requiresMakerChecker && AUDITING_REVIEWER_SLUGS.has(cand.slug) && selectedBuilders.length >= 1) {
        // Reserve pure auditors for the independent reviewer role when possible.
        continue;
      }
      const agent = rosterBySlug.get(cand.slug);
      if (!agent) continue;
      const tooSimilar = selectedBuilders.some(
        (existing) => jaccardSimilarity(existing.tokens, agent.tokens) >= 0.35,
      );
      if (tooSimilar) continue;
      selectedBuilders.push(agent);
      selectedSlugs.add(agent.slug);
      break;
    }
  }

  // Ensure at least 2 specialists total (or 1 builder + 1 reviewer when high/critical).
  if (selectedBuilders.length === 0) {
    const top = routeTaskAcrossRoster(goal, input.roster, 1)[0];
    const fallback = (top ? rosterBySlug.get(top.slug) : undefined) ?? input.roster[0]!;
    selectedBuilders.push(fallback);
    selectedSlugs.add(fallback.slug);
  }
  if (!requiresMakerChecker && selectedBuilders.length < 2) {
    const ranked = routeTaskAcrossRoster(goal, input.roster, 10);
    for (const cand of ranked) {
      if (selectedSlugs.has(cand.slug)) continue;
      const agent = rosterBySlug.get(cand.slug);
      if (!agent) continue;
      selectedBuilders.push(agent);
      selectedSlugs.add(agent.slug);
      break;
    }
  }

  // Pick independent Maker-Checker reviewer for high/critical goals.
  let reviewerAgent: ParsedRosterAgent | null = null;
  if (requiresMakerChecker) {
    const auditors = input.roster.filter(
      (a) => AUDITING_REVIEWER_SLUGS.has(a.slug) && !selectedSlugs.has(a.slug),
    );
    if (auditors.length > 0) {
      const topAuditor = routeTaskAcrossRoster(goal, auditors, 1)[0];
      reviewerAgent = (topAuditor ? rosterBySlug.get(topAuditor.slug) : undefined) ?? auditors[0]!;
    } else {
      const fallbackNonBuilder = input.roster.find((a) => !selectedSlugs.has(a.slug));
      if (fallbackNonBuilder) reviewerAgent = fallbackNonBuilder;
    }
  }

  const totalNodes = selectedBuilders.length + (reviewerAgent ? 1 : 0);
  const budgets = allocateBudgets(totalNodes, maxBudgetUsd, maxBudgetMicroCcd);

  const nodes: ComposedTeamNode[] = [];
  const edges: ComposedTeamEdge[] = [];

  selectedBuilders.forEach((agent, idx) => {
    const nodeId = `node-${idx + 1}-${agent.slug}`;
    const role: ComposedNodeRole = idx === 0 ? 'lead' : 'builder';
    const dependsOn = idx === 0 ? [] : [nodes[0]!.id];
    nodes.push({
      id: nodeId,
      agentSlug: agent.slug,
      title: agent.title,
      role,
      dependsOn,
      delegationScope: buildDelegationScope(role, agent),
      budgetCapUsd: budgets[idx]!.usd,
      budgetCapMicroCcd: budgets[idx]!.microCcd,
      verifierGate: selectVerifierGateForAgent(agent, goal),
    });
    if (idx > 0) {
      edges.push({
        from: nodes[0]!.id,
        to: nodeId,
        handoffArtifact: `spec-and-scope:${agent.slug}`,
      });
    }
  });

  if (reviewerAgent) {
    const reviewerId = `node-${nodes.length + 1}-${reviewerAgent.slug}`;
    const upstreamIds = nodes.map((n) => n.id);
    nodes.push({
      id: reviewerId,
      agentSlug: reviewerAgent.slug,
      title: reviewerAgent.title,
      role: 'reviewer',
      dependsOn: upstreamIds,
      delegationScope: buildDelegationScope('reviewer', reviewerAgent),
      budgetCapUsd: budgets[nodes.length]!.usd,
      budgetCapMicroCcd: budgets[nodes.length]!.microCcd,
      verifierGate: selectVerifierGateForAgent(reviewerAgent, goal),
    });
    for (const up of upstreamIds) {
      edges.push({
        from: up,
        to: reviewerId,
        handoffArtifact: `maker-checker-review:${up}`,
      });
    }
  }

  const allocatedBudgetUsd = Number(
    nodes.reduce((acc, n) => acc + Math.round(n.budgetCapUsd * 100), 0) / 100,
  );
  const allocatedBudgetMicroCcd = nodes
    .reduce((acc, n) => acc + BigInt(n.budgetCapMicroCcd), 0n)
    .toString();

  const payload: Omit<ComposedTeamPlan, 'planSha256'> = {
    schemaVersion: 'agent-os-team-plan/v1',
    goal,
    riskTier,
    maxBudgetUsd,
    maxBudgetMicroCcd: maxBudgetMicroCcd.toString(),
    allocatedBudgetUsd,
    allocatedBudgetMicroCcd,
    requiresHumanReceipt: riskTier !== 'low',
    requiresMakerChecker,
    nodes,
    edges,
  };

  validateComposedTeamPlan(payload, input.roster);

  return {
    ...payload,
    planSha256: sha256Hex(canonicalDecisionJson(payload)),
  };
}
