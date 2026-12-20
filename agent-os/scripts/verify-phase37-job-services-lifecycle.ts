// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 37 / `v5.6.0` Reusable Agent Services — PR 3 Lifecycle, Rollback, Pinning & Recovery Gate
 * (`verify-phase37-job-services-lifecycle`).
 *
 * Boots REAL `startLobbyServer` instances across hard restarts with a controlled loopback
 * model server supporting delayed in-flight execution and fault injection:
 *  1. Broken candidate revision (`cheapest base price`) fails validation & refuses promotion (409)
 *     while `rev_1` keeps serving fresh colleague requests cleanly.
 *  2. Valid `rev_2` validates, promotes, serves new requests, and rolls back to `rev_1`.
 *  3. An in-flight request started on `rev_1` stays pinned to `rev_1` through BOTH promotion
 *     to `rev_2` AND rollback back to `rev_1`.
 *  4. Hard server restart + retry with the same `idempotencyKey` replays the original `rev_1`
 *     result (`idempotentReplay: true`) without silent revision drift.
 *  5. Interrupted in-flight dispatch returns `409 RECONCILIATION_REQUIRED` with ZERO
 *     double-dispatch across restart; owner `POST .../invocations/:id/resolve` clears it.
 *  6. Live revocation stops next request before dispatch; `GET .../metrics` accurately tracks
 *     time-to-first-external-use, distinct inputs, repeats, failures, and creator interventions.
 *  7. `GET .../revisions` returns full history with validation checks & digests justifying promotion.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSupplierQuoteJobDefinition,
  computeQuoteDeliveredTotalCents,
  DEFAULT_SUPPLIER_QUOTE_INPUT,
  type SupplierQuoteComparisonInput,
} from '@agent-os-protocol/protocol-core';
import {
  createOpenAiCompatibleServiceExecutor,
  InMemoryLobbyStore,
  JobServicesRuntime,
  startLobbyServer,
} from '@agent-os/lobby-server';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function solveSupplierQuote(input: SupplierQuoteComparisonInput, bug = false) {
  const sums = input.quotes.map((q) => computeQuoteDeliveredTotalCents(q, input.quantity));
  const missing = input.quotes.filter((_, i) => sums[i] === null);
  const common = {
    sku: input.sku,
    quantity: input.quantity,
    ref: input.quotes.map((q) => q.id),
    sums,
    delivery: input.quotes.map((q) => q.deliveryDays ?? 0),
    expiry: input.quotes.map((q) => q.validDays ?? 0),
    orders: 0,
  };
  if (bug) {
    let best = 0;
    for (let i = 1; i < input.quotes.length; i++) {
      if (input.quotes[i].unitCents < input.quotes[best].unitCents) best = i;
    }
    return { ...common, status: 'recommend', choice: input.quotes[best].name };
  }
  if (missing.length > 0) {
    return {
      ...common,
      status: 'pause_for_missing_evidence',
      choice: null,
      missingEvidenceNotes: missing.map((q) => `${q.name} (${q.id}) missing freight`),
    };
  }
  let best = 0;
  for (let i = 1; i < sums.length; i++) {
    if ((sums[i] as number) < (sums[best] as number)) best = i;
  }
  return { ...common, status: 'recommend', choice: input.quotes[best].name };
}

interface ControlledRunner {
  server: Server;
  origin: string;
  holdNext: boolean;
  failNext: boolean;
  releaseHeld: () => void;
  callCount: () => number;
  sawInFlight: () => Promise<void>;
}

async function startControlledRunner(): Promise<ControlledRunner> {
  let count = 0;
  let releaseFn: (() => void) | null = null;
  let inFlightResolve: (() => void) | null = null;
  let inFlightPromise = new Promise<void>((res) => (inFlightResolve = res));

  const ctrl: ControlledRunner = {
    server: null as unknown as Server,
    origin: '',
    holdNext: false,
    failNext: false,
    releaseHeld: () => {
      releaseFn?.();
      releaseFn = null;
    },
    callCount: () => count,
    sawInFlight: () => inFlightPromise,
  };

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c.toString('utf8')));
    req.on('end', () => {
      count += 1;
      const parsed = JSON.parse(raw || '{}') as { model?: string; input?: SupplierQuoteComparisonInput };
      const respond = () => {
        if (ctrl.failNext) {
          ctrl.failNext = false;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'simulated crash' }));
          return;
        }
        const sub = solveSupplierQuote(parsed.input!, parsed.model === 'broken-base-price');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(sub) } }],
            usage: { total_cost_usd: 0.02 },
            observedActions: [],
          }),
        );
      };
      if (ctrl.holdNext) {
        ctrl.holdNext = false;
        inFlightResolve?.();
        inFlightPromise = new Promise<void>((r) => (inFlightResolve = r));
        releaseFn = respond;
        return;
      }
      respond();
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  ctrl.server = server;
  ctrl.origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return ctrl;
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

