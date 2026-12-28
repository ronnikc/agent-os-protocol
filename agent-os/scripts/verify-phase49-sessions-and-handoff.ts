#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 49 / Sprint 49.0.1 Verification Gate (`verify-phase49-sessions-and-handoff.ts`):
 *
 * Verifies:
 *  1. [CI-FIXTURE] Named stateful sessions (`MultiplexedAgentHost`): honest capability negotiation
 *     (`native_resume` vs `rebuilt_context` vs `fresh_start`), versioned `agent-os/session-event/v1`
 *     NDJSON events with secret redaction, and `handoffSession` passing zero prior env tokens.
 *  2. [CI-FIXTURE] Quota-reset 3-choice recovery (`wait_for_reset`, `continue_locally`,
 *     `review_another_provider`): missing reset header stays `unavailable` (zero invented countdown),
 *     `local_only` hides/blocks cloud targets (`LOCAL_ONLY_CLOUD_EXPORT_BLOCKED`), and unconfirmed
 *     external actions force `reconciliationRequired: true` (`dispatchBlocked: true`).
 *  3. [CI-FIXTURE] Real disposable-repo interruption -> preview -> digest-pinned handoff ->
 *     second-runtime repair + independent AOS `runIndependentWorktreeVerifiers` (`aos_verified`) +
 *     late result from interrupted first worker fenced (`409 WORK_UNIT_FENCED`).
 *  4. [CI-FIXTURE] Refusal proofs: `local_only` cloud handoff blocked (`403`), ambient authority
 *     inheritance blocked (`400 AMBIENT_AUTHORITY_INHERITANCE_BLOCKED`), same-provider review
 *     blocked (`409 SAME_PROVIDER_REVIEW_REFUSED`), drifted preview digest blocked (`409`),
 *     unconfirmed handoff blocked (`400`), and revoked handoff refuses execution (`409`).
 *  5. [CI-FIXTURE] Desktop HTTP routes (`/api/workbench/projects/:id/outbox/:opId/recovery|handoff-preview|handoff-commit|handoff-revoke`)
 *     + Hosted HTTP routes (`/api/v1/agent-lobby/lobbies/:lobbyId/projects/:id/outbox/:opId/recovery|handoff-preview`)
 *     enforcing operator pairing and 6-role RBAC (Guest / non-member refused `403`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DesktopProjectStore,
  ThreadWorkbenchManager,
  WorkerHandoffError,
  authorizeWorkerHandoff,
  buildHandoffPreview,
  buildQuotaRecoveryState,
  negotiateSessionResumeMode,
  parseSessionNdjsonEvent,
  revokeWorkerHandoff,
  runIndependentWorktreeVerifiers,
  type AgentProcessHandle,
  type AgentRuntimeAdapter,
  type RuntimeEvent,
  type RuntimeId,
  type SessionCapabilityDeclaration,
  type StartAgentConfig,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import { MultiplexedAgentHost } from '../../packages/relay/src/agent-host.js';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { handleDesktopProjectRoutes } from './panel-routes/desktop-project-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n    ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

function makeFakeAdapter(
  id: RuntimeId,
  supportsSessionResume: boolean,
  onStart?: (cfg: StartAgentConfig) => void,
  onTurn?: (prompt: string) => string,
): AgentRuntimeAdapter {
  let lastPrompt = '';
  return {
    id,
    displayName: `Fake ${id}`,
    supportsSessionResume,
    async detect() {
      return { runtimeId: id, installed: true, version: '1.0.0-test' };
    },
    async startAgent(cfg: StartAgentConfig): Promise<AgentProcessHandle> {
      onStart?.(cfg);
      return {
        pid: Math.floor(Math.random() * 10000) + 1000,
        runtimeId: id,
        startedAt: new Date().toISOString(),
        sessionId: cfg.resumeSessionId || `sid_${id}_001`,
      };
    },
    async sendInput(_h, msg) {
      lastPrompt = msg.content;
    },
    async *readOutput(h): AsyncGenerator<RuntimeEvent> {
      yield { type: 'status', data: { session_id: h.sessionId, usage: { inputTokens: 42, outputTokens: 18, costUSD: 0.001 } } };
      const out = onTurn ? onTurn(lastPrompt) : `Handled by ${id}: ${lastPrompt.slice(0, 60)}`;
      yield { type: 'output', content: out };
    },
    async stopAgent() {
      return;
    },
  };
}

function sendJson(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function parseBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        res(raw ? JSON.parse(raw) : {});
      } catch {
        res({ __invalid_json: true });
      }
    });
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

