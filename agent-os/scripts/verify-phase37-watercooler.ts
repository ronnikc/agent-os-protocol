// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 (AO-37D) Agentic Watercooler verification (`verify-phase37-watercooler`).
 *
 *   A. WatercoolerBus units: (lobby, room) tuple isolation & cache-key collisions, NaN / Infinity
 *      budget inputs, throwing + hanging subscribers, re-grant epochs vs. in-flight delivery,
 *      Ed25519 tamper detection & cross-machine ingest, LRU/TTL cache, HybridRecall ranking and
 *      persistence with on-disk tamper rejection.
 *   B. REAL lobby server (`startLobbyServer` + `InMemoryLobbyStore`) over HTTP/SSE: cross-lobby
 *      leak repro, member-table semantics (active / invited / expired / viewer), room ACLs, strict
 *      validation, R-23 pagination, and removing a reviewer mid-session (live delivery, in-flight
 *      message, search, cached recall, reconnect, re-grant).
 *   C. REAL Local Panel (`agent-os-panel-server.ts`): loopback guard, strict bodies & queries,
 *      server-side identity, no phantom rooms, persistence across restart, hosted refusal, and
 *      Swarm Mode proxying to a remote lobby.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { LobbyMember, LobbySession } from '@agent-os-protocol/protocol-core';
import {
  InMemoryLobbyStore,
  WATERCOOLER_ACL_ISOLATED_CODE,
  WATERCOOLER_INVALID_REQUEST_CODE,
  WATERCOOLER_MAX_TOKENS_PER_TURN,
  WATERCOOLER_MAX_TOP_K,
  WatercoolerBus,
  WatercoolerError,
  WatercoolerFileStore,
  WatercoolerSigner,
  cloneBeacon,
  startLobbyServer,
  verifyInsightBeacon,
  type InsightBeacon,
} from '@agent-os/lobby-server';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { WATERCOOLER_HOSTED_DENIED_CODE, createLocalWatercoolerRuntime, handleWatercoolerRoutes } from './panel-routes/watercooler-routes.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

const isAcl = (e: unknown): boolean => e instanceof WatercoolerError && e.code === WATERCOOLER_ACL_ISOLATED_CODE;
const isInvalid = (e: unknown): boolean => e instanceof WatercoolerError && e.code === WATERCOOLER_INVALID_REQUEST_CODE && e.statusCode === 400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => rej(new Error('no port')));
        return;
      }
      srv.close(() => res(addr.port));
    });
  });
}

interface ApiResponse {
  status: number;
  text: string;
  json: Record<string, any>;
}

function api(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiResponse> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, any> = {};
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON
          }
          resolveReq({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on('error', rejectReq);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

interface SseClient {
  status: number;
  events: Array<{ event: string; data: any }>;
  ended: Promise<void>;
  isEnded: () => boolean;
  close: () => void;
  body: string;
}

function openSse(port: number, path: string, token: string): Promise<SseClient> {
  return new Promise((resolveSse, rejectSse) => {
    const events: SseClient['events'] = [];
    let ended = false;
    let endResolve: () => void = () => {};
    const endedP = new Promise<void>((r) => (endResolve = r));
    const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path, headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' } }, (res) => {
      let buf = '';
      const client: SseClient = {
        status: res.statusCode ?? 0,
        events,
        ended: endedP,
        isEnded: () => ended,
        close: () => req.destroy(),
        body: '',
      };
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        client.body += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (ev) events.push({ event: ev, data: data ? JSON.parse(data) : null });
        }
      });
      const finish = () => {
        if (!ended) {
          ended = true;
          endResolve();
        }
      };
      res.on('end', finish);
      res.on('close', finish);
      resolveSse(client);
    });
    req.on('error', (e) => {
      if (!ended) rejectSse(e);
    });
    req.end();
  });
}

