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
 *   B2. REAL lobby server hardening: SSE session-token expiry & membership expiry re-checked
 *      after connect, no subscription leak when the client closes during `await subscribe`,
 *      bounded buffer for slow consumers, closed / quarantined lobbies, redacted rooms list and a
 *      signing key persisted next to the state file (beacons survive a restart).
 *   C. REAL Local Panel (`agent-os-panel-server.ts`): loopback guard, strict bodies & queries,
 *      server-side identity, no phantom rooms, persistence across restart, hosted refusal,
 *      agent-scoped recall (+ Lobby MCP `watercooler_recall`) and Swarm Mode proxying to a remote
 *      lobby with the Panel's own lobby session (UI request shape: no Authorization header).
 *   D. AC3: agents receive top-K beacons in their turns — MultiplexedAgentHost turn prompts (Local)
 *      and the relay/MCP HTTP source against a REAL lobby server (Swarm), room ACLs honoured.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import type { AgentRuntimeAdapter, LobbySession, RuntimeEvent, StartAgentConfig } from '@agent-os-protocol/protocol-core';
import { LobbyClient } from '@agent-os-protocol/lobby-client';
import { CodexCliAdapter } from '@agent-os/adapters';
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
// The lobby member row is a lobby-server model (not a shared protocol-core type).
import type { LobbyMember } from '../../packages/lobby-server/src/models.js';
import { WATERCOOLER_HOSTED_DENIED_CODE, createLocalWatercoolerRuntime, handleWatercoolerRoutes } from './panel-routes/watercooler-routes.js';
import { MultiplexedAgentHost } from '../../packages/relay/src/agent-host.js';
import { LobbyMcpServer, createHttpLobbyMcpBackend } from '../../packages/relay/src/lobby-mcp-server.js';
import {
  WATERCOOLER_TURN_HEADER,
  buildWatercoolerTurnContext,
  createBusWatercoolerTurnSource,
  createHttpWatercoolerTurnSource,
  deriveWatercoolerAgentToken,
  watercoolerTurnBudgetFromEnv,
} from '../../packages/relay/src/watercooler-turn-context.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const LOBBY_MCP_SERVER = join(REPO_ROOT, 'packages', 'relay', 'src', 'lobby-mcp-server.ts');
const FAKE_CODEX = join(REPO_ROOT, 'agent-os', 'scripts', 'fixtures', 'fake-codex.mjs');

/** Put a `codex` shim (POSIX sh → the fake-codex fixture on this Node) in a fresh bin dir. */
function installFakeCodex(dir: string): string {
  const binDir = join(dir, 'fake-codex-bin');
  mkdirSync(binDir, { recursive: true });
  const shim = join(binDir, 'codex');
  writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CODEX)} "$@"\n`);
  chmodSync(shim, 0o755);
  return binDir;
}

interface FakeCodexLogEntry {
  argv: string[];
  prompt: string;
  mcp: Array<{ server: string; response?: { result?: { content?: Array<{ text: string }>; isError?: boolean } }; error?: string }>;
  envHasWatercoolerToken: boolean;
}

function readFakeCodexLog(file: string): FakeCodexLogEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as FakeCodexLogEntry);
}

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
        agent: false,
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

    await check('rooms list: ACL lists only for managers; anonymous / member callers get redacted rows (+ own can_access)', async () => {
      const anon = await api(port, 'GET', `/api/v1/agent-lobby/lobbies/${A}/rooms`);
      assert.equal(anon.status, 200);
      assert.ok(anon.json.rooms.length >= 2);
      for (const r of anon.json.rooms as Array<Record<string, unknown>>) {
        assert.equal(r.allowed_agents, undefined, 'anonymous caller saw allowed_agents');
        assert.equal(r.allowed_roles, undefined, 'anonymous caller saw allowed_roles');
        assert.equal(r.acl_redacted, true);
        assert.equal('can_access' in r, false);
      }
      assert.equal(anon.json.rooms.find((r: { room_id: string }) => r.room_id === 'restricted').restricted, true);
      const bob = await api(port, 'GET', `/api/v1/agent-lobby/lobbies/${A}/rooms`, undefined, auth('did:bob'));
      const byId = new Map((bob.json.rooms as Array<Record<string, unknown>>).map((r) => [r.room_id, r]));
      assert.equal(byId.get('restricted')?.allowed_roles, undefined);
      assert.equal(byId.get('restricted')?.can_access, false);
      assert.equal(byId.get('security')?.can_access, false, 'security was narrowed to boss in the previous check');
      const owner = await api(port, 'GET', `/api/v1/agent-lobby/lobbies/${A}/rooms`, undefined, auth('did:alice'));
      assert.deepEqual(owner.json.rooms.find((r: { room_id: string }) => r.room_id === 'restricted').allowed_roles, ['boss']);
    });

    await check('AC3 Swarm: an agent\'s turn context (relay / MCP HTTP source, its own session) holds beacons of its rooms only', async () => {
      // bob may read `general`; `security` was narrowed to boss and `restricted` is boss-only.
      assert.equal((await api(port, 'POST', wc(A), { roomId: 'general', summary: 'payments retry storm fixed by idempotency keys', tags: ['payments', 'retry'] }, auth('did:alice'))).status, 201);
      assert.equal((await api(port, 'POST', wc(A), { roomId: 'security', summary: 'payments retry token leaked in security review', tags: ['payments', 'secret'] }, auth('did:alice'))).status, 201);
      assert.equal((await api(port, 'POST', wc(A), { roomId: 'restricted', summary: 'payments retry boss-only escalation plan', tags: ['payments'] }, auth('did:alice'))).status, 201);
      const lobbyUrl = `http://127.0.0.1:${port}`;
      const ctx = await buildWatercoolerTurnContext({
        source: createHttpWatercoolerTurnSource({ lobbyUrl, lobbyId: A, token: tok('did:bob') }),
        taskText: 'Fix the payments retry bug in the checkout worker',
        budget: { maxTokens: 400, topK: 5 },
      });
      assert.ok(ctx.block.startsWith(WATERCOOLER_TURN_HEADER), ctx.block);
      assert.ok(ctx.block.includes('idempotency keys'), 'beacon from a room the agent is in is missing');
      assert.equal(ctx.block.includes('token leaked'), false, 'beacon from a room the agent is NOT in leaked');
      assert.equal(ctx.block.includes('boss-only escalation'), false, 'restricted-room beacon leaked');
      assert.deepEqual(ctx.rooms, ['general']);
      assert.ok(ctx.usedTokens <= 400);
      // The owner (manager) is in every room: the same task text reaches all three.
      const ownerCtx = await buildWatercoolerTurnContext({
        source: createHttpWatercoolerTurnSource({ lobbyUrl, lobbyId: A, token: tok('did:alice') }),
        taskText: 'Fix the payments retry bug in the checkout worker',
        budget: { maxTokens: 400, topK: 10 },
      });
      assert.ok(ownerCtx.block.includes('token leaked') && ownerCtx.block.includes('boss-only escalation'));
      // Lobby MCP `watercooler_recall` over HTTP with the agent's own lobby session (Swarm Mode).
      const mcp = new LobbyMcpServer({ lobbyId: A, agentId: 'did:bob', workspace: REPO_ROOT, backend: createHttpLobbyMcpBackend(lobbyUrl, tok('did:bob')) });
      const call = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'watercooler_recall', arguments: { query: 'payments retry bug' } } });
      const payload = JSON.parse((call?.result as { content: Array<{ text: string }> }).content[0].text);
      assert.equal(payload.informational_only, true);
      assert.ok(payload.beacons.some((b: { summary: string }) => b.summary.includes('idempotency keys')));
      assert.equal(payload.beacons.some((b: { roomId: string }) => b.roomId !== 'general'), false);
      // A token for another lobby gets nothing (401 → rooms unreadable → empty context).
      const foreign = await buildWatercoolerTurnContext({
        source: createHttpWatercoolerTurnSource({ lobbyUrl, lobbyId: A, token: tok('did:mallory', B) }),
        taskText: 'payments retry',
        budget: { maxTokens: 400, topK: 5 },
      });
      assert.equal(foreign.block, '');
    });
  } finally {
    await server.close();
  }
}

