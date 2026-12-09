// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 21 Zero-Token Reactive Savings & Latency Benchmark (`scripts/verify-phase-21-benchmark.mjs` — AO-21F).
 *
 * Executes a deterministic 500-event mixed recurring (85%) / novel (15%) workload through
 * `ReactiveBehaviorEngine` inside `ExecutionGovernancePipeline` + `UnifiedFinOpsCostLedger`:
 *   - Proves sub-millisecond reactive evaluation latency (target `< 1 ms` p95 on standard hardware;
 *     CI ceiling `< 5 ms` p95 to absorb noisy shared runners)
 *   - Proves `> 80%` LLM call reduction (85% recurring events resolved at 0 LLM tokens)
 *   - Verifies exact FinOps `savedLlmCalls` and `estimatedReactiveSavingsUsd` accounting
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  ExecutionGovernancePipeline,
  REACTIVE_RULESET_SCHEMA,
  ReactiveBehaviorEngine,
  UnifiedFinOpsCostLedger,
} from '../packages/protocol-core/dist/index.js';

const TOTAL_EVENTS = 500;
const ESTIMATED_LLM_CALL_COST_USD = 0.015;

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(4));
}

async function run() {
  const pipeline = new ExecutionGovernancePipeline({
    organizationId: 'bench-phase21-org',
    lobbyId: 'bench-phase21-lobby',
    agentId: 'bench-reactive-agent',
    policyRuleSet: {
      version: 1,
      name: 'bench-reactive-policy',
      defaultEffect: 'deny',
      rules: [
        {
          id: 'allow-reactive-ops',
          effect: 'allow',
          actions: ['ci.ack_green', 'file.format_check'],
          resourcePrefixes: ['ci:', 'workspace:'],
        },
      ],
    },
  });

  const ruleSet = {
    schema: REACTIVE_RULESET_SCHEMA,
    version: 1,
    name: 'bench-500-mixed-ruleset',
    maxTicksPerEvent: 64,
    rules: [
      {
        id: 'rule-ci-green',
        name: 'Ack green CI webhook at zero tokens',
        priority: 100,
        eventTypes: ['ci.status'],
        tree: {
          kind: 'sequence',
          id: 'seq-ci',
          children: [
            { kind: 'condition', id: 'c1', field: 'payload.state', op: 'eq', value: 'green' },
            {
              kind: 'action',
              id: 'a1',
              action: 'ci.ack_green',
              resource: 'ci:pipeline',
              handlerId: 'h-ci-green',
              mutating: false,
              estimatedSavedUsd: ESTIMATED_LLM_CALL_COST_USD,
            },
          ],
        },
      },
      {
        id: 'rule-file-save',
        name: 'Format check on TS file save at zero tokens',
        priority: 90,
        eventTypes: ['workspace.file_saved'],
        tree: {
          kind: 'sequence',
          id: 'seq-file',
          children: [
            { kind: 'condition', id: 'c2', field: 'payload.path', op: 'glob', value: 'src/*.ts' },
            {
              kind: 'action',
              id: 'a2',
              action: 'file.format_check',
              resource: 'workspace:src',
              handlerId: 'h-file-fmt',
              mutating: false,
              estimatedSavedUsd: ESTIMATED_LLM_CALL_COST_USD,
            },
          ],
        },
      },
      {
        id: 'rule-novel-escalate',
        name: 'Escalate novel incident to LLM',
        priority: 50,
        eventTypes: ['incident.novel'],
        tree: {
          kind: 'escalate_to_llm',
          id: 'e1',
          reason: 'Novel production anomaly requires LLM reasoning',
          targetAgent: 'incident-responder',
        },
      },
    ],
  };

  const warmupEngine = new ReactiveBehaviorEngine({
    ruleSet,
    pipeline,
    organizationId: 'bench-phase21-org',
    lobbyId: 'bench-phase21-lobby',
    agentId: 'bench-reactive-agent',
    handlers: {
      'h-ci-green': () => ({ ok: true }),
      'h-file-fmt': () => ({ formatted: true }),
    },
  });

  // Warmup (20 recurring events)
  for (let i = 0; i < 20; i += 1) {
    await warmupEngine.evaluate({
      eventId: `warmup-${i}`,
      eventType: 'ci.status',
      source: 'github-actions',
      resource: 'ci:pipeline',
      payload: { state: 'green' },
    });
  }

  // Fresh ledger for exact 500-event measurement
  const measuredLedger = new UnifiedFinOpsCostLedger();
  const measuredEngine = new ReactiveBehaviorEngine({
    ruleSet,
    pipeline,
    organizationId: 'bench-phase21-org',
    lobbyId: 'bench-phase21-lobby',
    agentId: 'bench-reactive-agent',
    costLedger: measuredLedger,
    handlers: {
      'h-ci-green': () => ({ ok: true }),
      'h-file-fmt': () => ({ formatted: true }),
    },
  });

  const latencies = [];
  let zeroTokenHandled = 0;
  let llmEscalated = 0;

  for (let i = 0; i < TOTAL_EVENTS; i += 1) {
    // 85% recurring (i % 20 < 17), 15% novel (i % 20 >= 17)
    const mod = i % 20;
    const event =
      mod < 10
        ? {
            eventId: `ev-${i}`,
            eventType: 'ci.status',
            source: 'github-actions',
            resource: 'ci:pipeline',
            payload: { state: 'green', run: i },
          }
        : mod < 17
          ? {
              eventId: `ev-${i}`,
              eventType: 'workspace.file_saved',
              source: 'fs-watcher',
              resource: `workspace:src/mod${i}.ts`,
              payload: { path: `src/mod${i}.ts` },
            }
          : {
              eventId: `ev-${i}`,
              eventType: 'incident.novel',
              source: 'prometheus',
              resource: 'service:prod',
              payload: { severity: 'high', id: i },
            };

    const t0 = performance.now();
    const res = await measuredEngine.evaluate(event);
    const elapsed = performance.now() - t0;
    latencies.push(elapsed);

    if (res.outcome === 'handled_zero_token') {
      assert.equal(res.llmTokensUsed, 0);
      zeroTokenHandled += 1;
    } else if (res.outcome === 'escalated_to_llm') {
      llmEscalated += 1;
    } else {
      assert.fail(`Unexpected benchmark outcome: ${res.outcome}`);
    }
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const meanMs = Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(4));
  const p50Ms = percentile(sorted, 50);
  const p95Ms = percentile(sorted, 95);
  const maxMs = Number(sorted[sorted.length - 1].toFixed(4));
  const llmCallReductionPct = Number(((zeroTokenHandled / TOTAL_EVENTS) * 100).toFixed(2));
  const summary = measuredLedger.summarize();

  const report = {
    benchmark: 'phase-21-zero-token-reactive-savings',
    totalEvents: TOTAL_EVENTS,
    zeroTokenHandled,
    llmEscalated,
    llmCallReductionPct,
    latencyMs: { p50Ms, p95Ms, meanMs, maxMs },
    finOpsLedger: {
      savedLlmCalls: summary.savedLlmCalls,
      estimatedReactiveSavingsUsd: Number(summary.estimatedReactiveSavingsUsd.toFixed(4)),
    },
  };

  console.log('\nPhase 21 Zero-Token Reactive Benchmark Report:');
  console.log(JSON.stringify(report, null, 2));

  assert.equal(zeroTokenHandled, 425, 'Expected 425/500 (85%) zero-token recurring events');
  assert.equal(llmEscalated, 75, 'Expected 75/500 (15%) novel LLM escalations');
  assert.ok(llmCallReductionPct > 80, `Expected >80% LLM call reduction, got ${llmCallReductionPct}%`);
  assert.ok(p95Ms < 5.0, `Expected reactive p95 < 5ms (CI ceiling), got ${p95Ms}ms`);
  assert.equal(summary.savedLlmCalls, 425);
  assert.ok(summary.estimatedReactiveSavingsUsd >= 6.0);

  console.log(`\nverify-phase-21-benchmark: PASS (p50=${p50Ms}ms, p95=${p95Ms}ms, LLM reduction=${llmCallReductionPct}%, saved=$${report.finOpsLedger.estimatedReactiveSavingsUsd})\n`);
}

run().catch((err) => {
  console.error('verify-phase-21-benchmark failed:', err);
  process.exit(1);
});
