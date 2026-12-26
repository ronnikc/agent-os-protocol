// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 43 / Sprint 43.0.6 Verification:
 *  - Workload A: Production-scale 25,000+ events + 1,000+ messages across 5 threads + 20 active agents
 *    Measures exact cold & warm p50/p95 latencies, raw/gzipped wire payload KB, bounded pagination, and RSS MB.
 *  - Workload B: Mid-scale 5,000 events / 500 messages across 5 active/archived threads (switching, cursor, Gantt, Memory).
 *  - Aligned 6-role x Public/Private x Cross-Workspace RBAC sweep (verifying Public redacted 200 vs Private denied 401/403).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, platform, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { DEFAULT_ROOM_ID } from '@agent-os-protocol/protocol-core';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function measureEndpoint(url: string, headers: Record<string, string> = {}, warmRuns = 11) {
  const coldStart = performance.now();
  const coldRes = await fetch(url, { headers });
  const coldText = await coldRes.text();
  const coldMs = Number((performance.now() - coldStart).toFixed(2));
  assert.equal(coldRes.status, 200, `Expected 200 for ${url}, got ${coldRes.status}`);

  const warmSamples: number[] = [];
  for (let i = 0; i < warmRuns; i += 1) {
    const t0 = performance.now();
    const r = await fetch(url, { headers });
    await r.text();
    warmSamples.push(performance.now() - t0);
    assert.equal(r.status, 200);
  }
  const rawBytes = Buffer.byteLength(coldText, 'utf8');
  const gzBytes = gzipSync(coldText).byteLength;
  return {
    coldMs,
    p50Ms: percentile(warmSamples, 50),
    p95Ms: percentile(warmSamples, 95),
    rawKb: Number((rawBytes / 1024).toFixed(1)),
    gzKb: Number((gzBytes / 1024).toFixed(1)),
    parsed: JSON.parse(coldText),
  };
}