async function waitFor(cond: () => boolean, ms = 5_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

// ── A. bus units ─────────────────────────────────────────────────────────────

async function unitSuite(tmp: string): Promise<void> {
  console.log('\n  A. WatercoolerBus units');

  await check('tuple keys: member "b:c" of room "a" never reads room "a:b"; lobby/room concatenations never collide', async () => {
    const bus = new WatercoolerBus();
    bus.grantMembership('L', 'a', 'b:c');
    bus.grantMembership('L', 'a:b', 'c');
    await bus.publishBeacon({ lobbyId: 'L', roomId: 'a:b', authorId: 'c', summary: 'secret rotation plan for payments', tags: ['secret'] });
    await bus.publishBeacon({ lobbyId: 'L', roomId: 'a', authorId: 'b:c', summary: 'public lint note', tags: ['lint'] });
    // Prime and re-read the cache for both identities.
    for (let i = 0; i < 2; i += 1) {
      const r = await bus.recallBeacons({ lobbyId: 'L', roomId: 'a', memberId: 'b:c', query: 'secret payments' });
      assert.equal(r.data.some((b) => b.summary.includes('secret')), false, 'cache collision leaked a:b');
      const l = await bus.listBeacons({ lobbyId: 'L', roomId: 'a', memberId: 'b:c' });
      assert.deepEqual(l.data.map((b) => b.roomId), ['a']);
    }
    await assert.rejects(bus.recallBeacons({ lobbyId: 'L', roomId: 'a:b', memberId: 'b:c', query: 'secret' }), isAcl);
    // Lobby/room tuple: ("x", "y:z") vs ("x:y", "z")
    bus.grantMembership('x', 'y:z', 'm');
    bus.grantMembership('x:y', 'z', 'n');
    await bus.publishBeacon({ lobbyId: 'x:y', roomId: 'z', authorId: 'n', summary: 'only for x:y/z', tags: [] });
    assert.equal((await bus.listBeacons({ lobbyId: 'x', roomId: 'y:z', memberId: 'm' })).total, 0);
    await assert.rejects(bus.listBeacons({ lobbyId: 'x:y', roomId: 'z', memberId: 'm' }), isAcl);
  });

  await check('cross-lobby: same roomId in two lobbies is two rooms; a grant in one lobby never reads the other', async () => {
    const bus = new WatercoolerBus();
    bus.grantMembership('lobbyA', 'security', 'alice');
    bus.grantMembership('lobbyB', 'security', 'mallory');
    await bus.publishBeacon({ lobbyId: 'lobbyA', roomId: 'security', authorId: 'alice', summary: 'CVE in payments secret', tags: ['cve'] });
    const r = await bus.recallBeacons({ lobbyId: 'lobbyB', roomId: 'security', memberId: 'mallory', query: 'secret' });
    assert.equal(r.data.length, 0);
    await assert.rejects(bus.recallBeacons({ lobbyId: 'lobbyA', roomId: 'security', memberId: 'mallory', query: 'secret' }), isAcl);
    await assert.rejects(
      bus.publishBeacon({ lobbyId: 'lobbyA', roomId: 'security', authorId: 'mallory', summary: 'x', tags: [] }),
      isAcl,
    );
  });

  await check('NaN / Infinity / fractional maxTokens & limit are rejected; oversize is clamped to <= 400 tokens and top-K <= 10', async () => {
    const bus = new WatercoolerBus();
    bus.grantMembership('L', 'r', 'm');
    for (let i = 0; i < 40; i += 1) {
      await bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'm', summary: `scheduler policy retry note ${i} ${'x'.repeat(200)}`, tags: ['policy'] });
    }
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, 'abc', '1e3', -1, 0]) {
      await assert.rejects(bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: 'policy', maxTokens: bad }), isInvalid, `maxTokens ${String(bad)}`);
      await assert.rejects(bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: 'policy', limit: bad }), isInvalid, `limit ${String(bad)}`);
    }
    const big = await bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: 'policy', maxTokens: 1_000_000, limit: 500 });
    assert.equal(big.maxTokens, WATERCOOLER_MAX_TOKENS_PER_TURN);
    assert.equal(big.limit, WATERCOOLER_MAX_TOP_K);
    assert.ok(big.usedTokens <= 400, `used ${big.usedTokens}`);
    assert.ok(big.data.length >= 1 && big.data.length <= 10);
    const sum = big.data.reduce((n, b) => n + Math.ceil(`${b.summary} ${b.tags.join(' ')}`.length / 4), 0);
    assert.ok(sum <= 400);
    await assert.rejects(bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'm', summary: 'y'.repeat(281), tags: [] }), (e: unknown) => e instanceof WatercoolerError && e.statusCode === 400);
    await assert.rejects(bus.listBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', pageSize: Number.NaN }), isInvalid);
  });

  await check('a throwing subscriber and a hanging subscriber never block other subscribers (allSettled + per-subscriber timeout)', async () => {
    const bus = new WatercoolerBus({ deliveryTimeoutMs: 150 });
    for (const m of ['thrower', 'hanger', 'ok1', 'ok2']) bus.grantMembership('L', 'r', m);
    const got: string[] = [];
    await bus.subscribe({ lobbyId: 'L', roomId: 'r', memberId: 'thrower', onBeacon: () => { throw new Error('boom'); } });
    await bus.subscribe({ lobbyId: 'L', roomId: 'r', memberId: 'hanger', onBeacon: () => new Promise<void>(() => {}) });
    await bus.subscribe({ lobbyId: 'L', roomId: 'r', memberId: 'ok1', onBeacon: () => { got.push('ok1'); } });
    await bus.subscribe({ lobbyId: 'L', roomId: 'r', memberId: 'ok2', onBeacon: async () => { await sleep(10); got.push('ok2'); } });
    const t0 = Date.now();
    const res = await bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'ok1', summary: 'fan-out isolation', tags: [] });
    assert.ok(Date.now() - t0 < 2_000);
    assert.deepEqual(got.sort(), ['ok1', 'ok2']);
    assert.deepEqual(res.deliveredTo.sort(), ['ok1', 'ok2']);
    assert.deepEqual(res.failed.map((f) => f.memberId).sort(), ['hanger', 'thrower']);
  });

  await check('in-flight revoke + immediate re-grant never revives the old subscription (epochs); reconnect re-authorizes', async () => {
    let flip = true;
    const bus: WatercoolerBus = new WatercoolerBus({
      beforeDeliverHook: (_b, memberId) => {
        if (memberId === 'rev' && flip) {
          flip = false;
          bus.revokeMembership('L', 'r', 'rev');
          bus.grantMembership('L', 'r', 'rev'); // re-granted before the final check
        }
      },
    });
    bus.grantMembership('L', 'r', 'lead');
    bus.grantMembership('L', 'r', 'rev');
    const oldGot: string[] = [];
    let revokedInfo = '';
    await bus.subscribe({ lobbyId: 'L', roomId: 'r', memberId: 'rev', onBeacon: (b) => { oldGot.push(b.beaconId); }, onRevoked: (i) => { revokedInfo = i.reason; } });
    const first = await bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'lead', summary: 'in flight', tags: [] });
    assert.deepEqual(first.droppedRevoked, ['rev']);
    assert.equal(oldGot.length, 0, 'old subscription received an in-flight message after revoke');
    assert.ok(revokedInfo);
    await bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'lead', summary: 'after regrant', tags: [] });
    assert.equal(oldGot.length, 0, 'old subscription revived after re-grant');
    const newGot: string[] = [];
    await bus.reconnect({ lobbyId: 'L', roomId: 'r', memberId: 'rev', onBeacon: (b) => { newGot.push(b.summary); } });
    await bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'lead', summary: 'fresh', tags: [] });
    assert.deepEqual(newGot, ['fresh']);
  });

  await check('Ed25519: every field is signed, delivered beacons are frozen clones, tampering and untrusted signers are rejected; trusted cross-machine ingest works', async () => {
    const nodeA = new WatercoolerBus();
    nodeA.grantMembership('L', 'r', 'alice');
    let delivered: Readonly<InsightBeacon> | undefined;
    await nodeA.subscribe({ lobbyId: 'L', roomId: 'r', memberId: 'alice', onBeacon: (b) => { delivered = b; } });
    const { beacon } = await nodeA.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'alice', summary: 'signed insight', tags: ['sig'] });
    assert.equal(verifyInsightBeacon(beacon).valid, true);
    assert.ok(delivered && Object.isFrozen(delivered) && Object.isFrozen(delivered.tags));
    assert.throws(() => { (delivered as any).summary = 'mutated'; }, TypeError);
    for (const [field, value] of [
      ['summary', 'tampered'], ['lobbyId', 'other'], ['roomId', 'other'], ['authorId', 'mallory'],
      ['createdAt', new Date(0).toISOString()], ['informationalOnly', false], ['tags', ['other']],
    ] as const) {
      const forged = { ...JSON.parse(JSON.stringify(beacon)), [field]: value };
      assert.equal(verifyInsightBeacon(forged).valid, false, `tampered ${field} must fail`);
    }
    const otherKey = WatercoolerSigner.generate();
    const swapped = { ...JSON.parse(JSON.stringify(beacon)), signer: otherKey.descriptor };
    assert.equal(verifyInsightBeacon(swapped).valid, false);
    // Node B trusts A's key id → ingest; Node C does not → untrusted.
    const nodeB = new WatercoolerBus({ trustedKeyIds: [nodeA.signer.keyId] });
    nodeB.grantMembership('L', 'r', 'alice');
    nodeB.grantMembership('L', 'r', 'bob');
    const ing = await nodeB.ingestBeacon(JSON.parse(JSON.stringify(beacon)));
    assert.equal(ing.duplicate, false);
    assert.equal((await nodeB.listBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'bob' })).total, 1);
    assert.equal((await nodeB.ingestBeacon(JSON.parse(JSON.stringify(beacon)))).duplicate, true);
    await assert.rejects(nodeB.ingestBeacon({ ...JSON.parse(JSON.stringify(beacon)), summary: 'forged' }), (e: unknown) => e instanceof WatercoolerError && e.statusCode === 400);
    const nodeC = new WatercoolerBus();
    nodeC.grantMembership('L', 'r', 'alice');
    await assert.rejects(nodeC.ingestBeacon(JSON.parse(JSON.stringify(beacon))), (e: unknown) => e instanceof WatercoolerError && e.code === 'WATERCOOLER_UNTRUSTED_SIGNER');
    // Author must still be a member on the receiving node.
    const nodeD = new WatercoolerBus({ trustedKeyIds: [nodeA.signer.keyId] });
    await assert.rejects(nodeD.ingestBeacon(JSON.parse(JSON.stringify(beacon))), isAcl);
    assert.equal(cloneBeacon(beacon) !== beacon, true);
  });

  await check('recall cache: bounded LRU with TTL, cached rows re-filtered, invalidated on revoke & publish', async () => {
    let now = Date.parse('2026-12-01T00:00:00Z');
    const bus = new WatercoolerBus({ cacheMaxEntries: 3, cacheTtlMs: 1_000, now: () => now });
    bus.grantMembership('L', 'r', 'm');
    await bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'm', summary: 'cache policy alpha', tags: ['cache'] });
    for (const q of ['a1', 'a2', 'a3', 'a4', 'a5']) await bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: `cache ${q}` });
    assert.ok(bus.recallCacheSize <= 3, `cache size ${bus.recallCacheSize}`);
    const a = await bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: 'cache policy' });
    const b = await bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: 'cache policy' });
    assert.equal(a.cached, false);
    assert.equal(b.cached, true);
    now += 2_000;
    assert.equal((await bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: 'cache policy' })).cached, false, 'TTL expiry');
    await bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'm', summary: 'cache policy beta', tags: ['cache'] });
    const afterPub = await bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: 'cache policy' });
    assert.equal(afterPub.cached, false);
    assert.equal(afterPub.data.length, 2);
    bus.revokeMembership('L', 'r', 'm');
    await assert.rejects(bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: 'cache policy' }), isAcl);
    bus.grantMembership('L', 'r', 'm');
    assert.equal((await bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: 'cache policy' })).cached, false, 'revoke must drop cached access');
  });

  await check('recall reuses HybridRecall scoring: relevant beacons outrank unrelated ones; unrelated ones are not returned', async () => {
    const bus = new WatercoolerBus();
    bus.grantMembership('L', 'r', 'm');
    await bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'm', summary: 'frontend css tweak for buttons', tags: ['ui'] });
    await bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'm', summary: 'scheduler retry loop exceeded budget cap', tags: ['scheduler', 'budget'] });
    await bus.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'm', summary: 'budget note', tags: [] });
    const r = await bus.recallBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm', query: 'scheduler retry budget' });
    assert.ok(r.data.length >= 1);
    assert.ok(r.data[0].summary.startsWith('scheduler retry'));
    assert.equal(r.data.some((b) => b.summary.includes('css')), false);
  });

  await check('persistence: beacons + grants survive a restart; an on-disk tampered row is rejected', async () => {
    const file = join(tmp, 'wc-unit.json');
    const keyFile = join(tmp, 'wc-unit-key.pem');
    const bus1 = new WatercoolerBus({ signer: WatercoolerSigner.loadOrCreate(keyFile), persistence: new WatercoolerFileStore(file) });
    bus1.grantMembership('L', 'r', 'm');
    await bus1.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'm', summary: 'persist me', tags: [] });
    await bus1.publishBeacon({ lobbyId: 'L', roomId: 'r', authorId: 'm', summary: 'tamper me', tags: [] });
    const bus2 = new WatercoolerBus({ signer: WatercoolerSigner.loadOrCreate(keyFile), persistence: new WatercoolerFileStore(file) });
    assert.equal(bus2.signer.keyId, bus1.signer.keyId);
    assert.equal((await bus2.listBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm' })).total, 2);
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    raw.beacons = raw.beacons.map((b: InsightBeacon) => (b.summary === 'tamper me' ? { ...b, summary: 'tampered on disk' } : b));
    writeFileSync(file, JSON.stringify(raw));
    const bus3 = new WatercoolerBus({ signer: WatercoolerSigner.loadOrCreate(keyFile), persistence: new WatercoolerFileStore(file) });
    assert.deepEqual(bus3.loadReport, { loaded: 1, rejected: 1 });
    const list = await bus3.listBeacons({ lobbyId: 'L', roomId: 'r', memberId: 'm' });
    assert.deepEqual(list.data.map((b) => b.summary), ['persist me']);
  });
}

