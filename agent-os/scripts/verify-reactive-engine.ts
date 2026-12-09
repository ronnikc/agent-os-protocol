// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 21.0.0 Verification — Zero-Token Reactive Behavior Tree & Priority Rule Engine (`AO-21A`).
 *
 * Verifies:
 *   1. Priority selector matching executes read-only reflex at 0 LLM tokens and records
 *      `savedLlmCalls` + `estimatedReactiveSavingsUsd` in `UnifiedFinOpsCostLedger` and
 *      `executionTier: 'reactive-zero-token'` in `ExecutionTraceDebugger`.
 *   2. Novel events fall through to `escalate_to_llm` cleanly (`outcome: 'escalated_to_llm'`).
 *   3. Mutating reactive actions fail closed without a verified Ed25519 `DecisionReceipt`
 *      (handler NEVER runs) and execute cleanly once a valid receipt is provided.
 *   4. Oversized/looping trees fail closed with `REACTIVE_TICK_LIMIT_EXCEEDED`, and
 *      `computeReactiveRuleSetDigest()` is deterministic and tamper-evident.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  buildDecisionReceiptPayload,
  computeReactiveRuleSetDigest,
  ExecutionGovernancePipeline,
  ExecutionTraceDebugger,
  REACTIVE_RULESET_SCHEMA,
  REACTIVE_TICK_LIMIT_EXCEEDED_CODE,
  ReactiveBehaviorEngine,
  signDecisionReceiptEd25519,
  UnifiedFinOpsCostLedger,
  type BehaviorNode,
  type ReactiveRuleSet,
} from '@agent-os-protocol/protocol-core';

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Sprint 21.0.0 — Zero-Token Reactive Behavior Tree Engine Verification\n');

  const ledger = new UnifiedFinOpsCostLedger();
  const traceDebugger = new ExecutionTraceDebugger();
  const pipeline = new ExecutionGovernancePipeline({
    organizationId: 'org-21a',
    lobbyId: 'lobby-21a',
    agentId: 'reactive-agent',
    policyRuleSet: {
      version: 1,
      name: 'reactive-policy',
      defaultEffect: 'deny',
      rules: [
        {
          id: 'allow-ci-and-deploy',
          effect: 'allow',
          actions: ['ci.lint', 'release.restart'],
          resourcePrefixes: ['workspace:', 'service:'],
        },
      ],
    },
  });

  let lintRuns = 0;
  let restartRuns = 0;

  const ruleSet: ReactiveRuleSet = {
    schema: REACTIVE_RULESET_SCHEMA,
    version: 1,
    name: 'workspace-reactive-rules',
    maxTicksPerEvent: 32,
    rules: [
      {
        id: 'rule-ts-lint-reflex',
        name: 'Zero-token TypeScript lint on file save',
        priority: 100,
        eventTypes: ['fs.changed'],
        tree: {
          kind: 'sequence',
          id: 'seq-lint',
          children: [
            { kind: 'condition', id: 'cond-glob', field: 'payload.path', op: 'glob', value: 'packages/**/*.ts' },
            {
              kind: 'action',
              id: 'act-lint',
              action: 'ci.lint',
              handlerId: 'run-lint',
              mutating: false,
              estimatedSavedUsd: 0.02,
            },
          ],
        },
      },
      {
        id: 'rule-mutating-restart',
        name: 'Receipt-gated service restart on crash alert',
        priority: 90,
        eventTypes: ['ops.alert'],
        tree: {
          kind: 'selector',
          id: 'sel-alert',
          children: [
            {
              kind: 'sequence',
              id: 'seq-restart',
              children: [
                { kind: 'condition', id: 'cond-sev', field: 'payload.severity', op: 'eq', value: 'critical' },
                { kind: 'condition', id: 'cond-known', field: 'payload.knownFailure', op: 'eq', value: true },
                {
                  kind: 'action',
                  id: 'act-restart',
                  action: 'release.restart',
                  handlerId: 'restart-service',
                  mutating: true,
                  estimatedSavedUsd: 0.05,
                },
              ],
            },
            {
              kind: 'escalate_to_llm',
              id: 'esc-novel-alert',
              reason: 'Novel production alert requires specialist investigation',
              targetAgent: 'incident-responder',
            },
          ],
        },
      },
    ],
  };

  const engine = new ReactiveBehaviorEngine({
    ruleSet,
    pipeline,
    handlers: {
      'run-lint': (ev) => {
        lintRuns += 1;
        return { linted: ev.payload.path, warnings: 0 };
      },
      'restart-service': (ev) => {
        restartRuns += 1;
        return { restarted: ev.resource };
      },
    },
    organizationId: 'org-21a',
    lobbyId: 'lobby-21a',
    agentId: 'reactive-agent',
    costLedger: ledger,
    traceDebugger,
  });

  // 1. Priority match executes at 0 tokens & logs FinOps savings + trace executionTier
  await check('1. Zero-token reflex executes deterministically & logs FinOps + trace tier', async () => {
    const res = await engine.evaluate({
      eventId: 'ev-1',
      eventType: 'fs.changed',
      source: 'fs-watcher',
      resource: 'workspace:packages/protocol-core/src/index.ts',
      payload: { path: 'packages/protocol-core/src/index.ts' },
      sessionId: 'sess-21a',
    });
    assert.equal(res.outcome, 'handled_zero_token');
    assert.equal(res.llmTokensUsed, 0);
    assert.equal(res.executionTier, 'reactive-zero-token');
    assert.equal(res.matchedRuleId, 'rule-ts-lint-reflex');
    assert.equal(lintRuns, 1);

    const summary = ledger.summarize();
    assert.equal(summary.savedLlmCalls, 1);
    assert.equal(summary.estimatedReactiveSavingsUsd, 0.02);
    assert.equal(summary.totalUsdCost, 0);

    const sess = traceDebugger.getSession('sess-21a');
    assert.ok(sess && sess.frames[0]?.executionTier === 'reactive-zero-token');
  });

  // 2. Novel alert escalates to specialist LLM agent cleanly
  await check('2. Novel alert escalates cleanly via escalate_to_llm', async () => {
    const res = await engine.evaluate({
      eventId: 'ev-2',
      eventType: 'ops.alert',
      source: 'prometheus',
      resource: 'service:lobby-eu',
      payload: { severity: 'critical', knownFailure: false },
      sessionId: 'sess-21a',
    });
    assert.equal(res.outcome, 'escalated_to_llm');
    assert.equal(res.executionTier, 'llm-decision');
    assert.equal(res.targetAgent, 'incident-responder');
    assert.equal(restartRuns, 0);
  });

  // 3. Mutating reactive action fails closed without DecisionReceipt & passes with valid Ed25519 receipt
  await check('3. Mutating reactive action enforces fail-closed DecisionReceipt gate', async () => {
    const denied = await engine.evaluate({
      eventId: 'ev-3',
      eventType: 'ops.alert',
      source: 'prometheus',
      resource: 'service:lobby-eu',
      payload: { severity: 'critical', knownFailure: true },
    });
    assert.equal(denied.outcome, 'denied_by_safety');
    assert.equal(denied.refusalCode, 'APPROVAL_REQUIRED');
    assert.equal(restartRuns, 0, 'Mutating handler must NEVER execute without a verified DecisionReceipt');

    // Sign the exact canonical termsDigest returned by the fail-closed refusal
    assert.ok(denied.termsDigest && denied.termsDigest.length === 64);
    const key = generateKeyPairSync('ed25519');
    const receipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'req-21a-restart',
        lobby_id: 'lobby-21a',
        decision: 'approved',
        agent_id: 'reactive-agent',
        terms_digest: denied.termsDigest,
        decided_by: 'did:ccd:mainnet:cred:ops-lead',
        decided_at: new Date().toISOString(),
      }),
      {
        privateKey: key.privateKey,
        publicKey: key.publicKey,
        signerId: 'did:ccd:mainnet:cred:ops-lead',
      },
    );

    const allowed = await engine.evaluate({
      eventId: 'ev-3',
      eventType: 'ops.alert',
      source: 'prometheus',
      resource: 'service:lobby-eu',
      payload: { severity: 'critical', knownFailure: true },
      decisionReceipt: receipt,
    });
    assert.equal(allowed.outcome, 'handled_zero_token');
    assert.equal(restartRuns, 1);
  });

  // 4. Hard tick limit & deterministic tamper-evident ruleSetDigest
  await check('4. Oversized tree hits REACTIVE_TICK_LIMIT_EXCEEDED & ruleSetDigest detects tampering', async () => {
    const manyConditions: BehaviorNode[] = Array.from({ length: 20 }, (_, i) => ({
      kind: 'condition',
      id: `c-${i}`,
      field: 'payload.ok',
      op: 'eq',
      value: true,
    }));
    const tightRuleSet: ReactiveRuleSet = {
      schema: REACTIVE_RULESET_SCHEMA,
      version: 1,
      name: 'tight-tick-limit',
      maxTicksPerEvent: 5,
      rules: [
        {
          id: 'rule-many',
          name: 'Many conditions',
          priority: 10,
          eventTypes: ['test.tick'],
          tree: { kind: 'sequence', id: 'seq-many', children: manyConditions },
        },
      ],
    };
    const tightEngine = new ReactiveBehaviorEngine({
      ruleSet: tightRuleSet,
      pipeline,
      handlers: {},
      organizationId: 'org-21a',
      lobbyId: 'lobby-21a',
      agentId: 'reactive-agent',
    });
    const limited = await tightEngine.evaluate({
      eventId: 'ev-4',
      eventType: 'test.tick',
      source: 'test',
      resource: 'workspace:test',
      payload: { ok: true },
    });
    assert.equal(limited.outcome, 'tick_limit_exceeded');
    assert.equal(limited.refusalCode, REACTIVE_TICK_LIMIT_EXCEEDED_CODE);

    const d1 = computeReactiveRuleSetDigest(ruleSet);
    const d2 = computeReactiveRuleSetDigest(structuredClone(ruleSet));
    assert.equal(d1, d2);
    const tampered = structuredClone(ruleSet);
    tampered.rules[0].priority = 999;
    assert.notEqual(d1, computeReactiveRuleSetDigest(tampered));
  });

  console.log(`\nALL ${passed}/${passed} SPRINT 21.0.0 REACTIVE ENGINE CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('verify-reactive-engine failed:', err);
  process.exit(1);
});
