// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 24.4.0 (`AO-24E`) Verification Gate:
 * SmartDispatcher 100-Agent Routing Benchmark, Panel Cohort Filter UX &
 * Loopback Concordium Contract Audit Route (including path-traversal protection).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  SMART_DISPATCH_PRECISION_BELOW_THRESHOLD_CODE,
  auditAgentRoster,
  routeTaskAcrossRoster,
} from '@agent-os-protocol/protocol-core';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function main(): Promise<void> {
  console.log('\nSprint 24.4.0 — SmartDispatch-100 Benchmark & Panel Century Roster UX (AO-24E)\n');

  const roster = auditAgentRoster({ rootDir: REPO_ROOT, maxJaccardOverlap: 0.55 });
  assert.equal(roster.ok, true, `Roster audit failed: ${JSON.stringify(roster.violations)}`);
  assert.ok(roster.agentCount >= 100, `Expected >= 100 agents, got ${roster.agentCount}`);
  assert.ok(roster.skillCount >= 100, `Expected >= 100 skills, got ${roster.skillCount}`);
  assert.ok(roster.presetCount >= 16, `Expected >= 16 presets, got ${roster.presetCount}`);

  await check('1. SmartDispatcher routes 100 canonical domain tasks across all 100 specialists (>= 85% top-1, >= 95% top-3, < 5 ms p95)', () => {
    let top1Hits = 0;
    let top3Hits = 0;
    const latenciesMs: number[] = [];
    const misses: Array<{ expected: string; top3: string[] }> = [];

    for (const agent of roster.agents) {
      // Build a realistic task prompt from the specialist's title, top keywords, and scope (without pasting the raw slug)
      const kwSample = agent.keywords.slice(0, 4).join(', ');
      const prompt = `Handle ${agent.title} work: ${agent.scope}. Focus areas: ${kwSample}.`;
      const t0 = performance.now();
      const ranked = routeTaskAcrossRoster(prompt, roster.agents, 5);
      const dt = performance.now() - t0;
      latenciesMs.push(dt);

      const top3Slugs = ranked.slice(0, 3).map((r) => r.slug);
      if (ranked[0]?.slug === agent.slug) top1Hits += 1;
      if (top3Slugs.includes(agent.slug)) {
        top3Hits += 1;
      } else {
        misses.push({ expected: agent.slug, top3: top3Slugs });
      }
    }

    latenciesMs.sort((a, b) => a - b);
    const p50 = latenciesMs[Math.floor(latenciesMs.length * 0.5)] ?? 0;
    const p95 = latenciesMs[Math.floor(latenciesMs.length * 0.95)] ?? 0;
    const top1Precision = top1Hits / roster.agents.length;
    const top3Precision = top3Hits / roster.agents.length;

    console.log(
      `       metrics: top1=${(top1Precision * 100).toFixed(1)}% (${top1Hits}/100), top3=${(top3Precision * 100).toFixed(1)}% (${top3Hits}/100), p50=${p50.toFixed(3)}ms, p95=${p95.toFixed(3)}ms`,
    );

    if (top1Precision < 0.85 || top3Precision < 0.95 || p95 >= 5) {
      throw new Error(
        `${SMART_DISPATCH_PRECISION_BELOW_THRESHOLD_CODE}: top1=${top1Precision}, top3=${top3Precision}, p95=${p95}ms, misses=${JSON.stringify(misses.slice(0, 5))}`,
      );
    }
  });

  await check('2. Panel Agents tab exposes 4 cohort filter pills, keyword/skill search & 16 Team Presets', () => {
    const html = readFileSync(join(REPO_ROOT, 'agent-os-panel', 'index.html'), 'utf8');
    const agentsJs = readFileSync(join(REPO_ROOT, 'agent-os-panel', 'tabs', 'agents.js'), 'utf8');
    const presets = JSON.parse(readFileSync(join(REPO_ROOT, 'agent-os-panel', 'presets.json'), 'utf8'));

    for (const id of [
      'filter-cohort-engineering',
      'filter-cohort-auditing',
      'filter-cohort-cms',
      'filter-cohort-growth',
    ]) {
      assert.ok(html.includes(id), `agent-os-panel/index.html missing ${id}`);
    }
    assert.ok(agentsJs.includes('cohortCounts'), 'agents.js missing per-cohort counter wiring');
    assert.ok(agentsJs.includes('a.skills'), 'agents.js missing skill-aware search');
    assert.ok(Object.keys(presets).length >= 16, `Expected >= 16 presets, got ${Object.keys(presets).length}`);
    assert.ok(presets['concordium-smart-contracts'], 'Missing concordium-smart-contracts preset');
  });

  await check('3. Panel Control Plane wires POST /api/ops/concordium-contract/audit & GET /api/ops/roster/audit with traversal guard', () => {
    const opsRoutes = readFileSync(join(REPO_ROOT, 'agent-os', 'scripts', 'panel-routes', 'ops-routes.ts'), 'utf8');
    const cpJs = readFileSync(join(REPO_ROOT, 'agent-os-panel', 'tabs', 'control-plane-live.js'), 'utf8');
    assert.ok(opsRoutes.includes("'/api/ops/concordium-contract/audit'"));
    assert.ok(opsRoutes.includes("'/api/ops/roster/audit'"));
    assert.ok(opsRoutes.includes('PATH_TRAVERSAL_BLOCKED'));
    assert.ok(cpJs.includes('concordium-contract-auditor'));
    assert.ok(cpJs.includes('/api/ops/concordium-contract/audit'));
  });

  console.log('\nALL 3/3 SPRINT 24.4.0 SMARTDISPATCH-100 & PANEL UX CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('verify-smart-dispatch-100 failed:', err);
  process.exit(1);
});
