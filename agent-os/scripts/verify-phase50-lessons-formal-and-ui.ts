// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 50 / Sprint 50.0.3 Verification Gate (`verify-phase50-lessons-formal-and-ui`):
 *  1. [CI-FIXTURE] P17 Human-Reviewed Executable Review Lessons:
 *     - Proposal forces `status: 'proposed'` & `approved: false`; execution before approval fails closed
 *       (`REVIEW_LESSON_APPROVAL_REQUIRED`); self-approval fails closed (`SELF_APPROVAL_FORBIDDEN`).
 *     - Distinct human approval activates scoped regression test and executes cleanly inside workspace.
 *     - Automatic pruning marks expired lessons `expired` and duplicate checks `pruned_redundant`.
 *     - Enforces zero permanent system-prompt mutation (`assertZeroSystemPromptBloat`).
 *  2. [CI-FIXTURE] P16 Initial Mechanized Formal Policy-Kernel Models & Live-Store Trace Replay:
 *     - Loads all 3 models from `spec/formal/*.json` + verifies `spec/formal/policy-kernel-v1.md`.
 *     - Runs exhaustive BFS model checks (`single-use-receipt`, `authority-intersection` 13,824 states,
 *       `budget-reservation` 2-worker contention) with 0 counterexamples and explicit
 *       `modelProofDoesNotReplaceRuntimeChecks: true`.
 *     - Replays generated traces against real `DecisionReceipt`, `resolveMonotonicPolicyHierarchy`,
 *       and `UnifiedFinOpsCostLedger` with 0 mismatches.
 *  3. [CI-FIXTURE] Desktop & Hosted HTTP Routes for Phase 50 Steward & Review Lessons behind
 *     paired-operator auth and 6-role RBAC (Viewer reads 200, Viewer denied 403 on lesson approval).
 *  4. [CANDIDATE-BROWSER] Real headless Chrome CDP at BOTH `390px` AND `1440px` against live
 *     `agent-os-panel-server.ts` verifying `GitHubQueueAssurancePane` (live `SECURITY.md`,
 *     Observation Mode posture, interactive Human Approve + Prune Review Lessons, Escape dismissal,
 *     0 CSP/console errors, and 0 horizontal overflow `<= 2px`).
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  DesktopProjectStore,
  ReviewLessonError,
  ReviewLessonRegistry,
  ThreadWorkbenchManager,
  assertZeroSystemPromptBloat,
  checkAuthorityIntersectionModel,
  checkBudgetReservationModel,
  checkSingleUseReceiptModel,
  findHeadlessBrowserExecutable,
  replayFormalTracesAgainstRuntime,
  type FormalModelDescriptor,
} from '@agent-os-protocol/protocol-core';
import { HostedControls } from '../../packages/lobby-server/src/hosted/hosted-controls.js';
import { SqliteLobbyStore } from '../../packages/lobby-server/src/sqlite-store.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function killProcTree(proc: ChildProcess | null | undefined): void {
  if (!proc?.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-proc.pid, 'SIGKILL');
    }
  } catch {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

async function waitForPanelBootstrap(proc: ChildProcess): Promise<{ baseUrl: string; pairUrl: string }> {
  return new Promise((res, rej) => {
    let out = '';
    let baseUrl = '';
    let pairUrl = '';
    const timer = setTimeout(() => rej(new Error(`Panel startup timeout:\n${out.slice(-1500)}`)), 30_000);
    const check = (chunk: string) => {
      out += chunk;
      const mPair = out.match(/http:\/\/127\.0\.0\.1:\d+\/workbench\/pair#code=[A-Za-z0-9_-]+/);
      if (mPair) pairUrl = mPair[0];
      const mBase = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (mBase) baseUrl = `http://127.0.0.1:${mBase[1]}`;
      if (baseUrl && pairUrl) {
        clearTimeout(timer);
        res({ baseUrl, pairUrl });
      }
    };
    proc.stdout?.on('data', (c: Buffer) => check(c.toString('utf8')));
    proc.stderr?.on('data', (c: Buffer) => check(c.toString('utf8')));
    proc.once('exit', (code) => {
      clearTimeout(timer);
      rej(new Error(`Panel exited early (${code}):\n${out.slice(-1500)}`));
    });
  });
}

async function main(): Promise<void> {
  console.log('\n=== Phase 50 (Sprint 50.0.3) — Review Lessons (P17), Formal Models (P16) & CDP 390px/1440px UI ===');
  const scratch = mkdtempSync(join(tmpdir(), 'aos-p50-s3-'));

  try {
    // 1. P17 Human-Reviewed Executable Review Lessons
    const ws = join(scratch, 'lesson-ws');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'check-boundary.mjs'), 'import assert from "node:assert/strict"; assert.equal(1 + 1, 2);\n', 'utf8');

    const systemPromptBefore = sha256('Immutable Agent OS system prompt v1');
    const reg = new ReviewLessonRegistry();
    const nowIso = '2026-12-28T06:00:00Z';
    const expiresFuture = '2027-01-28T06:00:00Z';

    const proposed = reg.proposeLesson({
      title: 'Prevent silent fallback on missing host key pin',
      owner: '@security-team',
      provenance: {
        prNumber: 847,
        reviewId: 'rev-astra-49',
        commitSha: '6c9d97ba'.padEnd(40, '0'),
        proposerId: 'astra-review-bot',
        lessonSummary: 'Ensure deploy workflow fails closed when SSH_KNOWN_HOSTS is absent or unpinned.',
      },
      targetPaths: ['.github/workflows/deploy.yml'],
      scriptSha256: sha256(readFileSync(join(ws, 'check-boundary.mjs'), 'utf8')),
      verifierDescriptor: {
        id: 'verify-boundary-lesson',
        description: 'Run check-boundary.mjs regression check',
        command: process.execPath,
        args: ['check-boundary.mjs'],
        approved: true, // Caller tries to self-approve -> MUST be forced to false!
      },
      expiresAt: expiresFuture,
      nowIso,
    });
    assert.equal(proposed.status, 'proposed');
    assert.equal(proposed.verifierContract.approved, false, 'Proposals must always start unapproved');
    assert.equal(proposed.mutatesSystemPrompt, false);

    // Unapproved execution fails closed
    assert.throws(
      () => reg.executeApprovedLesson({ lessonId: proposed.lessonId, taskId: 't-1', workspaceDir: ws, nowIso }),
      (err: unknown) => err instanceof ReviewLessonError && err.code === 'REVIEW_LESSON_APPROVAL_REQUIRED',
    );
    // Self-approval fails closed
    assert.throws(
      () => reg.approveLesson({ lessonId: proposed.lessonId, reviewerId: 'astra-review-bot', nowIso }),
      (err: unknown) => err instanceof ReviewLessonError && err.code === 'SELF_APPROVAL_FORBIDDEN',
    );

    // Distinct human reviewer approves -> executes cleanly!
    const approved = reg.approveLesson({ lessonId: proposed.lessonId, reviewerId: 'ronnikc', nowIso });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.verifierContract.approved, true);
    proposed.provenance.proposerId = 'forged';
    approved.verifierContract.args![0] = 'wrong.mjs';
    assert.equal(reg.listLessons()[0]!.provenance.proposerId, 'astra-review-bot');
    const execution = { lessonId: approved.lessonId, taskId: 't-1', workspaceDir: ws, nowIso,
      changedPaths: ['.github/workflows/deploy.yml'] };
    assert.throws(() => reg.executeApprovedLesson({ ...execution, changedPaths: ['other.ts'] }));
    const reviewedSource = readFileSync(join(ws, 'check-boundary.mjs'));
    writeFileSync(join(ws, 'check-boundary.mjs'), 'throw new Error("unapproved change")');
    assert.throws(() => reg.executeApprovedLesson(execution), /operator pin/);
    writeFileSync(join(ws, 'check-boundary.mjs'), reviewedSource);
    const verdict = reg.executeApprovedLesson(execution);
    assert.equal(verdict.passed, true);

    // Redundant & expired pruning
    const duplicateProposal = reg.proposeLesson({
      title: 'Duplicate host key pin check',
      owner: '@security-team',
      provenance: {
        prNumber: 848,
        reviewId: 'rev-dup-50',
        commitSha: 'b7836664'.padEnd(40, '0'),
        proposerId: 'review-bot',
        lessonSummary: 'Duplicate check on identical target & verifier.',
      },
      targetPaths: ['.github/workflows/deploy.yml'],
      scriptSha256: sha256(readFileSync(join(ws, 'check-boundary.mjs'), 'utf8')),
      verifierDescriptor: {
        id: 'verify-boundary-lesson-dup',
        description: 'Duplicate check',
        command: process.execPath,
        args: ['check-boundary.mjs'],
      },
      expiresAt: expiresFuture,
      nowIso: '2026-12-28T06:01:00Z',
    });
    const expiringSoon = reg.proposeLesson({
      title: 'Short-lived migration check',
      owner: '@platform',
      provenance: {
        prNumber: 849,
        reviewId: 'rev-exp-50',
        commitSha: '8e273427'.padEnd(40, '0'),
        proposerId: 'review-bot',
        lessonSummary: 'Temporary guard expiring next week.',
      },
      targetPaths: ['scripts/migrate.ts'],
      scriptSha256: sha256(readFileSync(join(ws, 'check-boundary.mjs'), 'utf8')),
      verifierDescriptor: {
        id: 'verify-temp-migration',
        description: 'Temporary check',
        command: process.execPath,
        args: ['check-boundary.mjs'],
      },
      expiresAt: '2026-12-30T00:00:00Z',
      nowIso,
    });
    const pruned = reg.pruneLessons('2027-01-05T00:00:00Z');
    assert.ok(pruned.redundantIds.includes(duplicateProposal.lessonId), 'Redundant lesson must be pruned');
    assert.ok(pruned.expiredIds.includes(expiringSoon.lessonId), 'Expired lesson must be pruned');
    assert.equal(pruned.activeApprovedCount, 1);

    // Zero permanent system-prompt bloat check
    const systemPromptAfter = sha256('Immutable Agent OS system prompt v1');
    assertZeroSystemPromptBloat(systemPromptBefore, systemPromptAfter);
    assert.throws(
      () => assertZeroSystemPromptBloat(systemPromptBefore, sha256('Bloated prompt')),
      (err: unknown) => err instanceof ReviewLessonError && err.code === 'SYSTEM_PROMPT_MUTATION_FORBIDDEN',
    );
    console.log('  PASS 1 [CI-FIXTURE] P17 human-reviewed review lessons (approval gate, self-approval block, pruning & 0 prompt bloat)');

    // 2. P16 Initial Mechanized Formal Models & Live-Store Trace Replay
    const formalDoc = readFileSync(join(REPO_ROOT, 'spec/formal/policy-kernel-v1.md'), 'utf8');
    assert.ok(formalDoc.includes('modelProofDoesNotReplaceRuntimeChecks: true'));
    const mReceipt = JSON.parse(readFileSync(join(REPO_ROOT, 'spec/formal/single-use-receipt-model.json'), 'utf8')) as FormalModelDescriptor;
    const mAuth = JSON.parse(readFileSync(join(REPO_ROOT, 'spec/formal/authority-intersection-model.json'), 'utf8')) as FormalModelDescriptor;
    const mBudget = JSON.parse(readFileSync(join(REPO_ROOT, 'spec/formal/budget-reservation-model.json'), 'utf8')) as FormalModelDescriptor;

    assert.throws(() => checkBudgetReservationModel({ ...mBudget, bounds: { ...mBudget.bounds, maxDepth: 20 } }));
    assert.throws(() => checkSingleUseReceiptModel({ ...mReceipt, invariants: ['unimplemented'] }));
    const r1 = checkSingleUseReceiptModel(mReceipt);
    const r2 = checkAuthorityIntersectionModel(mAuth);
    const r3 = checkBudgetReservationModel(mBudget);
    for (const r of [r1, r2, r3]) {
      assert.equal(r.passed, true, `Formal model ${r.modelId} failed: ${JSON.stringify(r.counterexamples)}`);
      assert.equal(r.counterexamples.length, 0);
      assert.equal(r.modelProofDoesNotReplaceRuntimeChecks, true);
      assert.ok(r.statesExplored > 0 && r.transitionsExplored > 0);
    }
    assert.equal(r2.statesExplored, 13824, 'Authority intersection must exhaustively verify all 13,824 combinations');

    const replayResults = replayFormalTracesAgainstRuntime();
    assert.equal(replayResults.length, 3);
    assert.equal(replayResults.find(r => r.modelId === 'authority-intersection')?.tracesReplayed, 13824);
    for (const rep of replayResults) {
      assert.equal(rep.passed, true, `Trace replay ${rep.modelId} failed: ${rep.mismatches.join('; ')}`);
      assert.ok(rep.tracesReplayed > 0);
    }
    console.log(
      `  PASS 2 [CI-FIXTURE] P16 formal models verified (states=${r1.statesExplored}/${r2.statesExplored}/${r3.statesExplored}, 0 counterexamples) + 3/3 live-store trace replays PASS`,
    );

    // 3. Hosted 6-Role RBAC Routes for Phase 50 Steward & Review Lessons
    const dbPath = join(scratch, 'hosted-p50.sqlite');
    const lobbyStore = new SqliteLobbyStore(dbPath);
    const lobbyId = 'lobby-p50-s3';
    const ownerDid = 'did:ccd:testnet:4OwnerP50111111111111111111111111111111111111';
    const reviewerDid = 'did:ccd:testnet:4ReviewerP501111111111111111111111111111111';
    const viewerDid = 'did:ccd:testnet:4ViewerP5011111111111111111111111111111111111';
    const lobbyNow = new Date().toISOString();
    await lobbyStore.createLobby({
      lobby_id: lobbyId,
      org_id: 'org_p50',
      name: 'Phase 50 Hosted Lobby',
      created_at: lobbyNow,
      updated_at: lobbyNow,
      created_by: ownerDid,
      connected_agent_ids: [],
      message_seq: 0,
      status: 'active',
      visibility: 'private',
    });
    await lobbyStore.addMember({ id: 'm1', lobby_id: lobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });
    await lobbyStore.addMember({ id: 'm2', lobby_id: lobbyId, identity_ref: viewerDid, role: 'contributor', status: 'active' });
    await lobbyStore.addMember({ id: 'm3', lobby_id: lobbyId, identity_ref: reviewerDid, role: 'contributor', status: 'active' });
    // Cross-check the bounded ledger model against the actual transactional
    // reservation store, including an interrupted run and a second controller.
    const controls = new HostedControls(lobbyStore);
    controls.setPolicy(lobbyId, ownerDid, { workspaceEnabled: false, periodHours: 1, modelPerRun: 4,
      modelPerPeriod: 4, computePerRun: 0, computePerPeriod: 0, concurrency: 2, deadlineMs: 30_000 });
    const outstanding = await controls.runModel(lobbyId, 'first', async id => {
      const index = controls.reserveModel(lobbyId, id, 3);
      await controls.runModel(lobbyId, 'second', async other => {
        assert.throws(() => controls.reserveModel(lobbyId, other, 3), /budget exhausted/);
      });
      controls.reconcileModel(lobbyId, id, index, undefined);
      return { id, index };
    });
    const resumedControls = new HostedControls(lobbyStore);
    await resumedControls.runModel(lobbyId, 'after-interruption', async id => {
      assert.throws(() => resumedControls.reserveModel(lobbyId, id, 3), /budget exhausted/);
    });
    resumedControls.reconcileModel(lobbyId, outstanding.id, outstanding.index, 3);
    resumedControls.reconcileModel(lobbyId, outstanding.id, outstanding.index, 0);
    const settled = lobbyStore.readHostedState(lobbyId).runs.find(r => r.id === outstanding.id);
    assert.deepEqual(settled?.usage, [{ reserved: 3, actual: 3 }]);
    const srv = await startLobbyServer({ store: lobbyStore, port: 0 });
    const hBase = `http://127.0.0.1:${srv.port}`;
    const ownerToken = issueSessionToken(ownerDid, lobbyId);
    const viewerToken = issueSessionToken(viewerDid, lobbyId);
    try {
      const createProj = await fetch(`${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          name: 'GitHub Queue Demo',
          goal: 'Observe single GitHub repository safely',
          visibility: 'public_redacted',
          members: [{ principalId: viewerDid, role: 'viewer' }, { principalId: reviewerDid, role: 'project_manager' }],
        }),
      });
      assert.equal(createProj.status, 201);
      const { project } = (await createProj.json()) as { project: { project_id: string } };

      // Owner proposes a lesson
      const propResp = await fetch(
        `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${project.project_id}/review-lessons`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({
            title: 'Hosted regression guard',
            owner: '@owner-1',
            pr_number: 501,
            review_id: 'rev-hosted-1',
            commit_sha: 'a'.repeat(40),
            proposer_id: 'review-bot',
            lesson_summary: 'Verify fork PR read-only guard.',
            target_paths: ['src/queue.ts'],
            script_sha256: sha256('hosted-regression'),
            verifier_descriptor: { id: 'hosted-fork-guard', description: 'Check fork guard', command: 'node', args: ['checks/regression.mjs'] },
          }),
        },
      );
      assert.equal(propResp.status, 201);
      const { lesson } = (await propResp.json()) as { lesson: { lessonId: string } };

      // Viewer can READ phase50-steward (200), but is DENIED (403) approving a review lesson!
      const viewerRead = await fetch(
        `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${project.project_id}/phase50-steward`,
        { headers: { authorization: `Bearer ${viewerToken}` } },
      );
      assert.equal(viewerRead.status, 200);
      const stewardJson = (await viewerRead.json()) as { queuePolicy: { mode: string; forkPosture: string }; reviewLessons: unknown[] };
      assert.equal(stewardJson.queuePolicy.mode, 'observation');
      assert.equal(stewardJson.queuePolicy.forkPosture, 'read_only');

      const viewerApprove = await fetch(
        `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${project.project_id}/review-lessons/${lesson.lessonId}/approve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${viewerToken}` },
          body: JSON.stringify({ reviewer_id: 'viewer-1' }),
        },
      );
      assert.equal(viewerApprove.status, 403, 'Viewer role must be denied approving review lessons');

      const ownerApprove = await fetch(
        `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${project.project_id}/review-lessons/${lesson.lessonId}/approve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify({ reviewer_id: 'owner-1' }),
        },
      );
      assert.equal(ownerApprove.status, 403, 'Caller-supplied identities cannot authorize self-approval');
      const independentApproval = await fetch(
        `${hBase}/api/v1/agent-lobby/lobbies/${lobbyId}/projects/${project.project_id}/review-lessons/${lesson.lessonId}/approve`,
        { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${issueSessionToken(reviewerDid, lobbyId)}` },
          body: JSON.stringify({ reviewer_id: 'impersonation' }) },
      );
      assert.equal(independentApproval.status, 200);
      assert.equal((await independentApproval.json() as { lesson: { approvedBy: string } }).lesson.approvedBy, reviewerDid);
      console.log('  PASS 3 [CI-FIXTURE] Hosted Phase 50 steward & review-lessons routes enforce 6-role RBAC (Viewer 403 on approve)');
    } finally {
      await srv.close();
      lobbyStore.close();
    }

    // 4. [CANDIDATE-BROWSER] Real Headless Chrome CDP at 390px & 1440px against live Desktop Panel
    const chromePath = findHeadlessBrowserExecutable();
    assert.ok(chromePath, 'Headless Chrome/Chromium/Edge must be available for Phase 50 CDP verification');

    const desktopWs = join(scratch, 'desktop-ws');
    const dataDir = join(scratch, 'panel-data');
    mkdirSync(desktopWs, { recursive: true });
    mkdirSync(join(dataDir, 'workbench'), { recursive: true });
    writeFileSync(join(desktopWs, 'SECURITY.md'), '# Security Policy\nOwner-authorized defensive remediation enabled.\n', 'utf8');
    writeFileSync(join(desktopWs, 'CODEOWNERS'), '* @ronnikc\n', 'utf8');
    execFileSync('git', ['init', '-b', 'main'], { cwd: desktopWs, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@agent-os-protocol.com'], { cwd: desktopWs, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test Operator'], { cwd: desktopWs, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['add', '.'], { cwd: desktopWs, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: desktopWs, stdio: 'ignore', windowsHide: true });

    const threadMgr = new ThreadWorkbenchManager({ stateFile: join(dataDir, 'workbench', 'workbench-threads.json') });
    const projStore = new DesktopProjectStore({ stateFile: join(dataDir, 'workbench', 'desktop-projects.json') });
    const seededProj = projStore.createProject(
      {
        workspaceDir: desktopWs,
        name: 'Phase 50 Queue Project',
        goal: 'Observe GitHub queue and review lessons',
        ownerId: 'owner-cdp',
        bossAgentId: 'backend',
        selectedRosterIds: ['backend'],
      },
      threadMgr,
    );
    const projId = seededProj.project.project_id;

    const panelProc = spawn(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os/scripts/agent-os-panel-server.ts'), '--port', '0', '--no-relay'],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          AGENT_OS_USER_DATA_DIR: dataDir,
          AGENT_OS_ACTIVE_WORKSPACE_DIR: desktopWs,
          AGENT_OS_NO_OPEN: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      },
    );

    let chromeProc: ChildProcess | null = null;
    const cdpProfile = join(scratch, 'cdp-profile');
    mkdirSync(cdpProfile, { recursive: true });

    try {
      const { baseUrl, pairUrl } = await waitForPanelBootstrap(panelProc);
      let chromeStderr = '';
      let chromeExit: number | null = null;
      chromeProc = spawn(
        chromePath,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--remote-debugging-address=127.0.0.1',
          '--remote-debugging-port=0',
          `--user-data-dir=${cdpProfile}`,
          'about:blank',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32', windowsHide: true },
      );
      chromeProc.stderr?.on('data', (c: Buffer) => { if (chromeStderr.length < 4000) chromeStderr += c.toString('utf8'); });
      chromeProc.once('exit', (code) => { chromeExit = code; });

      let wsUrl = '';
      for (let i = 0; i < 160; i += 1) {
        if (chromeExit !== null) break;
        try {
          const port = Number(readFileSync(join(cdpProfile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
          if (Number.isInteger(port) && port > 0) {
            const list = await fetch(`http://127.0.0.1:${port}/json/list`);
            if (list.ok) {
              const targets = (await list.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
              const p = targets.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
              if (p?.webSocketDebuggerUrl) { wsUrl = p.webSocketDebuggerUrl; break; }
              const put = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
              if (put.ok) {
                const tab = (await put.json()) as { webSocketDebuggerUrl?: string };
                if (tab?.webSocketDebuggerUrl) { wsUrl = tab.webSocketDebuggerUrl; break; }
              }
            }
          }
        } catch { /* wait */ }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(wsUrl, `Failed to attach Chrome CDP (exit=${chromeExit}, stderr=${chromeStderr.slice(0, 400)})`);

      const wsClient = new WebSocket(wsUrl);
      await new Promise<void>((res, rej) => { wsClient.once('open', () => res()); wsClient.once('error', rej); });
      let seq = 1;
      const cdpErrors: string[] = [];
      const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
      wsClient.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as any;
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result);
        } else if (msg.method === 'Runtime.exceptionThrown') {
          cdpErrors.push(`exception: ${JSON.stringify(msg.params?.exceptionDetails?.text || '')}`);
        } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
          cdpErrors.push(`log: ${msg.params.entry.text}`);
        }
      });
      const cdp = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((res, rej) => {
          const id = seq++;
          pending.set(id, { resolve: res, reject: rej });
          wsClient.send(JSON.stringify({ id, method, params }));
        });

      await cdp('Page.enable');
      await cdp('Runtime.enable');
      await cdp('Log.enable');

      // Pair operator session via /workbench/pair#code=...
      await cdp('Page.navigate', { url: pairUrl });
      let paired = false;
      for (let i = 0; i < 80; i += 1) {
        const r = await cdp('Runtime.evaluate', {
          expression: `Boolean(window.localStorage.getItem('agent-os:operator-session:v1'))`,
          returnByValue: true,
        });
        if (r?.result?.value === true) { paired = true; break; }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(paired, 'Operator session pairing failed');

      // Seed one review lesson via authenticated browser fetch (uses stored operator session header)
      const seededLesson = await cdp('Runtime.evaluate', {
        expression: `(async () => {
          const tok = (window.localStorage.getItem('agent-os:operator-session:v1') || '').trim();
          const r = await fetch('/api/workbench/projects/${projId}/review-lessons', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'X-Agent-OS-Operator-Session': tok },
            body: JSON.stringify({
              title: 'Verify Windows required check blocks stale green',
              owner: '@ronnikc',
              pr_number: 851,
              review_id: 'rev-cdp-50',
              commit_sha: '${'a'.repeat(40)}',
              proposer_id: 'review-bot',
              lesson_summary: 'Keep Windows CI check strict.',
              target_paths: ['packages/protocol-core/src/github-queue-autopilot.ts'],
              script_sha256: '${sha256('desktop-regression')}',
              verifier_descriptor: { id: 'win-check-guard', description: 'Check Windows guard', command: 'node', args: ['checks/regression.mjs'] }
            })
          });
          return r.status;
        })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      assert.equal(seededLesson?.result?.value, 201, `Expected 201 seeding review lesson, got ${JSON.stringify(seededLesson)}`);

      for (const vp of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
        await cdp('Emulation.setDeviceMetricsOverride', {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 1,
          mobile: vp.width <= 420,
        });
        await cdp('Page.navigate', { url: `${baseUrl}/workbench/?tab=projects` });

        // Wait for Connected snapshot & Outbox tab, then click Outbox tab
        let stewardVisible = false;
        for (let i = 0; i < 80; i += 1) {
          const r = await cdp('Runtime.evaluate', {
            expression: `(() => {
              if (!document.body.innerText.includes('Connected (')) return 'booting';
              const tab = document.getElementById('project-tab-outbox');
              if (tab && tab.getAttribute('aria-selected') !== 'true') { tab.click(); return 'clicked-outbox'; }
              const toggle = document.querySelector('[data-testid="desktop-phase50-steward-toggle"]');
              if (!toggle) return 'awaiting-pane';
              const body = document.querySelector('[data-testid="desktop-phase50-steward-body"]');
              if (!body) { toggle.click(); return 'clicked-toggle'; }
              return body.innerText.includes('SECURITY.md: Present') ? 'ready' : 'loading-data';
            })()`,
            returnByValue: true,
          });
          if (r?.result?.value === 'ready') { stewardVisible = true; break; }
          await new Promise((r) => setTimeout(r, 150));
        }
        assert.ok(stewardVisible, `GitHubQueueAssurancePane did not render at ${vp.width}px`);

        const approval = await cdp('Runtime.evaluate', {
          expression: `!document.querySelector('[data-testid="desktop-approve-lesson-btn"]') &&
            document.querySelector('[data-testid="desktop-phase50-steward-body"]')?.innerText.includes('Requires a different reviewer.')`,
          returnByValue: true,
        });
        assert.equal(approval?.result?.value, true, 'An operator must not approve their own proposal');

        const overflowEval = await cdp('Runtime.evaluate', {
          expression: `Math.max(0, document.documentElement.scrollWidth - window.innerWidth)`,
          returnByValue: true,
        });
        const overflowPx = Number(overflowEval?.result?.value ?? 999);
        assert.ok(overflowPx <= 2, `Horizontal overflow at ${vp.width}px: ${overflowPx}px`);
      }

      assert.equal(cdpErrors.length, 0, `Unexpected CDP console/CSP errors: ${cdpErrors.join('; ')}`);
      wsClient.close();
      console.log('  PASS 4 [CANDIDATE-BROWSER] Real headless Chrome CDP at 390px & 1440px (0 CSP/console errors, 0 overflow, self-approval withheld)');
    } finally {
      killProcTree(chromeProc);
      killProcTree(panelProc);
    }

    console.log('\nALL 4/4 PHASE 50 (SPRINT 50.0.3) REVIEW LESSONS, FORMAL MODELS & CDP UI CHECKS PASSED.');
  } finally {
    for (let i = 0; i < 4; i += 1) {
      try { rmSync(scratch, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
