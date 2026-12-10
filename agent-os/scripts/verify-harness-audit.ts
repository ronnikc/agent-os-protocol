// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 22.0.0 (`AO-22A`) Verification Gate:
 * Unhobbled Adaptive Harness & Scaffolding Bloat Auditor
 *
 * Proves deterministically offline:
 *  1. `classifyModelCapabilityTier` & `resolveAdaptiveExecutionPolicy` route frontier
 *     cloud models to lean direct `minimal-shell` execution (trimming ritual boosters,
 *     no per-step LLM reviewer, no forced single-scope sub-agent split) while keeping
 *     `structured` scaffolding for compact-local (7B–14B) models and preserving immutable
 *     governance gates on every tier.
 *  2. `auditHarnessWorkspace` accurately separates findings into `keep_governance_or_domain`
 *     (`removable: false`), `retune_model_conditional`, and `ablate_candidate`, producing
 *     a deterministic SHA-256 `reportSha256`.
 *  3. `agent-os harness audit --json` CLI and Panel `GET /api/ops/harness-audit` execute cleanly.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import {
  auditHarnessWorkspace,
  HARNESS_AUDIT_SCHEMA,
} from '@agent-os-protocol/protocol-core';
import {
  classifyModelCapabilityTier,
  resolveAdaptiveExecutionPolicy,
  ResourceMeter,
} from '@agent-os/adapters';
import { handleOpsRoutes, type OpsRouteDeps } from './panel-routes/ops-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function main(): Promise<void> {
  console.log('\nSprint 22.0.0 — Unhobbled Adaptive Harness & Scaffolding Bloat Auditor\n');

  await check('1. Model-capability-aware AdaptiveHarness routes frontier lean & compact-local structured', () => {
    assert.equal(classifyModelCapabilityTier('anthropic-compatible', 'claude-opus-4-6'), 'frontier');
    assert.equal(classifyModelCapabilityTier('openai-compatible', 'gpt-5'), 'frontier');
    assert.equal(classifyModelCapabilityTier('gemini-compatible', 'gemini-2.5-pro'), 'frontier');
    assert.equal(classifyModelCapabilityTier('gemini-compatible', 'gemini-4-neon'), 'frontier');
    assert.equal(classifyModelCapabilityTier('gemini-compatible', 'gemini-4-carbon'), 'frontier');
    assert.equal(classifyModelCapabilityTier('gemini-compatible', 'gemini-4-hydrogen'), 'mid-tier');
    assert.equal(classifyModelCapabilityTier('ollama-local', 'qwen2.5-coder:7b'), 'compact-local');
    assert.equal(classifyModelCapabilityTier('openai-compatible', 'gpt-4o-mini'), 'compact-local');

    // Gemini 4 Neon & Carbon FinOps pricing + 1,048,576 unified context window
    const neonMeter = new ResourceMeter({ providerId: 'gemini-compatible', model: 'gemini-4-neon' });
    const neonSnap = neonMeter.recordTurn({ inputTokens: 1_000_000, outputTokens: 1_000_000 });
    assert.equal(neonSnap.contextWindowTokens, 1_048_576);
    assert.equal(neonSnap.spendUsd, 18); // $3 input + $15 output

    const carbonMeter = new ResourceMeter({ providerId: 'gemini-compatible', model: 'gemini-4-carbon' });
    const carbonSnap = carbonMeter.recordTurn({ inputTokens: 1_000_000, outputTokens: 1_000_000 });
    assert.equal(carbonSnap.contextWindowTokens, 1_048_576);
    assert.equal(carbonSnap.spendUsd, 24); // $4 input + $20 output

    const frontierPolicy = resolveAdaptiveExecutionPolicy({
      requestedProfile: 'auto',
      providerId: 'anthropic-compatible',
      modelId: 'claude-sonnet-4-6',
    });
    assert.equal(frontierPolicy.profile, 'minimal-shell');
    assert.equal(frontierPolicy.capabilityTier, 'frontier');
    assert.equal(frontierPolicy.enablePerStepLlmReviewer, false);
    assert.equal(frontierPolicy.forceSubAgentSplitForSingleScope, false);
    assert.equal(frontierPolicy.trimPromptRitualBoosters, true);
    assert.equal(frontierPolicy.immutableGovernanceEnabled, true);
    assert.equal(frontierPolicy.deterministicVerifierGateEnabled, true);

    const localPolicy = resolveAdaptiveExecutionPolicy({
      requestedProfile: 'auto',
      providerId: 'ollama-local',
      modelId: 'llama3.2:8b',
    });
    assert.equal(localPolicy.profile, 'structured');
    assert.equal(localPolicy.capabilityTier, 'compact-local');
    assert.equal(localPolicy.trimPromptRitualBoosters, false);
    assert.equal(localPolicy.immutableGovernanceEnabled, true);
  });

  await check('2. Harness Bloat Auditor classifies Keep (removable=false), Retune & Ablate deterministically', () => {
    const sampleFiles = [
      {
        sourcePath: 'CLAUDE.md',
        content: [
          'Enforce DecisionReceipt and ExecutionGovernancePipeline on all mutating actions.',
          'Run TaskVerifierContract and npm run verify-all before merging.',
          'Use maxTurns: 4 with token countdown on every agent turn.',
          'Always run a reviewer model on every tool call before continuing.',
          'CRITICAL: YOU MUST ALWAYS double-check every step.',
          'Always delegate every task to a sub-agent.',
        ].join('\n'),
      },
    ];

    const r1 = auditHarnessWorkspace({
      rootDir: REPO_ROOT,
      files: sampleFiles,
      auditedAt: '2026-12-10T00:00:00.000Z',
    });
    const r2 = auditHarnessWorkspace({
      rootDir: REPO_ROOT,
      files: sampleFiles,
      auditedAt: '2026-12-10T00:00:00.000Z',
    });

    assert.equal(r1.schema, HARNESS_AUDIT_SCHEMA);
    assert.equal(r1.reportSha256, r2.reportSha256);
    assert.equal(r1.summary.keepCount, 2);
    assert.equal(r1.summary.retuneCount, 1);
    assert.equal(r1.summary.ablateCandidateCount, 3);
    assert.ok(r1.summary.estimatedTokenOverheadPct >= 40);

    // Every governance/domain finding MUST have removable=false
    for (const f of r1.findings.filter((x) => x.bucket === 'keep_governance_or_domain')) {
      assert.equal(f.removable, false);
    }
    for (const f of r1.findings.filter((x) => x.bucket === 'ablate_candidate')) {
      assert.equal(f.removable, true);
    }
  });

  await check('3. CLI `agent-os harness audit --json` & Panel GET /api/ops/harness-audit work cleanly', async () => {
    const cliOut = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'bin', 'agent-os.mjs'), 'harness', 'audit', '--dir', REPO_ROOT, '--json'],
      { encoding: 'utf8', cwd: REPO_ROOT },
    );
    const parsed = JSON.parse(cliOut) as { schema: string; summary: { filesScanned: number; keepCount: number } };
    assert.equal(parsed.schema, HARNESS_AUDIT_SCHEMA);
    assert.ok(parsed.summary.filesScanned >= 10);
    assert.ok(parsed.summary.keepCount >= 1);

    let status = 0;
    let body: Record<string, unknown> = {};
    const ctx: PanelRouteContext = {
      req: {} as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL('http://127.0.0.1:4100/api/ops/harness-audit'),
      path: '/api/ops/harness-audit',
      method: 'GET',
      parseBody: async () => ({}),
      sendJson: (_res, data, code = 200) => {
        status = code;
        body = data as Record<string, unknown>;
      },
      isAllowedLocalMutation: () => true,
      matchRoute: () => null,
      broadcastWs: () => {},
    };
    const handled = await handleOpsRoutes(ctx, {
      localLobbyId: 'lobby_22a',
      getActiveWorkspaceDir: () => REPO_ROOT,
    } as unknown as OpsRouteDeps);
    assert.equal(handled, true);
    assert.equal(status, 200);
    assert.equal(body.ok, true);
  });

  console.log('\nALL 3/3 SPRINT 22.0.0 UNHOBBLED HARNESS & AUDIT CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('verify-harness-audit failed:', err);
  process.exit(1);
});
