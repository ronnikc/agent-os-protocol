#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 48 / Sprint 48.0.2 Verification Gate (`verify-phase48-worktree-execution.ts`):
 * - Case 1: Failing -> Passing real repair inside an isolated Git worktree with unrelated dirty
 *   file preserved byte-identical in primary checkout; AOS independent verifier fails before edit
 *   and passes after edit with `provenance: 'aos_verified'` bound to exact `tested_tree_sha256`.
 * - Case 2: Text-only worker stays strictly `draft_proposal`; attempting `isolated_worktree`
 *   refuses cleanly (`409 WORKTREE_EDIT_CAPABILITY_REQUIRED`).
 * - Case 3: Caller boolean refusal: `POST .../report` supplying `verified_tests_passed: true`
 *   without AOS verdicts records `worker_reported` only and cannot unlock authoritative readiness
 *   or `isolated_worktree` completion (`409 VERIFICATION_REQUIRED`).
 * - Case 4: Mid-run cancel kills child process tree cleanly and fences late reports (`409 WORK_UNIT_FENCED`);
 *   path escape outside worktree (`PATH_SCOPE_DENIED`) and spend overrun (`SPEND_CAP_EXCEEDED`) fail closed.
 * - Case 5: Legacy `v7.0.0` store fixture carrying `verified_tests_passed: true` migrates losslessly
 *   with `verification_provenance: 'legacy_worker_reported'` (never silently promoted to `'aos_verified'`).
 * - Case 6: Desktop & Hosted UI clarity verification (explicit Isolated worktree vs Draft proposal
 *   badges, provenance tags, and Hosted `PROJECT_WORKTREE_REQUIRED` worker explanation).
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DesktopProjectError,
  DesktopProjectStore,
  ThreadWorkbenchManager,
  assertPathWithinWorktreeScope,
  describeHostedCodeUnitExecutors,
  hasAuthoritativeTestVerification,
  runIndependentWorktreeVerifiers,
  type ProjectOutboxRecord,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import { createTaskWorktree } from '../../packages/relay/src/worktree-manager.js';
import { stopRuns, isRunning } from './panel-routes/desktop-execution.js';
import {
  cancelActiveWorktreeRun,
  startProjectWorktreeExecution,
  type WorktreeEditingProfile,
} from './panel-routes/desktop-project-execution.js';
import { handleDesktopProjectRoutes } from './panel-routes/desktop-project-routes.js';
// @ts-expect-error Browser ESM module
import { renderProjectsWorkspace } from '../../apps/lobby-web/panel/hosted-projects-view.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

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

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function initDisposableRepo(repoDir: string): { dirtyFilePath: string; dirtyOriginalContent: string } {
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@agent-os-protocol.local']);
  git(repoDir, ['config', 'user.name', 'Agent OS Test']);

  writeFileSync(
    join(repoDir, 'src', 'math.mjs'),
    `// Deliberately buggy add() for Phase 48 Anchor Test B\nexport function add(a, b) {\n  return a - b;\n}\n`,
    'utf8',
  );
  writeFileSync(
    join(repoDir, 'test.mjs'),
    `import assert from 'node:assert/strict';\nimport { add } from './src/math.mjs';\nassert.equal(add(2, 3), 5, 'add(2, 3) must equal 5');\nconsole.log('TEST_PASS');\n`,
    'utf8',
  );
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: initial failing test fixture']);

  // Create an unrelated dirty local file in primary checkout that MUST remain byte-identical!
  const dirtyFilePath = join(repoDir, 'LOCAL_UNCOMMITTED_NOTES.txt');
  const dirtyOriginalContent = 'Owner private scratchpad — MUST NEVER BE TOUCHED BY WORKTREE RUNNER\n';
  writeFileSync(dirtyFilePath, dirtyOriginalContent, 'utf8');
  return { dirtyFilePath, dirtyOriginalContent };
}