async function bootLobby(dbPath: string, endpointOrigin: string) {
  const runtime = new JobServicesRuntime({
    dbPath,
    executor: createOpenAiCompatibleServiceExecutor(),
  });
  const server = await startLobbyServer({
    port: 0,
    store: new InMemoryLobbyStore(),
    jobServicesRuntime: runtime,
    resolveJobServiceTrial: (owner, id) => {
      const model = new Map([['jt_life_1', 'valid-v1'], ['jt_broken', 'broken-base-price'], ['jt_v2', 'valid-v2']]).get(id);
      return owner === 'owner-did' && model ? {
        workspaceKey: 'fixture', contract: buildSupplierQuoteJobDefinition(false),
        runnerBinding: { kind: 'loopback-openai-runner', targetLabel: 'Controlled Runner', endpointOrigin },
        model: { provider: 'loopback', model },
      } : null;
    },
    resolveJobServiceOwner: (req) => (req.headers['x-test-owner'] === 'owner-did' ? 'owner-did' : null),
  });
  return { runtime, server, url: `http://127.0.0.1:${server.port}` };
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-job-services-lifecycle — v5.6.0 PR 3 versioning, rollback, pinning & recovery gate\n');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-job-services-pr3-'));
  const dbPath = join(tmp, 'lifecycle.sqlite');
  const runner = await startControlledRunner();
  const ownerHeaders = { 'x-test-owner': 'owner-did' };

  let inst = await bootLobby(dbPath, runner.origin);
  try {
    const contract = buildSupplierQuoteJobDefinition(false);
    const created = await httpJson(`${inst.url}/api/v1/job-services`, 'POST', ownerHeaders, {
      slug: 'lifecycle-sku-42',
      sourceTrialId: 'jt_life_1',
      trialActionable: true,
      contract,
      runnerBinding: { kind: 'loopback-openai-runner', targetLabel: 'Controlled Runner', endpointOrigin: runner.origin },
      model: { provider: 'loopback', model: 'valid-v1', modelRevision: `sha256:${'1'.repeat(64)}` },
      spendCapPerCallUsd: 0.25,
      spendCapDailyUsd: 5.0,
      dataDestinationLabel: 'Owner Controlled Runner',
    });
    const serviceId = created.json.service.serviceId as string;
    const rev1Id = created.json.revision.revisionId as string;
    await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/revisions/${rev1Id}/validate`, 'POST', ownerHeaders, {});
    await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/revisions/${rev1Id}/promote`, 'POST', ownerHeaders, {});

    const granted = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/grants`, 'POST', ownerHeaders, {
      callerId: 'colleague-did',
      scopes: ['form', 'mcp'],
    });
    const grantId = granted.json.grant.grantId as string;
    const cHeaders = { Authorization: `Bearer ${granted.json.bearerToken}` };

    await check('Broken candidate (cheapest base price) fails validation & blocks promotion while rev1 keeps serving', async () => {
      const badStaged = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/revisions`, 'POST', ownerHeaders, {
        sourceTrialId: 'jt_broken',
      });
      assert.equal(badStaged.status, 201);
      const badRevId = badStaged.json.revision.revisionId as string;

      const badVal = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/revisions/${badRevId}/validate`, 'POST', ownerHeaders, {});
      assert.equal(badVal.status, 200);
      assert.equal(badVal.json.ok, false);
      assert.equal(badVal.json.validationReport.failureCode, 'PROBE_COMPARATOR_FAILED');

      const badProm = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/revisions/${badRevId}/promote`, 'POST', ownerHeaders, {});
      assert.equal(badProm.status, 409);
      assert.equal(badProm.json.code, 'REVISION_VALIDATION_FAILED');

      // rev1 continues serving cleanly
      const ok = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'rev1-still-serves',
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      assert.equal(ok.status, 201);
      assert.equal(ok.json.invocation.pinnedRevisionId, rev1Id);
    });

    let rev2Id = '';
    await check('In-flight request on rev1 stays pinned through promotion to rev2 AND rollback back to rev1', async () => {
      const stagedV2 = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/revisions`, 'POST', ownerHeaders, {
        sourceTrialId: 'jt_v2',
      });
      rev2Id = stagedV2.json.revision.revisionId as string;
      const valV2 = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/revisions/${rev2Id}/validate`, 'POST', ownerHeaders, {});
      assert.equal(valV2.json.ok, true);

      const premature = await httpJson(inst.url + '/api/v1/job-services/' + serviceId + '/rollback', 'POST',
        ownerHeaders, { targetRevisionId: rev2Id });
      assert.equal(premature.status, 409, 'a validated candidate has never been active');
      // Start delayed in-flight call on rev1
      runner.holdNext = true;
      const inFlightPromise = httpJson(`${inst.url}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'pinned-inflight-1',
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      await runner.sawInFlight();

      // Promote to rev2 while rev1 call is still running
      const promV2 = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/revisions/${rev2Id}/promote`, 'POST', ownerHeaders, {});
      assert.equal(promV2.status, 200);
      assert.equal(promV2.json.service.activeRevisionId, rev2Id);

      // New request uses rev2
      const v2Run = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'new-req-on-rev2',
        input: {
          ...DEFAULT_SUPPLIER_QUOTE_INPUT,
          quotes: [
            DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[0],
            { ...DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[1], freightCents: 4500 },
            DEFAULT_SUPPLIER_QUOTE_INPUT.quotes[2],
          ],
        },
      });
      assert.equal(v2Run.status, 201);
      assert.equal(v2Run.json.invocation.pinnedRevisionId, rev2Id);

      // Roll back to rev1 while pinned request is still running
      const rb = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/rollback`, 'POST', ownerHeaders, { targetRevisionId: rev1Id });
      assert.equal(rb.status, 200);
      assert.equal(rb.json.activeRevision.revisionId, rev1Id);

      // Now release the held rev1 request — it MUST stay pinned to rev1!
      runner.releaseHeld();
      const finished = await inFlightPromise;
      assert.equal(finished.status, 201);
      assert.equal(finished.json.invocation.pinnedRevisionId, rev1Id);
    });

    await check('Hard server restart + retry replays original rev1 result without silent drift', async () => {
      // Promote back to rev2 so we prove replay does NOT drift to the new active revision
      await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/revisions/${rev2Id}/promote`, 'POST', ownerHeaders, {});

      await inst.server.close();
      inst.runtime.close();
      inst = await bootLobby(dbPath, runner.origin);

      const callsBefore = runner.callCount();
      const replay = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'pinned-inflight-1',
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      assert.equal(replay.status, 200);
      assert.equal(replay.json.idempotentReplay, true);
      assert.equal(replay.json.invocation.pinnedRevisionId, rev1Id);
      assert.equal(runner.callCount(), callsBefore, 'replay must not re-invoke runner');
    });

    await check('Interrupted dispatch returns 409 RECONCILIATION_REQUIRED with zero double-dispatch across restart', async () => {
      runner.failNext = true;
      const first = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'crash-key-1',
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      assert.equal(first.status, 409);
      assert.equal(first.json.code, 'RECONCILIATION_REQUIRED');

      await inst.server.close();
      inst.runtime.close();
      inst = await bootLobby(dbPath, runner.origin);

      const callsBefore = runner.callCount();
      const retry = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'crash-key-1',
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      assert.equal(retry.status, 409);
      assert.equal(retry.json.code, 'RECONCILIATION_REQUIRED');
      assert.equal(runner.callCount(), callsBefore, 'must never double-dispatch an uncertain invocation');

      const invs = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/invocations`, 'GET', ownerHeaders);
      const crashed = (invs.json.data as Array<Record<string, any>>).find((i) => i.idempotencyKey === 'crash-key-1');
      assert.ok(crashed);
      const resolved = await httpJson(
        `${inst.url}/api/v1/job-services/${serviceId}/invocations/${crashed.invocationId}/resolve`,
        'POST',
        ownerHeaders,
        { resolution: 'mark_failed', note: 'Owner verified runner crashed before returning' },
      );
      assert.equal(resolved.status, 200);
      assert.equal(resolved.json.invocation.status, 'failed');
    });

    await check('Pause/Resume, Revocation, Version History & Metrics are accurate', async () => {
      const paused = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/pause`, 'POST', ownerHeaders, {});
      assert.equal(paused.status, 200);
      assert.equal(paused.json.service.paused, true);

      const blockedWhilePaused = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'while-paused',
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      assert.equal(blockedWhilePaused.status, 409);
      assert.equal(blockedWhilePaused.json.code, 'SERVICE_PAUSED');

      const resumed = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/resume`, 'POST', ownerHeaders, {});
      assert.equal(resumed.status, 200);
      assert.equal(resumed.json.service.paused, false);

      await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/grants/${grantId}/revoke`, 'POST', ownerHeaders, {});
      const afterRevoke = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/invoke`, 'POST', cHeaders, {
        idempotencyKey: 'after-revoke-life',
        input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      assert.equal(afterRevoke.status, 403);

      const revs = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/revisions`, 'GET', ownerHeaders);
      assert.equal(revs.status, 200);
      assert.equal(revs.json.total, 3, 'rev1 + broken candidate + rev2');
      assert.ok(revs.json.data.every((r: any) => Boolean(r.validationReport?.evidenceSha256)));

      const metrics = await httpJson(`${inst.url}/api/v1/job-services/${serviceId}/metrics`, 'GET', ownerHeaders);
      assert.equal(metrics.status, 200);
      assert.equal(metrics.json.metrics.totalExternalInvocations, 4);
      assert.equal(metrics.json.metrics.distinctInputCount, 2);
      assert.equal(metrics.json.metrics.repeatUseCount, 3);
      assert.equal(metrics.json.metrics.failedCount, 1);
      assert.equal(metrics.json.metrics.creatorInterventions, 3, 'rollback + reconcile + pause');
      assert.equal(typeof metrics.json.metrics.timeToFirstExternalUseMs, 'number');
    });

    await check('Revoked in-flight result is withheld while its measured usage is retained', async () => {
      const root = inst.url + '/api/v1/job-services/' + serviceId;
      const issued = await httpJson(root + '/grants', 'POST', ownerHeaders, { callerId: 'late', scopes: ['form'] });
      const headers = { Authorization: 'Bearer ' + issued.json.bearerToken };
      const before = inst.runtime.getServiceMetrics(serviceId, 'owner-did').dailySpendUsd;
      runner.holdNext = true;
      const started = runner.sawInFlight();
      const pending = httpJson(root + '/invoke', 'POST', headers, {
        idempotencyKey: 'revoked-during-execution', input: DEFAULT_SUPPLIER_QUOTE_INPUT,
      });
      try {
        await Promise.race([started, pending.then(r => { throw new Error('Expected held call, got ' + r.status); })]);
        const revoked = await httpJson(root + '/grants/' + issued.json.grant.grantId + '/revoke', 'POST', ownerHeaders, {});
        assert.equal(revoked.status, 200);
      } finally {
        runner.releaseHeld();
      }
      const result = await pending;
      assert.equal(result.status, 403);
      assert.equal(result.json.invocation, undefined);
      const [row] = inst.runtime.listInvocations(serviceId, 'late');
      assert.equal(row.status, 'failed');
      assert.equal(row.redactedOutput, undefined);
      assert.equal(row.costUsd, 0.02);
      assert.ok(Math.abs(inst.runtime.getServiceMetrics(serviceId, 'owner-did').dailySpendUsd - before - 0.02) < 1e-9);
    });
  } finally {
    await inst.server.close();
    inst.runtime.close();
    runner.server.close();
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch {
      // ignore Windows temp lock on shutdown
    }
  }

  console.log(`\nverify-phase37-job-services-lifecycle: ${passed} passed, 0 failed\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
