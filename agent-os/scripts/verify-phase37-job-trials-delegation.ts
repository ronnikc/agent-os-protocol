// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 37 / `v5.5.0` Job Trials — PR 3 Real-Panel Delegation & Restart Gate
 * (`verify-phase37-job-trials-delegation`).
 *
 * Boots the REAL `agent-os-panel-server.ts` with `node --import tsx` and verifies:
 *  1. `background-routes.ts` respects explicit `enabled: false` and refuses delegated draft
 *     jobs without explicit `spendCapUsd`, `maxToolTurns`, and `allowedTools` (no `$1` fallback).
 *  2. Delegating from an ineligible/cancelled/example trial is refused (`409`).
 *  3. Valid measured passing trial prepares a `draft_report` delegation saved atomically
 *     DISABLED (`enabled: false`) — a scheduled trigger before activation NEVER fires.
 *  4. Unpaired activation / run returns `403 CONTROLLER_OPERATOR_TOKEN_REQUIRED`.
 *  5. Manual governed run succeeds strictly through `BackgroundAgentRunner.executeGovernedStep()`.
 *  6. Repeated triggers for the SAME `occurrenceKey` AND a hard Panel restart produce
 *     AT MOST 1 committed draft report for that occurrence (`idempotentReplay: true`).
 *  7. Incomplete / check-failing occurrence emits EXACTLY 1 deduplicated actionable item in
 *     `GET /api/approvals/unified` with redacted actual output and proposed next step.
 *  8. Pausing / revoking permission (no operator needed — narrowing brake) stops the next effect cleanly.
 *  9. `Save as a regression case` keeps evaluation/training/sharing/activation separately authorized.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS } from '@agent-os-protocol/protocol-core';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PANEL_SCRIPT = join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

interface PanelHandle {
  child: ChildProcess;
  baseUrl: string;
  out: () => string;
  operatorSession?: string;
}

async function bootPanel(userData: string, ws: string): Promise<PanelHandle> {
  const child = spawn(process.execPath, ['--import', 'tsx', PANEL_SCRIPT, '--no-relay', '--port', '0'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AGENT_OS_DATA_DIR: userData,
      AGENT_OS_USER_DATA_DIR: userData,
      AGENT_OS_ACTIVE_WORKSPACE_DIR: ws,
      AGENT_OS_PANEL_NO_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => rejectUrl(new Error(`Panel boot timeout:\n${stdout}`)), 40_000);
    const scan = (buf: Buffer) => {
      stdout += buf.toString('utf8');
      const m = /http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${m[1]}`);
      }
    };
    child.stdout?.on('data', scan);
    child.stderr?.on('data', scan);
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Panel exited early (${code}):\n${stdout}`));
    });
  });
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/workbench/capabilities`);
      if (r.ok) break;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { child, baseUrl, out: () => stdout };
}

async function pairPanel(p: PanelHandle): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const code = /\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/.exec(p.out())?.[1];
    if (code) {
      const r = await fetch(`${p.baseUrl}/api/workbench/operator/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: p.baseUrl },
        body: JSON.stringify({ code }),
      });
      if (r.ok) {
        const json = (await r.json()) as { operatorSession?: string };
        if (typeof json.operatorSession === 'string') {
          p.operatorSession = json.operatorSession;
          return;
        }
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Could not pair operator in verify-phase37-job-trials-delegation');
}

async function stopPanel(p: PanelHandle | null): Promise<void> {
  if (!p) return;
  if (p.child.exitCode === null && p.child.signalCode === null) {
    p.child.kill('SIGTERM');
    await new Promise<void>((res) => {
      const t = setTimeout(() => {
        try {
          p.child.kill('SIGKILL');
        } catch {
          // ignore
        }
        res();
      }, 5_000);
      p.child.once('exit', () => {
        clearTimeout(t);
        res();
      });
    });
  }
}