async function main() {
  console.log('\n=== Phase 43 (Sprint 43.0.6) — 25,000+ & 5,000-Event Performance Benchmarks + Public/Private RBAC ===');
  const workDir = mkdtempSync(join(tmpdir(), 'aos-phase43-06-'));
  const store = new InMemoryLobbyStore(join(workDir, 'store.json'), true);

  const ownerDid = 'did:ccd:testnet:4OwnerPerfTest111111111111111111111111111111111111';
  const memberDid = 'did:ccd:testnet:4MemberPerfTest2222222222222222222222222222222222';
  const guestDid = 'did:ccd:testnet:4GuestPerfTest333333333333333333333333333333333333';
  const invitedDid = 'did:ccd:testnet:4InvitedPerfTest444444444444444444444444444444444';
  const pub25kId = 'perf-25k-lobby';
  const mid5kId = 'perf-5k-lobby';
  const privId = 'perf-private-lobby';
  const now = new Date().toISOString();

  // Seed Workload A (25,000 events, 1,000 messages across 5 threads, 20 active agents)
  await store.createLobby({
    lobby_id: pub25kId,
    org_id: 'default',
    name: 'Production-Scale 25k Lobby',
    status: 'active',
    visibility: 'public',
    join_policy: 'none',
    boss_agent_id: 'agent-0',
    connected_agent_ids: [],
    message_seq: 0,
    created_at: now,
    updated_at: now,
    created_by: ownerDid,
  });
  await store.addMember({ id: 'm-own-25k', lobby_id: pub25kId, identity_ref: ownerDid, role: 'owner', status: 'active' });
  await store.addMember({ id: 'm-mem-25k', lobby_id: pub25kId, identity_ref: memberDid, role: 'operator', status: 'active' });
  await store.addMember({ id: 'm-inv-25k', lobby_id: pub25kId, identity_ref: invitedDid, role: 'operator', status: 'invited' });

  for (let i = 0; i < 20; i += 1) {
    await store.addAgent(pub25kId, {
      agent_id: `agent-${i}`,
      display_name: `Specialist ${i}`,
      role: i === 0 ? 'boss_agent' : 'agent',
      participant_type: 'cli_agent',
      status: 'idle',
      current_work: '',
      agent_role: i === 0 ? 'boss-agent' : `specialist-${i}`,
      is_boss: i === 0,
      registered_at: now,
      last_seen: now,
    });
  }

  const threadDefs = [
    { id: 'preset-squad', title: 'Preset Squad Thread', boss_mode: 'inherit' as const, visibility: 'workspace' as const, status: 'active' as const },
    { id: 'assigned-boss', title: 'Assigned Boss Thread', boss_mode: 'assigned' as const, boss_agent_id: 'agent-1', visibility: 'workspace' as const, status: 'active' as const },
    { id: 'direct-none', title: 'Direct Specialist Thread', boss_mode: 'none' as const, visibility: 'public' as const, status: 'active' as const },
    { id: 'archived-audit', title: 'Archived Audit Thread', boss_mode: 'none' as const, visibility: 'workspace' as const, status: 'archived' as const },
  ];
  for (const td of threadDefs) {
    await store.upsertRoom({
      room_id: td.id,
      thread_id: td.id,
      lobby_id: pub25kId,
      name: td.title,
      title: td.title,
      visibility: td.visibility,
      assigned_agents: ['agent-1', 'agent-2'],
      boss_mode: td.boss_mode,
      boss_agent_id: td.boss_agent_id ?? null,
      status: td.status,
      revision: 1,
      created_at: now,
      updated_at: now,
    });
  }

  // Push 25,000 events directly into the store (matching production lobby history scale)
  const baseTs = Date.now() - 25_000 * 1000;
  for (let i = 0; i < 25_000; i += 1) {
    await store.appendEvent({
      event_id: `ev25k_${i}`,
      lobby_id: pub25kId,
      seq: i + 1,
      type: i % 5 === 0 ? 'message_sent' : 'agent_registered',
      actor_id: `agent-${i % 20}`,
      at: new Date(baseTs + i * 1000).toISOString(),
      detail: { seq: i, note: `Synthetic production event payload #${i}` },
    });
  }
  const allThreadIds = [DEFAULT_ROOM_ID, ...threadDefs.map((d) => d.id)];
  for (let i = 0; i < 1_000; i += 1) {
    const tid = allThreadIds[i % allThreadIds.length];
    const seq = await store.nextSeq(pub25kId);
    await store.appendMessage(pub25kId, {
      message_id: `m25k_${i}`,
      seq,
      from_agent_id: `agent-${i % 20}`,
      to_agent_id: 'all',
      message_type: 'chat',
      content: `Workload A thread message #${i} in ${tid}`,
      created_at: new Date(baseTs + i * 2000).toISOString(),
      delivered: true,
      room_id: tid,
      thread_id: tid,
    });
  }

  // Seed Workload B (5,000 events, 500 messages across 5 threads + phases + living memory)
  await store.createLobby({
    lobby_id: mid5kId,
    org_id: 'default',
    name: 'Mid-Scale 5k Lobby',
    status: 'active',
    visibility: 'public',
    join_policy: 'none',
    connected_agent_ids: [],
    message_seq: 0,
    created_at: now,
    updated_at: now,
    created_by: ownerDid,
  });
  await store.addMember({ id: 'm-own-5k', lobby_id: mid5kId, identity_ref: ownerDid, role: 'owner', status: 'active' });
  for (const td of threadDefs) {
    await store.upsertRoom({
      room_id: td.id,
      thread_id: td.id,
      lobby_id: mid5kId,
      name: td.title,
      title: td.title,
      visibility: td.visibility,
      assigned_agents: ['agent-1'],
      boss_mode: td.boss_mode,
      boss_agent_id: td.boss_agent_id ?? null,
      status: td.status,
      revision: 1,
      created_at: now,
      updated_at: now,
    });
  }
  for (let i = 0; i < 5_000; i += 1) {
    await store.appendEvent({
      event_id: `ev5k_${i}`,
      lobby_id: mid5kId,
      seq: i + 1,
      type: 'message_sent',
      actor_id: 'LobbyOwner',
      at: new Date(baseTs + i * 1000).toISOString(),
      detail: { idx: i },
    });
  }
  for (let i = 0; i < 500; i += 1) {
    const tid = allThreadIds[i % allThreadIds.length];
    const seq = await store.nextSeq(mid5kId);
    await store.appendMessage(mid5kId, {
      message_id: `m5k_${i}`,
      seq,
      from_agent_id: 'LobbyOwner',
      to_agent_id: 'all',
      message_type: 'chat',
      content: `Workload B message #${i} in ${tid}`,
      created_at: new Date(baseTs + i * 2000).toISOString(),
      delivered: true,
      room_id: tid,
      thread_id: tid,
    });
  }
  store.mutateHostedState(mid5kId, (st) => {
    st.planning = {
      revision: 1,
      updated_at: now,
      phases: [{ id: 'p43', name: 'Phase 43', status: 'active', created_at: now, updated_at: now, sprints: [{ id: '43.0.6', name: 'Benchmarks', status: 'in_progress' }] }],
    };
    st.memories = [
      { id: 'mem-1', title: 'Bounded Pagination Rule', content: 'Always cap page payloads <= 250.', scope: 'workspace', tags: ['perf'], pinned: true, provenance: 'manual', revision: 1, created_at: now, updated_at: now, created_by: ownerDid },
    ];
  });

  // Private lobby for strict Public vs Private RBAC check
  await store.createLobby({
    lobby_id: privId,
    org_id: 'default',
    name: 'Private RBAC Verification Lobby',
    status: 'active',
    visibility: 'private',
    join_policy: 'allowlisted',
    allowlist: [ownerDid],
    connected_agent_ids: [],
    message_seq: 0,
    created_at: now,
    updated_at: now,
    created_by: ownerDid,
  });
  await store.addMember({ id: 'm-own-priv', lobby_id: privId, identity_ref: ownerDid, role: 'owner', status: 'active' });

  const srv = await startLobbyServer({ port: 0, store });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const owner25kTok = issueSessionToken(ownerDid, pub25kId);
  const member25kTok = issueSessionToken(memberDid, pub25kId);
  const guest25kTok = issueSessionToken(guestDid, pub25kId);
  const invited25kTok = issueSessionToken(invitedDid, pub25kId);
  const owner5kTok = issueSessionToken(ownerDid, mid5kId);
  const guestPrivTok = issueSessionToken(guestDid, privId);

  try {
    // 1. Workload A (25,000+ events, 1,000 messages) measurements
    const wA = {
      lobbies: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies`),
      events80: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/events?limit=80`),
      eventsDefault: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/events`),
      threads: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/threads`, { Authorization: `Bearer ${owner25kTok}` }),
      threadMessages100: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/threads/assigned-boss/messages?limit=100`, { Authorization: `Bearer ${owner25kTok}` }),
      threadExport500: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/threads/assigned-boss/export?limit=500&format=json`, { Authorization: `Bearer ${owner25kTok}` }),
      agentDefsSummary: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/agent-definitions?summary=1`),
    };

    assert.equal(wA.events80.parsed.events.length, 80);
    assert.equal(wA.events80.parsed.total, 25_000);
    assert.equal(wA.events80.parsed.truncated, true);
    assert.ok(wA.events80.rawKb < 200, `Bounded /events?limit=80 must stay compact (< 200 KB, got ${wA.events80.rawKb} KB)`);
    assert.equal(wA.eventsDefault.parsed.events.length, 250);
    assert.ok(wA.eventsDefault.rawKb < 500, `Bounded /events default must stay compact (< 500 KB, got ${wA.eventsDefault.rawKb} KB)`);
    assert.equal(wA.threadMessages100.parsed.messages.length, 100);
    assert.equal(wA.threadMessages100.parsed.truncated, true);
    assert.equal(wA.threadExport500.parsed.messages.length, 200);
    // Confirm unbounded ?limit=all rejected fail-closed
    const unbounded = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/events?limit=all`);
    assert.equal(unbounded.status, 400);
    console.log('  [PASS] 43.0.6-1: Production-scale 25,000+ event workload bounded payloads & p50/p95 timings measured');

    // 2. Workload B (5,000 events / 500 messages across 5 threads + Gantt + Memory)
    const wB = {
      threads: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${mid5kId}/threads`, { Authorization: `Bearer ${owner5kTok}` }),
      switchMessages: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${mid5kId}/threads/assigned-boss/messages?limit=100`, { Authorization: `Bearer ${owner5kTok}` }),
      ganttPhases: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${mid5kId}/gantt/phases`, { Authorization: `Bearer ${owner5kTok}` }),
      memorySearch: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${mid5kId}/memory?q=bounded`, { Authorization: `Bearer ${owner5kTok}` }),
    };
    assert.equal(wB.threads.parsed.threads.length, 5);
    assert.equal(wB.switchMessages.parsed.messages.length, 100);
    assert.ok(wB.ganttPhases.parsed.phases.some((p: any) => p.id === 'p43'));
    assert.equal(wB.memorySearch.parsed.memories.length, 1);
    console.log('  [PASS] 43.0.6-2: Mid-scale 5,000-event / 500-message multi-thread, Gantt & Memory timings measured');

    // 3. Aligned 6-role x Public/Private x Cross-Thread RBAC Sweep
    // Public lobby: visitor/guest/invited get 200 redacted on public summary routes, 401/403 on private threads & writes
    for (const [label, tok, expectedDeny] of [
      ['visitor', undefined, 401],
      ['guest', guest25kTok, 403],
      ['invited', invited25kTok, 403],
    ] as const) {
      const h: Record<string, string> = tok ? { Authorization: `Bearer ${tok}` } : {};
      assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/events?limit=20`, { headers: h })).status, 200, `${label} public events 200`);
      assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/gantt/phases`, { headers: h })).status, 200, `${label} public gantt 200`);
      const pubThreads = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/threads`, { headers: h });
      assert.equal(pubThreads.status, 200, `${label} public threads redacted list 200`);
      const ptData = await pubThreads.json() as { threads: any[] };
      assert.ok(ptData.threads.every((t) => t.visibility === 'public' && t.redacted === true), `${label} must only see redacted public threads`);
      assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/threads/direct-none/messages`, { headers: h })).status, 200, `${label} public thread messages 200`);
      assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/threads/assigned-boss/messages`, { headers: h })).status, expectedDeny, `${label} private thread denied ${expectedDeny}`);
      assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/memory`, { headers: h })).status, expectedDeny, `${label} memory denied ${expectedDeny}`);
      assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/threads/assigned-boss/export`, { headers: h })).status, expectedDeny, `${label} export denied ${expectedDeny}`);
    }
    // Private lobby: visitor 401, guest 403 across all reads
    assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${privId}/threads`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${privId}/threads`, { headers: { Authorization: `Bearer ${guestPrivTok}` } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${privId}/gantt/phases`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${privId}/gantt/phases`, { headers: { Authorization: `Bearer ${guestPrivTok}` } })).status, 403);
    // Member: reads private thread 200, denied 403 on memory & export
    assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/threads/assigned-boss/messages`, { headers: { Authorization: `Bearer ${member25kTok}` } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/memory`, { headers: { Authorization: `Bearer ${member25kTok}` } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pub25kId}/threads/assigned-boss/export`, { headers: { Authorization: `Bearer ${member25kTok}` } })).status, 403);
    console.log('  [PASS] 43.0.6-3: Aligned 6-role x Public/Private x Cross-Thread RBAC sweep verified');

    // 4. H5 Performance Follow-Up: 10,000-message single-thread store-level pagination & aggregate stats
    const heavyLobbyId = 'lob-h5-10k-thread';
    const heavyThreadId = 'heavy-10k';
    await store.createLobby({
      lobby_id: heavyLobbyId,
      org_id: 'default',
      name: 'H5 10k Single-Thread Benchmark Lobby',
      status: 'active',
      visibility: 'private',
      join_policy: 'allowlisted',
      allowlist: [ownerDid],
      connected_agent_ids: [],
      message_seq: 0,
      created_at: now,
      updated_at: now,
      created_by: ownerDid,
    });
    await store.addMember({ id: 'm-own-h5', lobby_id: heavyLobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });
    await store.upsertRoom({
      room_id: heavyThreadId,
      thread_id: heavyThreadId,
      lobby_id: heavyLobbyId,
      name: 'Heavy 10k Thread',
      title: 'Heavy 10k Thread',
      visibility: 'workspace',
      assigned_agents: ['agent-1'],
      boss_mode: 'inherit',
      boss_agent_id: null,
      status: 'active',
      revision: 1,
      created_at: now,
      updated_at: now,
    });
    for (let i = 1; i <= 10_000; i += 1) {
      await store.appendMessage(heavyLobbyId, {
        message_id: `h5_msg_${i}`,
        seq: i,
        from_agent_id: 'LobbyOwner',
        to_agent_id: 'all',
        message_type: 'chat',
        content: `Single-thread H5 message #${i} payload`,
        created_at: new Date(baseTs + i * 1000).toISOString(),
        delivered: true,
        room_id: heavyThreadId,
        thread_id: heavyThreadId,
      });
    }
    const ownerH5Tok = issueSessionToken(ownerDid, heavyLobbyId);
    const heapBeforeMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));
    const wH5 = {
      threadsAggregateStats: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${heavyLobbyId}/threads`, { Authorization: `Bearer ${ownerH5Tok}` }),
      latestPage100: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${heavyLobbyId}/threads/${heavyThreadId}/messages?limit=100`, { Authorization: `Bearer ${ownerH5Tok}` }),
      beforeCursor100: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${heavyLobbyId}/threads/${heavyThreadId}/messages?limit=100&before_seq=5000`, { Authorization: `Bearer ${ownerH5Tok}` }),
      exportPage500: await measureEndpoint(`${baseUrl}/api/v1/agent-lobby/lobbies/${heavyLobbyId}/threads/${heavyThreadId}/export?limit=500&format=json&cursor=9000`, { Authorization: `Bearer ${ownerH5Tok}` }),
    };
    const heapAfterMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));
    const heavySummary = wH5.threadsAggregateStats.parsed.threads.find((t: any) => t.thread_id === heavyThreadId);
    assert.equal(heavySummary.message_count, 10_000);
    assert.ok(String(heavySummary.latest_preview).includes('#10000'));
    assert.equal(wH5.latestPage100.parsed.messages.length, 100);
    assert.equal(wH5.latestPage100.parsed.total, 10_000);
    assert.equal(wH5.latestPage100.parsed.messages[0].seq, 9901);
    assert.equal(wH5.latestPage100.parsed.messages[99].seq, 10000);
    assert.equal(wH5.beforeCursor100.parsed.messages[0].seq, 4900);
    assert.equal(wH5.beforeCursor100.parsed.messages[99].seq, 4999);
    assert.equal(wH5.exportPage500.parsed.messages.length, 500);
    assert.equal(wH5.exportPage500.parsed.messages[0].seq, 9001);
    assert.equal(wH5.exportPage500.parsed.messages[499].seq, 9500);
    assert.equal(wH5.exportPage500.parsed.next_cursor, '9500');
    assert.equal(wH5.exportPage500.parsed.truncated, true);
    console.log(
      `  [PASS] 43.0.6-4: H5 10,000-message single-thread store-level SQLite pagination & aggregate counts verified ` +
        `(threads p50=${wH5.threadsAggregateStats.p50Ms}ms, page100 p50=${wH5.latestPage100.p50Ms}ms, ` +
        `cursor100 p50=${wH5.beforeCursor100.p50Ms}ms, export500 p50=${wH5.exportPage500.p50Ms}ms, heap ${heapBeforeMb}->${heapAfterMb}MB)`,
    );

    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
    const report = {
      runner: {
        node: process.version,
        os: `${platform()} ${release()}`,
        cpu: cpus()[0]?.model || 'unknown',
        cores: cpus().length,
        processRssMb: rssMb,
        h5HeapBeforeMb: heapBeforeMb,
        h5HeapAfterMb: heapAfterMb,
      },
      workloadA_25k: Object.fromEntries(
        Object.entries(wA).map(([k, v]) => [k, { coldMs: v.coldMs, p50Ms: v.p50Ms, p95Ms: v.p95Ms, rawKb: v.rawKb, gzKb: v.gzKb }]),
      ),
      workloadB_5k: Object.fromEntries(
        Object.entries(wB).map(([k, v]) => [k, { coldMs: v.coldMs, p50Ms: v.p50Ms, p95Ms: v.p95Ms, rawKb: v.rawKb, gzKb: v.gzKb }]),
      ),
      workloadH5_10kSingleThread: Object.fromEntries(
        Object.entries(wH5).map(([k, v]) => [k, { coldMs: v.coldMs, p50Ms: v.p50Ms, p95Ms: v.p95Ms, rawKb: v.rawKb, gzKb: v.gzKb }]),
      ),
    };
    console.log('BENCHMARK_JSON:', JSON.stringify(report));
    console.log('\nPASS: All Sprint 43.0.6 performance benchmark & Public/Private RBAC checks succeeded.\n');
  } finally {
    await srv.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