// ── B. lobby server ─────────────────────────────────────────────────────────

function lobby(id: string, owner: string): LobbySession {
  const now = new Date().toISOString();
  return { lobby_id: id, org_id: 'default', name: id, status: 'active', visibility: 'public', connected_agent_ids: [], message_seq: 0, created_at: now, updated_at: now, created_by: owner, allowlist: [] };
}

function member(lobbyId: string, identity: string, role: LobbyMember['role'], status: LobbyMember['status'], extra: Partial<LobbyMember> = {}): LobbyMember {
  return { id: `mem_${lobbyId}_${identity}`, lobby_id: lobbyId, identity_ref: identity, role, status, ...extra };
}

async function lobbySuite(): Promise<void> {
  console.log('\n  B. Lobby server routes (real HTTP / SSE)');
  const store = new InMemoryLobbyStore();
  const A = 'lobby-a';
  const B = 'lobby-b';
  await store.createLobby(lobby(A, 'did:alice'));
  await store.createLobby(lobby(B, 'did:mallory'));
  // Membership rows. carol is invited but allowlisted; dave expired; eve viewer.
  await store.addMember(member(A, 'did:alice', 'owner', 'active'));
  await store.addMember(member(B, 'did:mallory', 'owner', 'active'));
  await store.addMember(member(A, 'did:bob', 'contributor', 'active'));
  await store.addMember(member(A, 'did:rita', 'contributor', 'active'));
  await store.addMember(member(A, 'did:rhea', 'contributor', 'active'));
  await store.addMember(member(A, 'did:carol', 'contributor', 'invited'));
  await store.addMember(member(A, 'did:dave', 'contributor', 'active', { expires_at: new Date(Date.now() - 60_000).toISOString() }));
  await store.addMember(member(A, 'did:eve', 'viewer', 'active'));
  await store.updateLobby(A, { allowlist: ['did:carol', 'did:dave'] });
  const now = new Date().toISOString();
  await store.upsertRoom({ room_id: 'security', lobby_id: A, name: 'Security', created_at: now });
  await store.upsertRoom({ room_id: 'restricted', lobby_id: A, name: 'Restricted', allowed_roles: ['boss'], created_at: now });

  let inflightKick: (() => Promise<void>) | null = null;
  const bus = new WatercoolerBus({
    beforeDeliverHook: async (_b, memberId) => {
      if (memberId === 'did:rhea' && inflightKick) {
        const k = inflightKick;
        inflightKick = null;
        await k();
      }
    },
  });
  const port = await getFreePort();
  const server = await startLobbyServer({ port, store, autoDefaultLobby: false, watercoolerBus: bus });
  const tok = (id: string, l = A) => issueSessionToken(id, l);
  const auth = (id: string, l = A) => ({ Authorization: `Bearer ${tok(id, l)}` });
  const wc = (l: string, qs = '') => `/api/v1/agent-lobby/lobbies/${l}/watercooler${qs}`;
  const kick = async (identity: string, status: 'revoked' | 'active' = 'revoked') => {
    const r = await api(port, 'POST', `/api/v1/agent-lobby/lobbies/${A}/members/mem_${A}_${identity}/status`, { status }, auth('did:alice'));
    assert.equal(r.status, 200, r.text);
  };

  try {
    await check('B9 repro: owner of lobby B cannot read lobby A beacons via roomId/query; tokens are lobby-bound', async () => {
      const post = await api(port, 'POST', wc(A), { roomId: 'security', summary: 'CVE in payments secret key handling', tags: ['cve', 'payments'] }, auth('did:alice'));
      assert.equal(post.status, 201, post.text);
      assert.equal(post.json.beacon.authorId, 'did:alice');
      assert.equal(post.json.beacon.lobbyId, A);
      assert.equal(verifyInsightBeacon(post.json.beacon).valid, true);
      const leak = await api(port, 'GET', wc(B, '?roomId=security&query=secret'), undefined, auth('did:mallory', B));
      assert.equal(leak.status, 403, leak.text);
      assert.equal(leak.json.code, WATERCOOLER_ACL_ISOLATED_CODE);
      const general = await api(port, 'GET', wc(B, '?roomId=general&query=secret'), undefined, auth('did:mallory', B));
      assert.equal(general.status, 200);
      assert.equal(general.json.data.length, 0);
      const crossToken = await api(port, 'GET', wc(A, '?roomId=security'), undefined, auth('did:mallory', B));
      assert.equal(crossToken.status, 401);
      const nonMember = await api(port, 'GET', wc(A, '?roomId=security'), undefined, auth('did:mallory', A));
      assert.equal(nonMember.status, 403);
      // Reads never grant membership: still 403 after the attempts above.
      assert.equal((await api(port, 'GET', wc(A, '?roomId=general'), undefined, auth('did:mallory', A))).status, 403);
    });

    await check('M9: member table decides — active member 200; invited / expired (even if allowlisted) 403; viewer reads but cannot publish', async () => {
      assert.equal((await api(port, 'GET', wc(A, '?roomId=security'), undefined, auth('did:bob'))).status, 200);
      for (const who of ['did:carol', 'did:dave']) {
        const r = await api(port, 'GET', wc(A, '?roomId=general'), undefined, auth(who));
        assert.equal(r.status, 403, `${who}: ${r.text}`);
        assert.equal(r.json.code, WATERCOOLER_ACL_ISOLATED_CODE);
      }
      assert.equal((await api(port, 'GET', wc(A), undefined, auth('did:eve'))).status, 200);
      const evePost = await api(port, 'POST', wc(A), { roomId: 'general', summary: 'viewer write', tags: [] }, auth('did:eve'));
      assert.equal(evePost.status, 403);
      assert.equal((await api(port, 'GET', wc(A, '?roomId=general'))).status, 401);
    });

    await check('room ACL + rooms endpoint: restricted room refused for contributors, readable rooms listed with canPublish', async () => {
      assert.equal((await api(port, 'GET', wc(A, '?roomId=restricted'), undefined, auth('did:bob'))).status, 403);
      assert.equal((await api(port, 'GET', wc(A, '?roomId=restricted'), undefined, auth('did:alice'))).status, 200);
      assert.equal((await api(port, 'GET', wc(A, '?roomId=nope'), undefined, auth('did:alice'))).status, 403);
      const rooms = await api(port, 'GET', wc(A, '/rooms'), undefined, auth('did:eve'));
      assert.equal(rooms.status, 200);
      assert.deepEqual(rooms.json.data.map((r: { roomId: string }) => r.roomId), ['general', 'security']);
      assert.equal(rooms.json.data[0].canPublish, false);
      assert.equal(typeof rooms.json.total, 'number');
      assert.equal((await api(port, 'GET', wc(A, '/rooms'), undefined, auth('did:carol'))).status, 403);
    });

    await check('strict validation: bad JSON, unknown fields (authorId), NaN budget, unknown query params, R-23 pagination', async () => {
      const badJson = await api(port, 'POST', wc(A), '{not json', auth('did:bob'));
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json.code, 'WATERCOOLER_INVALID_JSON');
      const spoof = await api(port, 'POST', wc(A), { roomId: 'general', summary: 'spoof', tags: [], authorId: 'did:alice' }, auth('did:bob'));
      assert.equal(spoof.status, 400);
      assert.equal(spoof.json.code, WATERCOOLER_INVALID_REQUEST_CODE);
      const big = await api(port, 'POST', wc(A), { roomId: 'general', summary: 'x'.repeat(20_000), tags: [] }, auth('did:bob'));
      assert.equal(big.status, 413);
      const nan = await api(port, 'GET', wc(A, '?roomId=general&query=cve&maxTokens=NaN'), undefined, auth('did:bob'));
      assert.equal(nan.status, 400);
      assert.equal(nan.json.code, WATERCOOLER_INVALID_REQUEST_CODE);
      const memberIdParam = await api(port, 'GET', wc(A, '?roomId=general&memberId=did:alice'), undefined, auth('did:bob'));
      assert.equal(memberIdParam.status, 400);
      for (let i = 0; i < 3; i += 1) {
        assert.equal((await api(port, 'POST', wc(A), { roomId: 'general', summary: `page item ${i}`, tags: ['page'] }, auth('did:bob'))).status, 201);
      }
      const page = await api(port, 'GET', wc(A, '?roomId=general&page=2&page_size=2'), undefined, auth('did:bob'));
      assert.equal(page.status, 200);
      assert.equal(page.json.page, 2);
      assert.equal(page.json.page_size, 2);
      assert.equal(page.json.total, 3);
      assert.equal(page.json.data.length, 1);
      const pub = await api(port, 'POST', wc(A), { roomId: 'general', summary: 'author check', tags: [] }, auth('did:bob'));
      assert.equal(pub.json.beacon.authorId, 'did:bob');
    });

    await check('release evidence: remove a reviewer mid-session — live delivery, in-flight message, search, cached recall, reconnect, re-grant', async () => {
      // rita: two live streams (general + security) and a primed recall cache.
      const sseGeneral = await openSse(port, wc(A, '/stream?roomId=general'), tok('did:rita'));
      const sseSecurity = await openSse(port, wc(A, '/stream?roomId=security'), tok('did:rita'));
      assert.equal(sseGeneral.status, 200);
      await waitFor(() => sseGeneral.events.some((e) => e.event === 'ready') && sseSecurity.events.some((e) => e.event === 'ready'), 5_000, 'ready');
      const primed1 = await api(port, 'GET', wc(A, '?roomId=security&query=cve'), undefined, auth('did:rita'));
      const primed2 = await api(port, 'GET', wc(A, '?roomId=security&query=cve'), undefined, auth('did:rita'));
      assert.equal(primed1.status, 200);
      assert.equal(primed2.status, 200);
      assert.ok(bus.recallCacheSize > 0);
      // Live delivery works before the kick.
      await api(port, 'POST', wc(A), { roomId: 'security', summary: 'pre-kick live insight', tags: [] }, auth('did:alice'));
      await waitFor(() => sseSecurity.events.some((e) => e.event === 'beacon'), 5_000, 'live beacon');

      await kick('did:rita');
      await sseGeneral.ended;
      await sseSecurity.ended;
      assert.ok(sseGeneral.events.some((e) => e.event === 'revoked' && e.data.code === WATERCOOLER_ACL_ISOLATED_CODE), 'general stream revoked');
      assert.ok(sseSecurity.events.some((e) => e.event === 'revoked'), 'security stream revoked (kick revokes ALL rooms)');
      const beforeCount = sseSecurity.events.filter((e) => e.event === 'beacon').length;
      await api(port, 'POST', wc(A), { roomId: 'security', summary: 'post-kick secret insight', tags: [] }, auth('did:alice'));
      await sleep(100);
      assert.equal(sseSecurity.events.filter((e) => e.event === 'beacon').length, beforeCount);
      const search = await api(port, 'GET', wc(A, '?roomId=security&query=cve'), undefined, auth('did:rita'));
      assert.equal(search.status, 403, 'cached recall must be refused after revoke');
      assert.equal((await api(port, 'GET', wc(A, '?roomId=general'), undefined, auth('did:rita'))).status, 403);
      const reconnect = await openSse(port, wc(A, '/stream?roomId=general'), tok('did:rita'));
      assert.equal(reconnect.status, 403, 'reconnect must re-authorize');
      await reconnect.ended;

      // In-flight: rhea is subscribed; she is kicked while the beacon is mid-delivery to her.
      const rheaSse = await openSse(port, wc(A, '/stream?roomId=general'), tok('did:rhea'));
      const bobSse = await openSse(port, wc(A, '/stream?roomId=general'), tok('did:bob'));
      await waitFor(() => rheaSse.events.some((e) => e.event === 'ready') && bobSse.events.some((e) => e.event === 'ready'), 5_000, 'ready2');
      inflightKick = () => kick('did:rhea');
      const inflight = await api(port, 'POST', wc(A), { roomId: 'general', summary: 'in-flight message at revocation', tags: [] }, auth('did:alice'));
      assert.equal(inflight.status, 201);
      assert.ok(inflight.json.droppedRevoked >= 1);
      await rheaSse.ended;
      assert.equal(rheaSse.events.filter((e) => e.event === 'beacon').length, 0, 'revoked reviewer received the in-flight beacon');
      await waitFor(() => bobSse.events.some((e) => e.event === 'beacon' && e.data.summary === 'in-flight message at revocation'), 5_000, 'bob delivery');

      // Re-grant: old streams stay dead; a new subscription works.
      await kick('did:rita', 'active');
      assert.equal(sseGeneral.isEnded(), true);
      const fresh = await openSse(port, wc(A, '/stream?roomId=general'), tok('did:rita'));
      assert.equal(fresh.status, 200);
      await waitFor(() => fresh.events.some((e) => e.event === 'ready'), 5_000, 'fresh ready');
      await api(port, 'POST', wc(A), { roomId: 'general', summary: 'welcome back', tags: [] }, auth('did:alice'));
      await waitFor(() => fresh.events.some((e) => e.event === 'beacon'), 5_000, 'fresh beacon');
      fresh.close();
      bobSse.close();
    });

    await check('room ACL change re-authorizes live subscriptions and drops cached recall', async () => {
      const sse = await openSse(port, wc(A, '/stream?roomId=security'), tok('did:bob'));
      await waitFor(() => sse.events.some((e) => e.event === 'ready'), 5_000, 'ready');
      // Non-managers cannot change room ACLs through the real route.
      const denied = await api(port, 'POST', `/api/v1/agent-lobby/lobbies/${A}/rooms`, { room_id: 'security', name: 'Security', allowed_roles: [] }, auth('did:bob'));
      assert.equal(denied.status, 403);
      // The owner narrows the room ACL through the REAL lobby route (POST /lobbies/:id/rooms).
      const upsert = await api(port, 'POST', `/api/v1/agent-lobby/lobbies/${A}/rooms`, { room_id: 'security', name: 'Security', allowed_roles: ['boss'] }, auth('did:alice'));
      assert.equal(upsert.status, 200, `room upsert route reachable: ${JSON.stringify(upsert.json)}`);
      assert.deepEqual(upsert.json.room.allowed_roles, ['boss']);
      await sse.ended;
      const listed = await api(port, 'GET', `/api/v1/agent-lobby/lobbies/${A}/rooms`, undefined, auth('did:alice'));
      assert.equal(listed.status, 200);
      assert.ok(listed.json.rooms.some((r: { room_id: string; allowed_roles?: string[] }) => r.room_id === 'security' && r.allowed_roles?.[0] === 'boss'));
      assert.equal((await api(port, 'GET', wc(A, '?roomId=security&query=cve'), undefined, auth('did:bob'))).status, 403);
    });
  } finally {
    await server.close();
  }
}

