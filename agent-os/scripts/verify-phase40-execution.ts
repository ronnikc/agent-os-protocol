// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import type { PanelRouteContext } from './panel-routes/types.js';
import { handleDesktopWorkspacesRoutes as work } from './panel-routes/desktop-workspaces-routes.js';
import { handleDesktopServicesWalletRoutes as services } from './panel-routes/desktop-services-wallet-routes.js';

/** Real route handlers and on-disk state. Only the runner is a fixture. No installed model required. */
export async function verifyDesktopExecution() {
  const userDataDir = mkdtempSync(join(tmpdir(), 'desktop-execution-'));
  let selected = '';
  const prompts: string[] = [];
  let version = 'fixture-v1';
  let output = 'Controlled answer';
  let held: Promise<void> | undefined;
  let release = () => {};
  const delay = () => { held = new Promise<void>(resolve => { release = resolve; }); };
  const deps = {
    userDataDir,
    boundGeneration: (id: string) => id === selected ? version : undefined,
    resolveRunner: async (id: string) => ({
      candidate: { candidateRevision: version, model: 'fixture' },
      execute: async (text: string, _signal: AbortSignal, service: boolean) => {
        assert.equal(id, selected);
        assert.match(text, /Supplier/);
        prompts.push(text);
        await held; // Intentionally allow a late answer, even after cancellation.
        return { content: output && (service ? 'Service ' : 'Task ') + output };
      },
    }),
  };
  interface Reply {
    agent: { id: string };
    task: { id: string; status: string; takeoverActive: boolean };
    service: { id: string; publicListed: boolean; priceUsd: number; status: string };
    trial: { trialId: string; passed: boolean; output: string };
    artifact: { content: string; digestSha256: string } | null;
    result: string; priceUsd: number; chargedUsd: number; publicListed: boolean; bearerToken: string;
    trialInvalidated: boolean;
  }
  const call = async (path: string, body?: object, expected = 200, method = body ? 'POST' : 'GET', grant?: string) => {
    let status = 0;
    let result!: Reply;
    const ctx = {
      method, path: '/api/desktop/' + path,
      req: { headers: grant ? { authorization: 'Bearer ' + grant } : {} },
      parseBody: async () => body,
      sendJson: (_: unknown, value: Reply, code: number) => { status = code; result = value; },
    } as unknown as PanelRouteContext;
    assert.ok(await work(ctx, deps) || await services(ctx, deps));
    assert.equal(status, expected, method + ' ' + path + ' returned ' + status);
    return result;
  };
  try {
    selected = (await call('agents', { name: 'Local reviewer' }, 201)).agent.id;
    const job = { title: 'Supplier check', prompt: 'Compare dates', agentId: selected };
    await call('tasks', { ...job, agentId: 'missing' }, 400);
    await call('learning/memory-consent', { action: 'approve', category: 'preference', label: 'Use compact tables' });
    await call('tasks', { ...job, usePreferences: true }, 201);
    await tick();
    assert.match(prompts.at(-1)!, /Use compact tables/);
    await call('tasks', job, 201);
    await tick();
    assert.doesNotMatch(prompts.at(-1)!, /Use compact tables/);
    await call('learning/memory-consent', { action: 'withdraw' });
    await call('tasks', { ...job, usePreferences: true }, 201);
    await tick();
    assert.doesNotMatch(prompts.at(-1)!, /Use compact tables/);
    const taskPath = async () => 'tasks/' + (await call('tasks', job, 201)).task.id;
    delay();
    const first = await taskPath();
    assert.equal((await call(first + '/artifact')).artifact, null);
    assert.equal((await call(first + '/takeover', {})).task.takeoverActive, true);
    release();
    await tick();
    assert.equal((await call(first + '/artifact')).artifact, null);
    await call(first + '/recover', {});
    await tick();
    const result = (await call(first + '/artifact')).artifact;
    assert.equal(result?.content, 'Task Controlled answer');
    assert.equal(result.digestSha256.length, 64);
    assert.equal((await call(first + '/complete', {})).task.status, 'Complete');
    await call(first + '/recover', {}, 409);
    delay();
    const cancel = await taskPath();
    const pause = await taskPath();
    await call(cancel + '/cancel', {});
    await call('pause', { paused: true }, 200, 'PUT');
    release();
    await tick();
    await call('tasks', job, 409);
    await call(pause + '/recover', {}, 409);
    await call('pause', { paused: false }, 200, 'PUT');
    await call(cancel + '/recover', {}, 409);
    for (const path of [cancel, pause]) assert.equal((await call(path + '/artifact')).artifact, null);

    const draft = { ...job, name: 'SLA Auditor', inputsSchema: 'Quote', deliverableSpec: 'Dates', acceptanceRule: 'Cite quotes' };
    const svc = (await call('services', draft, 201)).service;
    const path = 'services/' + svc.id;
    assert.equal(svc.publicListed, false);
    assert.equal(svc.priceUsd, 0);
    const input = { freshInput: 'Supplier A, nine days' };
    const run = async () => {
      const { trial } = await call(path + '/trials', input);
      assert.equal(trial.passed, false);
      assert.equal(trial.output, 'Service Controlled answer');
      return { trialId: trial.trialId, acceptOutput: true };
    };
    output = '';
    await call(path + '/trials', input, 409);
    output = 'Controlled answer';
    await call('learning/memory-consent', { action: 'approve', category: 'preference', label: 'Use compact tables' });
    const stale = await run();
    assert.doesNotMatch(prompts.at(-1)!, /Use compact tables/);
    await call(path + '/activate-private', { trialId: stale.trialId }, 409);
    assert.equal((await call(path, { acceptanceRule: 'Cite dates' }, 200, 'PUT')).trialInvalidated, true);
    await call(path + '/activate-private', stale, 409);
    const outdated = await run();
    version = 'fixture-v2';
    await call(path + '/activate-private', outdated, 409);
    const current = await run();
    await call(path + '/activate-private', stale, 409);
    await call(path + '/activate-private', current);
    await call(path + '/share-device', {}, 400);
    const share = await call(path + '/share-device', { explicitShareApproved: true });
    assert.equal(share.priceUsd, 0);
    assert.equal(share.publicListed, false);
    assert.ok(share.bearerToken.startsWith('aos_dev_'));
    await call(path + '/invoke-private', input, 401);
    const invoke = (status: number) => call(path + '/invoke-private', input, status, 'POST', share.bearerToken);
    const response = await invoke(200);
    assert.equal(response.chargedUsd, 0);
    assert.equal(response.publicListed, false);
    assert.equal(response.result, 'Service Controlled answer');
    delay();
    const pending = invoke(409);
    await tick();
    await call(path + '/revoke-access', {});
    release();
    await pending;
    await invoke(403);
    delay();
    const duringEdit = call(path + '/trials', input, 409);
    await tick();
    await call(path, { name: 'New draft' }, 200, 'PUT');
    release();
    await duringEdit;
    await call(path + '/activate-private', current, 409);
  } finally {
    release();
    await tick();
    rmSync(userDataDir, { force: true, recursive: true, maxRetries: 3 });
  }
}