async function reqJson(
  p: PanelHandle,
  method: string,
  path: string,
  body?: unknown,
  paired = true,
): Promise<{ status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = { Origin: p.baseUrl };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (paired && p.operatorSession) headers['X-Agent-OS-Operator-Session'] = p.operatorSession;
  const res = await fetch(`${p.baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

const calls: string[] = [];
let behavior: 'valid' | 'wrong' | 'hold' = 'valid';

async function waitUntilCalled(previous: number) {
  for (let i = 0; i < 300 && calls.length === previous; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.length, previous + 1, 'exactly one request must reach the candidate');
  assert.equal(calls.at(-1), 'winner-b');
}

async function startCandidateServer(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}') as { model?: string };
      calls.push(parsed.model ?? '');
      if (behavior === 'hold') return;
      const sub = behavior === 'wrong'
        ? { ...SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateA, note: 'secret-token sk-ant-api03-SHOULDBEREDACTED12345678' }
        : parsed.model === 'winner-b'
          ? SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateB
          : SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateA;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(sub) } }],
          usage: { total_cost_usd: 0.01 },
          observedActions: [],
        }),
      );
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-job-trials-delegation — v5.5.0 Job Trials PR 3 gate\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-job-trials-pr3-'));
  const userData = join(tmp, 'user-data');
  const ws = join(tmp, 'workspace');
  mkdirSync(userData, { recursive: true });
  mkdirSync(ws, { recursive: true });

  const srv = await startCandidateServer();
  let panel: PanelHandle | null = null;

  try {
    panel = await bootPanel(userData, ws);
    await pairPanel(panel);

    await check('background-routes respects explicit enabled=false & refuses delegated draft without explicit budget', async () => {
      const paused = await reqJson(panel!, 'POST', '/api/background/jobs', {
        name: 'Paused test job',
        targetAgent: 'developer',
        enabled: false,
        spendCapUsd: 0.25,
        maxToolTurns: 4,
        allowedTools: ['read_file'],
      });
      assert.equal(paused.status, 201, JSON.stringify(paused.json));
      assert.equal(paused.json.job.enabled, false, 'enabled: false must never be overwritten to true');

      const noBudget = await reqJson(panel!, 'POST', '/api/background/jobs', {
        name: 'Delegated missing budget',
        targetAgent: 'developer',
        outputKind: 'draft_report',
        maxToolTurns: 4,
        allowedTools: ['read_file'],
      });
      assert.equal(noBudget.status, 400);
      assert.equal(noBudget.json.code, 'EXPLICIT_BUDGET_REQUIRED');
    });

    // Run one passing measured trial
    const trialRes = await reqJson(panel, 'POST', '/api/job-trials/runs', {
      comparatorId: 'supplier-quote-comparison',
      candidates: [
        { label: 'Candidate A', provider: 'loopback', model: 'loser-a', baseUrl: srv.baseUrl },
        { label: 'Candidate B', provider: 'loopback', model: 'winner-b', baseUrl: srv.baseUrl },
      ],
    });
    assert.equal(trialRes.status, 201, JSON.stringify(trialRes.json));
    const trialId = trialRes.json.trial.trialId as string;

    await check('Delegation requires explicit budgets/tools & paired operator; starts atomically disabled and never fires', async () => {
      const unpaired = await reqJson(panel!, 'POST', '/api/job-trials/delegations', {
        trialId,
        spendCapUsd: 0.5,
        maxToolTurns: 4,
        allowedTools: ['read_file'],
      }, false);
      assert.equal(unpaired.status, 403);
      assert.equal(unpaired.json.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');

      const missingBudget = await reqJson(panel!, 'POST', '/api/job-trials/delegations', {
        trialId,
        maxToolTurns: 4,
        allowedTools: ['read_file'],
      });
      assert.equal(missingBudget.status, 400);
      assert.equal(missingBudget.json.code, 'EXPLICIT_BUDGET_REQUIRED');

      const missingTools = await reqJson(panel!, 'POST', '/api/job-trials/delegations', {
        trialId,
        spendCapUsd: 0.5,
        maxToolTurns: 4,
        allowedTools: [],
      });
      assert.equal(missingTools.status, 400);
      assert.equal(missingTools.json.code, 'EXPLICIT_TOOLS_REQUIRED');
    });

    let delegationId = '';
    let delegationBgJobId = '';
    const slotKey = '2026-12-20T09:00Z';
    let firstReportId = '';

    await check('Draft delegation saves disabled, scheduled trigger never fires, manual run commits 1 report', async () => {
      const created = await reqJson(panel!, 'POST', '/api/job-trials/delegations', {
        trialId,
        name: 'Weekly SKU-42 quotes draft',
        cronExpression: '0 9 * * 1',
        spendCapUsd: 0.5,
        maxToolTurns: 6,
        allowedTools: ['read_file', 'calculate_totals'],
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      delegationId = created.json.delegation.delegationId;
      delegationBgJobId = created.json.delegation.backgroundJobId;
      assert.equal(created.json.delegation.enabled, false);
      assert.equal(created.json.delegation.outputKind, 'draft_report');

      const path = `/api/job-trials/delegations/${delegationId}/run`;
      const before = calls.length;
      for (const extra of [{ triggerKind: 'scheduled' }, { costUsd: 0 }, { simulateIncomplete: true },
        { observedActions: [] }, { submission: SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateB }]) {
        assert.equal((await reqJson(panel!, 'POST', path, { occurrenceKey: slotKey, ...extra })).status, 400);
      }
      assert.equal(calls.length, before);
      const responses = await Promise.all([1, 2].map(() => reqJson(panel!, 'POST', path, { occurrenceKey: slotKey })));
      assert.equal(responses.filter((response) => response.status === 201).length, 1, JSON.stringify(responses));
      const ran = responses.find((response) => response.status === 201)!;
      const other = responses.find((response) => response !== ran)!;
      if (other.status === 409) assert.equal(other.json.code, 'OCCURRENCE_IN_PROGRESS');
      else assert.equal(other.json.report.reportId, ran.json.report.reportId);
      assert.equal(calls.length, before + 1);
      assert.equal(calls.at(-1), 'winner-b');
      assert.equal(ran.json.report.redactedOutput.choice, 'Pine');
      assert.equal(ran.json.report.costUsd, 0.01);
      assert.equal(ran.status, 201, JSON.stringify(ran.json));
      assert.equal(ran.json.idempotentReplay, false);
      assert.equal(ran.json.report.status, 'committed');
      assert.ok(ran.json.report.backgroundRunId);
      assert.equal(typeof ran.json.report.termsDigest, 'string');
      assert.ok(ran.json.report.termsDigest.length > 0, 'termsDigest must come from real ExecutionGovernancePipeline');
      firstReportId = ran.json.report.reportId;

      const bgState = await reqJson(panel!, 'GET', '/api/background/jobs', undefined, false);
      assert.equal(bgState.status, 200);
      const completedRun = (bgState.json.runs as Array<Record<string, any>>).find(
        (r) => r.runId === ran.json.report.backgroundRunId,
      );
      assert.ok(completedRun, 'governed background run must be recorded');
      assert.equal(completedRun.costUsd, 0.01);
      const job = bgState.json.jobs.find((j: { jobId: string }) => j.jobId === delegationBgJobId);
      assert.equal(job.spentUsd, 0.01);
      assert.equal(job.enabled, false);
      assert.equal(bgState.json.runs.filter((r: { jobId: string }) => r.jobId === delegationBgJobId).length, 1);
      assert.equal(completedRun.status, 'completed', 'background run must transition cleanly to completed');

      // Repeated trigger for same occurrence → idempotent replay, same reportId
      const repeat = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${delegationId}/run`, {
        occurrenceKey: slotKey,
      });
      assert.equal(repeat.status, 200);
      assert.equal(repeat.json.idempotentReplay, true);
      assert.equal(repeat.json.report.reportId, firstReportId);

      // Second delegation running the SAME occurrenceKey must NOT collide
      const created2 = await reqJson(panel!, 'POST', '/api/job-trials/delegations', {
        trialId,
        name: 'Secondary SKU-42 quotes draft',
        cronExpression: '0 10 * * 1',
        spendCapUsd: 0.5,
        maxToolTurns: 6,
        allowedTools: ['read_file'],
      });
      assert.equal(created2.status, 201, JSON.stringify(created2.json));
      const delegation2Id = created2.json.delegation.delegationId as string;
      const ran2 = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${delegation2Id}/run`, {
        occurrenceKey: slotKey,
      });
      assert.equal(ran2.status, 201, JSON.stringify(ran2.json));
      assert.equal(ran2.json.idempotentReplay, false);
      assert.notEqual(ran2.json.report.reportId, firstReportId, 'different delegations must not collide on occurrenceKey');
      const repeat2 = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${delegation2Id}/run`, {
        occurrenceKey: slotKey,
      });
      assert.equal(repeat2.status, 200);
      assert.equal(repeat2.json.idempotentReplay, true);
      assert.equal(repeat2.json.report.reportId, ran2.json.report.reportId);
    });

    await check('Hard Panel restart + repeated trigger yields <= 1 committed report for the occurrence', async () => {
      await stopPanel(panel);
      panel = await bootPanel(userData, ws);
      await pairPanel(panel);

      const again = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${delegationId}/run`, {
        occurrenceKey: slotKey,
      });
      assert.equal(again.status, 200);
      assert.equal(again.json.idempotentReplay, true);
      assert.equal(again.json.report.reportId, firstReportId);

      const details = await reqJson(panel!, 'GET', `/api/job-trials/delegations/${delegationId}`);
      assert.equal(details.status, 200);
      assert.equal(details.json.reports.length, 1, 'must have exactly 1 committed draft report for the occurrence');
    });

    await check('Failing / incomplete run creates exactly 1 deduplicated actionable item in /api/approvals/unified', async () => {
      const failSlot = '2026-12-20T10:00Z';
      const payload = { occurrenceKey: failSlot };
      behavior = 'wrong';
      const before = calls.length;
      const f1 = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${delegationId}/run`, payload);
      const f2 = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${delegationId}/run`, payload);
      behavior = 'valid';
      assert.equal(calls.length, before + 1);
      assert.equal(f1.json.code, 'VERIFICATION_REQUIRED');
      assert.equal(f1.status, 422);
      assert.equal(f2.status, 422);

      const inbox = await reqJson(panel!, 'GET', '/api/approvals/unified', undefined, false);
      assert.equal(inbox.status, 200);
      const jtItems = (inbox.json.items as Array<Record<string, any>>).filter((i) => i.source === 'job_trial');
      assert.equal(jtItems.length, 1, 'must deduplicate to exactly 1 actionable inbox item');
      assert.ok(jtItems[0].metadata.proposedNextStep);
      assert.equal(JSON.stringify(jtItems[0]).includes('SHOULDBEREDACTED12345678'), false, 'actual output must be redacted');

      // Resolving the exception through /api/approvals/unified/decide clears it and records a receipt
      const decided = await reqJson(panel!, 'POST', '/api/approvals/unified/decide', {
        source: 'job_trial',
        sourceId: jtItems[0].sourceId,
        decision: 'rejected',
        notes: 'Reviewed exception',
      });
      assert.equal(decided.status, 200, JSON.stringify(decided.json));
      assert.equal(decided.json.source, 'job_trial');
      const inboxAfter = await reqJson(panel!, 'GET', '/api/approvals/unified', undefined, false);
      assert.equal(inboxAfter.status, 200);
      const jtAfter = (inboxAfter.json.items as Array<Record<string, any>>).filter((i) => i.source === 'job_trial');
      assert.equal(jtAfter.length, 0, 'resolved job_trial exception must clear from unified approvals inbox');
    });

    await check('Permission pause/revocation (no operator required) stops next effect cleanly', async () => {
      // Unpaired activate must fail 403
      const unpairedAct = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${delegationId}/activate`, {}, false);
      assert.equal(unpairedAct.status, 403);
      assert.equal(unpairedAct.json.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');

      const activated = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${delegationId}/activate`, {});
      assert.equal(activated.status, 200);
      assert.equal(activated.json.delegation.enabled, true);

      // Pause/revoke without operator header (narrowing brake)
      const paused = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${delegationId}/pause`, {}, false);
      assert.equal(paused.status, 200);
      assert.equal(paused.json.delegation.enabled, false);
      assert.equal(paused.json.delegation.revoked, true);

      const afterRevoke = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${delegationId}/run`, {
        occurrenceKey: '2026-12-20T11:00Z',
      });
      assert.equal(afterRevoke.status, 409);
      assert.equal(afterRevoke.json.code, 'DELEGATION_REVOKED');

      // Re-enabling the revoked delegation's background job directly via /api/background/jobs/:id/toggle must be refused
      const toggleRevoked = await reqJson(panel!, 'POST', `/api/background/jobs/${delegationBgJobId}/toggle`, {});
      assert.equal(toggleRevoked.status, 409, JSON.stringify(toggleRevoked.json));
      assert.equal(toggleRevoked.json.code, 'DELEGATION_REVOKED');
      const bgAfterToggle = await reqJson(panel!, 'GET', '/api/background/jobs', undefined, false);
      const bgJob = (bgAfterToggle.json.jobs as Array<Record<string, any>>).find((j) => j.jobId === delegationBgJobId);
      assert.equal(bgJob?.enabled, false, 'revoked delegation background job must stay disabled');
    });

    const createDraft = async (cap: number) => {
      const result = await reqJson(panel!, 'POST', '/api/job-trials/delegations', {
        trialId, cronExpression: '* * * * *', spendCapUsd: cap, maxToolTurns: 2, allowedTools: ['read_file'],
      });
      assert.equal(result.status, 201);
      return `/api/job-trials/delegations/${result.json.delegation.delegationId}`;
    };

    await check('Explicit zero prevents a priced model call. Revocation aborts an active draft.', async () => {
      const zero = await createDraft(0);
      const before = calls.length;
      const blocked = await reqJson(panel!, 'POST', zero + '/run', { occurrenceKey: 'zero' });
      assert.equal(blocked.json.code, 'SPEND_CAP_EXCEEDED');
      assert.equal(calls.length, before);
      const target = await createDraft(1);
      behavior = 'hold';
      const request = reqJson(panel!, 'POST', target + '/run', { occurrenceKey: 'revoke' });
      await waitUntilCalled(before);
      await reqJson(panel!, 'POST', target + '/pause', {}, false);
      assert.equal((await request).json.code, 'DELEGATION_REVOKED');
      behavior = 'valid';
      assert.equal((await reqJson(panel!, 'GET', target)).json.reports.length, 0);
    });

    await check('Hard stop during dispatch retains the claim and prevents another provider call', async () => {
      const target = await createDraft(1);
      const before = calls.length;
      behavior = 'hold';
      const request = reqJson(panel!, 'POST', target + '/run', { occurrenceKey: 'crash' }).catch(() => null);
      await waitUntilCalled(before);
      const child = panel!.child;
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.kill('SIGKILL');
      });
      await request;
      behavior = 'valid';
      panel = await bootPanel(userData, ws);
      await pairPanel(panel);
      const retry = await reqJson(panel, 'POST', target + '/run', { occurrenceKey: 'crash' });
      assert.equal(retry.status, 409, JSON.stringify(retry.json));
      assert.equal(retry.json.code, 'RECONCILIATION_REQUIRED');
      assert.equal(calls.length, before + 1);
      assert.equal((await reqJson(panel, 'GET', target)).json.reports.length, 0);
      const jobs = await reqJson(panel, 'GET', '/api/background/jobs');
      assert.ok(!jobs.json.runs.some((run: { status: string }) => run.status === 'running'));
    });

    await check('Panel dispatches a due UTC slot through the same governed report path', async () => {
      const target = await createDraft(1);
      const before = calls.length;
      assert.equal((await reqJson(panel!, 'POST', target + '/activate', {})).status, 200);
      await waitUntilCalled(before);
      let result = await reqJson(panel!, 'GET', target);
      for (let i = 0; i < 80 && !result.json.reports.length; i++) {
        await new Promise((r) => setTimeout(r, 50));
        result = await reqJson(panel!, 'GET', target);
      }
      await reqJson(panel!, 'POST', target + '/pause', {}, false);
      assert.equal(result.json.reports.length, 1);
      assert.equal(result.json.reports[0].triggerKind, 'scheduled');
      assert.match(result.json.reports[0].occurrenceKey, /^cron:/);
      assert.ok(result.json.reports[0].termsDigest);
    });

    await check('Delegating from cancelled/ineligible trial is refused 409; regression case stays evaluation-only', async () => {
      const reg = await reqJson(panel!, 'POST', `/api/job-trials/runs/${trialId}/save-regression`, { note: 'Keep separate' });
      assert.equal(reg.status, 201);
      assert.equal(reg.json.regression.evaluationOnly, true);
      assert.equal(reg.json.regression.trainingAuthorized, false);

      // 37.6.6-3: same occurrence key across two distinct delegations stays independent (1 report each).
      const dA = await reqJson(panel!, 'POST', '/api/job-trials/delegations', {
        trialId,
        spendCapUsd: 0.5,
        maxToolTurns: 4,
        allowedTools: ['read_file'],
      });
      const dB = await reqJson(panel!, 'POST', '/api/job-trials/delegations', {
        trialId,
        spendCapUsd: 0.5,
        maxToolTurns: 4,
        allowedTools: ['read_file'],
      });
      assert.equal(dA.status, 201);
      assert.equal(dB.status, 201);
      const idA = dA.json.delegation.delegationId as string;
      const idB = dB.json.delegation.delegationId as string;
      const sharedOcc = '2026-12-20T18:00Z-shared';
      const runA = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${idA}/run`, { occurrenceKey: sharedOcc });
      const runB = await reqJson(panel!, 'POST', `/api/job-trials/delegations/${idB}/run`, { occurrenceKey: sharedOcc });
      assert.equal(runA.status, 201, JSON.stringify(runA.json));
      assert.equal(runB.status, 201, JSON.stringify(runB.json));
      assert.notEqual(runA.json.report.reportId, runB.json.report.reportId);

      await reqJson(panel!, 'POST', `/api/job-trials/runs/${trialId}/cancel`, {});
      const badDel = await reqJson(panel!, 'POST', '/api/job-trials/delegations', {
        trialId,
        spendCapUsd: 0.5,
        maxToolTurns: 4,
        allowedTools: ['read_file'],
      });
      assert.equal(badDel.status, 409);
      assert.equal(badDel.json.code, 'JOB_TRIAL_NOT_ELIGIBLE_FOR_DELEGATION');
    });
  } finally {
    await stopPanel(panel);
    srv.server.close();
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch {
      // ignore Windows temp lock on shutdown
    }
  }

  console.log(`\nverify-phase37-job-trials-delegation: ${passed} passed, 0 failed\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