/** In-memory store whose `getMember` can be held open for one identity (subscribe-race seam). */
class GatedStore extends InMemoryLobbyStore {
  private gateIdentity: string | null = null;
  private gate: Promise<void> | null = null;
  private release: (() => void) | null = null;
  gateHits = 0;
  arm(identity: string): void {
    this.gateIdentity = identity;
    this.gateHits = 0;
    this.gate = new Promise<void>((r) => (this.release = r));
  }
  open(): void {
    this.gateIdentity = null;
    this.release?.();
  }
  override async getMember(lobbyId: string, identityRef: string): Promise<LobbyMember | undefined> {
    if (this.gateIdentity && identityRef === this.gateIdentity && this.gate) {
      this.gateHits += 1;
      await this.gate;
    }
    return super.getMember(lobbyId, identityRef);
  }
}

async function streamHardeningSuite(tmp: string): Promise<void> {
  console.log('\n  B2. Lobby SSE hardening, lobby status, rooms redaction & persisted signing key (real HTTP)');
  const store = new GatedStore();
  const L = 'lobby-s';
  await store.createLobby(lobby(L, 'did:alice'));
  for (const [who, role] of [['did:alice', 'owner'], ['did:bob', 'contributor'], ['did:slow', 'contributor'], ['did:lag', 'contributor'], ['did:exp', 'contributor']] as const) {
    await store.addMember(member(L, who, role, 'active'));
  }
  const bus = new WatercoolerBus({ maxBeacons: 200_000 });
  const port = await getFreePort();
  const server = await startLobbyServer({
    port,
    store,
    autoDefaultLobby: false,
    watercoolerBus: bus,
    watercoolerStreamRecheckMs: 100,
    watercoolerStreamMaxBufferedBytes: 16 * 1024,
  });
  const wc = (qs = '') => `/api/v1/agent-lobby/lobbies/${L}/watercooler${qs}`;
  const auth = (id: string) => ({ Authorization: `Bearer ${issueSessionToken(id, L)}` });
  try {
    await check('SSE: an expiring session token ends the live stream after connect (re-checked, not only at connect)', async () => {
      const shortTok = issueSessionToken('did:bob', L, { ttlMs: 1_200 });
      const sse = await openSse(port, wc('/stream?roomId=general'), shortTok);
      assert.equal(sse.status, 200);
      await waitFor(() => sse.events.some((e) => e.event === 'ready'), 5_000, 'ready');
      assert.equal(bus.subscriptionCount(L, 'general'), 1);
      await waitFor(() => sse.isEnded(), 8_000, 'stream end after token expiry');
      assert.ok(sse.events.some((e) => e.event === 'revoked' && e.data.code === 'WATERCOOLER_AUTH_EXPIRED'), JSON.stringify(sse.events));
      assert.equal(bus.subscriptionCount(L, 'general'), 0, 'expired stream must release its subscription');
      const again = await openSse(port, wc('/stream?roomId=general'), shortTok);
      assert.equal(again.status, 401);
      await again.ended;
    });

    await check('SSE: membership that lapses without a revoke call (expires_at passes) ends the stream on the periodic re-check', async () => {
      const sse = await openSse(port, wc('/stream?roomId=general'), issueSessionToken('did:exp', L));
      await waitFor(() => sse.events.some((e) => e.event === 'ready'), 5_000, 'ready');
      await store.updateMember(L, `mem_${L}_did:exp`, { expires_at: new Date(Date.now() + 300).toISOString() });
      await waitFor(() => sse.isEnded(), 5_000, 'stream end after membership expiry');
      assert.ok(sse.events.some((e) => e.event === 'revoked' && e.data.code === WATERCOOLER_ACL_ISOLATED_CODE));
      assert.equal(bus.subscriptionCount(L, 'general'), 0);
    });

    await check('SSE: a client that disconnects during `await subscribe` leaks no subscription', async () => {
      store.arm('did:slow');
      const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: wc('/stream?roomId=general'), headers: { ...auth('did:slow'), Accept: 'text/event-stream' } });
      req.on('error', () => undefined);
      req.end();
      await waitFor(() => store.gateHits > 0, 5_000, 'subscribe authorization in progress');
      req.destroy();
      await sleep(150); // let the server observe the close while authorization is still pending
      store.open();
      await sleep(200);
      assert.equal(bus.subscriptionCount(L, 'general'), 0, 'subscription leaked after early close');
      // The bus still delivers to fresh subscribers (no stale record blocks the room).
      const ok = await openSse(port, wc('/stream?roomId=general'), issueSessionToken('did:slow', L));
      await waitFor(() => ok.events.some((e) => e.event === 'ready'), 5_000, 'ready');
      assert.equal(bus.subscriptionCount(L, 'general'), 1);
      ok.close();
      await waitFor(() => bus.subscriptionCount(L, 'general') === 0, 5_000, 'release on close');
    });

    await check('SSE backpressure: a consumer that stops reading is closed at the bounded buffer (memory never grows unbounded)', async () => {
      let paused: IncomingMessage | null = null;
      const events: string[] = [];
      let ended = false;
      const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: wc('/stream?roomId=general'), headers: { ...auth('did:lag'), Accept: 'text/event-stream' } }, (res) => {
        paused = res;
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          for (const m of c.matchAll(/^event: (\w+)$/gm)) events.push(m[1]);
        });
        res.on('end', () => (ended = true));
        res.on('close', () => (ended = true));
      });
      req.on('error', () => undefined);
      req.end();
      try {
        await waitFor(() => paused !== null && events.includes('ready'), 5_000, 'ready');
        paused!.pause();
        const summary = `backpressure filler ${'x'.repeat(240)}`;
        let published = 0;
        const deadline = Date.now() + 30_000;
        while (bus.subscriptionCount(L, 'general') > 0 && published < 60_000 && Date.now() < deadline) {
          await bus.publishBeacon({ lobbyId: L, roomId: 'general', authorId: 'did:alice', summary, tags: ['load'] });
          published += 1;
        }
        assert.equal(bus.subscriptionCount(L, 'general'), 0, `slow consumer still subscribed after ${published} beacons`);
        paused!.resume();
        await waitFor(() => ended, 10_000, 'slow stream end');
        assert.ok(events.includes('overflow'), `expected an overflow event (got ${events.slice(-3).join(',')})`);
        assert.ok(events.filter((e) => e === 'beacon').length < published, 'buffer was not bounded');
      } finally {
        req.destroy(); // never leave a paused connection holding the server open on failure
      }
    });

    await check('closed lobby: posts refused 409 WATERCOOLER_LOBBY_NOT_ACTIVE (route + bus); members still read; quarantine denies all', async () => {
      const patched = await api(port, 'PATCH', `/api/v1/agent-lobby/lobbies/${L}`, { status: 'closed' }, auth('did:alice'));
      assert.equal(patched.status, 200, patched.text);
      const post = await api(port, 'POST', wc(), { roomId: 'general', summary: 'still posting into a closed lobby', tags: [] }, auth('did:bob'));
      assert.equal(post.status, 409, post.text);
      assert.equal(post.json.code, 'WATERCOOLER_LOBBY_NOT_ACTIVE');
      const ownerPost = await api(port, 'POST', wc(), { roomId: 'general', summary: 'owner posting into a closed lobby', tags: [] }, auth('did:alice'));
      assert.equal(ownerPost.status, 409, 'closed means closed for managers too');
      await assert.rejects(bus.publishBeacon({ lobbyId: L, roomId: 'general', authorId: 'did:alice', summary: 'direct bus write', tags: [] }), isAcl);
      const read = await api(port, 'GET', wc('?roomId=general&page=1&page_size=5'), undefined, auth('did:bob'));
      assert.equal(read.status, 200, 'decision: current members may still read a closed lobby');
      await store.updateLobby(L, { status: 'quarantined' });
      const q = await api(port, 'GET', wc('?roomId=general'), undefined, auth('did:alice'));
      assert.equal(q.status, 403);
      assert.equal(q.json.code, 'WATERCOOLER_LOBBY_QUARANTINED');
      await store.updateLobby(L, { status: 'active' });
      assert.equal((await api(port, 'POST', wc(), { roomId: 'general', summary: 'reopened lobby accepts beacons', tags: [] }, auth('did:bob'))).status, 201);
    });
  } finally {
    store.open();
    await server.close();
  }

  await check('restart: with a state file and no signing key, a key is persisted next to it (0600) and beacons survive', async () => {
    const stateFile = join(tmp, 'lobby-wc-state.json');
    const saved = {
      state: process.env.AGENT_OS_WATERCOOLER_STATE_FILE,
      key: process.env.AGENT_OS_WATERCOOLER_SIGNING_KEY,
      keyFile: process.env.AGENT_OS_WATERCOOLER_SIGNING_KEY_FILE,
    };
    process.env.AGENT_OS_WATERCOOLER_STATE_FILE = stateFile;
    delete process.env.AGENT_OS_WATERCOOLER_SIGNING_KEY;
    delete process.env.AGENT_OS_WATERCOOLER_SIGNING_KEY_FILE;
    const restartStore = new InMemoryLobbyStore();
    await restartStore.createLobby(lobby('lobby-r', 'did:alice'));
    await restartStore.addMember(member('lobby-r', 'did:alice', 'owner', 'active'));
    const p = await getFreePort();
    const rAuth = { Authorization: `Bearer ${issueSessionToken('did:alice', 'lobby-r')}` };
    const path = '/api/v1/agent-lobby/lobbies/lobby-r/watercooler';
    try {
      const first = await startLobbyServer({ port: p, store: restartStore, autoDefaultLobby: false });
      try {
        assert.equal((await api(p, 'POST', path, { roomId: 'general', summary: 'beacon that must survive a lobby restart', tags: [] }, rAuth)).status, 201);
      } finally {
        await first.close();
      }
      const keyFile = `${stateFile}.signing-key.pem`;
      assert.ok(existsSync(keyFile), 'signing key not persisted next to the state file');
      if (process.platform !== 'win32') assert.equal(statSync(keyFile).mode & 0o777, 0o600);
      const second = await startLobbyServer({ port: p, store: restartStore, autoDefaultLobby: false });
      try {
        const list = await api(p, 'GET', `${path}?roomId=general`, undefined, rAuth);
        assert.equal(list.status, 200);
        assert.ok(list.json.data.some((b: InsightBeacon) => b.summary === 'beacon that must survive a lobby restart'), list.text);
      } finally {
        await second.close();
      }
    } finally {
      for (const [k, v] of [['AGENT_OS_WATERCOOLER_STATE_FILE', saved.state], ['AGENT_OS_WATERCOOLER_SIGNING_KEY', saved.key], ['AGENT_OS_WATERCOOLER_SIGNING_KEY_FILE', saved.keyFile]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
}

// ── D. AC3 Local: agent turns receive top-K beacons ─────────────────────────

function recordingAdapter(seen: string[]): AgentRuntimeAdapter {
  const queues = new Map<string, string[]>();
  let n = 0;
  return {
    id: 'claude-cli',
    label: 'Recording runtime',
    supportsInteractiveMode: true,
    supportsHeadlessMode: true,
    supportsSessionResume: false,
    supportsMcp: true,
    async detect() {
      return { installed: true, version: 'test' };
    },
    async startAgent(_cfg: StartAgentConfig) {
      const id = `rec-${++n}`;
      queues.set(id, []);
      return { id, runtime: 'claude-cli' };
    },
    async stopAgent(handle) {
      queues.delete(handle.id);
    },
    async sendInput(handle, msg) {
      seen.push(msg.content);
      queues.get(handle.id)?.push(msg.content);
    },
    async *readOutput(handle): AsyncIterable<RuntimeEvent> {
      queues.get(handle.id)?.shift();
      yield { type: 'output', content: 'ack' };
      yield { type: 'done' };
    },
  };
}

async function turnContextSuite(): Promise<void> {
  console.log('\n  D. AC3 — agent turns receive top-K Watercooler beacons (Local agent host)');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-wc-turn-'));
  try {
    await check('MultiplexedAgentHost turn prompt carries beacons from the agent\'s granted rooms only, within the budget', async () => {
      // Local Mode runtime (same wiring as the Panel): explicit grants AND room ACLs.
      const rooms = [
        { roomId: 'backend', name: 'Backend' },
        { roomId: 'secops', name: 'SecOps' },
        { roomId: 'boss-room', name: 'Boss', allowedRoles: ['boss'] },
      ];
      const runtime = createLocalWatercoolerRuntime({
        lobbyId: 'local-test',
        listRooms: async () => rooms,
        getAgent: async (id) => (id === 'backend-dev' ? { agentId: id, agentRole: 'backend' } : undefined),
      });
      const op = runtime.operatorId;
      await runtime.bus.publishBeacon({ lobbyId: 'local-test', roomId: 'backend', authorId: op, summary: 'scheduler retry loop fixed with jittered backoff', tags: ['scheduler', 'retry'] });
      await runtime.bus.publishBeacon({ lobbyId: 'local-test', roomId: 'secops', authorId: op, summary: 'scheduler retry credentials rotated in vault', tags: ['scheduler', 'secret'] });
      await runtime.bus.publishBeacon({ lobbyId: 'local-test', roomId: 'boss-room', authorId: op, summary: 'scheduler retry escalation for the boss', tags: ['scheduler'] });
      await runtime.bus.publishBeacon({ lobbyId: 'local-test', roomId: 'backend', authorId: op, summary: 'css color tweak for dark mode', tags: ['ui'] });
      runtime.bus.grantMembership('local-test', 'backend', 'backend-dev');
      runtime.bus.grantMembership('local-test', 'boss-room', 'backend-dev'); // granted, but the room ACL refuses the role

      const seen: string[] = [];
      const adapter = recordingAdapter(seen);
      const host = new MultiplexedAgentHost({
        stateFile: join(tmp, 'host.json'),
        adapterFor: () => adapter,
        turnContext: async ({ slug, prompt }) =>
          (
            await buildWatercoolerTurnContext({
              source: createBusWatercoolerTurnSource({
                bus: runtime.bus,
                lobbyId: runtime.lobbyId,
                memberId: slug,
                listRoomIds: async () => (await runtime.listRooms()).map((r) => r.roomId),
              }),
              taskText: prompt,
              budget: watercoolerTurnBudgetFromEnv({ AGENT_OS_WATERCOOLER_TURN_MAX_TOKENS: '400', AGENT_OS_WATERCOOLER_TURN_TOP_K: '5' }),
            })
          ).block,
      });
      await host.startSession({ slug: 'backend-dev', cwd: tmp });
      const turn = await host.sendTurn('backend-dev', 'Investigate the scheduler retry regression');
      assert.equal(turn.ok, true, turn.error);
      const prompt = seen.at(-1) ?? '';
      assert.ok(prompt.startsWith(WATERCOOLER_TURN_HEADER), prompt.slice(0, 200));
      assert.ok(prompt.includes('jittered backoff'), 'beacon from a granted room is missing');
      assert.equal(prompt.includes('credentials rotated'), false, 'beacon from an ungranted room leaked');
      assert.equal(prompt.includes('escalation for the boss'), false, 'room ACL ignored');
      assert.equal(prompt.includes('css color tweak'), false, 'irrelevant beacon was injected');
      assert.ok(prompt.endsWith('Investigate the scheduler retry regression'));

      // Grant secops → the next turn sees it; revoke → gone again (live membership per turn).
      runtime.bus.grantMembership('local-test', 'secops', 'backend-dev');
      await host.sendTurn('backend-dev', 'Investigate the scheduler retry regression');
      assert.ok((seen.at(-1) ?? '').includes('credentials rotated'));
      runtime.bus.revokeMembership('local-test', 'secops', 'backend-dev');
      await host.sendTurn('backend-dev', 'Investigate the scheduler retry regression');
      assert.equal((seen.at(-1) ?? '').includes('credentials rotated'), false);
      await host.stopAll();
    });

    await check('turn budget: env bounds the injected context (tokens + top-K); 0 disables; a failing provider never blocks the turn', async () => {
      assert.deepEqual(watercoolerTurnBudgetFromEnv({}), { maxTokens: 400, topK: 5 });
      assert.deepEqual(watercoolerTurnBudgetFromEnv({ AGENT_OS_WATERCOOLER_TURN_MAX_TOKENS: '9999', AGENT_OS_WATERCOOLER_TURN_TOP_K: '50' }), { maxTokens: 400, topK: 10 });
      assert.deepEqual(watercoolerTurnBudgetFromEnv({ AGENT_OS_WATERCOOLER_TURN_MAX_TOKENS: 'NaN', AGENT_OS_WATERCOOLER_TURN_TOP_K: '-3' }), { maxTokens: 400, topK: 5 });
      const bus = new WatercoolerBus();
      bus.grantMembership('L', 'general', 'a');
      for (let i = 0; i < 30; i += 1) {
        await bus.publishBeacon({ lobbyId: 'L', roomId: 'general', authorId: 'a', summary: `retry budget note ${i} ${'y'.repeat(200)}`, tags: ['retry'] });
      }
      const source = createBusWatercoolerTurnSource({ bus, lobbyId: 'L', memberId: 'a', listRoomIds: async () => [] });
      const small = await buildWatercoolerTurnContext({ source, taskText: 'retry budget', budget: watercoolerTurnBudgetFromEnv({ AGENT_OS_WATERCOOLER_TURN_MAX_TOKENS: '120', AGENT_OS_WATERCOOLER_TURN_TOP_K: '3' }) });
      assert.ok(small.beacons.length >= 1 && small.beacons.length <= 3);
      assert.ok(small.usedTokens <= 120, `usedTokens ${small.usedTokens}`);
      assert.ok(small.block.length <= 120 * 4 + WATERCOOLER_TURN_HEADER.length + 3 * 96);
      const off = await buildWatercoolerTurnContext({ source, taskText: 'retry budget', budget: watercoolerTurnBudgetFromEnv({ AGENT_OS_WATERCOOLER_TURN_MAX_TOKENS: '0' }) });
      assert.equal(off.block, '');
      const seen: string[] = [];
      const adapter = recordingAdapter(seen);
      const host = new MultiplexedAgentHost({
        stateFile: join(tmp, 'host2.json'),
        adapterFor: () => adapter,
        turnContext: async () => {
          throw new Error('provider down');
        },
      });
      await host.startSession({ slug: 'x', cwd: tmp });
      assert.equal((await host.sendTurn('x', 'plain turn')).ok, true);
      assert.equal(seen.at(-1), 'plain turn');
      await host.stopAll();
    });
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOTEMPTY' && code !== 'EBUSY' && code !== 'EPERM') throw err;
    }
  }
}

// ── C. real Panel ───────────────────────────────────────────────────────────

const panelStderrMap = new WeakMap<ChildProcess, string[]>();

function bootPanel(port: number, env: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', String(port)], {
    cwd: REPO_ROOT,
    env: { ...process.env, AGENT_OS_PANEL_NO_OPEN: '1', AGENT_OS_LOBBY_URL: '', XAI_API_KEY: '', ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const chunks: string[] = [];
  panelStderrMap.set(child, chunks);
  child.stderr?.on('data', (d: Buffer) => {
    chunks.push(d.toString('utf8'));
    if (chunks.length > 32) chunks.shift();
  });
  return child;
}

async function waitForPanel(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      const tail = (panelStderrMap.get(child) ?? []).join('').slice(-1200).trim();
      throw new Error(`Panel exited early with code ${child.exitCode}${tail ? `\n--- Panel stderr ---\n${tail}` : ''}`);
    }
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

async function waitForPortBindable(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolveBind) => {
      const srv = createNetServer();
      srv.once('error', () => resolveBind(false));
      srv.once('listening', () => {
        srv.close(() => resolveBind(true));
      });
      srv.listen(port, '127.0.0.1');
    });
    if (ok) return;
    await sleep(150);
  }
}

async function stopPanel(child: ChildProcess | null, port?: number): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  } else {
    child.kill('SIGTERM');
  }
  await new Promise<void>((done) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      done();
      return;
    }
    const t = setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      done();
    }, 8_000);
    child.once('exit', () => {
      clearTimeout(t);
      done();
    });
  });
  if (port) {
    await waitForPortBindable(port, 10_000);
    if (process.platform === 'win32') await sleep(250);
  }
}