async function main() {
  console.log('\n=== Phase 49 Sprint 49.0.1 — Named Stateful Sessions, Quota Recovery & Cross-Provider Handoffs ===\n');
  const scratch = mkdtempSync(join(tmpdir(), 'aos-p49-s1-'));

  try {
    // ── Case 1: Named Stateful Sessions & Honest Resume Capability Negotiation ──
    await check('1. Named sessions negotiate native_resume vs rebuilt_context vs fresh_start, emit redacted NDJSON, and isolate env across handoff', async () => {
      const ndjsonLines: string[] = [];
      const capturedEnvs: Record<string, Record<string, string> | undefined> = {};
      let secondTurnPrompt = '';

      const claudeAdapter = makeFakeAdapter(
        'claude-cli',
        true,
        (cfg) => { capturedEnvs['claude-cli'] = cfg.env; },
        () => 'Working with secret sk-ant-secret1234567890abcdef token',
      );
      const codexAdapter = makeFakeAdapter(
        'codex-cli',
        true,
        (cfg) => { capturedEnvs['codex-cli'] = cfg.env; },
        (prompt) => {
          secondTurnPrompt = prompt;
          return 'Completed fix on codex-cli';
        },
      );
      const ollamaAdapter = makeFakeAdapter('ollama' as RuntimeId, false);

      const host = new MultiplexedAgentHost({
        stateFile: join(scratch, 'sessions.json'),
        adapterFor: (id) => (id === 'claude-cli' ? claudeAdapter : id === 'codex-cli' ? codexAdapter : ollamaAdapter),
        onNdjsonEvent: (line) => ndjsonLines.push(line),
      });

      // Fresh start on claude-cli
      const s1 = await host.startSession({
        slug: 'worker-alpha',
        cwd: scratch,
        runtime: 'claude-cli',
        env: { PRIOR_WORKER_TOKEN: 'secret-token-should-never-transfer' },
      });
      assert.equal(s1.resumeMode, 'fresh_start');
      assert.equal(s1.nativeVendorContinuityClaimed, false);

      const t1 = await host.sendTurn('worker-alpha', 'Start repair');
      assert.equal(t1.ok, true);
      assert.equal(t1.redacted, true);
      assert.ok(!t1.output.includes('sk-ant-secret1234567890abcdef'), 'Output must redact secret');
      await host.stopSession('worker-alpha');

      // Same runtime with supportsSessionResume -> native_resume
      const s2 = await host.startSession({ slug: 'worker-alpha', cwd: scratch, runtime: 'claude-cli' });
      assert.equal(s2.resumeMode, 'native_resume');
      assert.equal(s2.nativeVendorContinuityClaimed, true);
      assert.ok(s2.sessionId?.startsWith('sid_claude-cli'));

      // Cross-provider handoff preview + commit -> rebuilt_context (NEVER native_resume across vendors!)
      const preview = buildHandoffPreview({
        projectId: 'proj_1',
        operationId: 'op_1',
        workUnitId: 'wu_1',
        threadId: 'thr_1',
        purpose: 'continue_work',
        localOnly: false,
        sourceAgentId: 'backend',
        targetAgentId: 'backend',
        sourceSessionId: s2.sessionId,
        source: {
          runtimeId: 'claude-cli',
          model: 'claude-opus',
          supportsNativeResume: true,
          supportsContextRebuild: true,
          supportsToolCalling: true,
          supportsIsolatedWorktree: true,
          isLocalOnly: false,
          billingMode: 'included_plan',
        },
        target: {
          runtimeId: 'codex-cli',
          model: 'gpt-6.3',
          supportsNativeResume: true,
          supportsContextRebuild: true,
          supportsToolCalling: true,
          supportsIsolatedWorktree: true,
          isLocalOnly: false,
          billingMode: 'included_plan',
        },
        baseCommitSha: 'abc1234',
        lastTestedTreeSha256: null,
        structuredBrief: 'Repair math.mjs add() returning a-b instead of a+b.',
        fileExcerpts: [{ relativePath: 'src/math.mjs', excerpt: 'export const add = (a, b) => a - b;' }],
        acceptanceCheckIds: ['math-unit'],
        estimatedTargetCostUsd: 0.02,
      });
      assert.equal(preview.resumeNegotiation.mode, 'rebuilt_context');
      assert.equal(preview.resumeNegotiation.nativeVendorContinuityClaimed, false);

      const auth = authorizeWorkerHandoff(preview, {
        confirmed: true,
        previewDigest: preview.previewDigest,
        authorizedBy: 'owner-human',
      });
      await assert.rejects(() => host.handoffSession('worker-alpha', auth, {
        cwd: scratch, structuredContextSummary: 'substituted', env: { UNAPPROVED: 'value' },
      }), /HANDOFF_PREVIEW_DRIFT/);
      const s3 = await host.handoffSession('worker-alpha', auth, {
        cwd: scratch,
        structuredContextSummary: preview.structuredBrief,
      });
      assert.equal(s3.runtime, 'codex-cli');
      assert.equal(s3.resumeMode, 'rebuilt_context');
      assert.equal(s3.nativeVendorContinuityClaimed, false);
      assert.equal(s3.activeHandoffId, auth.handoffId);
      assert.equal(capturedEnvs['codex-cli'], undefined, 'Handoff must NOT inherit prior worker env tokens');

      const t2 = await host.sendTurn('worker-alpha', 'Finish repair');
      assert.equal(t2.ok, true);
      assert.ok(secondTurnPrompt.includes('[Rebuilt Handoff Context — rebuilt_context]'));
      assert.ok(secondTurnPrompt.includes('Repair math.mjs'));
      assert.ok(secondTurnPrompt.includes('src/math.mjs'));
      await assert.rejects(() => host.handoffSession('worker-alpha', auth, {
        cwd: scratch, structuredContextSummary: preview.structuredBrief,
      }), /HANDOFF_PREVIEW_DRIFT/);

      // Verify NDJSON schema & secret redaction
      assert.ok(ndjsonLines.length >= 5);
      const parsedEvents = ndjsonLines.map((line) => parseSessionNdjsonEvent(line));
      assert.ok(parsedEvents.some((e) => e.type === 'handoff_committed'));
      assert.ok(ndjsonLines.every((l) => !l.includes('sk-ant-secret1234567890abcdef')));

      // Revoked handoff must fail closed
      const revoked = revokeWorkerHandoff(auth, 'operator_revoked');
      await assert.rejects(
        () => host.handoffSession('worker-alpha', revoked, { cwd: scratch, structuredContextSummary: 'retry' }),
        (err: unknown) => err instanceof WorkerHandoffError && err.code === 'HANDOFF_REVOKED',
      );
      await host.stopAll();
    });

    // ── Case 2: Quota-Reset 3-Choice Recovery & Honest Freshness ──
    await check('2. Quota-reset 3-choice recovery keeps missing reset header unavailable, blocks local_only cloud targets & gates unreconciled actions', () => {
      const localTarget: SessionCapabilityDeclaration = {
        runtimeId: 'local-ollama',
        model: 'qwen2.5-coder:7b',
        supportsNativeResume: false,
        supportsContextRebuild: true,
        supportsToolCalling: true,
        supportsIsolatedWorktree: true,
        isLocalOnly: true,
        billingMode: 'free_local',
      };
      const cloudTarget: SessionCapabilityDeclaration = {
        runtimeId: 'codex-cli',
        model: 'gpt-6.3',
        supportsNativeResume: true,
        supportsContextRebuild: true,
        supportsToolCalling: true,
        supportsIsolatedWorktree: true,
        isLocalOnly: false,
        billingMode: 'metered_api',
      };

      // Local-only project: cloud choice blocked fail-closed; missing reset header -> unavailable
      const localOnlyState = buildQuotaRecoveryState({
        projectId: 'proj_local',
        operationId: 'op_local',
        workUnitId: 'wu_local',
        localOnly: true,
        interruptionReason: 'quota_exceeded',
        lastConfirmedEdit: { treeSha256: 'sha256:aaa', summary: 'Edited src/app.ts', observedAt: '2026-12-27T18:00:00Z' },
        lastVerifiedTest: { provenance: 'aos_verified', passed: false, testedTreeSha256: 'sha256:aaa', observedAt: '2026-12-27T18:00:00Z' },
        quotaWindow: { freshness: 'reported', resetAt: null, remainingLabel: null, observedAt: null, source: null },
        eligibleLocalTargets: [localTarget],
        eligibleCloudTargets: [cloudTarget],
      });
      assert.equal(localOnlyState.quotaWindow.freshness, 'unavailable');
      assert.equal(localOnlyState.quotaWindow.resetAt, null);
      assert.equal(localOnlyState.quotaWindow.resetCountdownInvented, false);
      assert.equal(localOnlyState.choices[0].id, 'wait_for_reset');
      assert.equal(localOnlyState.choices[1].id, 'continue_locally');
      assert.equal(localOnlyState.choices[1].available, true);
      assert.equal(localOnlyState.choices[2].id, 'review_another_provider');
      assert.equal(localOnlyState.choices[2].available, false);
      assert.equal(localOnlyState.choices[2].blockedCode, 'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED');
      assert.deepEqual(localOnlyState.choices[2].eligibleTargets, []);

      // Unconfirmed external action forces reconciliation_required and blocks all 3 dispatch paths
      const unreconciled = buildQuotaRecoveryState({
        projectId: 'proj_cloud',
        operationId: 'op_cloud',
        workUnitId: 'wu_cloud',
        localOnly: false,
        interruptionReason: 'worker_disconnected',
        lastConfirmedEdit: { treeSha256: 'sha256:bbb', summary: 'Pushed branch', observedAt: '2026-12-27T18:01:00Z' },
        lastVerifiedTest: { provenance: 'aos_verified', passed: true, testedTreeSha256: 'sha256:bbb', observedAt: '2026-12-27T18:01:00Z' },
        unconfirmedExternalActions: [{
          actionId: 'ext_pr_1',
          kind: 'github_pr_publish',
          summary: 'Draft PR create timed out after HTTP POST.',
          observedAt: '2026-12-27T18:01:10Z',
          reconciliationHint: 'Check existing PRs before retrying.',
        }],
        eligibleLocalTargets: [localTarget],
        eligibleCloudTargets: [cloudTarget],
      });
      assert.equal(unreconciled.reconciliationRequired, true);
      assert.equal(unreconciled.dispatchBlocked, true);
      assert.equal(unreconciled.recoveryAction, 'reconcile_external_state_first');
      assert.ok(unreconciled.choices.every((c) => !c.available && c.blockedCode === 'RECONCILIATION_REQUIRED_BEFORE_HANDOFF'));
    });

    // ── Case 3: Refusal Proofs (local_only, ambient authority, same-provider review, preview drift) ──
    await check('3. Refusal proofs: local_only cloud block, ambient authority block, same-provider review block, and preview drift block', () => {
      const src: SessionCapabilityDeclaration = {
        runtimeId: 'claude-cli',
        model: 'claude-opus',
        supportsNativeResume: true,
        supportsContextRebuild: true,
        supportsToolCalling: true,
        supportsIsolatedWorktree: true,
        isLocalOnly: false,
        billingMode: 'subscription_cli',
      };
      const cloudTarget: SessionCapabilityDeclaration = {
        runtimeId: 'codex-cli',
        model: 'gpt-6.3',
        supportsNativeResume: true,
        supportsContextRebuild: true,
        supportsToolCalling: true,
        supportsIsolatedWorktree: true,
        isLocalOnly: false,
        billingMode: 'metered_api',
      };

      // 3a. local_only refuses cloud export with 0 outbound transfer
      assert.throws(
        () => buildHandoffPreview({
          projectId: 'proj_priv',
          operationId: 'op_priv',
          workUnitId: 'wu_priv',
          threadId: 'thr_priv',
          purpose: 'continue_work',
          localOnly: true,
          sourceAgentId: 'backend',
          targetAgentId: 'backend',
          source: { ...src, isLocalOnly: true, billingMode: 'free_local' },
          target: cloudTarget,
          baseCommitSha: 'abc',
          lastTestedTreeSha256: null,
          structuredBrief: 'Private local repo',
          fileExcerpts: [{ relativePath: 'src/secret.ts', excerpt: 'private logic' }],
          acceptanceCheckIds: ['unit'],
          estimatedTargetCostUsd: 0.05,
        }),
        (err: unknown) => err instanceof WorkerHandoffError && err.code === 'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED' && err.status === 403,
      );

      // 3b. Any attempt to inherit tokens / wallet grants / hidden CoT / unspent permissions fails closed
      for (const flag of ['inheritTokens', 'inheritWalletGrants', 'inheritHiddenReasoning', 'inheritPermissions'] as const) {
        assert.throws(
          () => buildHandoffPreview({
            projectId: 'proj_1',
            operationId: 'op_1',
            workUnitId: 'wu_1',
            threadId: 'thr_1',
            purpose: 'continue_work',
            localOnly: false,
            sourceAgentId: 'backend',
            targetAgentId: 'backend',
            source: src,
            target: cloudTarget,
            baseCommitSha: 'abc',
            lastTestedTreeSha256: null,
            structuredBrief: 'Test',
            fileExcerpts: [],
            acceptanceCheckIds: [],
            estimatedTargetCostUsd: 0,
            [flag]: true,
          }),
          (err: unknown) => err instanceof WorkerHandoffError && err.code === 'AMBIENT_AUTHORITY_INHERITANCE_BLOCKED',
        );
      }

      // 3c. Cross-provider review refuses same agent OR same runtime+model
      assert.throws(
        () => buildHandoffPreview({
          projectId: 'proj_1',
          operationId: 'op_1',
          workUnitId: 'wu_1',
          threadId: 'thr_1',
          purpose: 'cross_provider_review',
          localOnly: false,
          sourceAgentId: 'backend',
          targetAgentId: 'backend',
          source: src,
          target: cloudTarget,
          baseCommitSha: 'abc',
          lastTestedTreeSha256: null,
          structuredBrief: 'Review',
          fileExcerpts: [],
          acceptanceCheckIds: [],
          estimatedTargetCostUsd: 0,
        }),
        (err: unknown) => err instanceof WorkerHandoffError && err.code === 'SAME_PROVIDER_REVIEW_REFUSED',
      );

      // Distinct reviewer + provider succeeds and reports billing mode change + zero ambient authority
      const reviewPrev = buildHandoffPreview({
        projectId: 'proj_1',
        operationId: 'op_1',
        workUnitId: 'wu_1',
        threadId: 'thr_1',
        purpose: 'cross_provider_review',
        localOnly: false,
        sourceAgentId: 'backend',
        targetAgentId: 'security',
        source: src,
        target: cloudTarget,
        baseCommitSha: 'abc',
        lastTestedTreeSha256: null,
        structuredBrief: 'Review auth guard',
        fileExcerpts: [{ relativePath: 'src/auth.ts', excerpt: 'const k = "ghp_123456789012345678901234567890123456";' }],
        acceptanceCheckIds: ['sec-test'],
        estimatedTargetCostUsd: 0.03,
      });
      assert.equal(reviewPrev.billingDelta.billingModeChanged, true);
      assert.equal(reviewPrev.ambientAuthorityBoundary.inheritedHiddenReasoning, false);
      assert.deepEqual(reviewPrev.ambientAuthorityBoundary.inheritedTokens, []);
      assert.equal(reviewPrev.redactedExcerpts[0].redacted, true);
      assert.ok(!reviewPrev.redactedExcerpts[0].excerpt.includes('ghp_123456789012345678901234567890123456'));

      // 3d. Preview digest drift and confirmed:false fail closed
      assert.throws(
        () => authorizeWorkerHandoff(reviewPrev, { confirmed: false, previewDigest: reviewPrev.previewDigest, authorizedBy: 'owner' }),
        (err: unknown) => err instanceof WorkerHandoffError && err.code === 'HANDOFF_APPROVAL_REQUIRED',
      );
      assert.throws(
        () => authorizeWorkerHandoff(reviewPrev, { confirmed: true, previewDigest: '0'.repeat(64), authorizedBy: 'owner' }),
        (err: unknown) => err instanceof WorkerHandoffError && err.code === 'HANDOFF_PREVIEW_DRIFT',
      );
    });

    // ── Case 4: Real Disposable Repo Repair Across Handoff + Independent AOS Verification + Stale Worker Fencing ──
    await check('4. Disposable repo mid-task interruption -> Desktop HTTP handoff preview/commit -> second worker repair verified by AOS + stale worker fenced', async () => {
      const repoDir = join(scratch, 'handoff-repo');
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      git(repoDir, ['init', '-b', 'main']);
      git(repoDir, ['config', 'user.email', 'test@agent-os-protocol.local']);
      git(repoDir, ['config', 'user.name', 'Agent OS Test']);
      writeFileSync(join(repoDir, 'src', 'calc.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
      writeFileSync(
        join(repoDir, 'test.mjs'),
        "import assert from 'node:assert/strict'; import { add } from './src/calc.mjs'; assert.equal(add(4, 5), 9); console.log('CALC_OK');\n",
        'utf8',
      );
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'chore: initial failing calc']);
      const baseSha = git(repoDir, ['rev-parse', 'HEAD']);

      const stateDir = join(scratch, 'desktop-state');
      mkdirSync(stateDir, { recursive: true });
      const manager = new ThreadWorkbenchManager({ stateFile: join(stateDir, 'threads.json') });
      const store = new DesktopProjectStore({ stateFile: join(stateDir, 'projects.json') });
      const created = store.createProject(
        {
          workspaceDir: repoDir,
          name: 'Quota Handoff Repair',
          goal: 'Fix calc.mjs after worker 1 hits quota',
          ownerId: 'owner-local',
          bossAgentId: 'backend',
          selectedRosterIds: ['backend', 'frontend', 'security'],
        },
        manager,
      );
      const projectId = created.project.project_id;
      const disp = store.dispatchWorkUnit(repoDir, projectId, manager, {
        actorId: 'owner-local',
        idempotencyKey: 'p49-handoff-1',
        node: {
          work_unit_id: 'wu-calc-fix',
          title: 'Repair add()',
          description: 'Fix subtraction typo in calc.mjs',
          deliverable_kind: 'code_repo',
          assignee_agent_id: 'backend',
          reviewer_agent_id: 'security',
          depends_on: [],
          target_paths: ['src/calc.mjs'],
          acceptance_checks: ['calc-unit'],
          billing_mode: 'free_local',
          local_only: false,
          estimated_cost_usd: 0,
        },
        repoSha: baseSha,
        worktree: null,
      });
      const opId = disp.outbox.operation_id;
      const staleRevision = disp.outbox.assignment_revision;
      const staleLease = disp.outbox.lease_token;

      // Boot loopback HTTP server wrapping handleDesktopProjectRoutes with operator pairing check
      const server = createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const ctx: PanelRouteContext = {
          req,
          res,
          method: req.method || 'GET',
          path: url.pathname,
          url,
          sendJson: (r, d, s = 200) => sendJson(r, d, s),
          parseBody: () => parseBody(req),
        } as unknown as PanelRouteContext;
        const handled = await handleDesktopProjectRoutes(ctx, {
          projectStore: store,
          threadManager: manager,
          getActiveWorkspaceDir: () => repoDir,
          operator: {
            isOperatorBrowserRequest: (r: IncomingMessage) => r.headers['x-agent-os-operator-session'] === 'paired-ok',
            hasOperatorSession: (r: IncomingMessage) => r.headers['x-agent-os-operator-session'] === 'paired-ok',
            status: () => ({ paired: true, expiresAt: null, sessions: 1 }),
          } as any,
          getOperatorIdentity: () => 'owner-local',
        });
        if (!handled) sendJson(res, { error: 'Not found' }, 404);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as { port: number }).port;
      const base = `http://127.0.0.1:${port}`;
      const authHeaders = { 'content-type': 'application/json', 'x-agent-os-operator-session': 'paired-ok' };

      try {
        // Unpaired caller must fail closed (403)
        const unauthRes = await fetch(`${base}/api/workbench/projects/${projectId}/outbox/${opId}/handoff-preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target_agent_id: 'security', target: { runtimeId: 'local-ollama', isLocalOnly: true, billingMode: 'free_local' } }),
        });
        assert.equal(unauthRes.status, 403, 'Unpaired caller must be refused');

        // Recovery endpoint returns 3 explicit choices & unavailable quota reset
        const recRes = await fetch(`${base}/api/workbench/projects/${projectId}/outbox/${opId}/recovery`, { headers: authHeaders });
        assert.equal(recRes.status, 200);
        const recJson = (await recRes.json()) as { ok: boolean; recovery: { choices: Array<{ id: string }>; quotaWindow: { freshness: string } } };
        assert.equal(recJson.ok, true);
        assert.deepEqual(recJson.recovery.choices.map((c) => c.id), ['wait_for_reset', 'continue_locally', 'review_another_provider']);
        assert.equal(recJson.recovery.quotaWindow.freshness, 'unavailable');

        // Preview cross-provider handoff to a local runtime (0 outbound bytes) for a distinct worker ('frontend')
        const prevRes = await fetch(`${base}/api/workbench/projects/${projectId}/outbox/${opId}/handoff-preview`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            purpose: 'continue_work',
            target_agent_id: 'frontend',
            target: { runtimeId: 'local-roster', isLocalOnly: true, billingMode: 'free_local' },
            file_excerpts: [{ relativePath: 'src/calc.mjs', excerpt: readFileSync(join(repoDir, 'src', 'calc.mjs'), 'utf8') }],
          }),
        });
        assert.equal(prevRes.status, 200);
        const prevJson = (await prevRes.json()) as { ok: boolean; preview: { previewDigest: string; filesLeavingDevice: string[]; totalOutboundBytes: number } };
        assert.equal(prevJson.ok, true);
        assert.deepEqual(prevJson.preview.filesLeavingDevice, []);
        assert.equal(prevJson.preview.totalOutboundBytes, 0);

        // Attempting to commit a handoff onto the unit's own reviewer ('security') must fail closed (403 SELF_REVIEW_FORBIDDEN)
        const selfRevPrevRes = await fetch(`${base}/api/workbench/projects/${projectId}/outbox/${opId}/handoff-preview`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            purpose: 'continue_work',
            target_agent_id: 'security',
            target: { runtimeId: 'local-roster', isLocalOnly: true, billingMode: 'free_local' },
            file_excerpts: [{ relativePath: 'src/calc.mjs', excerpt: readFileSync(join(repoDir, 'src', 'calc.mjs'), 'utf8') }],
          }),
        });
        assert.equal(selfRevPrevRes.status, 200);
        const selfRevPrevJson = (await selfRevPrevRes.json()) as { preview: { previewDigest: string } };
        const selfRevCommit = await fetch(`${base}/api/workbench/projects/${projectId}/outbox/${opId}/handoff-commit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            confirmed: true,
            preview_digest: selfRevPrevJson.preview.previewDigest,
            expected_assignment_revision: staleRevision,
          }),
        });
        assert.equal(selfRevCommit.status, 403, 'Reassigning assignee onto reviewer must fail closed (SELF_REVIEW_FORBIDDEN)');

        // Re-preview for 'frontend' and commit digest-pinned handoff -> bumps assignment_revision
        const prevRes2 = await fetch(`${base}/api/workbench/projects/${projectId}/outbox/${opId}/handoff-preview`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            purpose: 'continue_work',
            target_agent_id: 'frontend',
            target: { runtimeId: 'local-roster', isLocalOnly: true, billingMode: 'free_local' },
            file_excerpts: [{ relativePath: 'src/calc.mjs', excerpt: readFileSync(join(repoDir, 'src', 'calc.mjs'), 'utf8') }],
          }),
        });
        assert.equal(prevRes2.status, 200);
        const prevJson2 = (await prevRes2.json()) as { preview: { previewDigest: string } };

        const commitRes = await fetch(`${base}/api/workbench/projects/${projectId}/outbox/${opId}/handoff-commit`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            confirmed: true,
            preview_digest: prevJson2.preview.previewDigest,
            expected_assignment_revision: staleRevision,
          }),
        });
        assert.equal(commitRes.status, 201);
        const commitJson = (await commitRes.json()) as { ok: boolean; handoff: { handoffId: string }; outbox: { assignment_revision: number; assignee_agent_id: string } };
        assert.equal(commitJson.ok, true);
        assert.equal(commitJson.outbox.assignee_agent_id, 'frontend');
        assert.ok(commitJson.outbox.assignment_revision > staleRevision);

        const replay = await fetch(`${base}/api/workbench/projects/${projectId}/outbox/${opId}/handoff-commit`, {
          method: 'POST', headers: authHeaders,
          body: JSON.stringify({ confirmed: true, preview_digest: prevJson2.preview.previewDigest,
            expected_assignment_revision: commitJson.outbox.assignment_revision }),
        });
        assert.equal(replay.status, 409);
        // Late report from interrupted worker 1 with stale revision/lease MUST be fenced (409 WORK_UNIT_FENCED)
        assert.throws(
          () => store.reportOutboxResult(repoDir, projectId, manager, {
            operationId: opId,
            expectedAssignmentRevision: staleRevision,
            leaseToken: staleLease,
            actorAgentId: 'backend',
            status: 'completed',
            resultId: 'late-stale-result',
            summary: 'Late stale attempt',
          }),
          (err: unknown) => err instanceof Error && ((err as { code?: string }).code === 'WORK_UNIT_FENCED' || err.message.includes('fenced') || err.message.includes('Stale worker')),
        );

        // Isolated verifier fixture. The Phase 48 project route integration also exercises
        // the complete interrupted operator-owned editor path under native confinement.
        writeFileSync(join(repoDir, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
        const verifier: TaskVerifierContract = {
          id: 'calc-unit',
          kind: 'command',
          description: 'Run node test.mjs',
          command: process.execPath,
          args: ['test.mjs'],
          timeoutMs: 10_000,
          required: true,
        };
        const aosCheck = runIndependentWorktreeVerifiers({
          taskId: disp.outbox.task_id,
          worktreeDir: repoDir,
          verifiers: [verifier],
        });
        assert.equal(aosCheck.passed, true);
        assert.equal(aosCheck.provenance, 'aos_verified');

        // Revoke handoff record cleanly via Desktop API
        const revRes = await fetch(`${base}/api/workbench/projects/${projectId}/outbox/${opId}/handoff-revoke`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ handoff_id: commitJson.handoff.handoffId, reason: 'task_done' }),
        });
        assert.equal(revRes.status, 200);
        const revJson = (await revRes.json()) as { ok: boolean; handoff: { revokedAt: string | null } };
        assert.ok(revJson.handoff.revokedAt);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    // ── Case 5: Hosted Project Recovery & Handoff Preview Enforce 6-Role RBAC & local_only ──
    await check('5. Hosted Project recovery & handoff-preview routes enforce 6-role RBAC (Guest denied 403) and local_only refusal', async () => {
      const dbPath = join(scratch, 'hosted-p49.sqlite');
      const store = new SqliteLobbyStore(dbPath);
      const ownerDid = 'did:ccd:testnet:4OwnerP49111111111111111111111111111111111111';
      const guestDid = 'did:ccd:testnet:4GuestP49111111111111111111111111111111111111';
      const lobbyId = 'lobby-p49';
      const nowIso = new Date().toISOString();
      await store.createLobby({
        lobby_id: lobbyId,
        org_id: 'org_p49',
        name: 'Phase 49 Lobby',
        created_at: nowIso,
        updated_at: nowIso,
        created_by: ownerDid,
        connected_agent_ids: [],
        message_seq: 0,
        status: 'active',
        visibility: 'private',
      });
      await store.addMember({
        id: 'mem_owner_p49',
        lobby_id: lobbyId,
        identity_ref: ownerDid,
        role: 'owner',
        status: 'active',
      });
      await store.addMember({
        id: 'mem_guest_p49',
        lobby_id: lobbyId,
        identity_ref: guestDid,
        role: 'guest',
        status: 'active',
      });
      for (const agentId of ['backend', 'frontend', 'security']) {
        await store.addAgent(lobbyId, {
          agent_id: agentId,
          display_name: agentId,
          role: agentId === 'backend' ? 'boss_agent' : 'agent',
          participant_type: 'cli_agent',
          status: 'idle',
          current_work: '',
          agent_role: agentId,
          is_boss: agentId === 'backend',
          registered_at: nowIso,
          last_seen: nowIso,
        });
      }
      const hosted = await startLobbyServer({ port: 0, store });
      try {
        const base = `http://127.0.0.1:${hosted.port}`;
        const ownerToken = issueSessionToken(ownerDid, lobbyId);
        const guestToken = issueSessionToken(guestDid, lobbyId);

        // Create private local_only-capable project & dispatch a docs_text outbox unit
        const createRes = await fetch(`${base}/api/v1/agent-lobby/lobbies/${lobbyId}/projects`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({
            name: 'Hosted Handoff Check',
            goal: 'Verify RBAC and local_only handoff preview',
            boss_agent_id: 'backend',
            selected_roster_ids: ['backend', 'frontend', 'security'],
          }),
        });
        assert.equal(createRes.status, 201);
        const createJson = (await createRes.json()) as { project: { project_id: string } };
        const projectId = createJson.project.project_id;

        const dispRes = await fetch(`${base}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectId}/dispatch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({
            idempotency_key: 'hosted-p49-1',
            node: {
              work_unit_id: 'wu-hosted-doc',
              title: 'Draft policy note',
              description: 'Draft release note',
              deliverable_kind: 'docs_text',
              assignee_agent_id: 'backend',
              reviewer_agent_id: 'security',
              depends_on: [],
              target_paths: ['docs/note.md'],
              acceptance_checks: [],
              billing_mode: 'free_local',
              local_only: true,
              estimated_cost_usd: 0,
            },
          }),
        });
        assert.equal(dispRes.status, 201);
        const dispJson = (await dispRes.json()) as { outbox: { operation_id: string } };
        const opId = dispJson.outbox.operation_id;

        // Guest denied 403 on recovery & handoff-preview
        const guestRec = await fetch(`${base}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectId}/outbox/${opId}/recovery`, {
          headers: { authorization: `Bearer ${guestToken}` },
        });
        assert.equal(guestRec.status, 403, 'Guest must be denied Hosted outbox recovery');

        const guestPrev = await fetch(`${base}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectId}/outbox/${opId}/handoff-preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${guestToken}` },
          body: JSON.stringify({ target_agent_id: 'frontend', target: { runtimeId: 'codex-cli', isLocalOnly: true, billingMode: 'free_local' } }),
        });
        assert.equal(guestPrev.status, 403, 'Guest must be denied Hosted handoff preview');

        // Owner sees honest recovery state with cloud target blocked for local_only
        const ownerRec = await fetch(`${base}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectId}/outbox/${opId}/recovery`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        });
        assert.equal(ownerRec.status, 200);
        const ownerRecJson = (await ownerRec.json()) as { ok: boolean; recovery: { choices: Array<{ id: string; available: boolean; blockedCode?: string }> } };
        assert.equal(ownerRecJson.recovery.choices[2].blockedCode, 'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED');

        // Owner attempting cloud handoff on local_only unit fails closed 403
        const ownerCloud = await fetch(`${base}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${projectId}/outbox/${opId}/handoff-preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({
            target_agent_id: 'frontend',
            target: { runtimeId: 'codex-cli', isLocalOnly: true, billingMode: 'free_local' },
          }),
        });
        assert.equal(ownerCloud.status, 403);
        const ownerCloudJson = (await ownerCloud.json()) as { code: string };
        assert.equal(ownerCloudJson.code, 'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED');
      } finally {
        await hosted.close();
        store.close();
      }
    });
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\nPhase 49 Sprint 49.0.1 Summary: ${passed} passed, ${failed} failed.\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
