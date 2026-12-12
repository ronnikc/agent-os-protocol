#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 25.1.0 (`AO-25B`) Verification Gate — Dynamic Team Composer & Governed DAG Orchestrator.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { auditAgentRoster } from '../../packages/protocol-core/src/roster-auditor.js';
import {
  composeTeamPlan,
  TeamComposerError,
  validateComposedTeamPlan,
} from '../../packages/protocol-core/src/team-composer.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const CANONICAL_GOALS = [
  'Audit our Concordium CIS-2 smart contract, wire x402 VoP billing, and verify WAG auth',
  'Build a Tauri v2 desktop release pipeline with CycloneDX 1.5 SBOM and SLSA provenance',
  'Deploy hardened rootless Kubernetes Helm fleet with HA PostgreSQL and SSO RBAC',
  'Design WCAG 2.1 AA accessible frontend components and build zero-Python citation RAG search',
  'Implement post-quantum ML-DSA-65 hybrid co-signed receipts and run 42-attack adversarial testing',
  'Optimize adaptive harness bloat for compact local Ollama models and add reactive behavior trees',
  'Audit WordPress consent plugin integration for ePD Art 5(3) and IEEE 7012 compliance',
  'Wire zero-code MCP proxy, CDP browser sandbox, and live Panel SSE cockpit controls',
  'Build polyglot Go and Rust Open Protocol v1.1 SDK conformance bridges and CI verification',
  'Create EU AI Act, ISO 27001, and SOC 2 compliance evidence packs with offline auditor verification',
  'Build autonomous Age of Jarls MCP game economy tests and Concordium CIS-8004 identity minting',
  'Perform database migration audit, SQLite WAL tuning, and memory profiling for high-throughput lobbies',
  'Create technical benchmark documentation, release notes, and developer onboarding walkthrough',
  'Implement zero-knowledge E2EE metadata sync with optimistic concurrency and conflict resolution',
  'Audit third-party dependency vulnerabilities, threat model new API endpoints, and verify code recall',
];