// ── C. real Panel ───────────────────────────────────────────────────────────

function bootPanel(port: number, env: Record<string, string>): ChildProcess {
  const tsxCli = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  return spawn(process.execPath, [tsxCli, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(port)], {
    cwd: REPO_ROOT,
    env: { ...process.env, AGENT_OS_PANEL_NO_OPEN: '1', AGENT_OS_LOBBY_URL: '', XAI_API_KEY: '', ...env },
    stdio: 'ignore',
    windowsHide: true,
  });
}

async function waitForPanel(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Panel exited early with code ${child.exitCode}`);
    try {
      const r = await api(port, 'GET', '/api/watercooler/context');
      if (r.status === 200 && r.json.ok === true) return;
    } catch {
      // retry
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for Panel on ${port}`);
}

async function stopPanel(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((done) => {
    const t = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      done();
    }, 8_000);
    child.once('exit', () => {
      clearTimeout(t);
      done();
    });
  });
}

async function panelSuite(tmp: string): Promise<void> {
  console.log('\n  C. Real Local Panel routes');
  const userDataDir = join(tmp, 'user-data');
  const env = { AGENT_OS_USER_DATA_DIR: userDataDir, AGENT_OS_ACTIVE_WORKSPACE_DIR: join(tmp, 'ws') };
  const port = await getFreePort();
  let panel: ChildProcess | null = bootPanel(port, env);
  try {
    await waitForPanel(port, panel);
    const ctx = await api(port, 'GET', '/api/watercooler/context');
    const lobbyId = String(ctx.json.lobbyId);
    const wc = (qs = '', l = lobbyId) => `/api/v1/agent-lobby/lobbies/${encodeURIComponent(l)}/watercooler${qs}`;

    await check('Local Mode context: real local lobby id and server-side operator identity', async () => {
      assert.equal(ctx.json.mode, 'local');
      assert.match(lobbyId, /^local-/);
      assert.equal(ctx.json.memberId, 'local-operator');
      const wrong = await api(port, 'GET', wc('?roomId=general', 'local-feast-lobby'));
      assert.equal(wrong.status, 404);
      assert.equal(wrong.json.code, 'WATERCOOLER_LOBBY_NOT_FOUND');
    });

    await check('POST/GET: signed beacon authored by the operator; authorId/memberId from body or query are refused', async () => {
      const post = await api(port, 'POST', wc(), { roomId: 'general', summary: 'Panel watercooler persisted insight', tags: ['panel'] });
      assert.equal(post.status, 201, post.text);
      assert.equal(post.json.beacon.authorId, 'local-operator');
      assert.equal(verifyInsightBeacon(post.json.beacon).valid, true);
      const spoof = await api(port, 'POST', wc(), { roomId: 'general', summary: 'spoof', tags: [], authorId: 'someone' });
      assert.equal(spoof.status, 400);
      assert.equal(spoof.json.code, WATERCOOLER_INVALID_REQUEST_CODE);
      const asOther = await api(port, 'GET', wc('?roomId=general&memberId=revoked-user'));
      assert.equal(asOther.status, 400);
      const list = await api(port, 'GET', wc('?roomId=general&page=1&page_size=10'));
      assert.equal(list.status, 200);
      assert.equal(list.json.page_size, 10);
      assert.ok(list.json.data.length >= 1);
      const recall = await api(port, 'GET', wc('?roomId=general&query=persisted&maxTokens=400&limit=5'));
      assert.equal(recall.status, 200);
      assert.ok(recall.json.usedTokens <= 400);
      assert.equal((await api(port, 'GET', wc('?roomId=general&query=x&maxTokens=NaN'))).status, 400);
    });

    await check('parseBody sentinels: bad JSON 400 WATERCOOLER_INVALID_JSON, oversize 413 WATERCOOLER_BODY_TOO_LARGE', async () => {
      const bad = await api(port, 'POST', wc(), '{nope');
      assert.equal(bad.status, 400);
      assert.equal(bad.json.code, 'WATERCOOLER_INVALID_JSON');
      const huge = await api(port, 'POST', wc(), JSON.stringify({ roomId: 'general', summary: 'x'.repeat(3 * 1024 * 1024), tags: [] }));
      assert.equal(huge.status, 413);
      assert.equal(huge.json.code, 'WATERCOOLER_BODY_TOO_LARGE');
    });

    await check('no phantom rooms: unknown rooms are refused BEFORE any state change; room list = real rooms only', async () => {
      const ghost = await api(port, 'POST', wc(), { roomId: 'security', summary: 'ghost', tags: [] });
      assert.equal(ghost.status, 403);
      assert.equal(ghost.json.code, WATERCOOLER_ACL_ISOLATED_CODE);
      const grant = await api(port, 'POST', wc('/members'), { roomId: 'phantom', memberId: 'agent-x', action: 'grant' });
      assert.equal(grant.status, 404);
      const unknownAgent = await api(port, 'POST', wc('/members'), { roomId: 'general', memberId: 'agent-x', action: 'grant' });
      assert.equal(unknownAgent.status, 404);
      assert.equal(unknownAgent.json.code, 'WATERCOOLER_MEMBER_NOT_FOUND');
      const rooms = await api(port, 'GET', wc('/rooms'));
      assert.equal(rooms.status, 200);
      assert.deepEqual(rooms.json.data.map((r: { roomId: string }) => r.roomId), ['general']);
    });

    await check('cross-origin requests are refused with 403 WATERCOOLER_LOOPBACK_REQUIRED / global guard', async () => {
      for (const [m, p] of [['GET', wc()], ['GET', '/api/watercooler/context'], ['GET', wc('/rooms')], ['POST', wc()], ['POST', wc('/members')]] as const) {
        const r = await api(port, m, p, m === 'POST' ? {} : undefined, { Origin: 'https://evil.example' });
        assert.equal(r.status, 403, `${m} ${p}`);
        if (m === 'GET') assert.equal(r.json.code, 'WATERCOOLER_LOOPBACK_REQUIRED');
      }
    });

    await check('Local Mode bus persists across a Panel restart (same user-data dir & port)', async () => {
      await stopPanel(panel);
      panel = bootPanel(port, env);
      await waitForPanel(port, panel);
      const list = await api(port, 'GET', wc('?roomId=general'));
      assert.equal(list.status, 200);
      assert.ok(list.json.data.some((b: InsightBeacon) => b.summary === 'Panel watercooler persisted insight'));
    });
  } finally {
    await stopPanel(panel);
  }

  await check('hosted surface: 403 WATERCOOLER_HOSTED_DENIED before parseBody or bus access', async () => {
    const runtime = createLocalWatercoolerRuntime({ lobbyId: 'local-x', listRooms: async () => [], getAgent: async () => undefined });
    for (const [m, p] of [['GET', '/api/watercooler/context'], ['GET', '/api/v1/agent-lobby/lobbies/local-x/watercooler'], ['POST', '/api/v1/agent-lobby/lobbies/local-x/watercooler'], ['POST', '/api/v1/agent-lobby/lobbies/local-x/watercooler/members']] as const) {
      let status = 0;
      let payload: Record<string, unknown> = {};
      const handled = await handleWatercoolerRoutes(
        {
          req: { method: m, url: p, headers: { host: '127.0.0.1:4800' } } as IncomingMessage,
          res: {} as ServerResponse,
          url: new URL(`http://127.0.0.1:4800${p}`),
          path: p,
          method: m,
          parseBody: async () => {
            throw new Error('parseBody must not run on hosted');
          },
          sendJson: (_r, d, s = 200) => {
            status = s;
            payload = d as Record<string, unknown>;
          },
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => undefined,
        },
        { getSurface: () => 'hosted', getRemoteLobbyUrl: () => '', local: runtime },
      );
      assert.equal(handled, true);
      assert.equal(status, 403);
      assert.equal(payload.code, WATERCOOLER_HOSTED_DENIED_CODE);
    }
    assert.equal(runtime.bus.knownRooms('local-x').length, 0);
  });

  // Swarm Mode: Panel connected to a remote lobby proxies to the lobby-server route.
  const store = new InMemoryLobbyStore();
  await store.createLobby(lobby('swarm-1', 'did:owner'));
  await store.addMember(member('swarm-1', 'did:owner', 'owner', 'active'));
  const lobbyPort = await getFreePort();
  const lobbyServer = await startLobbyServer({ port: lobbyPort, store, autoDefaultLobby: false });
  const swarmPort = await getFreePort();
  const swarmEnv = { AGENT_OS_USER_DATA_DIR: join(tmp, 'user-data-swarm'), AGENT_OS_ACTIVE_WORKSPACE_DIR: join(tmp, 'ws'), AGENT_OS_LOBBY_URL: `http://127.0.0.1:${lobbyPort}` };
  const swarmPanel = bootPanel(swarmPort, swarmEnv);
  try {
    await waitForPanel(swarmPort, swarmPanel);
    await check('Swarm Mode: Panel proxies to the remote lobby route (status codes preserved, member table enforced, local bus untouched)', async () => {
      const ctx = await api(swarmPort, 'GET', '/api/watercooler/context');
      assert.equal(ctx.json.mode, 'swarm');
      const path = '/api/v1/agent-lobby/lobbies/swarm-1/watercooler';
      const anon = await api(swarmPort, 'POST', path, { roomId: 'general', summary: 'anon', tags: [] });
      assert.equal(anon.status, 401, anon.text);
      const ok = await api(swarmPort, 'POST', path, { roomId: 'general', summary: 'via swarm proxy', tags: ['swarm'] }, { Authorization: `Bearer ${issueSessionToken('did:owner', 'swarm-1')}` });
      assert.equal(ok.status, 201, ok.text);
      assert.equal(ok.json.beacon.authorId, 'did:owner');
      const outsider = await api(swarmPort, 'GET', `${path}?roomId=general`, undefined, { Authorization: `Bearer ${issueSessionToken('did:stranger', 'swarm-1')}` });
      assert.equal(outsider.status, 403);
      assert.equal(outsider.json.code, WATERCOOLER_ACL_ISOLATED_CODE);
      const members = await api(swarmPort, 'POST', `${path}/members`, { roomId: 'general', memberId: 'x', action: 'grant' });
      assert.equal(members.status, 409);
      const direct = await api(lobbyPort, 'GET', `${path}?roomId=general`, undefined, { Authorization: `Bearer ${issueSessionToken('did:owner', 'swarm-1')}` });
      assert.ok(direct.json.data.some((b: InsightBeacon) => b.summary === 'via swarm proxy'));
    });
  } finally {
    await stopPanel(swarmPanel);
    await lobbyServer.close();
  }
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-watercooler — Sprint 37.4.0 Agentic Watercooler isolation, signatures & live revocation');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-watercooler-'));
  try {
    await unitSuite(tmp);
    await lobbySuite();
    await panelSuite(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log(`\nverify-phase37-watercooler: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
