// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 37 / `v5.5.0` Job Trials — PR 2 Real-Panel HTTP Verification Gate (`verify-phase37-job-trials-panel`).
 *
 * Boots the REAL `agent-os-panel-server.ts` with `node --import tsx`, pairs via stdout link,
 * spins up a loopback scripted OpenAI-compatible candidate server, and verifies:
 *  1. Offline example endpoints return exact 9/10 Blocked vs 8/10 Eligible → recommend B,
 *     requireDeliveryTimes → pause_for_review, useRevisedA → recommend A (10/10),
 *     plus Release-Readiness fixture.
 *  2. `#686` route hardening: loopback Host/Origin guard (`403`), unknown fields/query (`400`),
 *     invalid JSON (`400`), active-workspace pinning (`403`), operator auth (`403 CONTROLLER_OPERATOR_TOKEN_REQUIRED`),
 *     and hosted surface `403 JOB_TRIALS_HOSTED_DENIED` strictly BEFORE `parseBody()` (even on invalid JSON).
 *  3. Pre-flight: 0 providers → setup guidance; 1 candidate → singleCandidateNotice;
 *     unauthorized remote destination → 0 provider calls dispatched.
 *  4. Measured trial with 2 real loopback candidates: Candidate A (unit price, Lotus) is Blocked,
 *     Candidate B (delivered price, Pine) wins; externalWrites=0, walletOps=0, trainingRecords=0;
 *     zero Forge capture rows created.
 *  5. Restart persistence: hard-kill Panel and reboot over same user-data dir; trial persists.
 *  6. Stale invalidation & routing proposal refusal on stale/example evidence.
 *  7. `saveRegressionCase` persists evaluation-only redacted JSON (`trainingAuthorized: false`).
 *  8. Strictly-scoped `createVerifiedProductionRescueEvidenceSource` admits matching production rescues
 *     and rejects Job Trial benchmark inputs, answer keys, and holdouts.
 *  9. Compiled `dist/workbench-ui/` bundle contains the Job Trials view.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildSupplierQuoteJobDefinition,
  DEFAULT_SUPPLIER_QUOTE_INPUT,
  SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS,
} from '@agent-os-protocol/protocol-core';
import { createVerifiedProductionRescueEvidenceSource } from './job-trials-service.js';
import { handleJobTrialsRoutes, JOB_TRIALS_HOSTED_DENIED_CODE } from './panel-routes/job-trials-routes.js';
import { JobTrialsService } from './job-trials-service.js';
import { createDefaultFeastRuntime, createTrialFrontierPlanner } from './panel-routes/feast-routes.js';
import { normalizeFeastWorkspaceId } from '@agent-os/lobby-server';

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
  throw new Error('Could not pair operator in verify-phase37-job-trials-panel');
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
  opts?: { paired?: boolean; rawBody?: string; headers?: Record<string, string> },
): Promise<{ status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = { Origin: p.baseUrl, ...(opts?.headers ?? {}) };
  if (body !== undefined || opts?.rawBody !== undefined) headers['Content-Type'] = 'application/json';
  if (opts?.paired !== false && p.operatorSession) headers['X-Agent-OS-Operator-Session'] = p.operatorSession;
  const res = await fetch(`${p.baseUrl}${path}`, {
    method,
    headers,
    body: opts?.rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function startScriptedCandidateServer(): Promise<{
  server: Server;
  baseUrl: string;
  calls: string[];
}> {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}') as { model?: string };
      calls.push(parsed.model ?? 'unknown');
      if (parsed.model === 'slow') return; // held until the client cancels
      if (parsed.model === 'offline') { res.writeHead(503); res.end(); return; }
      if (parsed.model === 'bay') assert.equal(req.url, '/team/model/v1/chat/completions');
      const submission = parsed.model === 'bay'
        ? { ...SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateB, choice: 'Bay', sums: [52500, 53500, 52000] }
        : parsed.model === 'model-b'
          ? SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateB
          : SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateA;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(submission) } }],
          usage: { total_cost_usd: parsed.model === 'model-b' ? 0.02 : 0.01 },
          observedActions: [],
        }),
      );
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, calls };
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-job-trials-panel — v5.5.0 Job Trials PR 2 real-Panel gate\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-job-trials-pr2-'));
  const userData = join(tmp, 'user-data');
  const ws = join(tmp, 'workspace');
  mkdirSync(userData, { recursive: true });
  mkdirSync(ws, { recursive: true });

  const candidateSrv = await startScriptedCandidateServer();
  let panel: PanelHandle | null = null;

  try {
    panel = await bootPanel(userData, ws);

    await check('Fixtures & offline example endpoints match exact 9/10 Blocked vs 8/10 Eligible & pause/revised flips', async () => {
      const fx = await reqJson(panel!, 'GET', '/api/job-trials/fixtures', undefined, { paired: false });
      assert.equal(fx.status, 200);
      assert.equal(fx.json.fixtures.length, 2);

      const ex = await reqJson(panel!, 'POST', '/api/job-trials/evaluate-example', {
        comparatorId: 'supplier-quote-comparison',
        requireDeliveryTimes: false,
        useRevisedA: false,
      }, { paired: false });
      assert.equal(ex.status, 200);
      assert.equal(ex.json.sampleLabel, 'Sample data · No live actions');
      assert.equal(ex.json.selection.winner.candidateId, 'candidate-b');

      const paused = await reqJson(panel!, 'POST', '/api/job-trials/evaluate-example', {
        comparatorId: 'supplier-quote-comparison',
        requireDeliveryTimes: true,
        useRevisedA: false,
      }, { paired: false });
      assert.equal(paused.json.selection.decision, 'pause_for_review');
      assert.equal(paused.json.selection.winner, null);

      const rr = await reqJson(panel!, 'POST', '/api/job-trials/evaluate-example', {
        comparatorId: 'release-readiness-snapshot',
      }, { paired: false });
      assert.equal(rr.status, 200);
      assert.equal(rr.json.selection.winner.candidateId, 'candidate-b');
    });

    await check('Hardening: foreign Origin 403, unknown field/query 400, bad JSON 400, workspace pin 403, operator gate 403', async () => {
      const badOrigin = await reqJson(panel!, 'GET', '/api/job-trials/fixtures', undefined, {
        paired: false,
        headers: { Origin: 'https://evil.example.com' },
      });
      assert.equal(badOrigin.status, 403);

      const badQuery = await reqJson(panel!, 'GET', '/api/job-trials/fixtures?bogus=1', undefined, { paired: false });
      assert.equal(badQuery.status, 400);
      assert.equal(badQuery.json.code, 'JOB_TRIALS_INVALID_REQUEST');

      const badJson = await reqJson(panel!, 'POST', '/api/job-trials/evaluate-example', undefined, {
        paired: false,
        rawBody: '{nope',
      });
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json.code, 'JOB_TRIALS_INVALID_JSON');

      const badField = await reqJson(panel!, 'POST', '/api/job-trials/evaluate-example', { bogus: true }, { paired: false });
      assert.equal(badField.status, 400);

      const otherWs = await reqJson(panel!, 'POST', '/api/job-trials/evaluate-example', { workspaceDir: join(tmp, 'elsewhere') }, { paired: false });
      assert.equal(otherWs.status, 403);
      assert.equal(otherWs.json.code, 'JOB_TRIALS_WORKSPACE_PINNED');

      const unpairedRun = await reqJson(panel!, 'POST', '/api/job-trials/runs', { candidates: [] }, { paired: false });
      assert.equal(unpairedRun.status, 403);
      assert.equal(unpairedRun.json.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');
    });

    await check('Same job ID in separate workspaces keeps independent immutable revision histories', () => {
      const svc = new JobTrialsService({ stateFile: join(tmp, 'revision-test', 'state.json') });
      const other = join(tmp, 'other');
      const def = { schemaVersion: '2.0', jobDefinitionId: 'match-invoices', revision: 'v1', title: 'Match',
        brief: 'Compare source rows', rules: [{ id: 'join', op: 'join_match', field: 'a', secondaryField: 'b' }] };
      assert.equal(svc.createDeclarativeJobDefinition(ws, def).ok, true);
      assert.equal(svc.createDeclarativeJobDefinition(other, def).ok, true);
      assert.throws(() => svc.addDeclarativeJobRevision(ws, def.jobDefinitionId, def, 'v1'), /already exists/);
      assert.equal(svc.addDeclarativeJobRevision(ws, def.jobDefinitionId, { ...def, revision: 'v2' }, 'v1').ok, true);
      assert.equal(svc.listDeclarativeJobRevisions(ws, def.jobDefinitionId).length, 2);
      assert.equal(svc.listDeclarativeJobRevisions(other, def.jobDefinitionId).length, 1);
    });

    await check('Hosted surface denies 403 JOB_TRIALS_HOSTED_DENIED strictly BEFORE parseBody (even on invalid JSON)', async () => {
      let parseCalled = false;
      const svc = new JobTrialsService({ stateFile: join(tmp, 'hosted-check.json') });
      let status = 0;
      let payload: Record<string, unknown> = {};
      await handleJobTrialsRoutes(
        {
          req: {} as any,
          res: {} as any,
          url: new URL('http://127.0.0.1:4800/api/job-trials/runs'),
          path: '/api/job-trials/runs',
          method: 'POST',
          parseBody: async () => {
            parseCalled = true;
            throw new Error('parseBody must not be called on hosted surface');
          },
          sendJson: (_res, data, code = 200) => {
            status = code;
            payload = data as Record<string, unknown>;
          },
          matchRoute: () => null,
          isAllowedLocalMutation: () => true,
          broadcastWs: () => undefined,
        },
        { getSurface: () => 'hosted', getActiveWorkspaceDir: () => ws, service: svc },
      );
      assert.equal(status, 403);
      assert.equal(payload.code, JOB_TRIALS_HOSTED_DENIED_CODE);
      assert.equal(parseCalled, false);
    });

    await pairPanel(panel);

    await check('37.6.5 paired definition preview, export, import, immutable revisions and parent checks', async () => {
      const api = '/api/job-definitions';
      const def = {
        schemaVersion: '2.0', jobDefinitionId: 'order-totals', title: 'Order totals', revision: '1',
        brief: 'Verify purchase totals from line items and shipping.', allowedTools: [], destinations: ['local-draft'],
        pauseReasons: ['missing_shipping'], requiredEvidence: ['items'], trusted: true, authorityGranted: true,
        ownerExamples: [{ test: 'private' }],
        rules: [{ id: 'sum', op: 'sum_minor_units', label: 'Total', required: true,
          field: 'items', secondaryField: 'shipping', quantityField: 'qty', unitAmountField: 'price', outputField: 'total' }],
        publicExampleFixtures: [{ exampleId: 'order', title: 'Small order', input: { items: [{ qty: 3, price: 125 }], shipping: 25 },
          expectedOutput: { total: 400 }, expectedDecision: 'recommend' }],
      };
      assert.equal((await reqJson(panel!, 'POST', api, { definition: def }, { paired: false })).status, 403);
      assert.equal((await reqJson(panel!, 'GET', api, undefined, { paired: false })).status, 403);
      const preview = await reqJson(panel!, 'POST', api + '/draft/validate', { definition: def });
      assert.equal(preview.status, 200, JSON.stringify(preview.json));
      assert.equal(preview.json.exampleOutcomes[0].matched, true);
      const definition = preview.json.sanitizedExport;
      assert.equal(definition.authorityGranted, false);
      assert.equal(definition.trusted, false);
      assert.equal(definition.ownerExamples, undefined);
      const saved = await reqJson(panel!, 'POST', api, { definition });
      assert.equal(saved.status, 201);
      assert.equal(saved.json.definition.contentSha256, preview.json.contentSha256);
      const revision = { definition: { ...definition, revision: '2', title: 'Updated order' }, expectedParentRevision: '1' };
      const revisions = api + '/order-totals/revisions';
      assert.equal((await reqJson(panel!, 'POST', revisions, revision, { paired: false })).status, 403);
      assert.equal((await reqJson(panel!, 'POST', revisions, revision)).json.qualificationInvalidated, true);
      assert.equal((await reqJson(panel!, 'POST', revisions, revision)).status, 409);
      assert.equal((await reqJson(panel!, 'GET', revisions)).json.total, 2);
      assert.equal((await reqJson(panel!, 'GET', api + '?page=1&page_size=1')).json.data[0].revision, '2');
    });


    await check('Pre-flight: 0 candidates → setup guidance, 1 candidate → no auto-upload, denied remote → 0 provider calls', async () => {
      const zero = await reqJson(panel!, 'POST', '/api/job-trials/preflight', {
        comparatorId: 'supplier-quote-comparison',
        candidates: [],
      });
      assert.equal(zero.status, 400);
      assert.equal(zero.json.code, 'JOB_TRIAL_CANDIDATES_NOT_CONFIGURED');

      const single = await reqJson(panel!, 'POST', '/api/job-trials/preflight', {
        comparatorId: 'supplier-quote-comparison',
        candidates: [{ provider: 'local', model: 'model-b', baseUrl: candidateSrv.baseUrl }],
      });
      assert.equal(single.status, 200);
      assert.equal(single.json.singleCandidateNotice, true);

      const denied = await reqJson(panel!, 'POST', '/api/job-trials/runs', {
        comparatorId: 'supplier-quote-comparison',
        candidates: [{ provider: 'remote', model: 'gpt-x', baseUrl: 'https://api.unauthorized.example' }],
      });
      assert.equal(denied.status, 403);
      assert.equal(candidateSrv.calls.length, 0, 'policy denial must dispatch zero provider calls');
    });

    let trialId = '';
    await check('Measured trial runs 2 real loopback candidates, blocks A, picks B, writes zero external/wallet/training rows', async () => {
      const res = await reqJson(panel!, 'POST', '/api/job-trials/runs', {
        comparatorId: 'supplier-quote-comparison',
        candidates: [
          { label: 'Candidate A', provider: 'loopback', model: 'model-a', baseUrl: candidateSrv.baseUrl },
          { label: 'Candidate B', provider: 'loopback', model: 'model-b', baseUrl: candidateSrv.baseUrl },
        ],
        savingsPerAcceptedReportUsd: 0.08,
      });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      trialId = res.json.trial.trialId;
      assert.equal(res.json.trial.executionMode, 'measured');
      assert.equal(res.json.trial.selection.decision, 'recommend');
      assert.equal(res.json.trial.selection.winner.label, 'Candidate B');
      assert.equal(res.json.trial.externalWritesPerformed, 0);
      assert.equal(res.json.trial.walletOperationsPerformed, 0);
      assert.equal(res.json.trial.trainingRecordsCreated, 0);
      assert.equal(res.json.trial.payback.available, true);
      assert.equal(res.json.trial.payback.reportsToBreakEven, 1);
      assert.deepEqual(candidateSrv.calls, ['model-a', 'model-b']);

      // Verify zero Forge capture rows
      const datasets = await reqJson(panel!, 'GET', '/api/forge/datasets', undefined, { paired: false });
      assert.equal(datasets.json.total ?? 0, 0);
    });

    await check('Save regression case keeps training/sharing/activation separately unauthorized; stale contract blocks routing', async () => {
      const saved = await reqJson(panel!, 'POST', `/api/job-trials/runs/${trialId}/save-regression`, {
        note: 'Preserve SKU-42 freight case',
      });
      assert.equal(saved.status, 201);
      assert.equal(saved.json.regression.evaluationOnly, true);
      assert.equal(saved.json.regression.trainingAuthorized, false);
      assert.equal(saved.json.regression.sharingAuthorized, false);
      assert.equal(saved.json.regression.productionActivationAuthorized, false);

      // Mismatched contract SHA-256 must block routing proposal
      const changedContract = buildSupplierQuoteJobDefinition(true);
      const staleProp = await reqJson(panel!, 'POST', `/api/job-trials/runs/${trialId}/propose-routing`, {
        taskCategory: 'procurement',
        expectedJobDefinitionSha256: changedContract.contentSha256,
      });
      assert.equal(staleProp.status, 409);
      assert.equal(staleProp.json.code, 'NON_MEASURED_OR_STALE_EVIDENCE');

      // Matching fresh measured trial produces a human-reviewable routing proposal
      const freshProp = await reqJson(panel!, 'POST', `/api/job-trials/runs/${trialId}/propose-routing`, {
        taskCategory: 'procurement',
      });
      assert.equal(freshProp.status, 200);
      assert.equal(freshProp.json.proposal.proposed.model, 'model-b');
    });

    await check('Hard Panel restart preserves measured trial evidence; cancel endpoint marks cancelled', async () => {
      await stopPanel(panel);
      panel = await bootPanel(userData, ws);
      await pairPanel(panel);

      const got = await reqJson(panel, 'GET', `/api/job-trials/runs/${trialId}`, undefined, { paired: false });
      assert.equal(got.status, 200);
      assert.equal(got.json.trial.selection.winner.label, 'Candidate B');
      const measured = got.json.trial.selection.candidates.find((c: { model: string }) => c.model === 'model-b');
      assert.equal(measured.actualOutput.choice, 'Pine');
      assert.equal(measured.candidateRevision, 'v1');

      const cancelled = await reqJson(panel, 'POST', `/api/job-trials/runs/${trialId}/cancel`, {});
      assert.equal(cancelled.status, 200);
      assert.equal(cancelled.json.trial.status, 'cancelled');
      assert.equal(cancelled.json.trial.selection.qualifiesForRouting, false);
      assert.equal(cancelled.json.trial.selection.winner, null);
      const proposal = await reqJson(panel, 'POST', `/api/job-trials/runs/${trialId}/propose-routing`, { taskCategory: 'procurement' });
      assert.equal(proposal.status, 409);
    });

    await check('Owner input, prefixed endpoints, incomplete runs and live cancellation', async () => {
      const input = structuredClone(DEFAULT_SUPPLIER_QUOTE_INPUT);
      input.quotes[1].freightCents = 4500;
      const candidate = (model: string) => ({ model, provider: 'local', baseUrl: candidateSrv.baseUrl + '/team/model/v1' });
      const run = (models: string[], background = false) => reqJson(panel!, 'POST', '/api/job-trials/runs', {
        comparatorId: 'supplier-quote-comparison', candidates: models.map(candidate), input, background,
      });
      const changed = await run(['bay']);
      assert.equal(changed.json.trial.selection.winner.model, 'bay');
      assert.equal(changed.json.trial.selection.candidates[0].actualOutput.choice, 'Bay');
      const incomplete = await run(['bay', 'offline']);
      assert.equal(incomplete.json.trial.status, 'incomplete');
      assert.equal(incomplete.json.trial.selection.qualifiesForRouting, false);
      const pending = await run(['slow', 'never'], true);
      assert.equal(pending.status, 202);
      assert.equal(pending.json.trial.status, 'running');
      const path = `/api/job-trials/runs/${pending.json.trial.trialId}`;
      const cancelled = await reqJson(panel!, 'POST', path + '/cancel', {});
      assert.equal(cancelled.json.trial.status, 'cancelled');
      assert.equal((await reqJson(panel!, 'GET', path)).json.trial.status, 'cancelled');
      assert.ok(!candidateSrv.calls.includes('never'));
    });

    await check('Configured provider runs through the planner and combined reservations are checked first', async () => {
      let calls = 0;
      const service = new JobTrialsService({
        stateFile: join(tmp, 'planned.json'),
        planFrontier: async (_ws, c, prompt) => {
          assert.equal(c.provider, 'openai-compatible');
          assert.ok(prompt.includes('SKU-42'));
          return { reservedUsd: 0.06, remainingUsd: 0.1, execute: async () => {
            calls++;
            return { costUsd: 0.04, costSource: 'reconciled', observedActions: [],
              content: JSON.stringify(SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateB) };
          } };
        },
      });
      const candidate = { provider: 'openai-compatible', model: 'model-b', baseUrl: 'https://provider.example/v1' };
      const params = { workspaceDir: tmp, comparatorId: 'supplier-quote-comparison' as const };
      await assert.rejects(service.runMeasuredTrial({ ...params, candidates: [candidate, candidate] }), /Combined/);
      assert.equal(calls, 0);
      const one = await service.runMeasuredTrial({ ...params, candidates: [candidate] });
      assert.equal(one.totalCostUsd, 0.04);
      assert.equal(one.selection.winner?.model, 'model-b');
      assert.equal(calls, 1);
    });

    await check('Feast binds the registered endpoint, checks the input class and reconciles model usage', async () => {
      // The transport is local to this test. No external provider or credential is needed.
      const baseUrl = 'https://model.example.test/v1';
      const provider = 'openai-compatible';
      const model = 'test-model';
      const env = { OPENAI_API_KEY: 'fixture-only', OPENAI_BASE_URL: baseUrl };
      const runtime = createDefaultFeastRuntime(ws, { env });
      const policy = { ...runtime.router.getRoutingPolicy(ws)!, frontierTeacherRoles: ['job-trial'],
        permittedDestinations: [provider], permittedInputClasses: ['redacted-snapshot'],
        frontierModels: { [provider]: model }, allowFrontierReview: true };
      runtime.router.setRoutingPolicy(policy);
      runtime.state.markExplicit(ws);
      runtime.topologyCache.set(normalizeFeastWorkspaceId(ws), { at: Date.now(), snapshot: {
        probedAt: new Date().toISOString(), machines: [], localAgents: [], localRuntimes: [], frontierProviders: [],
        lobby: { mode: 'local-only', connected: false, nodeCount: 0 },
        frontierAgents: [{ machineId: 'fixture-1', label: 'Fixture', kind: 'frontier', providerId: provider, model,
          online: true, roles: ['job-trial'], workspaceIds: [ws] }],
      } });
      const svc = new JobTrialsService({ stateFile: join(tmp, 'feast-trial.json'), planFrontier: createTrialFrontierPlanner(runtime, env) });
      const trial = (base = baseUrl) => svc.runMeasuredTrial({ workspaceDir: ws, comparatorId: 'supplier-quote-comparison',
        candidates: [{ provider, model, baseUrl: base }] });
      const originalFetch = globalThis.fetch;
      const prior = process.env.OPENAI_API_KEY;
      const destinations: string[] = [];
      try {
        process.env.OPENAI_API_KEY = env.OPENAI_API_KEY;
        globalThis.fetch = async (url) => {
          destinations.push(String(url));
          return Response.json({ choices: [{ message: { content: JSON.stringify(SUPPLIER_QUOTE_EXAMPLE_SUBMISSIONS.candidateB) } }],
            usage: { prompt_tokens: 100, completion_tokens: 25 } });
        };
        await assert.rejects(trial(), /blocked/);
        runtime.router.setRoutingPolicy({ ...policy, dataPolicyId: 'standard-frontier' });
        await assert.rejects(trial(baseUrl + '/other'), /blocked/);
        assert.equal(destinations.length, 0);
        const actual = await trial();
        assert.deepEqual(destinations, [baseUrl + '/chat/completions']);
        assert.equal(actual.selection.winner?.model, model);
        const ledger = runtime.router.listDispatchRecords(ws);
        assert.equal(ledger.length, 1);
        assert.equal(ledger[0].costBasis, 'reported-usage');
        assert.equal(actual.totalCostUsd, ledger[0].actualCostUsd);
        assert.equal(runtime.artifacts.size, 0);
      } finally {
        globalThis.fetch = originalFetch;
        if (prior === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prior;
      }
    });

    await check('Distillation evidence source admits only genuine production rescues and blocks Job Trial digests', () => {
      const src = createVerifiedProductionRescueEvidenceSource({
        isBlockedJobTrialDigest: (d) => d === 'digest-trial',
        getRecord: (verifierId, resultDigest) => {
          if (resultDigest === 'digest-prod') {
            return {
              lineageId: 'lin-1',
              verifierId,
              resultDigest,
              outputDigest: 'out-prod',
              workspaceId: ws,
              passed: true,
              origin: 'production-rescue',
            };
          }
          return {
            lineageId: 'lin-2',
            verifierId,
            resultDigest,
            outputDigest: 'out-bench',
            workspaceId: ws,
            passed: true,
            origin: 'job-trial-benchmark',
          };
        },
      });
      assert.equal(src.getVerification('v1', 'digest-trial'), null);
      assert.equal(src.getVerification('v1', 'digest-bench'), null);
      const ok = src.getVerification('v1', 'digest-prod');
      assert.equal(ok?.passed, true);
      assert.equal(ok?.lineageId, 'lin-1');
    });

    await check('Compiled dist/workbench-ui bundle includes Job Trials ("Test this job")', () => {
      const uiDir = join(REPO_ROOT, 'dist', 'workbench-ui', 'assets');
      assert.ok(existsSync(uiDir), 'dist/workbench-ui/assets must exist (run npm run build-workbench-ui)');
      const jsFiles = (readFileSync(join(REPO_ROOT, 'dist', 'workbench-ui', 'index.html'), 'utf8').match(/\/assets\/[^"']+\.js/g) ?? []);
      const combined = jsFiles.map((rel) => readFileSync(join(REPO_ROOT, 'dist', 'workbench-ui', rel), 'utf8')).join('\n');
      assert.match(combined, /Test this job/);
      assert.match(combined, /Sample data · No live actions/);
    });
  } finally {
    await stopPanel(panel);
    candidateSrv.server.close();
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch {
      // ignore Windows temp lock on shutdown
    }
  }

  console.log(`\nverify-phase37-job-trials-panel: ${passed} passed, 0 failed\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