async function main() {
  console.log('\n=== Phase 48 Sprint 48.0.2 — Isolated Worktree Execution & Independent AOS Test Provenance ===\n');
  const scratch = mkdtempSync(join(tmpdir(), 'aos-p48-s2-'));

  try {
    const repoDir = join(scratch, 'disposable-repo');
    const { dirtyFilePath, dirtyOriginalContent } = initDisposableRepo(repoDir);
    const stateDir = join(scratch, 'state');
    mkdirSync(stateDir, { recursive: true });

    const manager = new ThreadWorkbenchManager({ stateFile: join(stateDir, 'threads.json') });
    const store = new DesktopProjectStore({ stateFile: join(stateDir, 'projects.json') });

    const created = store.createProject(
      {
        workspaceDir: repoDir,
        name: 'Anchor Test B — Isolated Math Repair',
        goal: 'Fix add(a,b) in an isolated worktree and verify independently',
        ownerId: 'owner-desktop',
        selectedRosterIds: ['worker-dev', 'reviewer-qa'],
        bossAgentId: 'reviewer-qa',
        limits: { maxActiveWorkers: 8, maxConcurrentWorktrees: 8, maxChildThreads: 16 },
      },
      manager,
    );
    const projectId = created.project.project_id;

    const dispatched = store.dispatchWorkUnit(repoDir, projectId, manager, {
      actorId: 'owner-desktop',
      idempotencyKey: 's48-02-math-fix',
      node: {
        work_unit_id: 'unit-fix-add',
        title: 'Repair add() implementation',
        description: 'Fix subtraction typo in src/math.mjs',
        deliverable_kind: 'code_repo',
        assignee_agent_id: 'worker-dev',
        reviewer_agent_id: 'reviewer-qa',
        depends_on: [],
        target_paths: ['src/math.mjs'],
        acceptance_checks: ['node test.mjs'],
        billing_mode: 'free_local',
        local_only: true,
        estimated_cost_usd: 0,
      },
      worktree: null,
    });

    const wtInfo = await createTaskWorktree(repoDir, dispatched.outbox.task_id, dispatched.outbox.work_unit_id);
    const preparedOp = store.settleProjectWorktree(dispatched.outbox, manager, {
      branch: wtInfo.branch,
      worktreePath: wtInfo.worktreePath,
    });

    const verifierContract: TaskVerifierContract = {
      id: 'math-unit-test',
      kind: 'command',
      description: 'Verify add(2, 3) === 5 via node test.mjs',
      command: process.execPath,
      args: ['test.mjs'],
      timeoutMs: 10_000,
      required: true,
    };

    await check('1. Failing -> Passing real repair inside isolated worktree with aos_verified provenance & untouched dirty primary checkout', async () => {
      // Independent AOS verifier MUST FAIL before edit
      const preCheck = runIndependentWorktreeVerifiers({
        taskId: preparedOp.task_id,
        worktreeDir: wtInfo.worktreePath,
        verifiers: [verifierContract],
      });
      assert.equal(preCheck.passed, false, 'Baseline test in worktree MUST fail before repair');
      assert.equal(preCheck.provenance, 'aos_verified');

      const editingProfile: WorktreeEditingProfile = {
        profileId: 'local-tool-harness-v1',
        kind: 'tool_harness',
        label: 'Local Tool Harness (Isolated Worktree)',
        modelId: 'local-coder',
        localOnlyCapable: true,
        estimatedCostUsd: 0,
        runEdit: async ({ assertScopedPath }) => {
          const target = assertScopedPath('src/math.mjs');
          writeFileSync(
            target,
            `// Repaired by isolated worktree worker\nexport function add(a, b) {\n  return a + b;\n}\n`,
            'utf8',
          );
          return { summary: 'Fixed add(a, b) operator from - to +.', editedPaths: ['src/math.mjs'] };
        },
      };

      const res = await startProjectWorktreeExecution({
        workspaceDir: repoDir,
        projectId,
        operationId: preparedOp.operation_id,
        expectedRevision: preparedOp.assignment_revision,
        profile: editingProfile,
        verifiers: [verifierContract],
        store,
        manager,
        getWorkspace: () => repoDir,
      });

      assert.equal(res.verification.passed, true, 'Independent AOS verifier MUST pass after repair');
      assert.equal(res.verification.provenance, 'aos_verified');
      assert.notEqual(res.verification.testedTreeSha256, preCheck.testedTreeSha256);
      assert.equal(res.outbox.execution_mode, 'isolated_worktree');
      assert.equal(res.outbox.status, 'in_review');
      assert.equal(res.outbox.evidence?.verification_provenance, 'aos_verified');
      assert.equal(res.outbox.tested_tree_sha256, res.verification.testedTreeSha256);
      assert.equal(hasAuthoritativeTestVerification(res.outbox.evidence, res.verification.testedTreeSha256), true);

      // Primary checkout dirty file & primary buggy math.mjs MUST remain completely untouched!
      assert.equal(readFileSync(dirtyFilePath, 'utf8'), dirtyOriginalContent);
      assert.ok(readFileSync(join(repoDir, 'src', 'math.mjs'), 'utf8').includes('return a - b;'));
    });

    await check('2. Text-only worker stays strictly draft_proposal and refuses isolated_worktree cleanly', async () => {
      const disp2 = store.dispatchWorkUnit(repoDir, projectId, manager, {
        actorId: 'owner-desktop',
        idempotencyKey: 's48-02-text-only-refusal',
        node: {
          work_unit_id: 'unit-text-only',
          title: 'Attempt worktree on text-only profile',
          description: 'Must refuse cleanly',
          deliverable_kind: 'code_repo',
          assignee_agent_id: 'worker-dev',
          reviewer_agent_id: 'reviewer-qa',
          depends_on: [],
          target_paths: ['src/other.mjs'],
          acceptance_checks: ['node test.mjs'],
          billing_mode: 'free_local',
          local_only: true,
          estimated_cost_usd: 0,
        },
        worktree: null,
      });
      const wt2 = await createTaskWorktree(repoDir, disp2.outbox.task_id, 'text-only');
      const op2 = store.settleProjectWorktree(disp2.outbox, manager, { branch: wt2.branch, worktreePath: wt2.worktreePath });
      assert.equal(op2.execution_mode ?? 'draft_proposal', 'draft_proposal');

      await assert.rejects(
        () =>
          startProjectWorktreeExecution({
            workspaceDir: repoDir,
            projectId,
            operationId: op2.operation_id,
            expectedRevision: op2.assignment_revision,
            profile: {
              profileId: 'text-only-llm',
              kind: 'text_only',
              label: 'Local Text-Only Model',
              modelId: 'llama-text',
              localOnlyCapable: true,
            },
            verifiers: [verifierContract],
            store,
            manager,
            getWorkspace: () => repoDir,
          }),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'WORKTREE_EDIT_CAPABILITY_REQUIRED' && err.status === 409,
      );
    });

    await check('3. Caller boolean refusal: POST .../report verified_tests_passed=true records worker_reported only and cannot unlock authoritative readiness', async () => {
      const disp3 = store.dispatchWorkUnit(repoDir, projectId, manager, {
        actorId: 'owner-desktop',
        idempotencyKey: 's48-02-caller-bool',
        node: {
          work_unit_id: 'unit-caller-bool',
          title: 'Untrusted caller boolean check',
          description: 'Verify caller booleans are never promoted to aos_verified',
          deliverable_kind: 'code_repo',
          assignee_agent_id: 'worker-dev',
          reviewer_agent_id: 'reviewer-qa',
          depends_on: [],
          target_paths: ['src/bool.mjs'],
          acceptance_checks: ['node test.mjs'],
          billing_mode: 'free_local',
          local_only: true,
          estimated_cost_usd: 0,
        },
        worktree: null,
      });
      const wt3 = await createTaskWorktree(repoDir, disp3.outbox.task_id, 'caller-bool');
      const op3 = store.settleProjectWorktree(disp3.outbox, manager, { branch: wt3.branch, worktreePath: wt3.worktreePath });

      const rep = store.reportOutboxResult(repoDir, projectId, manager, {
        operationId: op3.operation_id,
        expectedAssignmentRevision: op3.assignment_revision,
        leaseToken: op3.lease_token,
        actorAgentId: 'worker-dev',
        status: 'in_review',
        resultId: 'res-caller-bool-1',
        summary: 'Worker claims tests passed',
        outputDigest: createHash('sha256').update('self-claim').digest('hex'),
        verifiedTestsPassed: true,
      });
      assert.equal(rep.outbox.evidence?.verification_provenance, 'worker_reported');
      assert.equal(hasAuthoritativeTestVerification(rep.outbox.evidence), false, 'worker_reported MUST NOT unlock authoritative readiness');

      // Also prove an isolated_worktree unit refuses completion via raw caller boolean without aos_verified!
      const dispIso = store.dispatchWorkUnit(repoDir, projectId, manager, {
        actorId: 'owner-desktop',
        idempotencyKey: 's48-02-iso-bool-refusal',
        node: {
          work_unit_id: 'unit-iso-bool',
          title: 'Isolated worktree rejects unverified report completion',
          description: 'Must fail closed with VERIFICATION_REQUIRED',
          deliverable_kind: 'code_repo',
          assignee_agent_id: 'worker-dev',
          reviewer_agent_id: null,
          depends_on: [],
          target_paths: ['src/iso.mjs'],
          acceptance_checks: ['node test.mjs'],
          billing_mode: 'free_local',
          local_only: true,
          estimated_cost_usd: 0,
        },
        worktree: null,
      });
      const wtIso = await createTaskWorktree(repoDir, dispIso.outbox.task_id, 'iso-bool');
      const opIso = store.settleProjectWorktree(dispIso.outbox, manager, { branch: wtIso.branch, worktreePath: wtIso.worktreePath });
      const claimedIso = store.claimWorktreeExecution(repoDir, projectId, opIso.operation_id, opIso.assignment_revision, manager, {
        profileId: 'local-tool-harness-v1',
        modelId: 'local-coder',
        localOnlyCapable: true,
      });
      // Release session via failing AOS verification (passed: false -> status failed -> resume) or verify recordAosWorktreeVerification failed -> worker_reported complete refused
      const failedVer = store.recordAosWorktreeVerification(repoDir, projectId, manager, {
        operationId: claimedIso.op.operation_id,
        expectedAssignmentRevision: claimedIso.op.assignment_revision,
        leaseToken: claimedIso.op.lease_token,
        runId: claimedIso.runId,
        passed: false,
        testedTreeSha256: 'a'.repeat(64),
        verdicts: [],
        summary: 'AOS verifier failed',
      });
      const resumedIso = store.controlOutboxUnit(repoDir, projectId, {
        operationId: failedVer.outbox.operation_id,
        action: 'resume',
        expectedAssignmentRevision: failedVer.outbox.assignment_revision,
      });
      assert.throws(
        () =>
          store.reportOutboxResult(repoDir, projectId, manager, {
            operationId: resumedIso.operation_id,
            expectedAssignmentRevision: resumedIso.assignment_revision,
            leaseToken: resumedIso.lease_token,
            actorAgentId: 'worker-dev',
            status: 'completed',
            resultId: 'res-bypass-attempt',
            summary: 'Trying to mark completed with caller boolean',
            outputDigest: 'b'.repeat(64),
            verifiedTestsPassed: true,
          }),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'VERIFICATION_REQUIRED' && err.status === 409,
      );
    });

    await check('4. Mid-run cancel kills child process tree & fences late reports (409 WORK_UNIT_FENCED); path escape & spend overrun fail closed', async () => {
      // Path escape refusal
      assert.throws(
        () => assertPathWithinWorktreeScope(wtInfo.worktreePath, '../LOCAL_UNCOMMITTED_NOTES.txt', ['src/math.mjs']),
        /PATH_SCOPE_DENIED/,
      );
      assert.throws(
        () => assertPathWithinWorktreeScope(wtInfo.worktreePath, 'test.mjs', ['src/math.mjs']),
        /PATH_SCOPE_DENIED/,
      );

      // Spend overrun refusal before any side effects
      const dispCap = store.dispatchWorkUnit(repoDir, projectId, manager, {
        actorId: 'owner-desktop',
        idempotencyKey: 's48-02-spend-cap',
        node: {
          work_unit_id: 'unit-spend-cap',
          title: 'Zero-dollar cap test',
          description: 'Must refuse paid profile',
          deliverable_kind: 'code_repo',
          assignee_agent_id: 'worker-dev',
          reviewer_agent_id: 'reviewer-qa',
          depends_on: [],
          target_paths: ['src/cap.mjs'],
          acceptance_checks: ['node test.mjs'],
          billing_mode: 'free_local',
          local_only: true,
          estimated_cost_usd: 0,
        },
        worktree: null,
      });
      const wtCap = await createTaskWorktree(repoDir, dispCap.outbox.task_id, 'spend-cap');
      const opCap = store.settleProjectWorktree(dispCap.outbox, manager, { branch: wtCap.branch, worktreePath: wtCap.worktreePath });
      await assert.rejects(
        () =>
          startProjectWorktreeExecution({
            workspaceDir: repoDir,
            projectId,
            operationId: opCap.operation_id,
            expectedRevision: opCap.assignment_revision,
            profile: {
              profileId: 'paid-runner',
              kind: 'tool_harness',
              label: 'Paid Runner',
              modelId: 'paid-model',
              localOnlyCapable: true,
              estimatedCostUsd: 2.5,
              runEdit: async () => ({ summary: 'must never run' }),
            },
            verifiers: [verifierContract],
            store,
            manager,
            getWorkspace: () => repoDir,
          }),
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'SPEND_CAP_EXCEEDED' && err.status === 403,
      );

      // Mid-run cancel kills child process tree cleanly & fences late completion
      let childKilled = false;
      let emergencyStopped = false;
      const runPromise = startProjectWorktreeExecution({
        stateDir,
        workspaceDir: repoDir,
        projectId,
        operationId: opCap.operation_id,
        expectedRevision: opCap.assignment_revision,
        profile: {
          profileId: 'cancel-test-harness',
          kind: 'tool_harness',
          label: 'Cancel Test Harness',
          modelId: 'local-coder',
          localOnlyCapable: true,
          runEdit: async ({ registerChild, signal }) => {
            signal.addEventListener('abort', () => { emergencyStopped = true; }, { once: true });
            const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
              stdio: 'ignore',
              windowsHide: true,
            });
            registerChild(child);
            await new Promise<void>((resolveWait) => {
              child.once('exit', () => {
                childKilled = true;
                resolveWait();
              });
              signal.addEventListener('abort', () => resolveWait(), { once: true });
            });
            return { summary: 'Late completion must be fenced' };
          },
        },
        verifiers: [verifierContract],
        store,
        manager,
        getWorkspace: () => repoDir,
      });

      // Wait briefly for child spawn, then cancel via control + active process killer
      await new Promise((r) => setTimeout(r, 200));
      const boardMid = store.getProjectBoard(repoDir, projectId, manager);
      const activeOp = (boardMid.outbox as ProjectOutboxRecord[]).find((o) => o.operation_id === opCap.operation_id)!;
      store.controlOutboxUnit(repoDir, projectId, {
        operationId: activeOp.operation_id,
        action: 'cancel',
        expectedAssignmentRevision: activeOp.assignment_revision,
        reason: 'operator_cancelled_mid_run',
      });
      assert.equal(isRunning(stateDir, activeOp.runtime_session_id!), true);
      stopRuns(stateDir);
      assert.equal(emergencyStopped, true, 'Emergency Pause must interrupt isolated worktree commands');
      assert.equal(cancelActiveWorktreeRun(opCap.operation_id), true);

      await assert.rejects(
        () => runPromise,
        (err: unknown) => err instanceof DesktopProjectError && err.code === 'WORK_UNIT_FENCED' && err.status === 409,
      );
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(isRunning(stateDir, activeOp.runtime_session_id!), false);
      assert.equal(childKilled, true, 'Cancelled worktree child process must be terminated');
      assert.equal(readFileSync(dirtyFilePath, 'utf8'), dirtyOriginalContent, 'Primary dirty file must survive cancel untouched');
    });

    await check('5. Legacy v7.0.0 store fixture loads losslessly with legacy_worker_reported provenance', () => {
      const legacyFile = join(scratch, 'legacy-v700-projects.json');
      const v7Fixture = {
        schemaVersion: 3,
        projects: [created.project],
        idempotencyKeys: {},
        plans: [],
        outbox: [
          {
            ...preparedOp,
            operation_id: 'legacy-op-v700',
            execution_mode: undefined,
            evidence: {
              result_id: 'legacy-res-1',
              summary: 'v7.0.0 historical report',
              output_digest: 'c'.repeat(64),
              verified_tests_passed: true,
              reported_at: '2026-12-26T20:00:00Z',
            },
          },
        ],
        requests: [],
        consumedReceiptDigests: [],
        contextItems: [],
        forgeState: null,
      };
      writeFileSync(legacyFile, JSON.stringify(v7Fixture, null, 2), 'utf8');
      const legacyStore = new DesktopProjectStore({ stateFile: legacyFile });
      const b = legacyStore.getProjectBoard(repoDir, projectId, manager);
      const loaded = (b.outbox as ProjectOutboxRecord[]).find((o) => o.operation_id === 'legacy-op-v700');
      assert.ok(loaded, 'Legacy v7.0.0 outbox record must be preserved');
      assert.equal(loaded.execution_mode, 'draft_proposal');
      assert.equal(loaded.evidence?.verified_tests_passed, true);
      assert.equal(loaded.evidence?.verification_provenance, 'legacy_worker_reported');
      assert.equal(hasAuthoritativeTestVerification(loaded.evidence), false, 'Legacy record must NEVER be silently upgraded to aos_verified');
    });

    await check('6. Desktop & Hosted UI clarity: explicit mode badges, provenance labels & Hosted code_repo executor guidance', async () => {
      // Verify Hosted rendering includes capability_reason & provenance pills with zero inline handlers
      const execMeta = describeHostedCodeUnitExecutors({
        deliverable_kind: 'code_repo',
        requires_worktree: true,
        local_only: false,
        assignee_agent_id: 'worker-dev',
      });
      assert.ok(execMeta.capability_reason?.includes('PROJECT_WORKTREE_REQUIRED'));
      assert.equal(execMeta.eligible_executors.some((e) => e.eligible && e.kind === 'desktop_worktree_cli'), false);

      const hostedHtml = renderProjectsWorkspace({
        projects: [created.project],
        activeProjectId: projectId,
        projectSubView: 'dag',
        activeProjectBoard: {
          project: created.project,
          permissions: { can_manage: true, can_write: true },
          outbox: [
            {
              ...preparedOp,
              execution_mode: 'draft_proposal',
              eligible_executors: execMeta.eligible_executors,
              capability_reason: execMeta.capability_reason,
              evidence: {
                result_id: 'r1',
                summary: 'Caller test report',
                output_digest: 'd'.repeat(64),
                verified_tests_passed: true,
                verification_provenance: 'worker_reported',
                reported_at: new Date().toISOString(),
              },
            },
          ],
          child_threads: [],
          requests: [],
          completion_readiness: { ready: false, blocking_work_units: ['unit-fix-add'], blocking_requests: [] },
        },
      });
      assert.ok(hostedHtml.includes('PROJECT_WORKTREE_REQUIRED'));
      assert.ok(hostedHtml.includes('Draft proposal'));
      assert.ok(hostedHtml.includes('Unverified worker report'));
      assert.ok(!/\son(?:click|change|input|submit)=/i.test(hostedHtml), 'Hosted HTML must remain strict-CSP safe');

      // Verify Desktop HTTP route rejects unconfigured profile as text-only cleanly
      const srv = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        const parseBody = async () => {
          for await (const c of req) chunks.push(Buffer.from(c));
          return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        };
        const handled = await handleDesktopProjectRoutes(
          {
            method: req.method || 'GET',
            path: new URL(req.url || '/', 'http://127.0.0.1').pathname,
            req,
            res,
            parseBody,
            sendJson: (r: any, data: unknown, status = 200) => {
              r.writeHead(status, { 'content-type': 'application/json' });
              r.end(JSON.stringify(data));
            },
          } as any,
          {
            projectStore: store,
            threadManager: manager,
            getActiveWorkspaceDir: () => repoDir,
            operator: { isOperatorBrowserRequest: () => true, isOperatorRequest: () => true } as any,
          },
        );
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
      try {
        const addr = srv.address() as { port: number };
        const endpoint = 'http://127.0.0.1:' + addr.port + '/api/workbench/projects/' + projectId + '/outbox/' + preparedOp.operation_id;
        const post = (action: string, body: Record<string, unknown>) => fetch(endpoint + '/' + action, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        const revision = { expected_assignment_revision: preparedOp.assignment_revision + 1 };
        const supplied = await post('verify', { ...revision, verifiers: [verifierContract] });
        assert.equal(supplied.status, 409);
        const unsupported = await post('execute-worktree', { ...revision, confirmed: true, profile_id: 'unconfigured' });
        assert.equal(unsupported.status, 409);
        assert.equal((await unsupported.json() as { code: string }).code, 'WORKTREE_EDIT_CAPABILITY_REQUIRED');
        const resp = await post('verify', revision);
        assert.equal(resp.status, 200);
        const verifyBody = (await resp.json()) as { verification: { passed: boolean; provenance: string } };
        assert.equal(verifyBody.verification.passed, true);
        assert.equal(verifyBody.verification.provenance, 'aos_verified');
        const before = store.getProjectBoard(repoDir, projectId, manager).outbox;
        assert.equal((await post('publish-draft-pr', { ...revision, head_sha: 'a'.repeat(40) })).status, 409);
        assert.deepEqual(store.getProjectBoard(repoDir, projectId, manager).outbox, before);
        writeFileSync(join(wtInfo.worktreePath, 'src/math.mjs'), '// content changed after tests');
        assert.equal((await post('verify', revision)).status, 409);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }

      // Verify Desktop React view source includes explicit mode + provenance UI labels
      const deskSrc = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'ProjectsWorkspaceView.tsx'), 'utf8');
      assert.ok(deskSrc.includes('Isolated worktree'));
      assert.ok(deskSrc.includes('Draft proposal'));
      assert.ok(deskSrc.includes('AOS verified'));
      assert.ok(deskSrc.includes('Unverified worker report'));
    });
  } finally {
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    } catch {
      // best effort cleanup
    }
  }

  console.log(`\nPhase 48 Sprint 48.0.2 Summary: ${passed} passed, ${failed} failed.\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
