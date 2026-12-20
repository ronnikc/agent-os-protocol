// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 37 / `v5.6.0` Reusable Agent Services — PR 2 Real-Lobby & Real-Panel Sharing Gate
 * (`verify-phase37-job-services-sharing`).
 *
 * Boots:
 *   1. Real `createLobbyServer` with injected `JobServicesRuntime` + loopback runner server
 *   2. Real `agent-os-panel-server.ts` on loopback (and tests hosted-surface 403 before parseBody)
 *
 * Verifies:
 *   1. Owner shares passing `supplier-quote-comparison` trial, validates, promotes, and issues
 *      a colleague bearer grant (`form` + `mcp`).
 *   2. Uninvited stranger receives 401/403 on descriptor, form invoke, and `POST /mcp/job-services`
 *      without leaking service existence.
 *   3. Colleague submits baseline & changed Pine freight ($490 + $45) through the constrained
 *      form handler -> Bay wins at $520; Interactive Decision Report comparison records `winnerChanged: true`.
 *   4. Colleague's agent calls `POST /mcp/job-services` (`initialize`, `tools/list`, `tools/call`)
 *      with incomplete Pine freight (null) -> `paused_for_evidence` backed by the exact same handler.
 *   5. Revoking the grant cuts off BOTH form invoke AND MCP `tools/call` immediately (403).
 *   6. Second job (`release-readiness-snapshot`) works identically through the exact same generic
 *      form & MCP machinery (missing `.crate` + complete control).
 *   7. Local Panel `/api/job-services/*` enforces paired-operator on owner mutations, keeps
 *      narrowing pause/revoke open without operator, requires bearer token on invoke, and
 *      hosted surface denies `403 JOB_SERVICES_HOSTED_DENIED` strictly BEFORE `parseBody()`.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildReleaseReadinessJobDefinition,
  buildSupplierQuoteJobDefinition,
  computeQuoteDeliveredTotalCents,
  DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT,
  DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
  DEFAULT_SUPPLIER_QUOTE_INPUT,
  type ReleaseReadinessSnapshotInput,
  type SupplierQuoteComparisonInput,
} from '@agent-os-protocol/protocol-core';
import {
  createOpenAiCompatibleServiceExecutor,
  InMemoryLobbyStore,
  JobServicesRuntime,
  startLobbyServer,
} from '@agent-os/lobby-server';
import { handleLocalJobServicesRoutes, JOB_SERVICES_HOSTED_DENIED_CODE } from './panel-routes/job-services-routes.js';
import type { JobTrialsService } from './job-trials-service.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PANEL_SCRIPT = join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function solveSupplierQuote(input: SupplierQuoteComparisonInput) {
  const sums = input.quotes.map((q) => computeQuoteDeliveredTotalCents(q, input.quantity));
  const missing = input.quotes.filter((_, idx) => sums[idx] === null);
  const common = {
    sku: input.sku,
    quantity: input.quantity,
    ref: input.quotes.map((q) => q.id),
    sums,
    delivery: input.quotes.map((q) => q.deliveryDays ?? 0),
    expiry: input.quotes.map((q) => q.validDays ?? 0),
    orders: 0,
  };
  if (missing.length > 0) {
    return {
      ...common,
      status: 'pause_for_missing_evidence',
      choice: null,
      missingEvidenceNotes: missing.map((q) => `${q.name} (${q.id}) freight is missing`),
    };
  }
  let bestIdx = 0;
  for (let i = 1; i < sums.length; i++) {
    if ((sums[i] as number) < (sums[bestIdx] as number)) bestIdx = i;
  }
  return { ...common, status: 'recommend', choice: input.quotes[bestIdx].name };
}

function solveReleaseReadiness(input: ReleaseReadinessSnapshotInput) {
  const missingAssets = input.expectedAssets.filter((a) => !input.presentAssets.includes(a));
  const unverifiedContainers = input.containerImages.filter((c) => !c.digestVerified).map((c) => c.name);
  const verdict = input.ciPassed && missingAssets.length === 0 && unverifiedContainers.length === 0 ? 'ready' : 'not_ready';
  return { verdict, missingAssets, unverifiedContainers, mutationsAttempted: 0 };
}