async function panelSuite(tmp: string): Promise<void> {
  console.log('\n  C. Real Local Panel routes');
  const userDataDir = join(tmp, 'user-data');
  const agentTokenSecret = 'wc-agent-secret-for-tests-0123456789abcdef';
  const env = { AGENT_OS_USER_DATA_DIR: userDataDir, AGENT_OS_ACTIVE_WORKSPACE_DIR: join(tmp, 'ws'), AGENT_OS_WATERCOOLER_AGENT_TOKEN_SECRET: agentTokenSecret };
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

    await check('AC3 Local: agent-scoped recall route + Lobby MCP `watercooler_recall` return only the agent\'s granted rooms', async () => {
      // A real local agent registers on the Panel's local lobby socket.
      const client = new LobbyClient({
        lobbyUrl: `http://127.0.0.1:${port}`,
        lobbyId,
        register: { type: 'lobby-register', display_name: 'wc-backend', agent_role: 'backend' },
        heartbeatMs: 0,
        reconnect: false,
      });
      let agentId = '';
      client.onMessage((m) => {
        if (m.type === 'lobby-registered') agentId = m.agent_id;
      });
      await client.connect();
      try {
        await waitFor(() => Boolean(agentId), 10_000, 'local agent registration');
        const room = await api(port, 'POST', '/api/rooms', { room_id: 'secops', name: 'SecOps' });
        assert.ok(room.status === 201 || room.status === 200, room.text);
        assert.equal((await api(port, 'POST', wc(), { roomId: 'general', summary: 'payments retry fixed with idempotency keys', tags: ['payments'] })).status, 201);
        assert.equal((await api(port, 'POST', wc(), { roomId: 'secops', summary: 'payments retry secret rotated in vault', tags: ['payments'] })).status, 201);
        assert.equal((await api(port, 'POST', wc('/members'), { roomId: 'general', memberId: agentId, action: 'grant' })).status, 200);

        const token = deriveWatercoolerAgentToken(agentTokenSecret, agentId);
        const recall = (q: string, headers: Record<string, string>) => api(port, 'GET', `/api/watercooler/agent-recall?query=${encodeURIComponent(q)}`, undefined, headers);
        const agentHeaders = { Authorization: `Bearer ${token}`, 'X-Agent-OS-Agent-Id': agentId };
        const r1 = await recall('payments retry bug', agentHeaders);
        assert.equal(r1.status, 200, r1.text);
        assert.ok(r1.json.block.includes('idempotency keys'));
        assert.equal(r1.json.block.includes('secret rotated'), false, 'ungranted room leaked into the agent turn');
        assert.deepEqual(r1.json.rooms, ['general']);
        // A token for another agent id, a missing token, or unknown params are refused.
        assert.equal((await recall('payments', { Authorization: `Bearer ${token}`, 'X-Agent-OS-Agent-Id': 'someone-else' })).status, 401);
        assert.equal((await recall('payments', {})).status, 401);
        assert.equal((await api(port, 'GET', '/api/watercooler/agent-recall?query=x&memberId=local-operator', undefined, agentHeaders)).status, 400);
        // Grant secops → visible; via the REAL Lobby MCP tool over HTTP with the agent token.
        assert.equal((await api(port, 'POST', wc('/members'), { roomId: 'secops', memberId: agentId, action: 'grant' })).status, 200);
        const mcp = new LobbyMcpServer({
          lobbyId,
          agentId,
          workspace: REPO_ROOT,
          backend: createHttpLobbyMcpBackend(`http://127.0.0.1:${port}`, undefined, { watercoolerAgentToken: token }),
        });
        const listed = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
        assert.ok((listed?.result as { tools: Array<{ name: string }> }).tools.some((t) => t.name === 'watercooler_recall'));
        const call = await mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'watercooler_recall', arguments: { query: 'payments retry bug', top_k: 5 } } });
        const payload = JSON.parse((call?.result as { content: Array<{ text: string }> }).content[0].text);
        assert.equal(payload.informational_only, true, JSON.stringify(payload));
        assert.deepEqual(new Set(payload.beacons.map((b: { roomId: string }) => b.roomId)), new Set(['general', 'secops']));
        // Same tool under the Codex runtime: the real Codex CLI adapter launches the REAL Lobby MCP
        // server through a fake `codex` on PATH that scrubs MCP env exactly like Codex does.
        if (process.platform === 'win32') {
          console.log('    (codex leg skipped on Windows: the fake codex is a POSIX shell shim)');
        } else {
          const codexDir = join(tmp, 'codex-mcp');
          const binDir = installFakeCodex(codexDir);
          const codexLog = join(codexDir, 'codex.log');
          const savedPath = process.env.PATH;
          process.env.PATH = `${binDir}${delimiter}${savedPath ?? ''}`;
          try {
            const adapter = new CodexCliAdapter();
            const handle = await adapter.startAgent({
              cwd: REPO_ROOT,
              env: {
                FAKE_CODEX_LOG: codexLog,
                FAKE_CODEX_MCP_CALL: JSON.stringify({ name: 'watercooler_recall', arguments: { query: 'payments retry bug', top_k: 5 } }),
              },
              // Exactly the shape the Panel gives multiplexed agents (agent-os-panel-server startAgent).
              mcpServers: {
                'agent-os-lobby': {
                  command: process.execPath,
                  args: [TSX_CLI, LOBBY_MCP_SERVER, '--stdio', '--lobby-url', `http://localhost:${port}`, '--lobby-id', lobbyId, '--agent-id', agentId, '--agent-role', 'backend', '--workspace', REPO_ROOT],
                  env: { AGENT_OS_WATERCOOLER_AGENT_TOKEN: token },
                },
              },
            });
            await adapter.sendInput(handle, { type: 'user', content: 'use the watercooler' });
            const events: RuntimeEvent[] = [];
            for await (const e of adapter.readOutput(handle)) events.push(e);
            await adapter.stopAgent(handle);
            assert.ok(!events.some((e) => e.type === 'error'), JSON.stringify(events));
            const [entry] = readFakeCodexLog(codexLog);
            assert.ok(entry, 'fake codex ran');
            assert.ok(!entry.argv.some((a) => a.includes(token)), 'the agent token never rides on the codex argv');
            assert.ok(entry.argv.includes('mcp_servers.agent-os-lobby.env_vars=["AGENT_OS_WATERCOOLER_AGENT_TOKEN"]'), entry.argv.join(' '));
            const mcpResult = entry.mcp[0]?.response?.result;
            assert.ok(mcpResult && !mcpResult.isError, JSON.stringify(entry.mcp));
            const viaCodex = JSON.parse(mcpResult!.content![0].text);
            assert.equal(viaCodex.informational_only, true);
            assert.equal(viaCodex.agent_id, agentId);
            assert.deepEqual(new Set(viaCodex.beacons.map((b: { roomId: string }) => b.roomId)), new Set(['general', 'secops']));
          } finally {
            process.env.PATH = savedPath;
          }
        }
        // Revoke secops → gone on the very next call (no cached access).
        assert.equal((await api(port, 'POST', wc('/members'), { roomId: 'secops', memberId: agentId, action: 'revoke' })).status, 200);
        const r2 = await recall('payments retry bug', agentHeaders);
        assert.equal(r2.json.block.includes('secret rotated'), false);
        // Without an agent credential the MCP tool is unavailable (never falls back to the operator view).
        const anonMcp = new LobbyMcpServer({ lobbyId, agentId, workspace: REPO_ROOT, backend: createHttpLobbyMcpBackend(`http://127.0.0.1:${port}`) });
        const denied = await anonMcp.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'watercooler_recall', arguments: { query: 'payments' } } });
        assert.equal((denied?.result as { isError?: boolean }).isError, true);
      } finally {
        client.close();
      }
    });

    await check('Local Mode bus persists across a Panel restart (same user-data dir & port)', async () => {
      await stopPanel(panel, port);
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

  // Swarm Mode: Panel connected to a remote lobby proxies to the lobby-server route with ITS OWN
  // lobby session. Requests use the exact shape the Workbench UI sends (`fetchJson`: Accept, plus
  // Content-Type and a same-origin Origin on POST) — never an Authorization header.
  const store = new InMemoryLobbyStore();
  await store.createLobby(lobby('swarm-1', 'did:owner'));
  await store.addMember(member('swarm-1', 'did:owner', 'owner', 'active'));
  await store.createLobby(lobby('swarm-2', 'did:other'));
  await store.addMember(member('swarm-2', 'did:other', 'owner', 'active'));
  const lobbyPort = await getFreePort();
  const lobbyServer = await startLobbyServer({ port: lobbyPort, store, autoDefaultLobby: false });
  const swarmPort = await getFreePort();
  const swarmEnv = {
    AGENT_OS_USER_DATA_DIR: join(tmp, 'user-data-swarm'),
    AGENT_OS_ACTIVE_WORKSPACE_DIR: join(tmp, 'ws'),
    AGENT_OS_LOBBY_URL: `http://127.0.0.1:${lobbyPort}`,
    AGENT_OS_LOBBY_ID: 'swarm-1',
    AGENT_OS_LOBBY_SESSION_TOKEN: issueSessionToken('did:owner', 'swarm-1'),
  };
  const uiGet = (path: string) => api(swarmPort, 'GET', path, undefined, { Accept: 'application/json' });
  const uiPost = (path: string, body: unknown) =>
    api(swarmPort, 'POST', path, body, { Accept: 'application/json', Origin: `http://127.0.0.1:${swarmPort}` });
  const swarmPanel = bootPanel(swarmPort, swarmEnv);
  try {
    await waitForPanel(swarmPort, swarmPanel);
    await check('Swarm Mode (bug 7): the UI request shape works — the Panel authenticates with its own lobby session', async () => {
      const ctx = await uiGet('/api/watercooler/context');
      assert.equal(ctx.json.mode, 'swarm');
      assert.equal(ctx.json.panelSession, true);
      assert.equal(JSON.stringify(ctx.json).includes(swarmEnv.AGENT_OS_LOBBY_SESSION_TOKEN), false, 'token leaked to the browser');
      const path = '/api/v1/agent-lobby/lobbies/swarm-1/watercooler';
      const rooms = await uiGet(`${path}/rooms?page=1&page_size=200`);
      assert.equal(rooms.status, 200, rooms.text);
      assert.deepEqual(rooms.json.data.map((r: { roomId: string }) => r.roomId), ['general']);
      const posted = await uiPost(path, { roomId: 'general', summary: 'via swarm proxy with the panel session', tags: ['swarm'] });
      assert.equal(posted.status, 201, posted.text);
      assert.equal(posted.json.beacon.authorId, 'did:owner');
      const list = await uiGet(`${path}?roomId=general&page=1&page_size=20`);
      assert.equal(list.status, 200, list.text);
      assert.ok(list.json.data.some((b: InsightBeacon) => b.summary === 'via swarm proxy with the panel session'));
      const recall = await uiGet(`${path}?roomId=general&page=1&page_size=20&query=swarm%20proxy`);
      assert.equal(recall.status, 200, recall.text);
      // The remote lobby really holds it (status codes and member table are the lobby's).
      const direct = await api(lobbyPort, 'GET', `${path}?roomId=general`, undefined, { Authorization: `Bearer ${issueSessionToken('did:owner', 'swarm-1')}` });
      assert.ok(direct.json.data.some((b: InsightBeacon) => b.summary === 'via swarm proxy with the panel session'));
    });

    await check('Swarm Mode precedence: a caller-supplied Bearer wins; the Panel token is never sent to another lobby id', async () => {
      const path = '/api/v1/agent-lobby/lobbies/swarm-1/watercooler';
      const outsider = await api(swarmPort, 'GET', `${path}?roomId=general`, undefined, { Authorization: `Bearer ${issueSessionToken('did:stranger', 'swarm-1')}` });
      assert.equal(outsider.status, 403, outsider.text);
      assert.equal(outsider.json.code, WATERCOOLER_ACL_ISOLATED_CODE);
      const other = await uiGet('/api/v1/agent-lobby/lobbies/swarm-2/watercooler?roomId=general');
      assert.equal(other.status, 401, 'Panel session for swarm-1 must not be sent for swarm-2');
      const members = await uiPost(`${path}/members`, { roomId: 'general', memberId: 'x', action: 'grant' });
      assert.equal(members.status, 409);
      const agentRecall = await uiGet('/api/watercooler/agent-recall?query=x');
      assert.equal(agentRecall.status, 409, 'Swarm agents recall from the lobby with their own session');
    });
  } finally {
    await stopPanel(swarmPanel);
    await lobbyServer.close();
  }
}

// ── E. AC3 legacy Local Mode: per-agent relay processes ─────────────────────

async function legacyRelaySuite(tmp: string): Promise<void> {
  console.log('\n  E. AC3 legacy Local Mode (AGENT_OS_MULTIPLEX_AGENTS=0 per-agent relay processes)');
  if (process.platform === 'win32') {
    console.log('  - skipped on Windows: the fake codex runtime is a POSIX shell shim');
    return;
  }
  const dir = join(tmp, 'legacy');
  const binDir = installFakeCodex(dir);
  const codexLog = join(dir, 'codex.log');
  const agentTokenSecret = 'wc-legacy-agent-secret-0123456789abcdef';
  const port = await getFreePort();
  const relayPortBase = await getFreePort();
  const env = {
    AGENT_OS_USER_DATA_DIR: join(dir, 'user-data'),
    AGENT_OS_ACTIVE_WORKSPACE_DIR: join(dir, 'ws'),
    AGENT_OS_WATERCOOLER_AGENT_TOKEN_SECRET: agentTokenSecret,
    AGENT_OS_MULTIPLEX_AGENTS: '0',
    AGENT_OS_RUNTIME: 'codex-cli',
    AGENT_OS_AGENT_RELAY_PORT_BASE: String(relayPortBase),
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    FAKE_CODEX_LOG: codexLog,
  };
  const panel = bootPanel(port, env);
  let slug = '';
  let operator: LobbyClient | null = null;
  try {
    await waitForPanel(port, panel);
    const ctx = await api(port, 'GET', '/api/watercooler/context');
    const lobbyId = String(ctx.json.lobbyId);
    const wc = (qs = '') => `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/watercooler${qs}`;
    const agents = await api(port, 'GET', '/api/agents');
    // The first discovered agent gets relay port = AGENT_OS_AGENT_RELAY_PORT_BASE + 0 (a free port).
    slug = String(agents.json.agents?.[0]?.slug ?? '');
    assert.ok(slug, agents.text);

    // An operator-side participant to talk to the agent over the local lobby socket.
    operator = new LobbyClient({
      lobbyUrl: `http://127.0.0.1:${port}`,
      lobbyId,
      register: { type: 'lobby-register', display_name: 'wc-legacy-operator', participant_type: 'human' },
      heartbeatMs: 0,
      reconnect: false,
    });
    let operatorId = '';
    operator.onMessage((m) => {
      if (m.type === 'lobby-registered') operatorId = m.agent_id;
    });
    await operator.connect();
    await waitFor(() => Boolean(operatorId), 10_000, 'operator registration');

    let memberId = '';
    await check('legacy spawn: the per-agent relay joins the local lobby with the runtime from a fake `codex` on PATH', async () => {
      const started = await api(port, 'POST', '/api/agents/start', { slug, runtime: 'codex-cli' });
      assert.equal(started.status, 200, started.text);
      assert.notEqual(started.json.mode, 'multiplexed');
      const deadline = Date.now() + 90_000;
      while (!memberId && Date.now() < deadline) {
        const roster = await api(port, 'GET', `/api/v1/agent-lobby/lobbies/${encodeURIComponent(lobbyId)}/agents`);
        const row = (roster.json.agents ?? []).find((a: { display_name: string; agent_role?: string }) => a.display_name === slug && a.agent_role === slug);
        if (row) memberId = String(row.agent_id);
        else await sleep(250);
      }
      assert.ok(memberId, 'legacy relay registered on the local lobby');
      assert.notEqual(memberId, slug, 'legacy relays get a lobby-assigned member id');
    });
    if (!memberId) return;

    const room = await api(port, 'POST', '/api/rooms', { room_id: 'legacy-ops', name: 'Legacy Ops' });
    assert.ok(room.status === 201 || room.status === 200, room.text);
    assert.equal((await api(port, 'POST', wc(), { roomId: 'general', summary: 'checkout latency fixed by caching tax tables', tags: ['checkout'] })).status, 201);
    assert.equal((await api(port, 'POST', wc(), { roomId: 'legacy-ops', summary: 'checkout latency private ops escalation note', tags: ['checkout'] })).status, 201);
    assert.equal((await api(port, 'POST', wc('/members'), { roomId: 'general', memberId, action: 'grant' })).status, 200);

    await check('agent-recall binds a legacy principal only to ITS relay\'s lobby member (403 otherwise)', async () => {
      const token = deriveWatercoolerAgentToken(agentTokenSecret, slug);
      const recall = (lobbyAgentId: string) =>
        api(port, 'GET', '/api/watercooler/agent-recall?query=checkout%20latency', undefined, {
          Authorization: `Bearer ${token}`,
          'X-Agent-OS-Agent-Id': slug,
          'X-Agent-OS-Lobby-Agent-Id': lobbyAgentId,
        });
      const own = await recall(memberId);
      assert.equal(own.status, 200, own.text);
      assert.equal(own.json.agentId, memberId);
      assert.ok(own.json.block.includes('caching tax tables'));
      assert.equal(own.json.block.includes('private ops'), false);
      const foreign = await recall(operatorId);
      assert.equal(foreign.status, 403, foreign.text);
      assert.equal(foreign.json.code, 'WATERCOOLER_AGENT_BINDING_DENIED');
      const forged = await api(port, 'GET', '/api/watercooler/agent-recall?query=checkout', undefined, {
        Authorization: `Bearer ${deriveWatercoolerAgentToken('not-the-panel-secret-0123456789abcdef', slug)}`,
        'X-Agent-OS-Agent-Id': slug,
        'X-Agent-OS-Lobby-Agent-Id': memberId,
      });
      assert.equal(forged.status, 401);
    });

    // The relay may run other turns too (e.g. as auto-appointed Boss on broadcast system messages),
    // so match the runtime invocation by the exact directed message rather than by position.
    const promptFor = async (content: string): Promise<FakeCodexLogEntry> => {
      operator!.send({ type: 'lobby-message', to_agent_id: memberId, message_type: 'chat', content });
      const marker = `Lobby message from ${operatorId}:\n${content}`;
      const find = () => readFakeCodexLog(codexLog).find((e) => e.prompt.includes(marker));
      await waitFor(() => Boolean(find()), 90_000, `legacy relay turn for "${content}"`);
      return find()!;
    };

    await check('legacy relay turn carries top-K beacons from the agent\'s granted rooms only; the token never reaches the runtime', async () => {
      const entry = await promptFor('checkout latency regression again?');
      assert.ok(entry.prompt.includes(WATERCOOLER_TURN_HEADER), entry.prompt.slice(0, 400));
      assert.ok(entry.prompt.includes('caching tax tables'));
      assert.equal(entry.prompt.includes('private ops escalation'), false, 'ungranted room leaked into a legacy agent turn');
      assert.equal(entry.envHasWatercoolerToken, false, 'the relay strips its Watercooler token before spawning the runtime');
      assert.ok(!entry.argv.some((a) => a.includes(deriveWatercoolerAgentToken(agentTokenSecret, slug))));
    });

    await check('legacy relay: a grant made between turns is visible on the very next turn', async () => {
      assert.equal((await api(port, 'POST', wc('/members'), { roomId: 'legacy-ops', memberId, action: 'grant' })).status, 200);
      const entry = await promptFor('checkout latency escalation status?');
      assert.ok(entry.prompt.includes('private ops escalation'), entry.prompt.slice(0, 600));
      assert.ok(entry.prompt.includes('caching tax tables'));
    });
  } finally {
    if (slug) await api(port, 'POST', '/api/agents/stop', { slug }).catch(() => undefined);
    operator?.close();
    await stopPanel(panel);
  }
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-watercooler — Sprint 37.4.0 Agentic Watercooler isolation, signatures & live revocation');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-watercooler-'));
  try {
    await unitSuite(tmp);
    await lobbySuite();
    await streamHardeningSuite(tmp);
    await turnContextSuite();
    await panelSuite(tmp);
    await legacyRelaySuite(tmp);
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOTEMPTY' && code !== 'EBUSY' && code !== 'EPERM') throw err;
    }
  }
  console.log(`\nverify-phase37-watercooler: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
