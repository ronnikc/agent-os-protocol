#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 6.3.0 verification — Closed-Loop Self-Learning, Telemetry Scorecards & Live A/B Evals.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  listBundledAgentSlugs,
  MemoryStore,
  OutcomeTelemetryStore,
  resolveOwnersForPath,
  SelfLearningEngine,
} from '@agent-os/memory';
import { renderApprovedLessonContext } from '../../packages/relay/src/spawn-prompt-context.js';
import { runAbEvalSuite } from '../../packages/relay/src/eval-harness.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failures.push(name);
  }
}

async function main() {
  console.log('verify-self-learning — Phase 6 Sprint 6.3.0 closed-loop learning & A/B eval checks\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-s630-'));
  const dbPath = join(scratch, '.agent-os', 'memory.sqlite');
  const mem = new MemoryStore(dbPath);
  const tel = new OutcomeTelemetryStore(dbPath);
  const engine = new SelfLearningEngine(dbPath, mem, tel);

  try {
    await check('Dynamic ownership resolver covers all modern packages and bundled 68-agent catalog', () => {
      const slugs = new Set(listBundledAgentSlugs(REPO_ROOT));
      assert.ok(slugs.size >= 68, `expected >=68 bundled agents, got ${slugs.size}`);

      const cases: Array<[string, string]> = [
        ['packages/local-sandbox/src/os-sandbox.ts', 'security'],
        ['packages/memory/src/hybrid-recall.ts', 'data-pipeline-engineer'],
        ['packages/consent-negotiation/src/engine.ts', 'privacy-engineer'],
        ['packages/aesirx-cmp-mcp/src/mcp-server.ts', 'mcp-architect'],
        ['packages/concordium-commerce/src/facilitator.ts', 'commerce-payments'],
        ['apps/desktop/src-tauri/src/lib.rs', 'infrastructure'],
      ];
      for (const [path, expectedOwner] of cases) {
        const owners = resolveOwnersForPath(path, REPO_ROOT);
        assert.ok(owners.includes(expectedOwner), `${path} should include ${expectedOwner}, got ${owners.join(',')}`);
        for (const o of owners) {
          assert.ok(slugs.has(o), `resolved owner "${o}" is not a real bundled agent slug`);
        }
      }
    });

    await check('OutcomeTelemetryStore computes accurate agent, skill, and best-model-for-role scorecards', () => {
      tel.recordOutcome({ agentSlug: 'backend', runtime: 'claude-cli', model: 'sonnet', skillRefs: ['sql-safety'], status: 'pass', tokensUsed: 900, costUsd: 0.01 });
      tel.recordOutcome({ agentSlug: 'backend', runtime: 'claude-cli', model: 'sonnet', skillRefs: ['sql-safety'], status: 'pass', tokensUsed: 800, costUsd: 0.009 });
      tel.recordOutcome({ agentSlug: 'backend', runtime: 'codex-cli', model: 'gpt-5', skillRefs: ['sql-safety'], status: 'human_undo', tokensUsed: 1500, costUsd: 0.025 });

      const agents = tel.getAgentScorecards();
      const backend = agents.find((a) => a.key === 'backend')!;
      assert.equal(backend.runs, 3);
      assert.equal(backend.firstPassCount, 2);
      assert.equal(backend.humanUndoCount, 1);
      assert.ok(backend.firstPassRate > 66 && backend.firstPassRate < 67);

      const skills = tel.getSkillScorecards();
      assert.equal(skills[0].key, 'sql-safety');

      const best = tel.getBestModelForRole('backend');
      assert.equal(best[0].runtime, 'claude-cli', 'higher first-pass / lower undo runtime must rank #1');
    });

    await check('learnFromOutcome stages review-gated Skill Studio proposal + eval case without mutating active skill', () => {
      const skillFile = join(scratch, 'SKILL.md');
      const originalSkill = '# SQL Safety\nAlways parameterize queries.\n';
      writeFileSync(skillFile, originalSkill, 'utf8');

      const secret = 'sk-proj-learningSecret9999999999999999';
      const learned = engine.learnFromOutcome({
        kind: 'sandbox_undo',
        agentSlug: 'backend',
        skillSlug: 'sql-safety',
        taskId: 'task-undo-1',
        scopePaths: ['packages/memory/src/sqlite-memory-store.ts'],
        errorSignature: `Interpolated raw SQL parameter (leaked ${secret})`,
        rootCause: 'template literal used in WHERE clause',
        fixSummary: 'Use ? placeholders with prepared statement parameters',
        expectedRuleToken: 'prepared statement',
        forbiddenPatternToken: '${input}',
        runtime: 'gemini-cli',
        model: 'gemini-2.5-pro',
      });

      assert.equal(learned.proposal.status, 'pending_review', 'proposal must stay review-gated');
      assert.equal(learned.proposal.proposedRuleMarkdown.includes(secret), false, 'proposal must redact secrets');
      assert.equal(readFileSync(skillFile, 'utf8'), originalSkill, 'active skill file must NEVER be auto-mutated');
      assert.equal(learned.evalCase.skillSlug, 'sql-safety');
      assert.deepEqual(learned.evalCase.expectedSubstrings, ['prepared statement']);

      // Human approves proposal explicitly
      const decided = engine.decideProposal(learned.proposal.id, 'approved');
      assert.equal(decided?.status, 'approved');
      assert.ok(decided?.decidedAt);
    });

    await check('Live A/B Eval Harness benchmarks stored regression cases and picks the winning revision', async () => {
      const cases = engine.listEvalCases('sql-safety');
      assert.ok(cases.length >= 1, 'stored regression case must exist');

      const report = await runAbEvalSuite({
        suiteName: 'sql-safety stored regression benchmark',
        variantA: { id: 'v1', label: 'sql-safety@v1' },
        variantB: { id: 'v2', label: 'sql-safety@v2' },
        cases: cases.map((c) => ({
          id: c.id,
          title: c.title,
          prompt: c.prompt,
          expectedSubstrings: c.expectedSubstrings,
          forbiddenSubstrings: c.forbiddenSubstrings,
        })),
        async executeCase(variant) {
          return variant.id === 'v1'
            ? { output: 'SELECT * FROM t WHERE x = ${input}', tokensUsed: 120, latencyMs: 130 }
            : { output: 'Use prepared statement with ? placeholders', tokensUsed: 80, latencyMs: 90 };
        },
      });

      assert.equal(report.winner, 'variantB');
      assert.equal(report.variantA.passRate, 0);
      assert.equal(report.variantB.passRate, 100);
    });

    await check('37.6.1-2: independent lesson decisions, fresh-thread recall with unchanged model digest, dismissal & quarantine', () => {
      const digest = 'sha256:model-baseline-3761';
      const verified1 = engine.recordLessonProposal({
        title: 'Parameterize SQL queries',
        summary: 'Always use prepared statement placeholders for user inputs.',
        scopePaths: ['packages/memory/src/'],
        sourceEventId: 'ev_3761_1',
        triggerKind: 'user_correction',
        verifiedOutcome: true,
        modelDigestAtCapture: digest,
      });
      const verified2 = engine.recordLessonProposal({
        title: 'Obsolete lesson',
        summary: 'Should stay inactive after dismissal.',
        scopePaths: ['packages/memory/src/'],
        sourceEventId: 'ev_3761_2',
        triggerKind: 'user_correction',
        verifiedOutcome: true,
        modelDigestAtCapture: digest,
      });
      const unverified = engine.recordLessonProposal({
        title: 'Unverified generated claim',
        summary: 'No independent verification yet.',
        scopePaths: ['packages/memory/src/'],
        sourceEventId: 'ev_3761_3',
        triggerKind: 'user_correction',
        verifiedOutcome: false,
      });

      assert.equal(verified1.status, 'pending_review');
      assert.equal(verified1.memoryAccepted, false);
      assert.equal(verified1.skillApproved, false);
      assert.equal(verified1.trainingAllowed, false);
      assert.equal(verified1.exportAllowed, false);
      assert.equal(unverified.status, 'quarantined');

      // Quarantined lessons cannot be activated or trained
      assert.throws(() => engine.decideLesson(unverified.id, 'accept_lesson'), /quarantined/);
      assert.throws(() => engine.decideLesson(unverified.id, 'allow_training'), /quarantined/);

      engine.decideLesson(unverified.id, 'dismiss_lesson');
      assert.throws(() => engine.decideLesson(unverified.id, 'accept_lesson'), /quarantined/);
      engine.decideLesson(unverified.id, 'withdraw');
      assert.throws(() => engine.decideLesson(unverified.id, 'approve_skill'), /quarantined/);

      // Accept lesson 1 -> recalled in fresh thread, model digest unchanged, skill/training/export stay false!
      const accepted = engine.decideLesson(verified1.id, 'accept_lesson');
      assert.equal(accepted.memoryAccepted, true);
      assert.equal(accepted.skillApproved, false);
      assert.equal(accepted.trainingAllowed, false);
      assert.equal(accepted.exportAllowed, false);
      assert.equal(accepted.modelDigestAtCapture, digest);

      // Dismiss lesson 2 -> never recalled
      const dismissed = engine.decideLesson(verified2.id, 'dismiss_lesson');
      assert.equal(dismissed.status, 'dismissed');
      assert.throws(() => engine.decideLesson(verified2.id, 'allow_training'), /dismissed/);

      for (const paths of [[], ['packages/memory'], ['packages/memory/src-old']]) {
        assert.equal(engine.recallApprovedLessonsForThread(paths).length, 0);
      }
      assert.equal(engine.recallApprovedLessonsForThread(['packages/memory/src'], 0).length, 0);
      const recalled = engine.recallApprovedLessonsForThread(['packages/memory/src/sqlite-memory-store.ts']);
      assert.equal(recalled.length, 1);
      assert.equal(recalled[0].id, verified1.id);
      assert.equal(recalled[0].modelDigestAtCapture, digest);

      const scoped = () => renderApprovedLessonContext(scratch, ['packages/memory/src/client.ts'], 1500);
      assert.ok(scoped().includes(verified1.title));
      assert.ok(!scoped().includes(verified2.title));
      assert.ok(!scoped().includes('unverified'));
      assert.equal(renderApprovedLessonContext(scratch, ['packages/memory/src/../unrelated'], 1500), '');
      assert.equal(renderApprovedLessonContext(scratch, [], 1500), '');

      // Independent skill & training approvals + full withdrawal
      const withSkill = engine.decideLesson(verified1.id, 'approve_skill');
      assert.equal(withSkill.skillApproved, true);
      assert.equal(withSkill.trainingAllowed, false);
      const withTrain = engine.decideLesson(verified1.id, 'allow_training');
      assert.equal(withTrain.trainingAllowed, true);
      const withdrawn = engine.decideLesson(verified1.id, 'withdraw');
      assert.equal(withdrawn.status, 'dismissed');
      assert.equal(scoped(), '');
      assert.equal(withdrawn.memoryAccepted, false);
      assert.equal(withdrawn.skillApproved, false);
      assert.equal(withdrawn.trainingAllowed, false);
      assert.equal(withdrawn.exportAllowed, false);
      assert.equal(engine.recallApprovedLessonsForThread(['packages/memory/src/']).length, 0);
    });
  } finally {
    engine.close();
    tel.close();
    mem.close();
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best-effort cleanup */
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-self-learning: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
