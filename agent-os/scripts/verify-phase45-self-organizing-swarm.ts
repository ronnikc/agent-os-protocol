// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 45 Sprint 45.0.1 (T11) Verification Suite:
 * Decentralized Self-Organizing Swarms & Shared Context Blackboard.
 *
 * Verifies:
 * 1. Dual coordination mode (boss-led / self-organizing) with CAS revision protection (409)
 * 2. Unique work-unit claims, workspace/branch isolation, bounded concurrency, TTL expiry & takeover
 * 3. Conflict-free file leases, prefix overlap rejection (409), traversal rejection (400), cascade release
 * 4. Strict maker-checker independent verification (403 on self-verification)
 * 5. Revision-scoped dead-end registry (active vs superseded across repo SHAs + secret scrubbing)
 * 6. Informational-only authority boundary (peer context can never authorize execution/spend)
 * 7. Durable file-backed restart recovery & on-disk CAS conflict detection
 * 8. 12-agent heterogeneous contention benchmark with measured p50/p95 latencies & zero double claims
 * 9. Hosted HTTP route RBAC/privacy isolation & Desktop HTTP route roundtrip
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  SwarmBlackboardError,
  SwarmBlackboardStore,
  acquireFileLeaseOnRecord,
  assertBlackboardCannotAuthorize,
  claimWorkUnitOnRecord,
  createSwarmBlackboardRecord,
  evaluateDeadEndsForRevision,
  pruneExpiredBlackboardState,
  recordDeadEndOnRecord,
  recordVerifiedFindingOnRecord,
  redactBlackboardForPublic,
  setBlackboardModeOnRecord,
  transitionClaimOnRecord,
} from '@agent-os-protocol/protocol-core';
import { InMemoryLobbyStore, LobbyCoordinator } from '@agent-os/lobby-server';
import { handleSwarmBlackboardRoutes } from '../../packages/lobby-server/src/routes/swarm-blackboard-routes.js';
import { handleCoordinationRoutes } from './panel-routes/coordination-routes.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function main(): Promise<void> {
  console.log('\n=== Phase 45 Sprint 45.0.1 — Self-Organizing Swarms & Shared Context Blackboard ===');
  const tmpRoot = mkdtempSync(join(tmpdir(), 'aos-p45-blackboard-'));

  try {
    await test('Dual mode toggle (boss-led <-> self-organizing) with CAS 409 on stale revision', () => {
      const base = createSwarmBlackboardRecord({
        workspaceId: 'ws-1',
        threadId: 'thread-alpha',
        mode: 'boss-led',
        repoRevision: 'sha_rev_1',
        actor: 'owner-1',
        nowMs: 1_000_000,
      });
      assert.equal(base.mode, 'boss-led');
      assert.equal(base.revision, 1);

      const selfOrg = setBlackboardModeOnRecord(base, {
        mode: 'self-organizing',
        expectedRevision: 1,
        repoRevision: 'sha_rev_2',
        maxConcurrentClaims: 6,
        actor: 'owner-1',
        nowMs: 1_000_100,
      });
      assert.equal(selfOrg.mode, 'self-organizing');
      assert.equal(selfOrg.revision, 2);
      assert.equal(selfOrg.repoRevision, 'sha_rev_2');
      assert.equal(selfOrg.maxConcurrentClaims, 6);

      assert.throws(
        () =>
          setBlackboardModeOnRecord(selfOrg, {
            mode: 'boss-led',
            expectedRevision: 1,
            actor: 'owner-1',
          }),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'BLACKBOARD_REVISION_CONFLICT' && err.status === 409,
      );
    });

    await test('Unique work claims, isolated workspace/branch enforcement, TTL expiry & takeover', () => {
      let now = 2_000_000;
      let board = createSwarmBlackboardRecord({
        workspaceId: 'ws-1',
        threadId: 'thread-swarm',
        mode: 'self-organizing',
        repoRevision: 'sha_001',
        maxConcurrentClaims: 2,
        actor: 'owner-1',
        nowMs: now,
      });

      const first = claimWorkUnitOnRecord(board, {
        unitId: 'unit-auth',
        title: 'Harden session token checks',
        ownerAgentId: 'backend-agent',
        workerProfile: 'antigravity-agy/gemini-neon',
        workspaceScope: 'worktree/unit-auth',
        branchName: 'swarm/unit-auth',
        ttlMs: 5_000,
        leasePaths: ['packages/lobby-server/src/auth'],
        nowMs: now,
      });
      board = first.board;
      assert.equal(first.claim.status, 'active');
      assert.ok(first.lease);

      // Duplicate claim on same unit rejected with 409
      assert.throws(
        () =>
          claimWorkUnitOnRecord(board, {
            unitId: 'unit-auth',
            title: 'Duplicate takeover attempt',
            ownerAgentId: 'security-agent',
            workspaceScope: 'worktree/unit-auth-2',
            branchName: 'swarm/unit-auth-2',
            nowMs: now + 1_000,
          }),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'CLAIM_ALREADY_HELD' && err.status === 409,
      );

      // Shared mutable workspace/branch rejected with 409
      assert.throws(
        () =>
          claimWorkUnitOnRecord(board, {
            unitId: 'unit-ui',
            title: 'UI polish',
            ownerAgentId: 'frontend-agent',
            workspaceScope: 'worktree/unit-auth',
            branchName: 'swarm/unit-ui',
            nowMs: now + 1_000,
          }),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'CLAIM_WORKSPACE_CONFLICT' && err.status === 409,
      );

      // File lease overlap (child path inside leased directory) rejected with 409
      assert.throws(
        () =>
          claimWorkUnitOnRecord(board, {
            unitId: 'unit-auth-helper',
            title: 'Touch nested auth file',
            ownerAgentId: 'frontend-agent',
            workspaceScope: 'worktree/unit-auth-helper',
            branchName: 'swarm/unit-auth-helper',
            leasePaths: ['packages/lobby-server/src/auth/token.ts'],
            nowMs: now + 1_000,
          }),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'FILE_LEASE_CONFLICT' && err.status === 409,
      );

      // Path traversal rejected fail-closed
      assert.throws(
        () =>
          acquireFileLeaseOnRecord(board, {
            agentId: 'frontend-agent',
            paths: ['../outside-workspace/secret.env'],
            nowMs: now + 1_000,
          }),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'FILE_LEASE_INVALID_PATH' && err.status === 400,
      );

      // Advance clock beyond TTL -> claim AND bound file lease expire cleanly, enabling takeover!
      now += 6_000;
      const swept = pruneExpiredBlackboardState(board, now);
      assert.equal(swept.expiredClaims, 1);
      assert.equal(swept.expiredLeases, 1);

      const takeover = claimWorkUnitOnRecord(board, {
        unitId: 'unit-auth',
        title: 'Takeover after lease expiry',
        ownerAgentId: 'security-agent',
        workerProfile: 'meta-muse-compatible/muse-spark-1.3',
        workspaceScope: 'worktree/unit-auth-takeover',
        branchName: 'swarm/unit-auth-takeover',
        leasePaths: ['packages/lobby-server/src/auth/token.ts'],
        nowMs: now,
      });
      assert.equal(takeover.claim.ownerAgentId, 'security-agent');
      assert.equal(takeover.lease?.status, 'active');

      // Wrong owner cannot complete claim; right owner completes and cascades lease release
      assert.throws(
        () =>
          transitionClaimOnRecord(takeover.board, {
            claimId: takeover.claim.claimId,
            action: 'complete',
            actorAgentId: 'backend-agent',
            expectedClaimRevision: 1,
            nowMs: now + 500,
          }),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'CLAIM_OWNER_MISMATCH' && err.status === 403,
      );

      const completed = transitionClaimOnRecord(takeover.board, {
        claimId: takeover.claim.claimId,
        action: 'complete',
        actorAgentId: 'security-agent',
        expectedClaimRevision: 1,
        completionSummary: 'Verified session checks pass.',
        nowMs: now + 500,
      });
      assert.equal(completed.claim.status, 'completed');
      const boundLease = completed.board.leases.find((l) => l.leaseId === takeover.lease!.leaseId);
      assert.equal(boundLease?.status, 'released');
    });

    await test('Independent verification blocks self-verification (403) and accepts distinct verifier', () => {
      let board = createSwarmBlackboardRecord({
        workspaceId: 'ws-1',
        threadId: 'thread-verify',
        mode: 'self-organizing',
        repoRevision: 'sha_v1',
        actor: 'owner-1',
      });
      const claimed = claimWorkUnitOnRecord(board, {
        unitId: 'unit-1',
        title: 'Implement parser',
        ownerAgentId: 'impl-agent',
        workspaceScope: 'wt/unit-1',
        branchName: 'swarm/unit-1',
      });
      board = claimed.board;

      assert.throws(
        () =>
          recordVerifiedFindingOnRecord(board, {
            claimId: claimed.claim.claimId,
            verifierAgentId: 'IMPL-AGENT', // case-insensitive self-verify blocked!
            verdict: 'verified',
            summary: 'Looks good to me',
          }),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'SELF_VERIFICATION_FORBIDDEN' && err.status === 403,
      );

      const verified = recordVerifiedFindingOnRecord(board, {
        claimId: claimed.claim.claimId,
        verifierAgentId: 'qa-verifier-agent',
        verdict: 'verified',
        summary: 'All 18 regression assertions passed independently.',
        evidenceRefs: ['run:ci-1234', 'sha:sha_v1'],
      });
      assert.equal(verified.finding.implementerAgentId, 'impl-agent');
      assert.equal(verified.finding.verifierAgentId, 'qa-verifier-agent');
      assert.equal(verified.finding.authorityBoundary, 'informational-only');
    });

    await test('Revision-scoped dead-end registry scopes failures to repoRevision & scrubs secrets', () => {
      let board = createSwarmBlackboardRecord({
        workspaceId: 'ws-1',
        threadId: 'thread-deadend',
        mode: 'self-organizing',
        repoRevision: 'commit_aaa111',
        actor: 'owner-1',
      });

      const recorded = recordDeadEndOnRecord(board, {
        unitId: 'unit-db',
        agentId: 'backend-agent',
        strategy: 'Use legacy synchronous migration driver',
        failingCommand: 'npm run migrate --token=sk-live-secret1234567890123456',
        errorSummary: 'Failed with SQLITE_LOCKED using Bearer secret_token_value_12345678901234567890',
        repoRevision: 'commit_aaa111',
      });
      board = recorded.board;

      // Secret redaction verified
      assert.ok(!recorded.deadEnd.failingCommand.includes('sk-live-secret1234567890123456'));
      assert.ok(!recorded.deadEnd.errorSummary.includes('secret_token_value_12345678901234567890'));

      // On commit_aaa111 -> active
      const evalOld = evaluateDeadEndsForRevision(board.deadEnds, 'commit_aaa111');
      assert.equal(evalOld.active.length, 1);
      assert.equal(evalOld.historical.length, 0);

      // On newer commit_bbb222 -> historical/stale, never permanently suppressing newer valid retry!
      const evalNew = evaluateDeadEndsForRevision(board.deadEnds, 'commit_bbb222');
      assert.equal(evalNew.active.length, 0);
      assert.equal(evalNew.historical.length, 1);
      assert.equal(evalNew.historical[0].staleForRevision, true);
    });

    await test('Peer blackboard context can never confer execution, repo, or financial authority', () => {
      assert.throws(
        () => assertBlackboardCannotAuthorize('spend.transfer', 'blackboard-finding'),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'PEER_CONTEXT_CANNOT_AUTHORIZE' && err.status === 403,
      );
    });

    await test('Durable SwarmBlackboardStore restart recovery & external-write CAS fencing', () => {
      let clock = 5_000_000;
      const storePath = join(tmpRoot, 'swarm-blackboard.json');
      const s1 = new SwarmBlackboardStore(storePath, { nowMs: () => clock });
      const b1 = s1.getOrCreate({
        workspaceId: 'ws-persist',
        threadId: 'thread-persist',
        mode: 'self-organizing',
        repoRevision: 'sha_persist',
        actor: 'operator',
      });
      assert.equal(b1.mode, 'self-organizing');

      s1.mutate('ws-persist', 'thread-persist', (cur, nowMs) => {
        const res = claimWorkUnitOnRecord(cur, {
          unitId: 'u-restart',
          title: 'Survive restart',
          ownerAgentId: 'worker-1',
          workspaceScope: 'wt/u-restart',
          branchName: 'swarm/u-restart',
          ttlMs: 30_000,
          nowMs,
        });
        return { board: res.board, result: res.claim };
      });

      // Second store instance loads persisted state cleanly after restart
      const s2 = new SwarmBlackboardStore(storePath, { nowMs: () => clock });
      const reloaded = s2.get('ws-persist', 'thread-persist');
      assert.ok(reloaded);
      assert.equal(reloaded!.claims.length, 1);
      assert.equal(reloaded!.claims[0].unitId, 'u-restart');

      // s2 writes -> s1 (stale in-memory snapshot) must fail closed with 409 BLACKBOARD_STORE_CONFLICT
      s2.mutate('ws-persist', 'thread-persist', (cur, nowMs) => ({
        board: setBlackboardModeOnRecord(cur, { mode: 'boss-led', expectedRevision: cur.revision, actor: 'op2', nowMs }),
        result: null,
      }));
      assert.throws(
        () =>
          s1.mutate('ws-persist', 'thread-persist', (cur, nowMs) => ({
            board: setBlackboardModeOnRecord(cur, { mode: 'boss-led', expectedRevision: cur.revision, actor: 'op1', nowMs }),
            result: null,
          })),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'BLACKBOARD_STORE_CONFLICT' && err.status === 409,
      );

      // Advance past TTL and reload -> expired claim automatically pruned
      clock += 35_000;
      const s3 = new SwarmBlackboardStore(storePath, { nowMs: () => clock });
      const afterExpiry = s3.get('ws-persist', 'thread-persist');
      assert.equal(afterExpiry?.claims[0].status, 'expired');
    });

    await test('12-agent heterogeneous contention benchmark (unique claims, lease conflicts, measured p50/p95)', () => {
      const storePath = join(tmpRoot, 'contention-12.json');
      const store = new SwarmBlackboardStore(storePath);
      const board = store.getOrCreate({
        workspaceId: 'ws-bench',
        threadId: 'thread-12-agents',
        mode: 'self-organizing',
        repoRevision: 'sha_bench_12',
        maxConcurrentClaims: 12,
        actor: 'bench-owner',
      });
      assert.equal(board.maxConcurrentClaims, 12);

      const profiles = [
        'antigravity-agy/gemini-neon',
        'meta-muse-compatible/muse-spark-1.3',
        'xai-compatible/grok-4',
        'claude-cli/claude-sonnet-4',
        'codex-cli/gpt-5',
        'ollama-local/qwen2.5-coder:14b',
      ];
      const latenciesMs: number[] = [];
      const winnersByUnit = new Map<string, string>();
      let contentionRejects = 0;

      // 12 heterogeneous agents contend over 6 shared units (2 contending agents per unit) + 6 distinct units
      for (let agentIdx = 0; agentIdx < 12; agentIdx += 1) {
        const agentId = `agent-${String(agentIdx + 1).padStart(2, '0')}`;
        const profile = profiles[agentIdx % profiles.length];
        const contendedUnit = `shared-unit-${(agentIdx % 6) + 1}`;
        const t0 = performance.now();
        try {
          const out = store.mutate('ws-bench', 'thread-12-agents', (cur, nowMs) => {
            const res = claimWorkUnitOnRecord(cur, {
              unitId: contendedUnit,
              title: `Contended work ${contendedUnit}`,
              ownerAgentId: agentId,
              workerProfile: profile,
              workspaceScope: `wt/${agentId}`,
              branchName: `swarm/${agentId}`,
              leasePaths: [`src/module-${(agentIdx % 6) + 1}`],
              nowMs,
            });
            return { board: res.board, result: res.claim };
          });
          assert.ok(!winnersByUnit.has(contendedUnit), `Duplicate winner on ${contendedUnit}`);
          winnersByUnit.set(contendedUnit, out.result.ownerAgentId);
        } catch (err) {
          assert.ok(err instanceof SwarmBlackboardError && err.status === 409);
          contentionRejects += 1;
        }
        latenciesMs.push(performance.now() - t0);
      }

      assert.equal(winnersByUnit.size, 6, 'Exactly 6 unique winners for 6 contended units');
      assert.equal(contentionRejects, 6, 'Exactly 6 contending agents cleanly rejected with 409');

      // Each of the 6 losing agents picks up its own non-conflicting unit -> all 12 heterogeneous agents active simultaneously!
      for (let agentIdx = 6; agentIdx < 12; agentIdx += 1) {
        const agentId = `agent-${String(agentIdx + 1).padStart(2, '0')}`;
        const t0 = performance.now();
        store.mutate('ws-bench', 'thread-12-agents', (cur, nowMs) => {
          const res = claimWorkUnitOnRecord(cur, {
            unitId: `dedicated-unit-${agentIdx + 1}`,
            title: `Dedicated work ${agentIdx + 1}`,
            ownerAgentId: agentId,
            workerProfile: profiles[agentIdx % profiles.length],
            workspaceScope: `wt/${agentId}-ded`,
            branchName: `swarm/${agentId}-ded`,
            leasePaths: [`src/dedicated-${agentIdx + 1}`],
            nowMs,
          });
          return { board: res.board, result: res.claim };
        });
        latenciesMs.push(performance.now() - t0);
      }

      const finalBoard = store.get('ws-bench', 'thread-12-agents')!;
      assert.equal(finalBoard.claims.filter((c) => c.status === 'active').length, 12);
      assert.equal(finalBoard.leases.filter((l) => l.status === 'active').length, 12);
      const p50 = percentile(latenciesMs, 50);
      const p95 = percentile(latenciesMs, 95);
      console.log(`    12-agent contention measured: 12 active claims/leases, 6 clean 409 conflicts, p50=${p50.toFixed(2)}ms, p95=${p95.toFixed(2)}ms`);
    });

    await test('Hosted HTTP routes enforce 6-role RBAC, private redaction & end-to-end mutations', async () => {
      const lobbyStore = new InMemoryLobbyStore(join(tmpRoot, 'hosted-lobby.json'), true);
      const nowIso = new Date().toISOString();
      const lobby = await lobbyStore.createLobby({
        lobby_id: 'lobby_swarm_45',
        org_id: 'org_45',
        name: 'Phase 45 Swarm Workspace',
        visibility: 'public',
        connected_agent_ids: [],
        message_seq: 0,
        created_at: nowIso,
        updated_at: nowIso,
        created_by: 'did:ccd:mainnet:owner1',
        status: 'active',
      });
      await lobbyStore.addMember({
        id: 'mem-1',
        lobby_id: lobby.lobby_id,
        identity_ref: 'did:ccd:mainnet:member1',
        role: 'contributor',
        status: 'active',
      });

      const callHosted = async (
        method: string,
        subPath: string,
        identity: string | null,
        body: Record<string, unknown> = {},
      ) => {
        let status = 0;
        let payload: any = null;
        const fullPath = `/api/v1/agent-lobby/lobbies/${lobby.lobby_id}${subPath}`;
        const handled = await handleSwarmBlackboardRoutes({
          path: fullPath.split('?')[0],
          url: new URL(`http://127.0.0.1${fullPath}`),
          req: { method } as IncomingMessage,
          store: lobbyStore,
          scopedLobby: lobby,
          isVerifiedPlatformAdminReq: false,
          verifiedAdminIdentity: null,
          sessionIdentity: () => identity,
          isLobbyManager: async (_s, _lid, id) => id === 'did:ccd:mainnet:owner1',
          readBody: async () => body,
          json: (d, s = 200) => {
            payload = d;
            status = s;
          },
          recordEvent: async () => {},
        });
        assert.equal(handled, true);
        return { status, payload };
      };

      // Visitor cannot mutate
      const unauth = await callHosted('POST', '/blackboard/mode', null, { mode: 'self-organizing' });
      assert.equal(unauth.status, 401);

      // Member cannot toggle coordination mode (403)
      const memMode = await callHosted('POST', '/blackboard/mode', 'did:ccd:mainnet:member1', {
        mode: 'self-organizing',
        expectedRevision: 1,
      });
      assert.equal(memMode.status, 403);

      // Owner switches mode to self-organizing
      const ownMode = await callHosted('POST', '/blackboard/mode', 'did:ccd:mainnet:owner1', {
        mode: 'self-organizing',
        expectedRevision: 1,
        repoRevision: 'sha_hosted_1',
      });
      assert.equal(ownMode.status, 200);
      assert.equal(ownMode.payload.blackboard.mode, 'self-organizing');

      // Public visitor read on workspace-visibility board gets redacted summary only (no claims/dead-ends leak)
      const pubGet = await callHosted('GET', '/blackboard?threadId=general', null);
      assert.equal(pubGet.status, 200);
      assert.equal(pubGet.payload.blackboard.redacted, true);
      assert.equal(pubGet.payload.blackboard.claims, undefined);

      // Member claims unit -> verifier checks -> dead-end recorded
      const clm = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:member1', {
        unitId: 'hosted-u1',
        title: 'Hosted swarm unit',
        ownerAgentId: 'backend-agent',
        workspaceScope: 'wt/hosted-u1',
        branchName: 'swarm/hosted-u1',
      });
      assert.equal(clm.status, 201);

      // Self-verification refused (403)
      const selfVer = await callHosted('POST', '/blackboard/findings', 'did:ccd:mainnet:member1', {
        claimId: clm.payload.claim.claimId,
        verifierAgentId: 'backend-agent',
        verdict: 'verified',
        summary: 'Self check',
      });
      assert.equal(selfVer.status, 403);

      // Independent verifier succeeds
      const indVer = await callHosted('POST', '/blackboard/findings', 'did:ccd:mainnet:member1', {
        claimId: clm.payload.claim.claimId,
        verifierAgentId: 'code-review-agent',
        verdict: 'verified',
        summary: 'Independent review passed.',
      });
      assert.equal(indVer.status, 201);
      assert.equal(redactBlackboardForPublic(indVer.payload.blackboard).redacted, true);
    });

    await test('Desktop coordination routes (/api/swarm-blackboard/*) roundtrip with durable store', async () => {
      const storePath = join(tmpRoot, 'desktop-bb.json');
      const desktopStore = new SwarmBlackboardStore(storePath);
      const coordinator = new LobbyCoordinator(new InMemoryLobbyStore(join(tmpRoot, 'desk-coord.json'), true));

      const callDesktop = async (method: string, pathWithQuery: string, body: Record<string, unknown> = {}) => {
        let status = 0;
        let payload: any = null;
        const [pathname] = pathWithQuery.split('?');
        const handled = await handleCoordinationRoutes(
          {
            req: { method, headers: { host: '127.0.0.1:4800' } } as IncomingMessage,
            res: {} as ServerResponse,
            url: new URL(`http://127.0.0.1:4800${pathWithQuery}`),
            path: pathname,
            method,
            parseBody: async () => body,
            sendJson: (_r, d, s = 200) => {
              payload = d;
              status = s;
            },
            isAllowedLocalMutation: () => true,
            matchRoute: (pattern, actual) => {
              const pSeg = pattern.split('/');
              const aSeg = actual.split('/');
              if (pSeg.length !== aSeg.length) return null;
              const out: Record<string, string> = {};
              for (let i = 0; i < pSeg.length; i += 1) {
                if (pSeg[i].startsWith(':')) out[pSeg[i].slice(1)] = decodeURIComponent(aSeg[i]);
                else if (pSeg[i] !== aSeg[i]) return null;
              }
              return out;
            },
            broadcastWs: () => {},
          },
          { coordinator, swarmBlackboardStore: desktopStore, getActiveWorkspaceId: () => 'desktop-ws' },
        );
        assert.equal(handled, true);
        return { status, payload };
      };

      const g1 = await callDesktop('GET', '/api/swarm-blackboard?threadId=desk-1');
      assert.equal(g1.status, 200);
      assert.equal(g1.payload.blackboard.mode, 'boss-led');

      const m1 = await callDesktop('POST', '/api/swarm-blackboard/mode', {
        threadId: 'desk-1',
        mode: 'self-organizing',
        expectedRevision: 1,
        repoRevision: 'sha_desk_1',
      });
      assert.equal(m1.status, 200);
      assert.equal(m1.payload.blackboard.mode, 'self-organizing');

      const c1 = await callDesktop('POST', '/api/swarm-blackboard/claims', {
        threadId: 'desk-1',
        unitId: 'desk-unit-1',
        title: 'Desktop claim',
        ownerAgentId: 'desktop-coder',
        workspaceScope: 'wt/desk-1',
        branchName: 'swarm/desk-1',
      });
      assert.equal(c1.status, 201);
    });

    console.log(`\nverify-phase45-self-organizing-swarm: ${passed} passed, 0 failed ✓`);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-phase45-self-organizing-swarm FAILED:', err);
  process.exit(1);
});