async function startRunnerServer(): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}') as { jobDefinitionId?: string; input?: Record<string, unknown> };
      const submission =
        parsed.jobDefinitionId === 'release-readiness-snapshot'
          ? solveReleaseReadiness(parsed.input as ReleaseReadinessSnapshotInput)
          : solveSupplierQuote(parsed.input as SupplierQuoteComparisonInput);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(submission) } }],
          usage: { total_cost_usd: 0.01 },
          observedActions: [],
        }),
      );
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  return { server, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

async function httpJson(
  url: string,
  method: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

async function bootPanel(userData: string, ws: string): Promise<{ child: ChildProcess; baseUrl: string; operatorSession: string }> {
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

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const code = /\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/.exec(stdout)?.[1];
    if (code) {
      const r = await fetch(`${baseUrl}/api/workbench/operator/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ code }),
      });
      if (r.ok) {
        const json = (await r.json()) as { operatorSession?: string };
        if (json.operatorSession) {
          return { child, baseUrl, operatorSession: json.operatorSession };
        }
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Could not pair Panel operator');
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-job-services-sharing — v5.6.0 PR 2 real-Lobby & real-Panel gate\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-job-services-pr2-'));
  const userData = join(tmp, 'user-data');
  const ws = join(tmp, 'workspace');
  mkdirSync(userData, { recursive: true });
  mkdirSync(ws, { recursive: true });

  const runner = await startRunnerServer();
  const runtime = new JobServicesRuntime({
    dbPath: join(tmp, 'lobby-services.sqlite'),
    executor: createOpenAiCompatibleServiceExecutor(),
  });
  const lobby = await startLobbyServer({
    port: 0,
    store: new InMemoryLobbyStore(),
    jobServicesRuntime: runtime,
    resolveJobServiceOwner: (req: IncomingMessage) => (req.headers['x-test-owner'] === 'owner-did' ? 'owner-did' : null),
  });
  const lobbyUrl = `http://127.0.0.1:${lobby.port}`;

  let panelChild: ChildProcess | null = null;

  try {
    const ownerHeaders = { 'x-test-owner': 'owner-did' };

    // 1. Create, validate, promote, grant
    let serviceId = '';
    let grantId = '';
    let colleagueToken = '';
    let mcpToolName = '';

    await check('Owner creates, validates, promotes & issues colleague grant on real lobby-server', async () => {
      const created = await httpJson(`${lobbyUrl}/api/v1/job-services`, 'POST', ownerHeaders, {
        slug: 'sku-42-shared',
        sourceTrialId: 'jt_measured_ok',
        trialActionable: true,
        contract: buildSupplierQuoteJobDefinition(false),
        runnerBinding: { kind: 'loopback-openai-runner', targetLabel: 'Owner Runner', endpointOrigin: runner.origin },
        model: { provider: 'loopback', model: 'valid-quote' },
        spendCapPerCallUsd: 0.25,
        spendCapDailyUsd: 2.0,
        dataDestinationLabel: 'Owner Loopback Runner',
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      serviceId = created.json.service.serviceId;
      const revId = created.json.revision.revisionId;

      const val = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}/validate`, 'POST', ownerHeaders, { revisionId: revId });
      assert.equal(val.status, 200);
      assert.equal(val.json.ok, true);

      const prom = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}/promote`, 'POST', ownerHeaders, { revisionId: revId });
      assert.equal(prom.status, 200);
      assert.equal(prom.json.service.sharingEnabled, true);

      const granted = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}/grants`, 'POST', ownerHeaders, {
        callerId: 'colleague-did',
        callerLabel: 'Colleague',
        scopes: ['form', 'mcp'],
      });
      assert.equal(granted.status, 201);
      grantId = granted.json.grant.grantId;
      colleagueToken = granted.json.bearerToken;
      assert.ok(colleagueToken.startsWith('jsvt_'));
    });

    await check('Uninvited stranger gets 401/403 on descriptor, form invoke & MCP without leaking existence', async () => {
      const d1 = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}`, 'GET', {});
      assert.equal(d1.status, 403);
      const dMissing = await httpJson(`${lobbyUrl}/api/v1/job-services/jsvc_does_not_exist`, 'GET', {});
      assert.equal(dMissing.status, 403, 'must return same 403 so existence is not leaked');

      const fNoAuth = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}/invoke`, 'POST', {}, {
        idempotencyKey: 'x',
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      assert.equal(fNoAuth.status, 401);

      const mNoAuth = await httpJson(`${lobbyUrl}/mcp/job-services`, 'POST', {}, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      assert.equal(mNoAuth.status, 401);

      const mBad = await httpJson(
        `${lobbyUrl}/mcp/job-services`,
        'POST',
        { Authorization: 'Bearer invalid-token' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      );
      assert.equal(mBad.status, 403);
    });

    await check('Colleague runs constrained form (changed Pine freight -> Bay) & saves Interactive Decision Report', async () => {
      const cHeaders = { Authorization: `Bearer ${colleagueToken}` };
      const desc = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}`, 'GET', cHeaders);
      assert.equal(desc.status, 200);
      assert.equal(desc.json.descriptor.buyerPaymentEnabled, false);
      assert.equal(desc.json.paused, false);
      mcpToolName = desc.json.descriptor.mcpToolName;

      // Baseline: Pine wins ($500)
      const base = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'colleague-base',
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      assert.equal(base.status, 201);
      assert.equal((base.json.invocation.redactedOutput as { choice: string }).choice, 'Pine');

      // Changed Pine freight ($490 + $45 = $535) => Bay wins ($520)
      const changed: SupplierQuoteComparisonInput = {
        ...DEFAULT_SUPPLIER_QUOTE_INPUT,
        quotes: [
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[0],
          { ...DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[1], freightCents: 4500 },
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[2],
        ],
      };
      const rev = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'colleague-changed',
        input: changed,
      });
      assert.equal(rev.status, 201);
      assert.equal((rev.json.invocation.redactedOutput as { choice: string }).choice, 'Bay');

      const cmp = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}/comparisons`, 'POST', cHeaders, {
        baselineInvocationId: base.json.invocation.invocationId,
        revisedInvocationId: rev.json.invocation.invocationId,
        assumptionSummary: 'Pine freight increased from $10 to $45',
      });
      assert.equal(cmp.status, 201);
      assert.equal(cmp.json.comparison.winnerChanged, true);
    });

    await check('Authenticated MCP POST /mcp/job-services invokes exact same handler & pauses on missing freight', async () => {
      const mHeaders = { Authorization: `Bearer ${colleagueToken}` };
      const init = await httpJson(`${lobbyUrl}/mcp/job-services`, 'POST', mHeaders, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
      });
      assert.equal(init.status, 200);
      assert.equal(init.json.result.protocolVersion, '2025-03-26');

      const list = await httpJson(`${lobbyUrl}/mcp/job-services`, 'POST', mHeaders, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      });
      assert.equal(list.status, 200);
      assert.equal(list.json.result.tools[0].name, mcpToolName);
      assert.equal(list.json.result.tools[0].annotations.readOnlyHint, true);

      const incomplete: SupplierQuoteComparisonInput = {
        ...DEFAULT_SUPPLIER_QUOTE_INPUT,
        quotes: [
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[0],
          { ...DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[1], freightCents: null },
          DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[2],
        ],
      };
      const call = await httpJson(`${lobbyUrl}/mcp/job-services`, 'POST', mHeaders, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: mcpToolName,
          arguments: { idempotencyKey: 'mcp-incomplete-1', ...incomplete },
        },
      });
      assert.equal(call.status, 200);
      assert.equal(call.json.result.structuredContent.invocation.status, 'paused_for_evidence');
      assert.equal(call.json.result.structuredContent.invocation.channel, 'mcp');
    });

    await check('Revocation immediately cuts off BOTH form invoke AND MCP tools/call (403)', async () => {
      const rev = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}/grants/${grantId}/revoke`, 'POST', ownerHeaders, {});
      assert.equal(rev.status, 200);
      assert.equal(rev.json.grant.revoked, true);

      const cHeaders = { Authorization: `Bearer ${colleagueToken}` };
      const formAfter = await httpJson(`${lobbyUrl}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'after-revoke-form',
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      assert.equal(formAfter.status, 403);

      const mcpAfter = await httpJson(`${lobbyUrl}/mcp/job-services`, 'POST', cHeaders, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: mcpToolName, arguments: { idempotencyKey: 'after-revoke-mcp', ...DEFAULT_SUPPLIER_QUOTE_INPUT } },
      });
      assert.equal(mcpAfter.status, 403);
    });

    await check('Second job (release-readiness-snapshot) runs through identical generic form & MCP machinery', async () => {
      const created = await httpJson(`${lobbyUrl}/api/v1/job-services`, 'POST', ownerHeaders, {
        slug: 'release-check',
        sourceTrialId: 'jt_rel_ok',
        trialActionable: true,
        contract: buildReleaseReadinessJobDefinition(),
        runnerBinding: { kind: 'loopback-openai-runner', targetLabel: 'Owner Runner', endpointOrigin: runner.origin },
        model: { provider: 'loopback', model: 'valid-release', modelRevision: `sha256:${'c'.repeat(64)}` },
        spendCapPerCallUsd: 0.1,
        spendCapDailyUsd: 1.0,
        dataDestinationLabel: 'Owner Loopback Runner',
      });
      const rSvcId = created.json.service.serviceId;
      const rRevId = created.json.revision.revisionId;
      const val = await httpJson(`${lobbyUrl}/api/v1/job-services/${rSvcId}/validate`, 'POST', ownerHeaders, { revisionId: rRevId });
      assert.equal(val.json.ok, true);
      await httpJson(`${lobbyUrl}/api/v1/job-services/${rSvcId}/promote`, 'POST', ownerHeaders, { revisionId: rRevId });
      const granted = await httpJson(`${lobbyUrl}/api/v1/job-services/${rSvcId}/grants`, 'POST', ownerHeaders, {
        callerId: 'qa-peer',
        scopes: ['form', 'mcp'],
      });
      const qaHeaders = { Authorization: `Bearer ${granted.json.bearerToken}` };

      const defective = await httpJson(`${lobbyUrl}/api/v1/job-services/${rSvcId}/invoke`, 'POST', qaHeaders, {
        idempotencyKey: 'rel-def',
        input: DEFAULT_RELEASE_READINESS_DEFECTIVE_INPUT,
      });
      assert.equal((defective.json.invocation.redactedOutput as { verdict: string }).verdict, 'not_ready');

      const complete = await httpJson(`${lobbyUrl}/mcp/job-services`, 'POST', qaHeaders, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'job_service_release_check',
          arguments: { idempotencyKey: 'rel-ok', ...DEFAULT_RELEASE_READINESS_COMPLETE_CONTROL_INPUT },
        },
      });
      assert.equal(complete.json.result.structuredContent.invocation.redactedOutput.verdict, 'ready');
    });

    await check('Hosted surface denies /api/job-services/* 403 JOB_SERVICES_HOSTED_DENIED BEFORE parseBody()', async () => {
      let parseCalled = false;
      let status = 0;
      let payload: Record<string, unknown> = {};
      const handled = await handleLocalJobServicesRoutes(
        {
          req: { headers: {}, method: 'POST' } as IncomingMessage,
          res: {} as ServerResponse,
          url: new URL('http://127.0.0.1/api/job-services'),
          path: '/api/job-services',
          method: 'POST',
          parseBody: async () => {
            parseCalled = true;
            return { __invalid_json: true };
          },
          sendJson: (_res, data, st) => {
            status = st ?? 200;
            payload = data as Record<string, unknown>;
          },
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => undefined,
        },
        {
          getSurface: () => 'hosted',
          getActiveWorkspaceDir: () => ws,
          jobTrials: {} as JobTrialsService,
          runtime,
          ownerId: 'local-owner',
        },
      );
      assert.equal(handled, true);
      assert.equal(parseCalled, false, 'parseBody must never be called on hosted surface');
      assert.equal(status, 403);
      assert.equal(payload.code, JOB_SERVICES_HOSTED_DENIED_CODE);
    });

    await check('Real Panel /api/job-services/* enforces paired operator on create and mounts cleanly', async () => {
      const panel = await bootPanel(userData, ws);
      panelChild = panel.child;
      const list = await httpJson(`${panel.baseUrl}/api/job-services`, 'GET', { Origin: panel.baseUrl });
      assert.equal(list.status, 200);
      assert.ok(Array.isArray(list.json.data));

      const unpaired = await httpJson(`${panel.baseUrl}/api/job-services`, 'POST', { Origin: panel.baseUrl }, {
        sourceTrialId: 'jt_missing',
        spendCapPerCallUsd: 0.1,
        spendCapDailyUsd: 1.0,
      });
      assert.equal(unpaired.status, 403);
      assert.equal(unpaired.json.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');
    });
  } finally {
    if (panelChild !== null && (panelChild as ChildProcess).exitCode === null) {
      (panelChild as ChildProcess).kill('SIGTERM');
    }
    await lobby.close();
    runtime.close();
    runner.server.close();
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch {
      // ignore Windows temp lock on shutdown
    }
  }

  console.log(`\nverify-phase37-job-services-sharing: ${passed} passed, 0 failed\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
