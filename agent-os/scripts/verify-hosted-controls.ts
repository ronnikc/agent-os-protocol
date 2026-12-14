// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { LobbyTask, WorkspaceAdapter } from '@agent-os-protocol/protocol-core';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { HostedControls } from '../../packages/lobby-server/src/hosted/hosted-controls.js';
import { hostedModelBudget } from '../../packages/lobby-server/src/hosted/model-budget.js';
import { HostedAgentRunner } from '../../packages/lobby-server/src/hosted/hosted-agent-runner.js';
import { createApiRuntimeAdapter } from '../../packages/adapters/src/api-runtime.js';
import { startLobbyServer, type RunningLobbyServer } from '../../packages/lobby-server/src/server.js';
import { readRosterImport, recallRosterTraining, recordMergedTrainingDraft } from '../../packages/lobby-server/src/hosted/roster-drafts.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';
import { workspaceAccountVerifier } from '../../packages/lobby-server/src/hosted/workspace-account.js';
import { WorkspaceAllocationRecovery } from '../../packages/lobby-server/src/hosted/workspace-allocation.js';
import { GitHubRepoClient } from '../../packages/lobby-server/src/hosted/github-repo-client.js';
import { e2bAllocation } from '../../packages/lobby-server/src/hosted/e2b-allocation.js';
import { connectE2bGuest, createE2bWorkspace } from '../../packages/lobby-server/src/hosted/e2b-workspace.js';
import { agent37Allocation } from '../../packages/lobby-server/src/hosted/agent37-allocation.js';
import { createAgent37Workspace } from '../../packages/lobby-server/src/hosted/agent37-workspace.js';
import { createDaytonaWorkspace } from '../../packages/lobby-server/src/hosted/daytona-workspace.js';
import { createModalWorkspace } from '../../packages/lobby-server/src/hosted/modal-workspace.js';
import { createUpstashWorkspace } from '../../packages/lobby-server/src/hosted/upstash-workspace.js';
import { createVercelWorkspace } from '../../packages/lobby-server/src/hosted/vercel-workspace.js';
import { BoxError } from '@upstash/box';
import { APIError } from '@vercel/sandbox';
import type { ModalClient, SandboxCreateParams } from 'modal';
import { DaytonaNotFoundError, type DaytonaV0Client } from '@daytona/sdk';

const policy = { workspaceEnabled: true, periodHours: 1, modelPerRun: 5000, modelPerPeriod: 5000,
  computePerRun: 100, computePerPeriod: 100, concurrency: 4, deadlineMs: 30_000 };

