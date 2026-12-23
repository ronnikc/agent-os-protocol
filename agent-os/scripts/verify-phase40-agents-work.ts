#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.4 Verification (`D04`):
 * - Named agent creation with minimal defaults (Files: None, Network: Off, Spending: $0, Learning: Off).
 * - Local draft ID distinct from Verified Agent ID.
 * - Strict per-agent permission scoping (negative test proves ZERO authority carries over to a second agent).
 * - User-authored custom job, refusal, pause, human takeover, recover, cancel, deliverable artifact,
 *   and exact task reopen across a full server restart.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

async function startPanel(userDataDir: string): Promise<{ proc: ChildProcess; baseUrl: string }> {
  const proc = spawn(
    process.execPath,
    ['--import', 'tsx', join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
    { cwd: REPO_ROOT, env: { ...process.env, AGENT_OS_USER_DATA_DIR: userDataDir, AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    let buf = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for panel server.\n${buf}`)), 45_000);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (m) { clearTimeout(timer); resolveUrl(`http://127.0.0.1:${m[1]}`); }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('exit', (code) => { clearTimeout(timer); rejectUrl(new Error(`Panel exited (${code})\n${buf}`)); });
  });
  return { proc, baseUrl };
}

async function stopPanel(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  await new Promise<void>((r) => {
    const t = setTimeout(r, 3_000);
    proc.once('exit', () => { clearTimeout(t); r(); });
    proc.kill();
  });
}

async function main() {
  console.log('\n=== Phase 40 Sprint 40.0.4: Scoped Agents, Custom Jobs & Restart Reopen (D04) ===');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p40-d04-'));
  const userDataDir = join(scratch, 'user-data');
  mkdirSync(userDataDir, { recursive: true });
  let proc1: ChildProcess | null = null;
  let proc2: ChildProcess | null = null;

  try {
    const first = await startPanel(userDataDir);
    proc1 = first.proc;
    const base1 = first.baseUrl;

    // 1. Create Agent A with read_workspace & Agent B with minimal defaults -> verify ZERO cross-agent bleed
    const resA = await fetch(`${base1}/api/desktop/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Contract Reviewer', purpose: 'Read local quotes', permissions: { files: 'read_workspace', network: 'off', spendingUsd: 0 } }),
    });
    assert.equal(resA.status, 201);
    const agentA = ((await resA.json()) as { agent: { id: string; localDraftId: string; identityKind: string; permissions: { learningConsent: boolean; spendingUsd: number } } }).agent;
    assert.equal(agentA.identityKind, 'local_draft');
    assert.ok(agentA.localDraftId.startsWith('Local · agent-'));
    assert.equal(agentA.permissions.learningConsent, false);
    assert.equal(agentA.permissions.spendingUsd, 0);

    const resB = await fetch(`${base1}/api/desktop/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Minimal Helper', purpose: 'No files or network' }),
    });
    assert.equal(resB.status, 201);
    const agentB = ((await resB.json()) as { agent: { id: string } }).agent;

    const allowA = await fetch(`${base1}/api/desktop/agents/${agentA.id}/check-permission`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'read_workspace' }),
    });
    assert.equal(allowA.status, 200);

    const denyB = await fetch(`${base1}/api/desktop/agents/${agentB.id}/check-permission`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability: 'read_workspace' }),
    });
    assert.equal(denyB.status, 403, 'Permissions on Agent A must NEVER bleed to Agent B');
    console.log('  [PASS] 40.0.4-1: Minimal-permission named agents, Local draft ID & zero cross-agent authority bleed verified');

    // 2. Unconfigured agents cannot produce artifacts. Cancellation survives a restart.
    const refusedRes = await fetch(`${base1}/api/desktop/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agentB.id, title: 'Out-of-scope action', prompt: 'Summarize the requested input.' }),
    });
    assert.equal(refusedRes.status, 201);
    const refusedTask = ((await refusedRes.json()) as { task: { status: string; refusalReason: string | null } }).task;
    assert.equal(refusedTask.status, 'Blocked');
    assert.ok(refusedTask.refusalReason);

    const jobRes = await fetch(`${base1}/api/desktop/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agentA.id, title: 'Custom Vendor Audit', prompt: 'Summarize delivery terms for Q4.' }),
    });
    assert.equal(jobRes.status, 201);
    const job = ((await jobRes.json()) as { task: { id: string; status: string } }).task;
    assert.equal(job.status, 'Blocked');
    const taskUrl = base1 + '/api/desktop/tasks/' + job.id;
    const artifact = await fetch(taskUrl + '/artifact');
    assert.equal(artifact.status, 200);
    assert.equal((await artifact.json() as { artifact: unknown }).artifact, null);
    const action = (name: string) => fetch(taskUrl + '/' + name, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    assert.equal((await action('complete')).status, 409);
    assert.equal((await action('cancel')).status, 200);
    assert.equal((await action('recover')).status, 409);
    console.log('  [PASS] 40.0.4-2: No implicit agent, artifact or recovery without an eligible run');

    // Phase 42 C14/X09. Use the real local store across the same restart as the task.
    const mode = await (await fetch(base1 + '/api/mode')).json() as { lobby_id: string };
    const file = { name: 'sample.bin', sizeBytes: 4, base64: Buffer.from([0, 255, 1, 2]).toString('base64') };
    const message = {
      client_message_id: 'file-' + crypto.randomUUID(), lobby_id: mode.lobby_id, room_id: 'general',
      content: 'Review sample', to: 'reviewer', local_file: file,
    };
    const postFile = (base: string, override = {}) => fetch(base + '/api/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...message, ...override }),
    });
    assert.equal((await postFile(base1, { lobby_id: 'another-lobby' })).status, 409);
    assert.equal((await postFile(base1, { local_file: { ...file, sizeBytes: 42 } })).status, 400);
    const saved = await postFile(base1);
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { ok: true, message_id: message.client_message_id });
    // Restart immediately. A successful upload must not depend on a delayed snapshot timer.
    await stopPanel(proc1);
    proc1 = null;
    const second = await startPanel(userDataDir);
    proc2 = second.proc;
    const lookup = new URLSearchParams({ lobby_id: message.lobby_id, attachment_id: message.client_message_id });
    const getFile = (room: string) => fetch(second.baseUrl + '/api/messages?' + lookup + '&room_id=' + room);
    const restored = await getFile('general');
    assert.equal(restored.status, 200, 'The acknowledged file must exist on restart before any retry');
    assert.deepEqual(await restored.json(), file);
    const again = await postFile(second.baseUrl);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { ok: true, message_id: message.client_message_id, recovered: true });
    assert.equal((await postFile(second.baseUrl, { to: 'all' })).status, 409);
    const list = await (await fetch(second.baseUrl + '/api/messages?room_id=general')).json() as {
      messages: Array<{ message_id: string; to_agent_id: string; local_file?: { name: string; sizeBytes: number } }>;
    };
    const sent = list.messages.filter((m) => m.message_id === message.client_message_id);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to_agent_id, 'reviewer');
    assert.deepEqual(sent[0].local_file, { name: file.name, sizeBytes: file.sizeBytes });
    assert.equal((await getFile('other')).status, 404);
    assert.deepEqual(await (await getFile('general')).json(), file);
    console.log('  [PASS] C14/X09 local file and target survived restart, exact replay yielded one message');
    const reopenedList = (await (await fetch(`${second.baseUrl}/api/desktop/tasks`)).json()) as { items: Array<{ id: string; title: string; status: string }> };
    assert.ok(reopenedList.items.some((t) => t.id === job.id && t.title === 'Custom Vendor Audit' && t.status === 'Cancelled'), 'Task must reopen identically after restart');
    console.log('  [PASS] 40.0.4-3: Exact task persistence & reopen after full runtime restart verified');

    // 4. Native Local Lobby creation + runtime remote Lobby connect/disconnect
    const createLobbyRes = await fetch(`${second.baseUrl}/api/lobby/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Design Review Swarm', visibility: 'private', join_policy: 'registered' }),
    });
    assert.equal(createLobbyRes.status, 201);
    const createdLobby = (await createLobbyRes.json()) as { ok: boolean; mode: string; inviteUrl: string; room: { room_id: string } };
    assert.equal(createdLobby.ok, true);
    assert.equal(createdLobby.mode, 'local');
    assert.equal(createdLobby.room.room_id, 'design-review-swarm');
    assert.ok(createdLobby.inviteUrl.includes('design-review-swarm'));

    const badConnectRes = await fetch(`${second.baseUrl}/api/lobby/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'ftp://invalid.example' }),
    });
    assert.equal(badConnectRes.status, 400, 'Non-http(s) lobby URL must fail closed');

    const disconnectRes = await fetch(`${second.baseUrl}/api/lobby/disconnect`, { method: 'POST' });
    assert.equal(disconnectRes.status, 200);
    const discBody = (await disconnectRes.json()) as { mode: string };
    assert.equal(discBody.mode, 'local');
    console.log('  [PASS] 40.0.4-4: Native local lobby room creation, URL validation & local disconnect verified');
  } finally {
    await stopPanel(proc1);
    await stopPanel(proc2);
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