function main(): void {
  console.log('\nSprint 25.1.0 — Dynamic Team Composer & Governed DAG Orchestrator (AO-25B)\n');

  const audit = auditAgentRoster({ rootDir: REPO_ROOT });
  assert.ok(audit.agentCount >= 100, `Expected >= 100 agents, found ${audit.agentCount}`);
  const validSlugs = new Set(audit.agents.map((a) => a.slug));

  // Warmup cache once before timing p95
  composeTeamPlan({ goal: CANONICAL_GOALS[0]!, roster: audit.agents, maxAgents: 5, maxBudgetUsd: 5 });

  // 1. Run all 15 multi-domain goals & check slugs, Maker-Checker, budgets, acyclicity, latency
  const latenciesMs: number[] = [];
  let highCritCount = 0;
  for (const goal of CANONICAL_GOALS) {
    const t0 = performance.now();
    const plan = composeTeamPlan({
      goal,
      roster: audit.agents,
      maxAgents: 5,
      maxBudgetUsd: 5,
      maxBudgetMicroCcd: '10000000',
    });
    latenciesMs.push(performance.now() - t0);

    assert.ok(plan.nodes.length >= 2 && plan.nodes.length <= 5, `Team size out of bounds for: ${goal}`);
    for (const node of plan.nodes) {
      assert.ok(validSlugs.has(node.agentSlug), `Unknown slug ${node.agentSlug}`);
      assert.ok(node.delegationScope.allowedTools.length > 0);
      assert.ok(node.verifierGate.length > 0);
    }
    assert.ok(plan.allocatedBudgetUsd <= plan.maxBudgetUsd + 1e-9);
    assert.ok(BigInt(plan.allocatedBudgetMicroCcd) <= BigInt(plan.maxBudgetMicroCcd));
    assert.match(plan.planSha256, /^[0-9a-f]{64}$/);
    validateComposedTeamPlan(plan, audit.agents);

    if (plan.riskTier === 'high' || plan.riskTier === 'critical') {
      highCritCount++;
      assert.equal(plan.requiresMakerChecker, true);
      assert.ok(
        plan.nodes.some((n) => n.role === 'reviewer'),
        `Missing Maker-Checker reviewer on ${plan.riskTier} goal: ${goal}`,
      );
    }
  }
  latenciesMs.sort((a, b) => a - b);
  const p95 = latenciesMs[Math.min(latenciesMs.length - 1, Math.floor(latenciesMs.length * 0.95))]!;
  assert.ok(highCritCount >= 10, `Expected >= 10 high/critical goals, saw ${highCritCount}`);
  assert.ok(p95 < 10, `Expected p95 < 10 ms, observed ${p95.toFixed(3)} ms`);
  console.log(`  PASS 1. Composed 15 multi-domain DAGs across 100 agents (high/crit=${highCritCount}, p95=${p95.toFixed(3)}ms < 10ms)`);

  // 2. Negative fail-closed tests
  const samplePlan = composeTeamPlan({
    goal: CANONICAL_GOALS[0]!,
    roster: audit.agents,
    maxAgents: 4,
    maxBudgetUsd: 5,
  });

  // 2a. Missing Maker-Checker reviewer
  const noReviewerPlan = {
    ...samplePlan,
    nodes: samplePlan.nodes.filter((n) => n.role !== 'reviewer'),
  };
  assert.throws(
    () => validateComposedTeamPlan(noReviewerPlan, audit.agents),
    (err: unknown) => err instanceof TeamComposerError && err.code === 'COMPOSER_MISSING_REVIEWER',
  );

  // 2b. Budget overflow
  const overflowPlan = {
    ...samplePlan,
    nodes: samplePlan.nodes.map((n) => ({ ...n, budgetCapUsd: 10 })),
  };
  assert.throws(
    () => validateComposedTeamPlan(overflowPlan, audit.agents),
    (err: unknown) => err instanceof TeamComposerError && err.code === 'COMPOSER_BUDGET_OVERFLOW',
  );

  // 2c. DAG cycle detected
  const cyclicPlan = {
    ...samplePlan,
    nodes: samplePlan.nodes.map((n, i) =>
      i === 0 ? { ...n, dependsOn: [samplePlan.nodes[samplePlan.nodes.length - 1]!.id] } : n,
    ),
  };
  assert.throws(
    () => validateComposedTeamPlan(cyclicPlan, audit.agents),
    (err: unknown) => err instanceof TeamComposerError && err.code === 'COMPOSER_DAG_CYCLE_DETECTED',
  );

  // 2d. Unknown agent slug
  const unknownAgentPlan = {
    ...samplePlan,
    nodes: samplePlan.nodes.map((n, i) => (i === 0 ? { ...n, agentSlug: 'nonexistent-agent-xyz' } : n)),
  };
  assert.throws(
    () => validateComposedTeamPlan(unknownAgentPlan, audit.agents),
    (err: unknown) => err instanceof TeamComposerError && err.code === 'COMPOSER_UNKNOWN_AGENT',
  );
  console.log('  PASS 2. Fail-closed guards verified: COMPOSER_MISSING_REVIEWER, COMPOSER_BUDGET_OVERFLOW, COMPOSER_DAG_CYCLE_DETECTED, COMPOSER_UNKNOWN_AGENT');

  // 3. CLI & Panel integration wiring check
  const cliOut = execFileSync(
    process.execPath,
    [
      TSX_CLI,
      join(REPO_ROOT, 'agent-os', 'scripts', 'team-compose-cli.ts'),
      CANONICAL_GOALS[0]!,
      '--max-agents',
      '4',
      '--max-budget-usd',
      '5',
      '--json',
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  const parsedCli = JSON.parse(cliOut);
  assert.equal(parsedCli.planSha256, samplePlan.planSha256);

  const opsRoutes = readFileSync(join(REPO_ROOT, 'agent-os/scripts/panel-routes/ops-routes.ts'), 'utf8');
  assert.ok(opsRoutes.includes('/api/ops/team/compose'));
  const panelHtml = readFileSync(join(REPO_ROOT, 'agent-os-panel/index.html'), 'utf8');
  assert.ok(panelHtml.includes('id="open-team-composer"'));
  const agentsJs = readFileSync(join(REPO_ROOT, 'agent-os-panel/tabs/agents.js'), 'utf8');
  assert.ok(agentsJs.includes('openTeamComposerModal') && agentsJs.includes('/api/ops/team/compose'));
  console.log('  PASS 3. CLI `agent-os compose --json`, Panel POST /api/ops/team/compose & Compose Team modal verified');

  console.log('\nALL 3/3 SPRINT 25.1.0 DYNAMIC TEAM COMPOSER CHECKS PASSED.\n');
}

main();