export async function verifyHostedControls() {
  const pinned = 'https://github.com/example/agents/blob/' + 'a'.repeat(40) + '/agents/example.md';
  assert.equal(await readRosterImport(pinned, async (url, init) => {
    assert.equal(url, pinned.replace('github.com', 'raw.githubusercontent.com').replace('/blob/', '/'));
    assert.equal(init?.redirect, 'error');
    return new Response('# Example role');
  }), '# Example role');
  await assert.rejects(readRosterImport(pinned.replace('a'.repeat(40), 'main')), /full commit SHA/);
  await assert.rejects(readRosterImport(pinned, async () => new Response('x'.repeat(16001))), /16 KB/);
  const signal = new AbortController().signal;
  let daytonaExists = false;
  let daytonaPrivate = false;
  let daytonaCreates = 0;
  let daytonaUploads = 0;
  let daytonaLosesCreateResponse = false;
  let daytonaVisible = true;
  let daytonaCleanupDenied = false;
  const daytona = createDaytonaWorkspace({ snapshot: 'fixture', command: 'npm test', maxMicrosPerSecond: 1,
    profile: { id: 'container', isolation: 'container', regions: ['us'], cpu: 2, memoryMiB: 4096,
      diskMiB: 4096, maxRuntimeMs: 120_000, egress: 'none' },
  }, key => {
    assert.equal(key, 'owner-key');
    const sandbox = { id: 'daytona-id', labels: { agent_os_attempt: 'attempt' }, public: false, sandboxClass: 'container', target: 'us', cpu: 2,
      memory: 4, disk: 4, get networkBlockAll() { return daytonaPrivate; },
      fs: { async uploadFile() { daytonaUploads++; } },
      process: { async executeCommand() { return { exitCode: 0, result: '' }; } },
    };
    return {
      async create(input: { networkBlockAll: boolean; public: boolean; ephemeral: boolean }) {
        assert.equal(input.networkBlockAll, true);
        assert.equal(input.public, false);
        assert.equal(input.ephemeral, true);
        daytonaExists = true;
        daytonaCreates++;
        if (daytonaLosesCreateResponse) throw new Error('Daytona create response lost');
        return sandbox;
      },
      async get() {
        if (!daytonaExists || !daytonaVisible) throw new DaytonaNotFoundError('fixture sandbox not visible');
        return sandbox;
      },
      async delete() {
        if (daytonaCleanupDenied) throw new Error('Daytona cleanup denied');
        daytonaExists = false;
      },
    } as unknown as DaytonaV0Client;
  });
  let daytonaRecord: { createRequestedAt?: number; providerId?: string } = {};
  const daytonaJournal = {
    read: () => daytonaRecord,
    beginCreate() {
      if (daytonaRecord.createRequestedAt) return false;
      daytonaRecord = { createRequestedAt: Date.now() };
      return true;
    },
    bind(id: string) { daytonaRecord.providerId = id; },
  };
  const provisionDaytona = () => daytona.provision('attempt', {
    lobbyId: 'fixture', taskId: 'task', attemptId: 'attempt', connectionId: 'daytona',
    sourceRevision: 'a'.repeat(40), profileId: 'container', region: 'us', deadline: Date.now() + 120_000,
  }, 'owner-key', signal, daytonaJournal, async () => new Uint8Array([1, 2, 3]));
  await assert.rejects(provisionDaytona(), /approved private workspace profile/);
  assert.equal(daytonaUploads, 0);
  daytonaPrivate = true;
  await provisionDaytona();
  assert.equal(daytonaCreates, 1);
  assert.equal(daytonaUploads, 1);
  assert.deepEqual(await daytona.destroy('attempt', 'owner-key', signal, daytonaJournal), { confirmed: true });
  daytonaRecord = {};
  daytonaLosesCreateResponse = true;
  daytonaVisible = false;
  await assert.rejects(provisionDaytona(), /Daytona create response lost/);
  await assert.rejects(provisionDaytona(), /Workspace creation has not been confirmed/);
  assert.deepEqual(await daytona.destroy('attempt', 'owner-key', signal, daytonaJournal), { confirmed: false });
  assert.equal(daytonaRecord.providerId, undefined);
  assert.equal(daytonaCreates, 2);
  assert.equal(daytonaUploads, 1);
  daytonaVisible = true;
  await provisionDaytona();
  assert.equal(daytonaCreates, 2);
  assert.equal(daytonaUploads, 2);
  daytonaCleanupDenied = true;
  await assert.rejects(daytona.destroy('attempt', 'owner-key', signal, daytonaJournal), /Daytona cleanup denied/);
  assert.equal(daytonaExists, true);
  daytonaCleanupDenied = false;
  assert.deepEqual(await daytona.destroy('attempt', 'owner-key', signal, daytonaJournal), { confirmed: true });
  let modalCreated = 0;
  let modalTerminated = false;
  let modalClients = 0;
  let modalCloses = 0;
  const modal = createModalWorkspace({ app: 'fixture', image: 'fixture-image', environment: 'dev',
    command: 'npm test', maxMicrosPerSecond: 1, profile: {
      id: 'container', isolation: 'container', regions: ['us-east-1'], cpu: 2, memoryMiB: 4096,
      diskMiB: 4096, maxRuntimeMs: 120_000, egress: 'none',
    },
  }, (id, secret) => {
    assert.equal(id, 'token-id');
    assert.equal(secret, 'token-secret');
    modalClients++;
    const sandbox = {
      sandboxId: 'sb-fixture',
      filesystem: { async writeBytes(bytes: Uint8Array) { assert.deepEqual([...bytes], [1, 2, 3]); } },
      async exec(args: string[]) {
        assert.ok(!args.join(' ').includes(secret));
        return { stdout: { async readText() { return ''; } }, async wait() { return 0; } };
      },
      async terminate() { modalTerminated = true; },
      async wait() { assert.equal(modalTerminated, true); return 0; },
    };
    return {
      close() { modalCloses++; },
      apps: { async fromName() { return {}; } },
      images: { async fromName() { return {}; } },
      sandboxes: {
        async create(_app: unknown, _image: unknown, params: SandboxCreateParams) {
          modalCreated++;
          assert.equal(params.blockNetwork, true);
          assert.equal(params.cpu, 1);
          assert.equal(params.cpuLimit, 1);
          assert.equal(params.memoryLimitMiB, 4096);
          assert.equal(params.runtime, 'gvisor');
          assert.deepEqual(params.regions, ['us-east-1']);
          throw new Error('Modal create response lost');
        },
        async fromName(_app: string, name: string) { assert.equal(name, 'agent-os-attempt'); return sandbox; },
        async fromId(sandboxId: string) { assert.equal(sandboxId, 'sb-fixture'); return sandbox; },
      },
    } as unknown as ModalClient;
  });
  daytonaRecord = {};
  const provisionModal = () => modal.provision('attempt', {
    lobbyId: 'fixture', taskId: 'task', attemptId: 'attempt', connectionId: 'modal',
    sourceRevision: 'a'.repeat(40), profileId: 'container', region: 'us-east-1', deadline: Date.now() + 120_000,
  }, 'token-id:token-secret', signal, daytonaJournal, async () => new Uint8Array([1, 2, 3]));
  await assert.rejects(provisionModal(), /create response lost/);
  await provisionModal();
  assert.equal(modalCreated, 1);
  assert.deepEqual(await modal.destroy('attempt', 'token-id:token-secret', signal, daytonaJournal), { confirmed: true });
  assert.equal(modalClients, modalCloses);
  let upstashExists = false;
  let upstashCreates = 0;
  const upstash = createUpstashWorkspace({ size: 'small', command: 'python3 check.py', maxMicrosPerSecond: 1,
    profile: { id: 'small', isolation: 'container', regions: ['provider-managed'], cpu: 2, memoryMiB: 4096,
      diskMiB: 4096, maxRuntimeMs: 120_000, egress: 'none' },
  }, {
    async create(params) {
      assert.equal(params?.name, 'agent-os-attempt');
      assert.equal(params?.apiKey, 'upstash-key');
      assert.deepEqual(params?.networkPolicy, { mode: 'deny-all' });
      assert.ok(params?.ttl && params.ttl <= 120);
      upstashExists = true;
      upstashCreates++;
      throw new Error('Upstash create response lost');
    },
    async get(id) {
      assert.ok(['agent-os-attempt', 'box-fixture'].includes(id));
      if (!upstashExists) throw new BoxError('missing', 404);
      return { id: 'box-fixture', size: 'small', networkPolicy: { mode: 'deny-all' }, files: { async write() {} },
        exec: { async command() { return { exitCode: 0, stdout: '' }; } } } as never;
    },
    async list() { return []; },
    async remove(params) { assert.deepEqual(params.boxIds, ['box-fixture']); upstashExists = false; },
  });
  daytonaRecord = {};
  const fixtureAttempt = { lobbyId: 'fixture', taskId: 'task', attemptId: 'attempt', connectionId: 'provider',
    sourceRevision: 'a'.repeat(40), deadline: Date.now() + 120_000 };
  const sourceFixture = async () => new Uint8Array([1, 2, 3]);
  const provisionUpstash = () => upstash.provision('attempt', { ...fixtureAttempt, profileId: 'small', region: 'provider-managed' },
    'upstash-key', signal, daytonaJournal, sourceFixture);
  await assert.rejects(provisionUpstash(), /create response lost/);
  await provisionUpstash();
  assert.equal(upstashCreates, 1);
  assert.deepEqual(await upstash.destroy('attempt', 'upstash-key', signal, daytonaJournal), { confirmed: true });
  let vercelStatus: 'missing' | 'running' | 'stopped' = 'missing';
  let vercelCreates = 0;
  const vercelCredential = 'team_fixture:prj_fixture:token:fixture-token';
  const vercel = createVercelWorkspace({ command: 'python3 check.py', maxMicrosPerSecond: 1,
    profile: { id: 'microvm', isolation: 'microvm', regions: ['iad1'], cpu: 2, memoryMiB: 4096,
      diskMiB: 4096, maxRuntimeMs: 120_000, egress: 'none' },
  }, {
    async create(params) {
      assert.ok(params && 'projectId' in params && params.projectId === 'prj_fixture');
      assert.equal(params.persistent, false);
      assert.equal(params.networkPolicy, 'deny-all');
      assert.deepEqual(params.ports, []);
      assert.equal(params.region, 'iad1');
      vercelStatus = 'running';
      vercelCreates++;
      throw new Error('Vercel create response lost');
    },
    async get(params) {
      assert.equal(params.name, 'agent-os-attempt');
      assert.equal(params.resume, false);
      if (vercelStatus === 'missing') throw new APIError(new Response(null, { status: 404 }));
      return { name: params.name, status: vercelStatus, persistent: false, region: 'iad1', networkPolicy: 'deny-all', async writeFiles() {},
        async runCommand() { return { exitCode: 0, async stdout() { return ''; } }; },
        async stop() { vercelStatus = 'stopped'; } } as never;
    },
    async list() { return {} as never; },
  } as typeof import('@vercel/sandbox').Sandbox, {});
  await assert.rejects(vercel.verifyConnection!('team_fixture:prj_other:oidc:', signal), /configure OIDC/);
  daytonaRecord = {};
  const provisionVercel = () => vercel.provision('attempt', { ...fixtureAttempt, profileId: 'microvm', region: 'iad1' },
    vercelCredential, signal, daytonaJournal, sourceFixture);
  await assert.rejects(provisionVercel(), /create response lost/);
  await provisionVercel();
  assert.equal(vercelCreates, 1);
  assert.deepEqual(await vercel.destroy('attempt', vercelCredential, signal, daytonaJournal), { confirmed: true });
  await assert.rejects(connectE2bGuest('sandbox', 'owner-key', signal, {
    async getInfo() { return { allowInternetAccess: true } as Awaited<ReturnType<typeof import('e2b').Sandbox.getInfo>>; },
    async connect() { return assert.fail('Unconfirmed policy must block guest connection'); },
  }), /private workspace policy/);
  let allocation: { createRequestedAt?: number; providerId?: string } = {};
  const journal = {
    deadline: Date.now() + 30_000,
    read: () => ({ ...allocation }),
    beginCreate() {
      if (allocation.createRequestedAt) return false;
      allocation = { createRequestedAt: Date.now() };
      return true;
    },
    bind(providerId: string) { allocation.providerId = providerId; },
  };
  let creates = 0;
  const e2bFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.e2b.app');
    assert.equal(new Headers(init?.headers).get('X-API-Key'), 'owner-key');
    if (init?.method === 'POST') {
      creates++;
      const body = JSON.parse(String(init.body));
      assert.equal(body.allow_internet_access, false);
      assert.deepEqual(body.network, { allowPublicTraffic: false, dnsServers: [] });
      assert.equal(body.autoPause, false);
      assert.equal(body.metadata.agent_os_attempt, 'attempt');
      throw new Error('Lost create response');
    }
    if (init?.method === 'GET') {
      assert.equal(url.searchParams.get('metadata'), 'agent_os_attempt=attempt');
      return Response.json([{ sandboxID: 'sandbox', metadata: { agent_os_attempt: 'attempt' } }]);
    }
    assert.equal(url.pathname, '/sandboxes/sandbox');
    return new Response(null, { status: 204 });
  };
  const e2b = () => e2bAllocation('attempt', 'owner-key', journal,
    { templateId: 'fixture', cpu: 2, deadline: Date.now() + 30_000 }, e2bFetch);
  await assert.rejects(e2b().provision(signal), /Lost create response/);
  assert.equal(await e2b().provision(signal), 'sandbox');
  assert.equal(creates, 1);
  assert.deepEqual(await e2b().destroy(signal), { confirmed: true });
  allocation = {};
  const calls: string[] = [];
  const fixturePatch = 'diff --git a/README.md b/README.md\nnew file mode 100644\n--- /dev/null\n+++ b/README.md\n@@ -0,0 +1 @@\n+updated\n';
  const e2bWorkspace = createE2bWorkspace({
    templateId: 'fixture', command: 'npm test', maxMicrosPerSecond: 5,
    profile: { id: 'fixture', cpu: 2, memoryMiB: 1024, diskMiB: 2048, isolation: 'microvm',
      egress: 'none', regions: ['fixture'], maxRuntimeMs: 30_000 },
  }, async (id, token) => {
    assert.equal(id, 'sandbox');
    assert.equal(token, 'owner-key');
    return {
      async upload(bytes) { assert.deepEqual([...bytes], [1, 2, 3]); calls.push('upload'); },
      async run(command, options) {
        assert.equal(options.signal, signal);
        if (command.includes('git diff --cached')) return { stdout: fixturePatch };
        if (!command.includes('tar --')) assert.match(command, /timeout --kill-after=1s \d+s sh -c/);
        calls.push(command.includes('tar --') ? 'extract' : 'execute');
        assert.ok(!command.includes(token));
      },
      async read(path) { return path.endsWith('/exit') ? '0' : 'test output'; },
    };
  }, async (_, init) => {
    if (init?.method === 'POST') return Response.json({ sandboxID: 'sandbox' }, { status: 201 });
    assert.equal(init?.method, 'DELETE');
    return new Response(null, { status: 204 });
  });
  await e2bWorkspace.provision('attempt', {
    lobbyId: 'fixture', taskId: 'task', attemptId: 'attempt', connectionId: 'e2b', sourceRevision: 'a'.repeat(40),
    profileId: 'fixture', region: 'fixture', deadline: Date.now() + 30_000,
  }, 'owner-key', signal, journal, async () => new Uint8Array([1, 2, 3]));
  await e2bWorkspace.wait('attempt', 'owner-key', signal, journal);
  assert.deepEqual(calls, ['upload', 'extract', 'execute']);
  const e2bArtifacts = await e2bWorkspace.collect('attempt', 'owner-key', signal, journal);
  assert.deepEqual(e2bArtifacts, { exitCode: 0, logs: 'test output', patch: fixturePatch });
  assert.deepEqual(await e2bWorkspace.destroy('attempt', 'owner-key', signal, journal), { confirmed: true });
  const patchRepo = await mkdtemp(join(tmpdir(), 'agent-os-patch-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: patchRepo, encoding: 'utf8' });
    git('init', '-q');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--allow-empty', '-qm', 'pinned source');
    const revision = git('rev-parse', 'HEAD').trim();
    const input = e2bArtifacts.patch!;
    execFileSync('git', ['apply', '--check', '-'], { cwd: patchRepo, input });
    execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', '-'], { cwd: patchRepo, input });
    assert.equal(await readFile(join(patchRepo, 'README.md'), 'utf8'), 'updated\n');
    assert.equal(git('rev-parse', 'HEAD').trim(), revision);
  } finally {
    await rm(patchRepo, { recursive: true, force: true });
  }
  allocation = {};
  const failedBoot = createE2bWorkspace({
    templateId: 'fixture', command: 'npm test', maxMicrosPerSecond: 5,
    profile: e2bWorkspace.capabilities.profiles[0],
  }, async () => { throw new Error('Guest boot failed'); }, async (_, init) => {
    if (init?.method === 'POST') return Response.json({ sandboxID: 'failed-boot' }, { status: 201 });
    assert.equal(init?.method, 'DELETE');
    return new Response(null, { status: 204 });
  });
  await assert.rejects(failedBoot.provision('boot', {
    lobbyId: 'fixture', taskId: 'task', attemptId: 'boot', connectionId: 'e2b', sourceRevision: 'a'.repeat(40),
    profileId: 'fixture', region: 'fixture', deadline: Date.now() + 30_000,
  }, 'owner-key', signal, journal, async () => new Uint8Array([1, 2, 3])), /Guest boot failed/);
  assert.equal(journal.read().providerId, 'failed-boot');
  assert.deepEqual(await failedBoot.destroy('boot', 'owner-key', signal, journal), { confirmed: true });
  allocation = {};
  let agent37Creates = 0;
  let deleted = false;
  const agent37 = () => agent37Allocation('attempt', 'owner-key', journal, {
    template: 'agent37-base', type: 'default', region: 'us', resources: { cpu: 2, memory: 4, disk: 4 },
  }, async (input, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer owner-key');
    const path = new URL(String(input)).pathname;
    if (init?.method === 'POST') {
      agent37Creates++;
      const body = JSON.parse(String(init.body));
      assert.equal(body.network, 'deny-all');
      assert.deepEqual(body.public_ports, []);
      assert.equal(body.metadata.agent_os_attempt, 'attempt');
      throw new Error('Lost create response');
    }
    if (path === '/v1/instances') {
      return Response.json({ data: [{ id: 'instance', metadata: { agent_os_attempt: 'attempt' } }] });
    }
    assert.equal(path, '/v1/instances/instance');
    if (init?.method === 'DELETE') {
      deleted = true;
      return new Response(null, { status: 204 });
    }
    assert.ok(deleted);
    return new Response(null, { status: 404 });
  });
  await assert.rejects(agent37().provision(signal), /Lost create response/);
  assert.equal(await agent37().provision(signal), 'instance');
  assert.equal(agent37Creates, 1);
  assert.deepEqual(await agent37().destroy(signal), { confirmed: true });
  allocation = {};
  const operationsSeen: string[] = [];
  let policyReady = false;
  let reportedCpu = 4;
  const agent37Workspace = createAgent37Workspace({
    template: 'agent37-base', command: 'npm test', maxMicrosPerSecond: 5,
    profile: { id: 'default', cpu: 2, memoryMiB: 4096, diskMiB: 4096, isolation: 'container',
      egress: 'none', regions: ['us'], maxRuntimeMs: 30_000 },
  }, async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, 'error');
    if (url.hostname === 'api.agent37.com') {
      assert.equal(headers.get('authorization'), 'Bearer owner-key');
      operationsSeen.push(init!.method!);
      if (init?.method === 'POST') return Response.json({ id: 'fixture' }, { status: 201 });
      assert.equal(url.pathname, '/v1/instances/fixture');
      if (init?.method === 'PATCH') {
        assert.deepEqual(JSON.parse(String(init.body)), { network: 'deny-all' });
        return Response.json({ type: 'default', region: 'us', resources: { cpu: reportedCpu, memory: 4, disk: 4 } },
          { status: policyReady ? 200 : 503 });
      }
      return new Response(null, { status: init?.method === 'DELETE' ? 204 : 404 });
    }
    assert.equal(headers.get('X-Agent37-Key'), 'owner-key');
    assert.equal(headers.has('authorization'), false);
    if (url.hostname === 'sandbox.agent37.app') {
      assert.equal(url.pathname, '/v1/instances/fixture/exec');
      const { command } = JSON.parse(String(init?.body));
      assert.ok(!command.includes('owner-key'));
      operationsSeen.push(command.includes('tar --') ? 'stage' : command.includes('git diff') ? 'patch' : 'run');
      return Response.json({ exit_code: 0, stdout: command.includes('git diff') ? 'patch' : '' });
    }
    assert.equal(url.hostname, 'fixture.agent37.app');
    const path = url.searchParams.get('path')!;
    if (init?.method === 'PUT') {
      assert.equal(path, '/tmp/agent-os-source.tar.gz');
      assert.deepEqual([...init.body as Uint8Array], [1, 2, 3]);
      operationsSeen.push('upload');
      return Response.json({});
    }
    return new Response(path.endsWith('/exit') ? '0' : 'logs');
  });
  const provisionAgent37 = () => agent37Workspace.provision('attempt', {
    lobbyId: 'fixture', taskId: 'task', attemptId: 'attempt', connectionId: 'agent37', sourceRevision: 'a'.repeat(40),
    profileId: 'default', region: 'us', deadline: Date.now() + 30_000,
  }, 'owner-key', signal, journal, async () => new Uint8Array([1, 2, 3]));
  await assert.rejects(provisionAgent37(), /workspace operation failed/);
  assert.deepEqual(operationsSeen, ['POST', 'PATCH']);
  policyReady = true;
  await assert.rejects(provisionAgent37(), /outside the approved workspace profile/);
  assert.deepEqual(operationsSeen, ['POST', 'PATCH', 'PATCH']);
  reportedCpu = 2;
  await provisionAgent37();
  await agent37Workspace.wait('attempt', 'owner-key', signal, journal);
  assert.deepEqual(await agent37Workspace.collect('attempt', 'owner-key', signal, journal), { exitCode: 0, logs: 'logs', patch: 'patch' });
  assert.deepEqual(await agent37Workspace.destroy('attempt', 'owner-key', signal, journal), { confirmed: true });
  assert.deepEqual(operationsSeen, ['POST', 'PATCH', 'PATCH', 'PATCH', 'upload', 'stage', 'run', 'patch', 'DELETE', 'GET']);
  const revision = 'a'.repeat(40);
  const archive = new GitHubRepoClient('example', 'project', 'installation-secret', async (input, init) => {
    assert.equal(init?.signal, signal);
    if (String(input).startsWith('https://api.github.com/')) {
      assert.equal(String(input), 'https://api.github.com/repos/example/project/tarball/' + revision);
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer installation-secret');
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: 'https://codeload.github.com/archive' } });
    }
    assert.equal(String(input), 'https://codeload.github.com/archive');
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    return new Response(new Uint8Array([1, 2, 3]));
  });
  assert.deepEqual([...await archive.readSourceArchive(revision, signal)], [1, 2, 3]);
  await assert.rejects(archive.readSourceArchive('main', signal), /full source commit/);
  const uncertain = new WorkspaceAllocationRecovery({
    read: () => ({ createRequestedAt: 1 }),
    beginCreate: () => false,
    bind: () => assert.fail('No allocation was discovered'),
  }, {
    find: async () => undefined,
    create: async () => assert.fail('Do not repeat an uncertain create'),
    remove: async () => assert.fail('No allocation was discovered'),
    confirmAbsent: async () => false,
  });
  await assert.rejects(uncertain.provision(signal), /has not been confirmed/);
  assert.deepEqual(await uncertain.destroy(signal), { confirmed: false });
  for (const [provider, url, header, value] of [
    ['e2b', 'https://api.e2b.app/v2/sandboxes?limit=1', 'X-API-Key', 'owner-key'],
    ['agent37', 'https://api.agent37.com/v1/instances', 'Authorization', 'Bearer owner-key'],
  ] as const) {
    const verify = workspaceAccountVerifier(provider, async (input, init) => {
      assert.equal(input, url);
      assert.equal(init?.method, 'GET');
      assert.equal(new Headers(init?.headers).get(header), value);
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.signal, signal);
      return new Response(null, { status: 200 });
    });
    await verify!('owner-key', signal);
  }
  const dir = await mkdtemp(join(tmpdir(), 'agent-os-hosted-'));
  const file = join(dir, 'store.json');
  const previousKey = process.env.AGENT_OS_SECRET_ENCRYPTION_KEY;
  process.env.AGENT_OS_SECRET_ENCRYPTION_KEY = 'fake-workspace-test-master-key';
  const credential = 'test-workspace-token-ABC123';
  const allocations = new Set<string>();
  const provisionCalls: string[] = [];
  let actual: number | undefined;
  let failCleanup = true;
  let waitForCancel = false;
  let agentEdits = 0;
  let modelCalls = 0;
  let failProvision = true;
  let sourceRejection: unknown;
  const adapter: WorkspaceAdapter = {
    capabilities: {
      provider: 'e2b', deletion: 'confirmed', credentials: 'control-plane-only', usage: 'final-or-pending',
      profiles: [{ id: 'small', cpu: 1, memoryMiB: 256, diskMiB: 256, isolation: 'microvm',
        egress: 'none', regions: ['fake-region'], maxRuntimeMs: 30_000 }],
    },
    async verifyConnection(token) {
      if (token !== credential) throw new Error('Provider rejected ' + token);
    },
    estimate: () => 100,
    async provision(key, attempt, token, signal, journal, source) {
      assert.equal(token, credential);
      assert.equal(attempt.sourceRevision, 'a'.repeat(40));
      assert.equal(attempt.sourceRepository, 'example/project-' + attempt.lobbyId);
      assert.equal(attempt.sourceIntegrationId, 'github-' + attempt.lobbyId);
      assert.ok(attempt.assignedAgentId);
      if (attempt.attemptId === 'source-revoked') {
        await new WorkspaceAllocationRecovery(journal, operations(key)).provision(signal);
      }
      const archive = await source!().catch(error => {
        if (attempt.attemptId === 'source-revoked') sourceRejection = error;
        throw error;
      });
      assert.deepEqual([...archive], [1, 2, 3]);
      provisionCalls.push(key);
      await new WorkspaceAllocationRecovery(journal, operations(key)).provision(signal);
    },
    async wait(_, __, signal) {
      if (waitForCancel) await delay(30_000, undefined, { signal });
    },
    async openFileTools() {
      return {
        async readFile() { return 'original'; },
        async listFiles() { return ['README.md']; },
        async writeFile(path, content) {
          assert.equal(path, 'README.md');
          assert.equal(content, 'updated');
          agentEdits++;
          return 'staged';
        },
        createPullRequest() { return assert.fail('Workspace must not publish a PR'); },
      };
    },
    async collect() { return { exitCode: 1, tests: 'failed', patch: 'redact ' + credential, logs: 'redact ' + credential + 'x'.repeat(70_000) }; },
    async destroy(key, _, signal, journal) {
      return new WorkspaceAllocationRecovery(journal, operations(key)).destroy(signal);
    },
  };
  function operations(key: string) {
    return {
      async create() {
        assert.ok(!allocations.has(key), 'Attempt must never issue a second create');
        allocations.add(key);
        if (failProvision) {
          failProvision = false;
          throw new Error('Provider allocated but lost the response');
        }
        return key;
      },
      async find() { return allocations.has(key) ? key : undefined; },
      async remove(id: string) {
        assert.equal(id, key);
        if (failCleanup) return { confirmed: false };
        allocations.delete(id);
        return { confirmed: true, actual };
      },
      async confirmAbsent() { return false; },
    };
  }

  let server: RunningLobbyServer | undefined;
  let controls: HostedControls | undefined;
  const openServer = (store: InMemoryLobbyStore) =>
    startLobbyServer({ port: 0, store, autoDefaultLobby: false, workspaceAdapters: [adapter],
      workspaceSource: async attempt => {
        if (attempt.attemptId === 'source-revoked') {
          await store.updateIntegration(attempt.lobbyId, attempt.sourceIntegrationId!, { status: 'revoked' });

        }
        return new Uint8Array([1, 2, 3]);
      },
      apiRuntimeFetch: async (_, init) => {
        assert.ok(!String(init?.body).includes(credential));
        const body = JSON.parse(String(init?.body)) as { system?: string; messages?: { role?: string }[] };
        const latestUser = JSON.stringify(body.messages?.findLast(message => message.role === 'user') ?? '');
        if (latestUser.includes('First task smoke')) {
          assert.ok(!body.system?.includes('Workspace approval marker'));
          return Response.json({ content: [{ type: 'text', text: 'RESULT: First task completed.' }],
            usage: { input_tokens: 100, output_tokens: 50 } });
        }
        if (latestUser.includes('Training recall smoke')) {
          const used = body.system?.includes('Workspace approval marker');
          return Response.json({ content: [{ type: 'text', text: used
            ? 'RESULT: Workspace approval marker' : 'RESULT: No approved lesson.' }],
            usage: { input_tokens: 100, output_tokens: 50 } });
        }
        if (String(init?.body).includes('Act as the Agent Evaluation Engineer')) {
          return Response.json({ content: [{ type: 'text', text: 'Review fixture: verify task evidence.' }],
            usage: { input_tokens: 100, output_tokens: 50 } });
        }
        assert.ok(String(init?.body).includes('Workspace approval marker'));
        modelCalls++;
        return Response.json({ content: modelCalls === 1
          ? [{ type: 'tool_use', id: 'edit', name: 'write_file',
            input: { path: 'README.md', content: 'updated', commit_message: 'edit' } }]
          : [{ type: 'text', text: 'Edited the staged file.' }],
        usage: { input_tokens: 100, output_tokens: 50 } });
      } });
  async function call(lobby: string, path: string, method = 'GET', body?: unknown, actor = 'owner-' + lobby, tokenLobby = lobby) {
    const port = (server!.httpServer.address() as AddressInfo).port;
    const response = await fetch('http://127.0.0.1:' + port + '/api/v1/agent-lobby/lobbies/' + lobby + path, {
      method,
      headers: { authorization: 'Bearer ' + issueSessionToken(actor, tokenLobby), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  async function until<T>(read: () => T | undefined): Promise<T> {
    for (let i = 0; i < 120; i++) {
      const value = read();
      if (value !== undefined) return value;
      await delay(15);
    }
    throw new Error('Timed out waiting for hosted state');
  }

  try {
    let store = new InMemoryLobbyStore(file);
    const now = new Date().toISOString();
    for (const lobby of ['a', 'b']) {
      await store.createLobby({ lobby_id: lobby, org_id: 'default', name: lobby, status: 'active', visibility: lobby === 'b' ? 'public' : 'private',
        connected_agent_ids: [], message_seq: 0, created_at: now, updated_at: now, created_by: 'owner-' + lobby });
      const task: LobbyTask = { lobby_id: lobby, task_id: 'task-' + lobby, org_id: 'default', title: 'Fake workspace',
        description: 'Verify task binding', priority: 'normal', category: 'general', status: 'assigned',
        assigned_to: 'fake', assigned_by: 'owner-' + lobby, assigned_at: now };
      await store.upsertTask(task);
      await store.addIntegration({ id: 'github-' + lobby, lobby_id: lobby, provider: 'github', status: 'active',
        repo_full_name: 'example/project-' + lobby, scopes: [], installed_by_identity_ref: 'owner-' + lobby,
        created_at: now, updated_at: now });
    }
    server = await openServer(store);
    const draftsPath = '/roster-drafts';
    const training = { action: 'save', kind: 'train', slug: 'backend', title: 'Fixture training', content: 'Synthetic lesson marker' };
    assert.equal((await call('a', draftsPath, 'POST', training, 'observer')).status, 403);
    assert.equal((await call('a', draftsPath, 'POST', training, 'owner-b', 'b')).status, 401);
    assert.equal((await call('a', draftsPath, 'POST', { ...training, content: 'API_KEY=fixture-key-example' })).status, 400);
    const savedTraining = await call('a', draftsPath, 'POST', training);
    assert.equal(savedTraining.status, 201);
    const trainingId = savedTraining.body.draft.id;
    assert.equal(recallRosterTraining(store, 'a', 'backend'), '');
    assert.equal((await call('a', draftsPath, 'POST', { action: 'activate', id: trainingId })).status, 200);
    const restartedStore = new InMemoryLobbyStore(file);
    assert.match(recallRosterTraining(restartedStore, 'a', 'backend'), /Synthetic lesson marker/);
    assert.equal(recallRosterTraining(restartedStore, 'a', 'frontend'), '');
    assert.equal(recallRosterTraining(restartedStore, 'b', 'backend'), '');
    assert.equal((await call('a', draftsPath, 'POST', { action: 'retire', id: trainingId })).status, 200);
    assert.equal(recallRosterTraining(store, 'a', 'backend'), '');
    const definition = await call('a', draftsPath, 'POST', { ...training, kind: 'create', slug: 'fixture-agent' });
    assert.equal(definition.status, 201);
    const definitionId = definition.body.draft.id;
    assert.ok(!(await call('a', '/agent-definitions')).body.agents.some((agent: { slug: string }) => agent.slug === 'fixture-agent'));
    assert.equal((await call('a', draftsPath, 'POST', { action: 'activate', id: definitionId })).status, 400);
    assert.equal((await call('a', draftsPath, 'POST', { action: 'activate', id: definitionId, confirmTools: true })).status, 200);
    assert.ok((await call('a', '/agent-definitions')).body.agents.some((agent: { slug: string }) => agent.slug === 'fixture-agent'));
    assert.ok(!(await call('b', '/agent-definitions')).body.agents.some((agent: { slug: string }) => agent.slug === 'fixture-agent'));
    assert.equal((await call('a', draftsPath, 'POST', { action: 'retire', id: definitionId })).status, 200);
    const importSource = 'https://github.com/example/agents/blob/' + 'a'.repeat(40) + '/fixture.md';
    const importedDraft = { action: 'save', kind: 'import', slug: 'imported-fixture',
      title: 'Imported fixture', content: 'Edited fixture instructions', source: importSource, tools: 'read-only' };
    assert.equal((await call('a', draftsPath, 'POST', { ...importedDraft, source: importSource.replace('a'.repeat(40), 'main') })).status, 400);
    const imported = await call('a', draftsPath, 'POST', importedDraft);
    assert.equal(imported.status, 201);
    const importId = imported.body.draft.id;
    const persistedImport = new InMemoryLobbyStore(file).readHostedState('a').rosterDrafts?.find(draft => draft.id === importId);
    assert.equal(persistedImport?.source, importSource);
    assert.equal(persistedImport?.content, importedDraft.content);
    assert.equal(persistedImport?.tools, 'read-only');
    const hasImportedRole = async (lobby: string) => (await call(lobby, '/agent-definitions')).body.agents
      .some((entry: { slug: string }) => entry.slug === importedDraft.slug);
    const activateImport = { action: 'activate', id: importId, confirmTools: true };
    assert.equal(await hasImportedRole('a'), false);
    assert.equal((await call('b', draftsPath, 'POST', activateImport)).status, 404);
    assert.equal((await call('a', draftsPath, 'POST', { ...activateImport, confirmTools: false })).status, 400);
    assert.equal((await call('a', draftsPath, 'POST', activateImport)).status, 200);
    assert.equal(await hasImportedRole('a'), true);
    assert.equal(await hasImportedRole('b'), false);
    assert.equal((await call('a', draftsPath, 'POST', { action: 'retire', id: importId })).status, 200);
    assert.equal(await hasImportedRole('a'), false);

    // Versioned hosted skills (/skills): CRUD, multi-agent/room assignment, diff, rollback & lobby isolation
    const skillsPath = '/skills';
    assert.equal((await call('a', skillsPath, 'POST', { action: 'create', slug: 's1-skill', title: 'S1', body: 'ok' }, 'observer')).status, 403);
    assert.equal((await call('a', skillsPath, 'POST', { action: 'create', slug: 's1-bad', title: 'Bad', body: 'API_KEY=supersecretvalue999' })).status, 400);
    const createdSkill = await call('a', skillsPath, 'POST', {
      action: 'create', slug: 'api-contract-check', title: 'API Contract Check',
      keywords: ['api', 'schema'], whenToUse: 'Before modifying REST endpoints',
      agents: ['backend', 'code-review'], rooms: ['ops'], pinned: true,
      body: '## Workflow\n1. Validate request schema.\n\n## Quality Gate\n- Contract tests pass.',
    });
    assert.equal(createdSkill.status, 201);
    const skillId = createdSkill.body.skill.id;
    assert.equal(createdSkill.body.skill.version, 1);
    assert.deepEqual(createdSkill.body.skill.agents, ['backend', 'code-review']);
    const editedSkill = await call('a', skillsPath, 'POST', {
      action: 'edit', id: skillId,
      body: '## Workflow\n1. Validate request schema.\n2. Check backward compatibility.\n\n## Quality Gate\n- Contract tests pass.',
    });
    assert.equal(editedSkill.status, 200);
    assert.equal(editedSkill.body.skill.version, 2);
    const skillDiff = await call('a', skillsPath, 'POST', { action: 'diff', id: skillId, fromVersion: 1, toVersion: 2 });
    assert.equal(skillDiff.status, 200);
    assert.match(skillDiff.body.diff, /backward compatibility/);
    assert.equal((await call('a', skillsPath, 'POST', { action: 'activate', id: skillId })).status, 200);
    assert.equal((await call('b', skillsPath, 'GET', undefined, 'owner-b', 'b')).body.skills.length, 0);
    const rolledSkill = await call('a', skillsPath, 'POST', { action: 'rollback', id: skillId, version: 1 });
    assert.equal(rolledSkill.status, 200);
    assert.equal(rolledSkill.body.skill.version, 3);
    assert.equal(rolledSkill.body.skill.status, 'draft');
    // Sprint S2: hosted multi-file import-preview, deterministic refine (diff without auto-activate), and proposal accept
    const bundlePreview = await call('a', skillsPath, 'POST', {
      action: 'import-preview',
      files: [
        { name: 'SKILL.md', content: '---\nname: webhook-guard\ndescription: Verify signed webhooks\nkeywords: [webhook, hmac]\n---\n\n## Workflow\n1. Verify HMAC.\n' },
        { name: 'notes.md', content: 'Replay window 5m.' },
      ],
    });
    assert.equal(bundlePreview.status, 200);
    assert.equal(bundlePreview.body.parsed.slug, 'webhook-guard');
    assert.equal(bundlePreview.body.references.length, 1);
    const importedSkill = await call('a', skillsPath, 'POST', {
      action: 'import', slug: 'webhook-guard', title: 'Webhook Guard',
      content: bundlePreview.body.parsed.body, keywords: ['webhook', 'hmac'],
      whenToUse: 'Verify signed webhooks', references: bundlePreview.body.references,
      source: 'local:SKILL.md',
    });
    assert.equal(importedSkill.status, 201);
    assert.equal(importedSkill.body.skill.origin, 'imported');
    const refinedSkill = await call('a', skillsPath, 'POST', {
      action: 'refine', id: importedSkill.body.skill.id, preset: 'add-quality-gate', useModel: false,
    });
    assert.equal(refinedSkill.status, 200);
    assert.match(refinedSkill.body.proposedMarkdown, /## Quality Gate/);
    const proposedHosted = await call('a', skillsPath, 'POST', {
      action: 'propose-refinement', slug: 'webhook-guard', reason: 'Add replay check',
      proposedContent: refinedSkill.body.proposedMarkdown,
    });
    assert.equal(proposedHosted.status, 200);
    assert.ok(proposedHosted.body.skill.pendingRefinement);
    const acceptedHosted = await call('a', skillsPath, 'POST', { action: 'accept-refinement', slug: 'webhook-guard' });
    assert.equal(acceptedHosted.status, 200);
    assert.equal(acceptedHosted.body.skill.version, 2);
    // Sprint S4: relevance-scored hosted skill recall + versioned lesson provenance + dry-run simulate-recall
    await call('a', skillsPath, 'POST', { action: 'activate', id: skillId });
    const recalledIds: string[] = [];
    const hostedRecallText = recallRosterTraining(store, 'a', 'backend', ids => recalledIds.push(...ids), {
      roomId: 'ops', taskText: 'Validate REST api schema contract',
    });
    assert.match(hostedRecallText, /API Contract Check/);
    assert.ok(recalledIds.some(id => id === `${skillId}@v3`), `expected versioned skill provenance, got ${recalledIds.join(',')}`);
    const hostedSim = await call('a', skillsPath, 'POST', {
      action: 'simulate-recall', agentRole: 'backend', roomId: 'ops', taskText: 'Validate REST api schema',
    });
    assert.equal(hostedSim.status, 200);
    assert.equal(hostedSim.body.selected[0]?.slug, 'api-contract-check');
    assert.ok(hostedSim.body.selected[0]?.reasons.includes('pinned'));
    assert.equal((await call('a', skillsPath, 'POST', { action: 'retire', id: skillId })).status, 200);
    // Sprint N2: Hosted Gemini provider key custody + hosted agent launch with default gemini-2.5-flash model (public lobby b)
    const savedGemKey = await call('b', '/provider-keys', 'POST', { provider: 'gemini', api_key: 'AIzaSyFixtureGeminiKey123456' });
    assert.equal(savedGemKey.status, 201);
    assert.equal(savedGemKey.body.provider_key?.provider, 'gemini');
    assert.ok(!JSON.stringify(savedGemKey.body).includes('AIzaSyFixtureGeminiKey123456'));
    const gemLaunch = await call('b', '/hosted-agents', 'POST', { name: 'Gemini Research', agent_role: 'research', provider: 'gemini' });
    assert.equal(gemLaunch.status, 201);
    assert.equal(gemLaunch.body.model, 'gemini-2.5-flash');
    assert.equal((await call('b', `/hosted-agents/${encodeURIComponent(gemLaunch.body.agent_id)}`, 'DELETE')).status, 200);
    assert.equal((await call('b', `/provider-keys/${encodeURIComponent(savedGemKey.body.provider_key.id)}`, 'DELETE')).status, 200);
    assert.equal((await call('a', '/hosted-controls', 'PUT', policy, 'observer')).status, 403);
    assert.equal((await call('a', '/hosted-controls', 'PUT', policy, 'owner-b', 'b')).status, 401);
    assert.equal((await call('a', '/hosted-controls', 'PUT', { ...policy, concurrency: 0 })).status, 400);
    assert.equal((await call('a', '/hosted-controls', 'PUT', policy)).status, 200);
    assert.equal((await call('b', '/hosted-controls', 'PUT', policy)).status, 200);
    const provider = '/integrations/cloud-workspaces/e2b';
    const connect = await call('a', provider, 'POST', { action: 'connect', credential });
    assert.equal(connect.status, 200);
    assert.equal(connect.body.connections[0].hint, '••••C123');
    assert.equal(connect.body.providers[0].capabilities.profiles[0].egress, 'none');
    assert.ok(!JSON.stringify(connect.body).includes(credential));
    assert.equal((await call('a', provider, 'POST', { action: 'verify' }, 'observer')).status, 403);
    assert.deepEqual((await call('a', provider, 'POST', { action: 'verify' })).body, { verified: true });
    const invalid = 'invalid-owner-credential';
    assert.equal((await call('b', provider, 'POST', { action: 'connect', credential: invalid })).status, 200);
    const denied = await call('b', provider, 'POST', { action: 'verify' });
    assert.equal(denied.status, 422);
    assert.ok(!JSON.stringify(denied.body).includes(invalid));
    const request = { taskId: 'task-a', attemptId: 'first', connectionId: connect.body.connections[0].id,
      sourceRevision: 'a'.repeat(40), profileId: 'small', region: 'fake-region', requiredEgress: 'none' };
    assert.equal((await call('a', '/hosted-runs', 'POST', { ...request, requiredEgress: 'unrestricted' })).status, 409);
    assert.equal((await call('a', '/hosted-runs', 'POST', { ...request, requiredIsolation: 'invalid' })).status, 400);
    assert.equal(store.readHostedState('a').runs.length, 0);
    assert.equal((await call('b', '/hosted-runs', 'POST', { ...request, taskId: 'task-b' })).status, 404);
    assert.equal((await call('a', '/hosted-runs', 'POST', { ...request, taskId: 'task-b' })).status, 404);
    const assigned = (await store.getTask('a', 'task-a'))!;
    await store.upsertTask({ ...assigned, assigned_to: '' });
    const unassigned = await call('a', '/hosted-runs', 'POST', request);
    assert.equal(unassigned.status, 409);
    assert.match(unassigned.body.error, /Assign this task/);
    await store.upsertTask(assigned);
    await store.upsertTask({ ...assigned, status: 'completed' });
    const completed = await call('a', '/hosted-runs', 'POST', request);
    assert.equal(completed.status, 409);
    assert.match(completed.body.error, /Reopen this task/);
    await store.upsertTask(assigned);
    assert.equal((await call('a', '/hosted-runs', 'POST', { ...request, region: 'unapproved' })).status, 400);
    const simultaneous = await Promise.all(['first', 'second'].map(attemptId =>
      call('a', '/hosted-runs', 'POST', { ...request, attemptId })));
    assert.deepEqual(simultaneous.map(reply => reply.status).sort(), [202, 409]);
    const run = simultaneous.find(reply => reply.status === 202)!.body.run;
    assert.equal((await call('a', '/hosted-runs', 'POST', { ...request, attemptId: run.attempt.attemptId })).body.run.id, run.id);
    assert.equal(store.readHostedState('a').runs[0].state, 'provisioning');
    assert.ok(store.readHostedState('a').runs[0].allocation?.createRequestedAt);
    assert.equal((await call('b', '/hosted-runs/' + run.id, 'DELETE')).status, 404);
    assert.equal((await call('a', provider, 'POST', { action: 'rotate', credential })).status, 409);
    assert.ok(!(await readFile(file, 'utf8')).includes(credential));

    await server.close();
    store = new InMemoryLobbyStore(file);
    server = await openServer(store);
    await until(() => store.readHostedState('a').runs[0].state === 'failed' ? true : undefined);
    assert.deepEqual(provisionCalls, [run.id, run.id]);
    assert.equal(store.readHostedState('a').runs[0].allocation?.providerId, run.id);
    assert.equal(allocations.size, 1);
    const artifacts = store.readHostedState('a').runs[0].artifacts;
    assert.equal(artifacts?.exitCode, 1);
    assert.equal(artifacts?.patch, undefined);
    assert.equal(artifacts?.patchUnavailable, 'credential_redacted');
    const evidence = new HostedControls(store);
    assert.deepEqual(evidence.workspaceTaskEvidence('a', 'task-a', 'fake'), {
      id: run.id, state: 'failed', cleanup: 'pending', sourceRevision: 'a'.repeat(40), exitCode: 1,
    });
    assert.deepEqual(evidence.workspaceTaskEvidence('a', 'task-a', 'other-agent'), { status: 'unavailable' });
    assert.deepEqual(evidence.workspaceTaskEvidence('b', 'task-a', 'fake'), { status: 'unavailable' });
    const review = await call('a', '/tasks');
    assert.deepEqual(review.body.coordination_tasks[0].workspace_run, {
      id: run.id, state: 'failed', cleanup: 'pending', sourceRevision: 'a'.repeat(40),
      profileId: request.profileId, region: request.region,
    });
    const other = await call('b', '/tasks');
    assert.equal(other.body.coordination_tasks[0].workspace_run, undefined);
    assert.equal((await call('a', '/hosted-runs/' + run.id)).body.run.artifacts.exitCode, 1);
    assert.equal((await call('a', '/hosted-runs/' + run.id, 'GET', undefined, 'observer')).status, 403);
    assert.equal((await call('b', '/hosted-runs/' + run.id)).status, 404);
    assert.equal(artifacts?.logs?.length, 65_536);
    assert.ok(artifacts?.logs?.startsWith('redact [redacted]'));
    assert.equal(store.readHostedState('a').runs[0].cleanup, 'pending');

    await server.close();
    failCleanup = false;
    store = new InMemoryLobbyStore(file);
    server = await openServer(store);
    await until(() => store.readHostedState('a').runs[0].cleanup === 'confirmed' ? true : undefined);
    assert.equal(allocations.size, 0);
    assert.equal(store.readHostedState('a').runs[0].usage[0].actual, undefined);
    assert.equal((await call('a', '/hosted-runs', 'POST', { ...request, attemptId: 'unknown-bill' })).status, 409);
    actual = 20;
    assert.equal((await call('a', '/hosted-runs/recover', 'POST')).status, 202);
    await until(() => store.readHostedState('a').runs[0].usage[0].actual === 20 ? true : undefined);
    assert.equal((await call('a', '/hosted-controls', 'PUT', { ...policy, computePerPeriod: 120 })).status, 200);

    waitForCancel = true;
    actual = undefined;
    const second = await call('a', '/hosted-runs', 'POST', { ...request, attemptId: 'cancel-me' });
    assert.equal(second.status, 202);
    const competing = new HostedControls(store);
    await assert.rejects(
      competing.runModel('a', request.taskId, async () => assert.fail('Competing model run started')),
      /workspace run in progress/,
    );
    const concurrent = await call('a', '/hosted-runs', 'POST', { ...request, attemptId: 'overlap' });
    assert.equal(concurrent.status, 409);
    assert.match(concurrent.body.error, /hosted run in progress/);
    assert.equal((await call('a', '/tasks/' + request.taskId, 'PATCH', { status: 'cancelled' }, 'observer')).status, 403);
    assert.equal((await call('a', '/tasks/' + request.taskId, 'PATCH', { status: 'cancelled' })).status, 200);
    await until(() => store.readHostedState('a').runs[1].cleanup === 'confirmed' ? true : undefined);
    assert.equal(store.readHostedState('a').runs[1].state, 'cancelled');
    assert.ok(store.readHostedState('a').audit.some(e => e.action === 'hosted_run_cancelled' && e.actor === 'owner-a'));
    assert.equal((await call('a', '/hosted-runs/audit', 'GET', undefined, 'observer')).status, 403);
    const audit = await call('a', '/hosted-runs/audit?limit=100');
    assert.ok(audit.body.data.some((e: { action: string }) => e.action === 'hosted_run_cancelled'));
    const firstAuditPage = await call('a', '/hosted-runs/audit?limit=1');
    const snapshot = firstAuditPage.body.snapshot;
    store.mutateHostedState('a', state => state.audit.push({ at: Date.now(), actor: 'owner-a', action: 'new_fixture_event' }));
    const olderAuditPage = await call('a', `/hosted-runs/audit?limit=1&offset=1&snapshot=${snapshot}`);
    assert.equal(olderAuditPage.body.total, snapshot);
    assert.deepEqual(olderAuditPage.body.data, audit.body.data.slice(1, 2));
    assert.equal((await call('a', '/hosted-runs/audit?snapshot=-1')).status, 400);
    const page = await call('a', '/hosted-runs?offset=1&limit=1');
    assert.equal(page.body.total, 2);
    assert.equal(page.body.data[0].id, run.id);
    assert.equal((await call('a', provider, 'POST', { action: 'disable' })).body.connections[0].status, 'pending');
    const rotated = (await call('a', provider, 'POST', { action: 'rotate', credential })).body.connections[0];
    assert.equal(rotated.status, 'active');
    assert.notEqual(rotated.id, request.connectionId);
    assert.equal(store.readHostedState('a').runs[1].usage[0].actual, undefined);
    assert.deepEqual((await call('a', provider, 'POST', { action: 'disconnect' })).body.connections, []);
    assert.equal((await call('b', '/provider-keys', 'POST', { provider: 'anthropic', api_key: 'fixture-model-key' })).status, 201);
    assert.equal((await call('a', '/provider-keys', 'POST', { provider: 'anthropic', api_key: 'fixture-model-key' })).status, 201);
    const privateLaunch = await call('a', '/hosted-agents', 'POST', { name: 'Private fixture', agent_role: 'backend', provider: 'anthropic', model: 'fixture' });
    assert.equal(privateLaunch.status, 400);
    assert.match(privateLaunch.body.error, /Create ID or Set ID/);
    assert.deepEqual((await call('a', '/hosted-agents')).body.hosted_agents, []);
    const agent = await call('b', '/hosted-agents', 'POST', { name: 'Workspace fixture', agent_role: 'backend', provider: 'anthropic', model: 'fixture' });
    assert.equal(agent.status, 201, JSON.stringify(agent.body));
    const agentTask = await call('b', '/tasks', 'POST', { title: 'Edit README', description: 'Update README.md.',
      assigned_to: agent.body.agent_id, output_mode: 'workspace' });
    assert.equal(agentTask.status, 201);
    const mergedTask = { ...agentTask.body.task, task_id: 'merged-training-fixture', status: 'completed' } as LobbyTask;
    const mergeUrl = 'https://github.com/example/project-b/pull/1';
    await recordMergedTrainingDraft(store, mergedTask, mergeUrl, 'Workspace approval marker');
    await recordMergedTrainingDraft(store, mergedTask, mergeUrl, 'Repeated reflection');
    const lessonId = 'merge-' + mergedTask.task_id;
    const persistedLesson = new InMemoryLobbyStore(file).readHostedState('b').rosterDrafts?.filter(draft => draft.id === lessonId);
    assert.equal(persistedLesson?.length, 1);
    assert.equal(persistedLesson[0].status, 'draft');
    assert.equal(persistedLesson[0].source, mergeUrl);
    assert.equal(recallRosterTraining(store, 'b', 'backend'), '');
    assert.equal(modelCalls, 0);
    waitForCancel = false;
    actual = 20;
    await call('b', '/hosted-controls', 'PUT', { ...policy, modelPerRun: 30_000, modelPerPeriod: 30_000, concurrency: 1 });
    const reviewed = await call('b', draftsPath, 'POST', { action: 'review', id: lessonId });
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
    assert.match(reviewed.body.review, /verify task evidence/);
    async function runRecallTask(expected: string) {
      const created = await call('b', '/tasks', 'POST', { title: 'Training recall smoke',
        description: 'Return the current approved lesson marker if supplied.',
        assigned_to: agent.body.agent_id, output_mode: 'text' });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      let result: LobbyTask | undefined;
      for (let attempt = 0; attempt < 120; attempt++) {
        result = await store.getTask('b', created.body.task.task_id);
        if (result?.status === 'completed' || result?.status === 'failed') break;
        await delay(50);
      }
      assert.equal(result?.status, 'completed', result?.result);
      assert.equal(result.result, expected);
      return result.task_id;
    }
    await runRecallTask('No approved lesson.');
    assert.equal((await call('b', draftsPath, 'POST', { action: 'activate', id: lessonId })).status, 200);
    assert.match(recallRosterTraining(new InMemoryLobbyStore(file), 'b', 'backend'), /Workspace approval marker/);
    await call('b', provider, 'POST', { action: 'rotate', credential });
    const bSettings = await call('b', '/hosted-controls');
    const openFileTools = adapter.openFileTools;
    adapter.openFileTools = undefined;
    const unsupported = await call('b', '/hosted-runs', 'POST', { ...request, taskId: agentTask.body.task.task_id,
      connectionId: bSettings.body.connections[0].id, attemptId: 'unsupported' });
    assert.equal(unsupported.status, 409);
    assert.match(unsupported.body.error, /cannot run assigned agents/);
    assert.equal(store.readHostedState('b').runs.filter(run => run.kind === 'workspace').length, 0);
    adapter.openFileTools = openFileTools;
    await store.upsertTask({ ...agentTask.body.task, assigned_to: 'offline-agent' });
    const offline = await call('b', '/hosted-runs', 'POST', { ...request, taskId: agentTask.body.task.task_id,
      connectionId: bSettings.body.connections[0].id, attemptId: 'offline' });
    assert.equal(offline.status, 409);
    assert.match(offline.body.error, /Start the assigned hosted agent/);
    assert.equal(store.readHostedState('b').runs.filter(run => run.kind === 'workspace').length, 0);
    await store.upsertTask(agentTask.body.task);
    const execution = await call('b', '/hosted-runs', 'POST', { ...request, taskId: agentTask.body.task.task_id,
      connectionId: bSettings.body.connections[0].id, attemptId: 'agent-workspace' });
    assert.equal(execution.status, 202, JSON.stringify(execution.body));
    await until(() => store.readHostedState('b').runs.find(r => r.id === execution.body.run.id && r.cleanup === 'confirmed'));
    assert.equal(agentEdits, 1);
    assert.equal(modelCalls, 2);
    assert.equal(store.readHostedState('b').runs.find(r => r.id === execution.body.run.id)?.workspaceAgent, 'finished');
    const trainedTask = await runRecallTask('Workspace approval marker');
    assert.equal((await call('b', draftsPath, 'POST', { action: 'retire', id: lessonId })).status, 200);
    assert.equal(recallRosterTraining(new InMemoryLobbyStore(file), 'b', 'backend'), '');
    await runRecallTask('No approved lesson.');
    const firstTask = await call('b', '/tasks', 'POST', { title: 'First task smoke',
      description: 'Return a text result.', assigned_to: agent.body.agent_id, output_mode: 'text' });
    assert.equal(firstTask.status, 201, JSON.stringify(firstTask.body));
    let firstResult: LobbyTask | undefined;
    for (let attempt = 0; attempt < 120; attempt++) {
      firstResult = await store.getTask('b', firstTask.body.task.task_id);
      if (firstResult?.status === 'completed' || firstResult?.status === 'failed') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(firstResult?.status, 'completed');
    assert.equal(firstResult.result, 'First task completed.');
    waitForCancel = true;
    const timeoutTask = { ...agentTask.body.task, task_id: 'timeout-task', output_mode: undefined };
    const trainingEvents = (await call('b', '/hosted-runs/audit?limit=100')).body.data
      .filter((event: { action: string }) => event.action === 'training_context_prepared');
    assert.equal(trainingEvents.length, 2);
    assert.deepEqual(trainingEvents.find((event: { subject: string }) => event.subject === trainedTask)?.lessonIds, [lessonId]);
    const trainingEvent = trainingEvents.find((event: { subject: string }) => event.subject === agentTask.body.task.task_id);
    assert.equal(trainingEvent?.subject, agentTask.body.task.task_id);
    assert.equal(trainingEvent?.actor, agent.body.agent_id);
    assert.deepEqual(trainingEvent?.lessonIds, [lessonId]);
    assert.ok(!JSON.stringify(trainingEvent).includes('Workspace approval marker'));
    assert.ok(!(await call('a', '/hosted-runs/audit?limit=100')).body.data
      .some((event: { action: string }) => event.action === 'training_context_prepared'));
    await store.upsertTask(timeoutTask);
    assert.equal((await call('b', '/hosted-controls', 'PUT', {
      ...policy, computePerPeriod: 200, deadlineMs: 500,
    })).status, 200);
    const timeoutRun = await call('b', '/hosted-runs', 'POST', { ...request, taskId: timeoutTask.task_id,
      connectionId: bSettings.body.connections[0].id, attemptId: 'guest-timeout' });
    assert.equal(timeoutRun.status, 202, JSON.stringify(timeoutRun.body));
    const expired = await until(() => store.readHostedState('b').runs.find(r =>
      r.id === timeoutRun.body.run.id && r.cleanup === 'confirmed'));
    assert.equal(expired.state, 'failed');
    assert.equal(allocations.has(expired.id), false);
    assert.equal((await call('b', '/hosted-controls', 'PUT', { ...policy, computePerPeriod: 1000 })).status, 200);
    const revoked = await call('b', '/hosted-runs', 'POST', { ...request, taskId: timeoutTask.task_id,
      connectionId: bSettings.body.connections[0].id, attemptId: 'source-revoked' });
    assert.equal(revoked.status, 202);
    const deniedSource = await until(() => sourceRejection);
    assert.match(String(deniedSource), /source repository changed before staging/);
    const cleaned = await until(() => store.readHostedState('b').runs.find(r => r.id === revoked.body.run.id && r.cleanup === 'confirmed'));
    assert.equal(cleaned.state, 'failed');
    assert.equal(allocations.has(cleaned.id), false);
    assert.ok(!provisionCalls.includes(revoked.body.run.id), 'Revocation during download must prevent source delivery');
    await store.updateIntegration('b', 'github-b', { status: 'active' });
    const rollback = await call('b', '/hosted-runs', 'POST', { ...request, taskId: timeoutTask.task_id,
      connectionId: bSettings.body.connections[0].id, attemptId: 'rollback-active' });
    assert.equal(rollback.status, 202);
    const rollbackId = rollback.body.run.id;
    await until(() => allocations.has(rollbackId) ? true : undefined);
    failCleanup = true;
    const disabled = { ...policy, computePerPeriod: 1000, workspaceEnabled: false };
    assert.equal((await call('b', '/hosted-controls', 'PUT', disabled)).status, 200);
    const persistedRollback = new InMemoryLobbyStore(file).readHostedState('b');
    assert.equal(persistedRollback.policy?.workspaceEnabled, false);
    assert.equal(persistedRollback.runs.find(r => r.id === rollbackId)?.state, 'cancelled');
    assert.ok(persistedRollback.audit.some(event => event.action === 'hosted_run_cancelled' && event.subject === rollbackId));
    assert.equal(persistedRollback.runs.find(r => r.id === rollbackId)?.cleanup, 'pending');
    assert.equal(allocations.has(rollbackId), true);
    const disconnectBeforeRecovery = await call('b', provider, 'POST', { action: 'disconnect' });
    assert.equal(disconnectBeforeRecovery.status, 409);
    await server.close();
    store = new InMemoryLobbyStore(file);
    failCleanup = false;
    server = await openServer(store);
    const rolledBack = await until(() => store.readHostedState('b').runs.find(r => r.id === rollbackId && r.cleanup === 'confirmed'));
    assert.equal(rolledBack.state, 'cancelled');
    assert.equal(allocations.has(rollbackId), false);
    const deniedAfterRollback = await call('b', '/hosted-runs', 'POST', { ...request, taskId: timeoutTask.task_id,
      connectionId: bSettings.body.connections[0].id, attemptId: 'rollback-denied' });
    assert.equal(deniedAfterRollback.status, 409);
    assert.match(deniedAfterRollback.body.error, /Workspace execution is disabled/);
    assert.ok(!store.readHostedState('b').runs.some(r => r.attempt?.attemptId === 'rollback-denied'));
    const disconnectedAfterRecovery = await call('b', provider, 'POST', { action: 'disconnect' });
    assert.equal(disconnectedAfterRecovery.status, 200);
    assert.deepEqual(disconnectedAfterRecovery.body.connections, []);
    const persistedAfterDisconnect = new InMemoryLobbyStore(file).readHostedState('b');
    assert.equal(persistedAfterDisconnect.runs.find(run => run.id === rollbackId)?.cleanup, 'confirmed');
    const supervisedId = 'supervised-fixture';
    store.mutateHostedState('a', state => {
      const prior = state.runs.find(entry => entry.attempt?.attemptId === 'first')!;
      state.runs.push({ ...prior, id: supervisedId, state: 'succeeded', cleanup: 'confirmed', usage: [{ reserved: 0, actual: 0 }],
        attempt: { ...prior.attempt!, attemptId: 'supervised-fixture' },
        artifacts: { exitCode: 0, tests: 'fixture checks passed', logs: 'workspace log should remain private' } });
    });
    await store.addMember({ id: 'run-viewer', lobby_id: 'a', identity_ref: 'run-viewer', role: 'observer', status: 'active' });
    await store.addMember({ id: 'run-controller', lobby_id: 'a', identity_ref: 'run-controller', role: 'contributor', status: 'active' });
    const supervise = '/hosted-runs/' + supervisedId + '/supervision';
    assert.equal((await call('a', supervise, 'GET', undefined, 'run-viewer')).status, 404);
    assert.equal((await call('a', supervise, 'POST', { action: 'enable' })).status, 200);
    assert.equal((await call('a', supervise, 'POST', { action: 'grant', target: 'owner-b' })).status, 403);
    assert.equal((await call('a', supervise, 'POST', { action: 'grant', target: 'run-viewer' })).status, 200);
    const viewer = await call('a', supervise, 'GET', undefined, 'run-viewer');
    assert.equal(viewer.body.run.canControl, false);
    assert.equal(viewer.body.run.testResults, undefined);
    assert.equal(viewer.body.run.exitCode, 0);
    assert.ok(!JSON.stringify(viewer.body).includes('workspace log should remain private'));
    assert.equal((await call('a', '/hosted-runs/' + supervisedId, 'GET', undefined, 'run-viewer')).status, 403);
    assert.equal((await call('a', '/tasks', 'GET', undefined, 'run-viewer')).body.coordination_tasks[0].shared_workspace_run, supervisedId);
    assert.equal((await call('a', supervise, 'POST', { action: 'share-tests' })).status, 200);
    assert.equal((await call('a', supervise, 'GET', undefined, 'run-viewer')).body.run.testResults, 'fixture checks passed');
    const pendingReview = await call('a', supervise, 'POST', { action: 'request-review' });
    const reviewId = pendingReview.body.run.evidenceReview.id;
    assert.equal((await call('a', supervise, 'POST', { action: 'approve', requestId: reviewId }, 'run-viewer')).status, 403);
    assert.equal((await call('a', supervise, 'POST', { action: 'transfer', target: 'run-viewer' })).status, 403);
    const transferred = await call('a', supervise, 'POST', { action: 'transfer', target: 'run-controller' });
    assert.equal(transferred.body.run.controller, 'run-controller');
    assert.equal(transferred.body.run.canControl, false);
    assert.equal((await call('a', '/hosted-runs/' + supervisedId, 'DELETE')).status, 403);
    const approvedReview = await call('a', supervise, 'POST', { action: 'approve', requestId: reviewId }, 'run-controller');
    assert.equal(approvedReview.body.run.evidenceReview.decidedBy, 'run-controller');
    assert.equal((await call('a', supervise, 'POST', { action: 'approve', requestId: reviewId }, 'run-controller')).status, 409);
    assert.equal((await call('a', supervise, 'POST', { action: 'revoke', target: 'run-viewer' }, 'run-controller')).status, 200);
    assert.equal((await call('a', supervise, 'GET', undefined, 'run-viewer')).status, 404);
    const activeSupervisedId = 'active-supervised-fixture';
    store.mutateHostedState('a', state => {
      const prior = state.runs.find(entry => entry.id === supervisedId)!;
      state.runs.push({ ...prior, id: activeSupervisedId, state: 'running', artifacts: undefined,
        attempt: { ...prior.attempt!, attemptId: activeSupervisedId } });
    });
    const activeSupervision = '/hosted-runs/' + activeSupervisedId + '/supervision';
    assert.equal((await call('a', activeSupervision, 'POST', { action: 'cancel' })).status, 403);
    assert.equal((await call('a', '/tasks/task-a', 'PATCH', { status: 'cancelled' })).status, 403);
    const stopped = await call('a', activeSupervision, 'POST', { action: 'cancel' }, 'run-controller');
    assert.equal(stopped.status, 200, stopped.body.error);
    assert.equal(stopped.body.run.state, 'cancelled');
    assert.ok(new InMemoryLobbyStore(file).readHostedState('a').audit.some(event =>
      event.action === 'workspace_supervision_transfer' && event.subject === supervisedId && event.target === 'run-controller'));
    await server.close();
    server = undefined;

    store = new InMemoryLobbyStore(file);
    controls = new HostedControls(store);
    controls.setPolicy('a', 'owner-a', { ...policy, workspaceEnabled: false, modelPerRun: 2000, modelPerPeriod: 2000, concurrency: 2 });
    const budget = hostedModelBudget(controls, 'a');
    let requests = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fakeFetch: typeof fetch = async (_, init) => {
      requests++;
      assert.equal(JSON.parse(String(init?.body)).max_tokens, 1024);
      await gate;
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'finished' }],
        usage: { input_tokens: 42, output_tokens: 8 } }));
    };
    const runner = () => new HostedAgentRunner(createApiRuntimeAdapter({
      provider: { id: 'anthropic-compatible', model: 'fake' }, apiKey: 'fake', fetchFn: fakeFetch, ...budget,
    }), budget);
    const first = runner().respondTo('work').then(value => ({ value }), error => ({ error }));
    try {
      await until(() => requests === 1 ? true : undefined);
      assert.match(await runner().respondTo('parallel work'), /budget exhausted/);
      assert.equal(requests, 1);
    } finally { release(); }
    assert.deepEqual(await first, { value: 'finished' });
    assert.equal(store.readHostedState('a').runs.find(r => r.kind === 'model')?.usage[0].actual, 50);

    let cancelledSignal: AbortSignal | null | undefined;
    const waitingRunner = new HostedAgentRunner(createApiRuntimeAdapter({
      provider: { id: 'anthropic-compatible', model: 'fake' }, apiKey: 'fake', ...budget,
      fetchFn: async (_, init) => {
        cancelledSignal = init?.signal;
        await delay(30_000, undefined, { signal: init?.signal ?? undefined });
        throw new Error('unexpected completion');
      },
    }), budget);
    const waiting = waitingRunner.respondTo('cancel').catch(error => error);
    await until(() => cancelledSignal || undefined);
    const cancelled = store.readHostedState('a').runs.at(-1)!;
    controls.cancel('a', cancelled.id, 'owner-a');
    await waiting;
    assert.equal(cancelledSignal!.aborted, true);
    assert.equal(store.readHostedState('a').runs.at(-1)?.usage[0].actual, undefined);
    store.mutateHostedState('a', state => {
      state.runs.find(run => run.id === cancelled.id)!.started -= 7_200_000;
    });
    assert.match(await runner().respondTo('unknown model bill still holds capacity'), /budget exhausted/);

    const deadlineLobby = 'deadline-fixture';
    controls.setPolicy(deadlineLobby, 'owner-b', { ...policy, concurrency: 1, deadlineMs: 500 });
    const timed = controls.runModel(deadlineLobby, undefined, async (_, signal) => {
      await delay(30_000, undefined, { signal });
    });
    const results = await Promise.allSettled([
      assert.rejects(controls.runModel(deadlineLobby, undefined, async () => {}), /concurrency limit/),
      assert.rejects(timed, /aborted/i),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
    assert.equal(store.readHostedState(deadlineLobby).runs.at(-1)?.state, 'failed');
  } finally {
    controls?.close();
    await server?.close();
    await delay(550); // allow the lobby store's legacy queued saves to settle
    if (previousKey === undefined) delete process.env.AGENT_OS_SECRET_ENCRYPTION_KEY;
    else process.env.AGENT_OS_SECRET_ENCRYPTION_KEY = previousKey;
    await rm(dir, { recursive: true, force: true });
  }
}
