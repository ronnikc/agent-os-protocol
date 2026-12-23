// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 19.0.0 (`AO-19A`) Verification Gate — Time-Travel Trace Debugger &
 * Unified FinOps Cost Ledger (USD + CCD/PLT + Sponsored Savings).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import {
  ExecutionGovernancePipeline,
  ExecutionTraceDebugger,
  UnifiedFinOpsCostLedger,
  WorkspaceFinOpsGuard,
} from '@agent-os-protocol/protocol-core';
import {
  AutomationRuleEngine,
  InMemoryLobbyStore,
  LobbyCoordinator,
  UnifiedDecisionReceiptStore,
} from '@agent-os/lobby-server';
import { handleOpsRoutes } from './panel-routes/ops-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}:`, err instanceof Error ? err.message : String(err));
  }
}

async function main(): Promise<void> {
  console.log('verify-time-travel-debugger — Phase 19 Sprint 19.0.0 Trace Debugger & Cost Ledger Gate\n');

  const debuggerStore = new ExecutionTraceDebugger();
  const costLedger = new UnifiedFinOpsCostLedger();

  await test('1. ExecutionTraceDebugger attaches to ExecutionGovernancePipeline & scrubs secrets', async () => {
    const pipeline = new ExecutionGovernancePipeline({
      organizationId: 'org-19a',
      lobbyId: 'lobby-19a',
      agentId: 'debugger-agent',
      sink: debuggerStore.createPipelineSink({
        sessionId: 'sess_19a_1',
        organizationId: 'org-19a',
        lobbyId: 'lobby-19a',
        agentId: 'debugger-agent',
        taskId: 'task_19a',
      }),
    });

    await pipeline.execute({
      callerKind: 'local-tool',
      action: 'read_file',
      resource: 'README.md',
      terms: { path: 'README.md' },
      execute: () => 'ok',
    });

    debuggerStore.recordFrame({
      sessionId: 'sess_19a_1',
      organizationId: 'org-19a',
      lobbyId: 'lobby-19a',
      agentId: 'debugger-agent',
      stage: 'confined_execution',
      callerKind: 'mcp-proxy',
      action: 'fetch_secret_note',
      resource: 'mcp://notes',
      status: 'allowed',
      durationMs: 14,
      screenshotSha256: 'b'.repeat(64),
      tokenUsage: { inputTokens: 1200, outputTokens: 350 },
      usdCost: 0.0125,
      inputSummary: 'Read note with leaked key sk-ant-api03-TOPSECRET9999999999999999',
      outputSummary: 'Returned sanitized summary',
    });

    await pipeline.execute({
      callerKind: 'governance-bridge',
      action: 'deploy_prod',
      resource: 'prod://cluster',
      requireApproval: true,
      terms: { release: 'v2.7.0' },
      execute: () => 'never-runs',
    });

    const session = debuggerStore.getSession('sess_19a_1');
    assert.ok(session, 'session should exist');
    assert.equal(session.frames.length, 3);
    assert.equal(session.traceSha256.length, 64);
    assert.ok(!JSON.stringify(session).includes('TOPSECRET9999999999999999'), 'secret must be scrubbed from frames');
    assert.equal(session.frames[2].status, 'denied');
  });

  await test('2. Fork & Replay from Step N slices deterministically, exports .agent-os-eval.json & rejects out-of-range', () => {
    const forked = debuggerStore.forkSessionAtStep('sess_19a_1', 1, {
      targetMode: 'eval-fixture',
      workspaceSnapshotRef: 'snap_01',
    });
    assert.equal(forked.forkedAtStep, 1);
    assert.equal(forked.preservedFrames.length, 2);
    assert.equal(forked.droppedFrameCount, 1);
    assert.equal(forked.replayDescriptor.resumeFromStepIndex, 2);
    assert.equal(forked.replayDescriptor.workspaceSnapshotRef, 'snap_01');
    assert.equal(forked.evalFixture.schema, 'agent-os-eval-fixture/v1');
    assert.equal(forked.evalFixture.steps.length, 2);
    assert.equal(forked.evalFixture.fixtureSha256.length, 64);
    assert.equal(forked.forkSha256.length, 64);

    assert.throws(() => debuggerStore.forkSessionAtStep('sess_19a_1', 99), RangeError);
    assert.throws(() => debuggerStore.forkSessionAtStep('sess_19a_1', -1), RangeError);
  });

  await test('3. UnifiedFinOpsCostLedger aggregates USD + CCD/PLT + sponsored savings & neutralizes CSV injection', () => {
    costLedger.record({
      organizationId: 'org-19a',
      lobbyId: 'lobby-19a',
      agentId: 'backend-dev',
      taskId: 'task_fin_1',
      category: 'llm_inference',
      modelOrAsset: 'claude-sonnet-4-5',
      inputTokens: 4000,
      outputTokens: 1200,
      usdCost: 0.045,
    });
    costLedger.record({
      organizationId: 'org-19a',
      lobbyId: 'lobby-19a',
      agentId: 'commerce-agent',
      taskId: 'task_fin_1',
      category: 'x402_settlement',
      modelOrAsset: 'CCD+EURC',
      usdCost: 1.5,
      ccdAtomicCost: '2500000',
      pltTokenId: 'EURC',
      pltAtomicCost: '1500000',
      sponsoredSavingsUsd: 0.02,
      facilitatorPreset: 'fizzl-mainnet-sponsored',
      decisionReceiptDigest: 'c'.repeat(64),
    });
    costLedger.record({
      organizationId: 'org-19a',
      lobbyId: 'lobby-19a',
      agentId: '=CMD()_agent',
      taskId: 'task_fin_2',
      category: 'facilitator_sponsored',
      modelOrAsset: 'CCD',
      usdCost: 0,
      ccdAtomicCost: '500000',
      sponsoredSavingsUsd: 0.015,
    });

    const report = costLedger.exportJson({ organizationId: 'org-19a' });
    assert.equal(report.schema, 'agent-os-cost-ledger/v1');
    assert.equal(report.reportSha256.length, 64);
    assert.equal(report.summary.totalEntries, 3);
    assert.equal(report.summary.totalInputTokens, 4000);
    assert.equal(report.summary.totalOutputTokens, 1200);
    assert.equal(report.summary.totalUsdCost, 1.545);
    assert.equal(report.summary.totalCcdAtomicCost, '3000000');
    assert.equal(report.summary.totalPltByTokenId['EURC'], '1500000');
    assert.equal(report.summary.totalSponsoredSavingsUsd, 0.035);
    assert.equal(report.summary.byTask['task_fin_1'].entries, 2);

    const csv = costLedger.exportCsv({ organizationId: 'org-19a' });
    assert.ok(csv.startsWith('entryId,recordedAt,organizationId,'));
    assert.ok(csv.includes("'=CMD()_agent"), 'CSV formula injection must be neutralized with leading quote');
  });

  await test('4. Live Panel /api/ops/traces* & /api/ops/cost-ledger (JSON + CSV) & UI waterfall wiring work end-to-end', async () => {
    const store = new InMemoryLobbyStore();
    const coordinator = new LobbyCoordinator(store);
    const automationEngine = new AutomationRuleEngine();
    const finops = new WorkspaceFinOpsGuard({
      workspaceId: 'ws-19a',
      dailyBudgetUsd: 25,
      monthlyBudgetUsd: 250,
      maxSingleCallUsd: 2,
      requireLocalForSensitive: false,
    });
    const receipts = new UnifiedDecisionReceiptStore();

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const ctx: PanelRouteContext = {
        req,
        res,
        url,
        path: url.pathname,
        method: req.method || 'GET',
        parseBody: () =>
          new Promise((resolveBody) => {
            const chunks: Buffer[] = [];
            req.on('data', (c: Buffer) => chunks.push(c));
            req.on('end', () => {
              try {
                resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>);
              } catch {
                resolveBody({});
              }
            });
          }),
        sendJson: (r, data, status = 200) => {
          r.writeHead(status, { 'Content-Type': 'application/json' });
          r.end(JSON.stringify(data));
        },
        isAllowedLocalMutation: () => true,
        matchRoute: () => null,
        broadcastWs: () => {},
      };
      void handleOpsRoutes(ctx, {
        localLobbyId: 'local-19a',
        localLobbyStore: store,
        coordinator,
        automationEngine,
        workspaceFinOpsGuard: finops,
        unifiedReceiptStore: receipts,
        getActiveWorkspaceDir: () => REPO_ROOT,
        getTelemetryStore: () => ({ listOutcomes: () => [] }) as any,
        getLivingMemoryStore: () => ({ listMemories: () => [] }) as any,
        traceDebugger: debuggerStore,
        costLedger,
      }).then((handled) => {
        if (!handled) ctx.sendJson(res, { ok: false }, 404);
      });
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const listRes = await fetch(`${base}/api/ops/traces`);
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as { ok: boolean; sessions: Array<{ sessionId: string }> };
      assert.equal(listBody.ok, true);
      assert.ok(listBody.sessions.some((s) => s.sessionId === 'sess_19a_1'));

      const forkRes = await fetch(`${base}/api/ops/traces/fork`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'sess_19a_1', stepIndex: 0, targetMode: 'local-sandbox' }),
      });
      assert.equal(forkRes.status, 200);
      const forkBody = (await forkRes.json()) as { ok: boolean; fork: { preservedFrames: unknown[] } };
      assert.equal(forkBody.fork.preservedFrames.length, 1);

      const jsonRes = await fetch(`${base}/api/ops/cost-ledger?format=json`);
      assert.equal(jsonRes.status, 200);
      const jsonBody = (await jsonRes.json()) as { ok: boolean; report: { summary: { totalEntries: number } } };
      assert.equal(jsonBody.report.summary.totalEntries, 3);

      const csvRes = await fetch(`${base}/api/ops/cost-ledger?format=csv&download=1`);
      assert.equal(csvRes.status, 200);
      assert.match(csvRes.headers.get('content-type') || '', /text\/csv/);
      const csvBody = await csvRes.text();
      assert.match(csvBody, /claude-sonnet-4-5/);

      const opsRoutes = readFileSync(join(REPO_ROOT, 'agent-os', 'scripts', 'panel-routes', 'ops-routes.ts'), 'utf8');
      assert.match(opsRoutes, /\/api\/ops\/traces\/fork/);
      assert.match(opsRoutes, /\/api\/ops\/cost-ledger/);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  console.log(`\nverify-time-travel-debugger: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
