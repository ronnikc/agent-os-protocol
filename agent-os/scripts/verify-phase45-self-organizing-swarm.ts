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
import { InMemoryLobbyStore, LobbyCoordinator, SqliteLobbyStore } from '@agent-os/lobby-server';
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

      // Wrong owner cannot complete claim; right owner completes with fencingToken and cascades lease release;
      // omitting expectedFencingToken fails closed with 409 STALE_LEASE_FENCING_TOKEN!
      assert.throws(
        () =>
          transitionClaimOnRecord(takeover.board, {
            claimId: takeover.claim.claimId,
            action: 'complete',
            actorAgentId: 'security-agent',
            expectedClaimRevision: 1,
            nowMs: now + 500,
          }),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'STALE_LEASE_FENCING_TOKEN' && err.status === 409,
      );

      assert.throws(
        () =>
          transitionClaimOnRecord(takeover.board, {
            claimId: takeover.claim.claimId,
            action: 'complete',
            actorAgentId: 'backend-agent',
            expectedClaimRevision: 1,
            expectedFencingToken: takeover.claim.fencingToken,
            nowMs: now + 500,
          }),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'CLAIM_OWNER_MISMATCH' && err.status === 403,
      );

      const completed = transitionClaimOnRecord(takeover.board, {
        claimId: takeover.claim.claimId,
        action: 'complete',
        actorAgentId: 'security-agent',
        expectedClaimRevision: 1,
        expectedFencingToken: takeover.claim.fencingToken,
        completionSummary: 'Verified session checks pass.',
        nowMs: now + 500,
      });
      assert.equal(completed.claim.status, 'completed');
      const boundLease = completed.board.leases.find((l) => l.leaseId === takeover.lease!.leaseId);
      assert.equal(boundLease?.status, 'released');

      // Boss-led mode refuses self-organized claims fail-closed (409 BLACKBOARD_MODE_REQUIRES_SELF_ORGANIZING)
      const bossBoard = createSwarmBlackboardRecord({
        workspaceId: 'ws-1',
        threadId: 'thread-boss',
        mode: 'boss-led',
        repoRevision: 'sha_001',
        actor: 'owner-1',
        nowMs: now,
      });
      assert.throws(
        () =>
          claimWorkUnitOnRecord(bossBoard, {
            unitId: 'boss-u1',
            title: 'Unauthorized self-claim in boss-led mode',
            ownerAgentId: 'backend-agent',
            workspaceScope: 'wt/boss-u1',
            branchName: 'swarm/boss-u1',
            nowMs: now,
          }),
        (err: unknown) => err instanceof SwarmBlackboardError && err.code === 'BLACKBOARD_MODE_REQUIRES_SELF_ORGANIZING' && err.status === 409,
      );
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

    await test('Hosted HTTP routes enforce Phase 44 room ACL, server-resolved roster identity, task link, fencing, revocation & SQLite restart', async () => {
      const hostedDbPath = join(tmpRoot, 'hosted-lobby.sqlite');
      const lobbyStore = new SqliteLobbyStore(hostedDbPath);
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
      await lobbyStore.addMember({
        id: 'mem-2',
        lobby_id: lobby.lobby_id,
        identity_ref: 'did:ccd:mainnet:reviewer2',
        role: 'contributor',
        status: 'active',
      });
      await lobbyStore.addMember({
        id: 'mem-3',
        lobby_id: lobby.lobby_id,
        identity_ref: 'did:ccd:mainnet:outsider3',
        role: 'contributor',
        status: 'active',
      });
      await lobbyStore.addMember({
        id: 'mem-4',
        lobby_id: lobby.lobby_id,
        identity_ref: 'did:ccd:mainnet:revoked4',
        role: 'contributor',
        status: 'revoked',
      });

      // Register genuine server-side roster identities bound to authenticated principals
      await lobbyStore.addAgent(lobby.lobby_id, {
        agent_id: 'backend-agent',
        lobby_id: lobby.lobby_id,
        org_id: lobby.org_id,
        name: 'Backend Agent',
        agent_role: 'backend',
        identity_ref: 'did:ccd:mainnet:member1',
        capabilities: { skills: ['backend'] },
        runtime: 'api',
        status: 'idle',
        registered_at: nowIso,
        last_seen: nowIso,
      } as any);
      await lobbyStore.addAgent(lobby.lobby_id, {
        agent_id: 'code-review-agent',
        lobby_id: lobby.lobby_id,
        org_id: lobby.org_id,
        name: 'Code Review Agent',
        agent_role: 'code-review',
        identity_ref: 'did:ccd:mainnet:reviewer2',
        capabilities: { skills: ['review'] },
        runtime: 'api',
        status: 'idle',
        registered_at: nowIso,
        last_seen: nowIso,
      } as any);
      await lobbyStore.addAgent(lobby.lobby_id, {
        agent_id: 'outsider-agent',
        lobby_id: lobby.lobby_id,
        org_id: lobby.org_id,
        name: 'Outsider Agent',
        agent_role: 'frontend',
        identity_ref: 'did:ccd:mainnet:outsider3',
        capabilities: { skills: ['frontend'] },
        runtime: 'api',
        status: 'idle',
        registered_at: nowIso,
        last_seen: nowIso,
      } as any);
      await lobbyStore.addAgent(lobby.lobby_id, {
        agent_id: 'revoked-agent',
        lobby_id: lobby.lobby_id,
        org_id: lobby.org_id,
        name: 'Revoked Agent',
        agent_role: 'qa',
        identity_ref: 'did:ccd:mainnet:revoked4',
        capabilities: { skills: ['qa'] },
        runtime: 'api',
        status: 'idle',
        registered_at: nowIso,
        last_seen: nowIso,
      } as any);

      // Private scoped thread with explicit Phase 44 ACL excluding outsider3 (and revoked4 even if listed!)
      await lobbyStore.upsertRoom({
        room_id: 'priv-thread-45',
        lobby_id: lobby.lobby_id,
        name: 'Private Sprint Thread',
        description: 'Private thread for maker + checker only',
        visibility: 'workspace',
        allowed_agents: ['did:ccd:mainnet:member1', 'did:ccd:mainnet:reviewer2', 'did:ccd:mainnet:revoked4'],
        created_by: 'did:ccd:mainnet:owner1',
        created_at: nowIso,
      });

      let clockMs = Date.parse('2026-12-25T16:00:00.000Z');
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
          nowMs: () => clockMs,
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

      // Owner switches mode to self-organizing on private thread
      const ownMode = await callHosted('POST', '/blackboard/mode', 'did:ccd:mainnet:owner1', {
        threadId: 'priv-thread-45',
        mode: 'self-organizing',
        expectedRevision: 1,
        repoRevision: 'sha_hosted_1',
      });
      assert.equal(ownMode.status, 200);
      assert.equal(ownMode.payload.blackboard.mode, 'self-organizing');

      // Active lobby member OUTSIDE private thread ACL is denied 403 on BOTH reads and mutations!
      const outsiderRead = await callHosted('GET', '/blackboard?threadId=priv-thread-45', 'did:ccd:mainnet:outsider3');
      assert.equal(outsiderRead.status, 403, 'member outside private thread ACL must be denied on GET');
      const outsiderClaim = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:outsider3', {
        threadId: 'priv-thread-45',
        unitId: 'outsider-u1',
        title: 'Unauthorized private claim',
        ownerAgentId: 'outsider-agent',
        workspaceScope: 'wt/outsider-u1',
        branchName: 'swarm/outsider-u1',
      });
      assert.equal(outsiderClaim.status, 403, 'member outside private thread ACL must be denied on POST claim');

      // Revoked member is denied 403 on BOTH reads and mutations even though listed in room allowed_agents!
      const revokedRead = await callHosted('GET', '/blackboard?threadId=priv-thread-45', 'did:ccd:mainnet:revoked4');
      assert.equal(revokedRead.status, 403, 'revoked member must be denied on GET');
      const revokedClaim = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:revoked4', {
        threadId: 'priv-thread-45',
        unitId: 'revoked-u1',
        title: 'Revoked claim',
        ownerAgentId: 'revoked-agent',
        workspaceScope: 'wt/revoked-u1',
        branchName: 'swarm/revoked-u1',
      });
      assert.equal(revokedClaim.status, 403, 'revoked member must be denied on POST claim');

      // Public visitor read on general workspace-visibility board gets redacted summary only
      const pubGet = await callHosted('GET', '/blackboard?threadId=general', null);
      assert.equal(pubGet.status, 200);
      assert.equal(pubGet.payload.blackboard.redacted, true);
      assert.equal(pubGet.payload.blackboard.claims, undefined);

      // Unregistered / spoofed client-selected ownerAgentId is refused 403
      const spoofUnreg = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:member1', {
        threadId: 'priv-thread-45',
        unitId: 'spoof-u1',
        title: 'Spoofed unregistered agent',
        ownerAgentId: 'arbitrary-client-agent',
        workspaceScope: 'wt/spoof-u1',
        branchName: 'swarm/spoof-u1',
      });
      assert.equal(spoofUnreg.status, 403, 'arbitrary unregistered ownerAgentId must be rejected');

      // Impersonating another principal's roster agent is refused 403
      const impersonateClaim = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:member1', {
        threadId: 'priv-thread-45',
        unitId: 'impersonate-u1',
        title: 'Impersonate reviewer2 agent',
        ownerAgentId: 'code-review-agent',
        workspaceScope: 'wt/imp-u1',
        branchName: 'swarm/imp-u1',
      });
      assert.equal(impersonateClaim.status, 403, 'impersonating another principal roster identity must be rejected');

      // Nonexistent linkedTaskId is refused 404 (prevents fabricated execution linkage)
      const bogusTaskClaim = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:member1', {
        threadId: 'priv-thread-45',
        unitId: 'bogus-task-u1',
        title: 'Nonexistent task link',
        ownerAgentId: 'backend-agent',
        linkedTaskId: 'task-does-not-exist',
        workspaceScope: 'wt/bogus-u1',
        branchName: 'swarm/bogus-u1',
      });
      assert.equal(bogusTaskClaim.status, 404, 'nonexistent linkedTaskId must be rejected');

      // Authorized maker (member1 -> backend-agent) claims unit with file lease & real LobbyTask linkage
      const clm = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:member1', {
        threadId: 'priv-thread-45',
        unitId: 'hosted-u1',
        title: 'Hosted swarm unit',
        ownerAgentId: 'backend-agent',
        workspaceScope: 'wt/hosted-u1',
        branchName: 'swarm/hosted-u1',
        ttlMs: 5_000,
        leasePaths: ['packages/protocol-core/src/swarm-blackboard.ts'],
      });
      assert.equal(clm.status, 201);
      assert.equal(clm.payload.claim.ownerAgentId, 'backend-agent');
      assert.equal(clm.payload.claim.ownerActorId, 'did:ccd:mainnet:member1');
      assert.ok(typeof clm.payload.claim.fencingToken === 'number' && clm.payload.claim.fencingToken >= 1);
      assert.ok(typeof clm.payload.claim.linkedTaskId === 'string' && clm.payload.claim.linkedTaskId.length > 0);
      const linkedTask = await lobbyStore.getTask(lobby.lobby_id, clm.payload.claim.linkedTaskId);
      assert.ok(linkedTask, 'claim must be linked to a real persisted LobbyTask');
      assert.equal(linkedTask!.assigned_to, 'backend-agent');
      assert.equal(linkedTask!.status, 'in_progress');
      const staleLeaseId = clm.payload.lease.leaseId;
      const staleFenceToken = clm.payload.lease.fencingToken;
      assert.ok(typeof staleFenceToken === 'number' && staleFenceToken >= 1);

      // Strict path containment: narrow lease on packages/protocol-core/src/swarm-blackboard.ts MUST NOT pass
      // fence-check for parent directory "packages" or wildcard "*"!
      const parentEscalation = await callHosted('POST', `/blackboard/leases/${staleLeaseId}/fence-check`, 'did:ccd:mainnet:member1', {
        threadId: 'priv-thread-45',
        expectedFencingToken: staleFenceToken,
        path: 'packages',
      });
      assert.equal(parentEscalation.status, 403, 'narrow file lease must not pass fence-check for parent directory');
      const wildcardEscalation = await callHosted('POST', `/blackboard/leases/${staleLeaseId}/fence-check`, 'did:ccd:mainnet:member1', {
        threadId: 'priv-thread-45',
        expectedFencingToken: staleFenceToken,
        path: '*',
      });
      assert.equal(wildcardEscalation.status, 403, 'narrow file lease must not pass fence-check for wildcard *');

      // Same authenticated session trying to verify its own claim (even passing reviewer's agentId) is refused 403!
      const selfVerSameSession = await callHosted('POST', '/blackboard/findings', 'did:ccd:mainnet:member1', {
        threadId: 'priv-thread-45',
        claimId: clm.payload.claim.claimId,
        verifierAgentId: 'code-review-agent',
        verdict: 'verified',
        summary: 'Self check under spoofed verifier id',
      });
      assert.equal(selfVerSameSession.status, 403, 'same session cannot self-verify by passing another agentId');

      // Distinct authenticated authorized checker session (reviewer2 -> code-review-agent) succeeds!
      const indVer = await callHosted('POST', '/blackboard/findings', 'did:ccd:mainnet:reviewer2', {
        threadId: 'priv-thread-45',
        claimId: clm.payload.claim.claimId,
        verifierAgentId: 'code-review-agent',
        verdict: 'verified',
        summary: 'Independent review passed by distinct authenticated reviewer session.',
      });
      assert.equal(indVer.status, 201);
      assert.equal(indVer.payload.finding.implementerActorId, 'did:ccd:mainnet:member1');
      assert.equal(indVer.payload.finding.verifierActorId, 'did:ccd:mainnet:reviewer2');
      assert.equal(indVer.payload.finding.verifierAgentId, 'code-review-agent');
      assert.equal(redactBlackboardForPublic(indVer.payload.blackboard).redacted, true);

      // Caller-supplied unverified linkedRunId MUST be rejected fail-closed (403) — never blindly stored!
      const spoofedRunClaim = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:reviewer2', {
        threadId: 'priv-thread-45',
        unitId: 'hosted-u-spoof-run',
        title: 'Spoofed linkedRunId attempt',
        ownerAgentId: 'code-review-agent',
        workspaceScope: 'wt/spoof-run',
        branchName: 'swarm/spoof-run',
        linkedRunId: 'spoof-run-999',
        ttlMs: 10_000,
      });
      assert.equal(spoofedRunClaim.status, 403, 'unverified caller-supplied linkedRunId must fail closed with 403');
      assert.equal(spoofedRunClaim.payload.code, 'UNVERIFIED_LINKED_RUN_ID');

      // Stale lease fencing: expire member1's claim/lease, reviewer2 takes over with higher fencingToken,
      // then stale holder attempting renew/fence-check with old fencingToken fails closed with 409!
      clockMs += 6_000;
      const takeover = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:reviewer2', {
        threadId: 'priv-thread-45',
        unitId: 'hosted-u1',
        title: 'Takeover after expiry',
        ownerAgentId: 'code-review-agent',
        workspaceScope: 'wt/hosted-u1-takeover',
        branchName: 'swarm/hosted-u1-takeover',
        ttlMs: 10_000,
        leasePaths: ['packages/protocol-core/src/swarm-blackboard.ts'],
      });
      assert.equal(takeover.status, 201);
      assert.equal(takeover.payload.claim.linkedRunId, null, 'claim without verified server run must store linkedRunId=null');
      assert.ok(takeover.payload.lease.fencingToken > staleFenceToken, 'successor lease must hold strictly higher fencingToken');

      const staleFenceCheck = await callHosted('POST', `/blackboard/leases/${staleLeaseId}/fence-check`, 'did:ccd:mainnet:member1', {
        threadId: 'priv-thread-45',
        expectedFencingToken: staleFenceToken,
        path: 'packages/protocol-core/src/swarm-blackboard.ts',
      });
      assert.equal(staleFenceCheck.status, 409, 'stale lease fencing token must fail closed with 409');

      // NO FALSE TASK COMPLETION: completing a blackboard claim while its linked LobbyTask is still
      // in_progress MUST fail closed (409 CLAIM_EXECUTION_INCOMPLETE) and leave the task in_progress!
      const prematureComplete = await callHosted(
        'POST',
        `/blackboard/claims/${takeover.payload.claim.claimId}/complete`,
        'did:ccd:mainnet:reviewer2',
        {
          threadId: 'priv-thread-45',
          expectedClaimRevision: takeover.payload.claim.revision,
          expectedFencingToken: takeover.payload.claim.fencingToken,
          completionSummary: 'Trying to mark in_progress task completed via claim summary',
        },
      );
      assert.equal(prematureComplete.status, 409, 'blackboard claim summary must not complete an in_progress task');
      assert.equal(prematureComplete.payload.code, 'CLAIM_EXECUTION_INCOMPLETE');
      const taskStillInProgress = await lobbyStore.getTask(lobby.lobby_id, takeover.payload.claim.linkedTaskId);
      assert.equal(taskStillInProgress?.status, 'in_progress', 'linked task must remain in_progress after refused claim completion');

      // Even status="completed" with missing/BLOCKED execution output MUST fail closed (409)!
      await lobbyStore.upsertTask({
        ...taskStillInProgress!,
        status: 'completed',
        result: 'BLOCKED: No concrete artifact produced',
      });
      const blockedOutputComplete = await callHosted(
        'POST',
        `/blackboard/claims/${takeover.payload.claim.claimId}/complete`,
        'did:ccd:mainnet:reviewer2',
        {
          threadId: 'priv-thread-45',
          expectedClaimRevision: takeover.payload.claim.revision,
          expectedFencingToken: takeover.payload.claim.fencingToken,
          completionSummary: 'Blocked output must not qualify',
        },
      );
      assert.equal(blockedOutputComplete.status, 409, 'completed task with BLOCKED result must be refused');

      // Genuine authoritative server-side execution completion with concrete output allows claim completion (200)
      await lobbyStore.upsertTask({
        ...taskStillInProgress!,
        status: 'completed',
        completed_at: new Date(clockMs).toISOString(),
        result: 'Implemented and verified swarm blackboard lease fencing (commit abc1234).',
      });
      const completedTakeover = await callHosted(
        'POST',
        `/blackboard/claims/${takeover.payload.claim.claimId}/complete`,
        'did:ccd:mainnet:reviewer2',
        {
          threadId: 'priv-thread-45',
          expectedClaimRevision: takeover.payload.claim.revision,
          expectedFencingToken: takeover.payload.claim.fencingToken,
          completionSummary: 'Verified and completed',
        },
      );
      assert.equal(completedTakeover.status, 200);
      const completedTask = await lobbyStore.getTask(lobby.lobby_id, takeover.payload.claim.linkedTaskId);
      assert.equal(completedTask?.status, 'completed');
      assert.equal(
        completedTask?.result,
        'Implemented and verified swarm blackboard lease fencing (commit abc1234).',
        'blackboard claim completion must not overwrite authoritative task execution output',
      );

      // Verified server-side linkedRunId flow: pre-existing LobbyTask + real HostedRun record in hs.runs
      await lobbyStore.upsertTask({
        task_id: 'task-with-real-run',
        lobby_id: lobby.lobby_id,
        org_id: lobby.org_id,
        room_id: 'priv-thread-45',
        assigned_by: 'did:ccd:mainnet:owner',
        assigned_to: 'code-review-agent',
        assigned_at: new Date(clockMs).toISOString(),
        title: 'Task backed by real HostedRun',
        description: 'Requires verified run succeeded before claim completion',
        priority: 'normal',
        category: 'general',
        status: 'in_progress',
        seq: await lobbyStore.nextSeq(lobby.lobby_id),
      });
      lobbyStore.mutateHostedState(lobby.lobby_id, (st) => {
        st.runs.push({
          id: 'hrun_verified_01',
          kind: 'workspace',
          taskId: 'task-with-real-run',
          state: 'running',
          cleanup: 'pending',
          started: clockMs,
          deadline: clockMs + 60_000,
          usage: [],
        });
      });
      // Bogus linkedRunId for existing task still rejected 403
      const bogusRunExistingTask = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:reviewer2', {
        threadId: 'priv-thread-45',
        unitId: 'hosted-u-real-run',
        title: 'Wrong run id',
        ownerAgentId: 'code-review-agent',
        workspaceScope: 'wt/real-run',
        branchName: 'swarm/real-run',
        linkedTaskId: 'task-with-real-run',
        linkedRunId: 'hrun_does_not_exist',
        ttlMs: 10_000,
      });
      assert.equal(bogusRunExistingTask.status, 403);
      assert.equal(bogusRunExistingTask.payload.code, 'UNVERIFIED_LINKED_RUN_ID');

      // Matching server-verified HostedRun accepted (201)
      const verifiedRunClaim = await callHosted('POST', '/blackboard/claims', 'did:ccd:mainnet:reviewer2', {
        threadId: 'priv-thread-45',
        unitId: 'hosted-u-real-run',
        title: 'Verified run claim',
        ownerAgentId: 'code-review-agent',
        workspaceScope: 'wt/real-run',
        branchName: 'swarm/real-run',
        linkedTaskId: 'task-with-real-run',
        linkedRunId: 'hrun_verified_01',
        ttlMs: 10_000,
      });
      assert.equal(verifiedRunClaim.status, 201);
      assert.equal(verifiedRunClaim.payload.claim.linkedRunId, 'hrun_verified_01');

      // Even if task is marked completed, claim completion MUST fail closed while linked HostedRun is still 'running'
      const runTaskRec = await lobbyStore.getTask(lobby.lobby_id, 'task-with-real-run');
      await lobbyStore.upsertTask({ ...runTaskRec!, status: 'completed', result: 'Artifact ready' });
      const stillRunningComplete = await callHosted(
        'POST',
        `/blackboard/claims/${verifiedRunClaim.payload.claim.claimId}/complete`,
        'did:ccd:mainnet:reviewer2',
        {
          threadId: 'priv-thread-45',
          expectedClaimRevision: verifiedRunClaim.payload.claim.revision,
          expectedFencingToken: verifiedRunClaim.payload.claim.fencingToken,
          completionSummary: 'Run still running',
        },
      );
      assert.equal(stillRunningComplete.status, 409, 'claim with linked running HostedRun must fail closed');

      // Once linked HostedRun reaches terminal 'succeeded', completion succeeds (200)
      lobbyStore.mutateHostedState(lobby.lobby_id, (st) => {
        const r = st.runs.find((x) => x.id === 'hrun_verified_01');
        if (r) r.state = 'succeeded';
      });
      const succeededRunComplete = await callHosted(
        'POST',
        `/blackboard/claims/${verifiedRunClaim.payload.claim.claimId}/complete`,
        'did:ccd:mainnet:reviewer2',
        {
          threadId: 'priv-thread-45',
          expectedClaimRevision: verifiedRunClaim.payload.claim.revision,
          expectedFencingToken: verifiedRunClaim.payload.claim.fencingToken,
          completionSummary: 'Run succeeded and verified',
        },
      );
      assert.equal(succeededRunComplete.status, 200);

      // Mid-session revocation immediately blocks reviewer2 on subsequent read/write
      await lobbyStore.addMember({
        id: 'mem-2',
        lobby_id: lobby.lobby_id,
        identity_ref: 'did:ccd:mainnet:reviewer2',
        role: 'contributor',
        status: 'revoked',
      });
      const postRevokeRead = await callHosted('GET', '/blackboard?threadId=priv-thread-45', 'did:ccd:mainnet:reviewer2');
      assert.equal(postRevokeRead.status, 403, 'revoked reviewer must immediately lose blackboard read access');

      // Hosted SQLite restart recovery: close and reopen SqliteLobbyStore from disk and verify durable blackboard + fencing + linked task
      lobbyStore.close();
      const reloadedStore = new SqliteLobbyStore(hostedDbPath);
      try {
        const hsReloaded = reloadedStore.readHostedState(lobby.lobby_id);
        const restoredBoard = hsReloaded.swarmBlackboards?.['priv-thread-45'];
        assert.ok(restoredBoard, 'blackboard must survive Hosted SQLite store restart');
        assert.equal(restoredBoard!.mode, 'self-organizing');
        assert.ok(restoredBoard!.nextFencingToken > takeover.payload.lease.fencingToken);
        assert.equal(restoredBoard!.findings.length, 1);
        const reloadedTask = await reloadedStore.getTask(lobby.lobby_id, takeover.payload.claim.linkedTaskId);
        assert.equal(reloadedTask?.status, 'completed');
      } finally {
        reloadedStore.close();
      }
    });

    await test('Desktop coordination routes (/api/swarm-blackboard/*) enforce workspace scope, identity binding, fencing, task link & restart', async () => {
      const storePath = join(tmpRoot, 'desktop-bb.json');
      let deskNowMs = Date.parse('2026-12-25T17:00:00.000Z');
      let desktopStore = new SwarmBlackboardStore(storePath, { nowMs: () => deskNowMs });
      const coordinator = new LobbyCoordinator(new InMemoryLobbyStore(join(tmpRoot, 'desk-coord.json'), true));
      const desktopTasks = new Map<string, { taskId: string; status: string; ownerAgentId: string; result?: string }>();
      const desktopRoster: Record<string, string> = {
        'desktop-coder': 'operator:maker',
        'desktop-reviewer': 'operator:checker',
      };

      const callDesktop = async (
        method: string,
        pathWithQuery: string,
        body: Record<string, unknown> = {},
        actorHeader = 'operator:maker',
      ) => {
        let status = 0;
        let payload: any = null;
        const [pathname] = pathWithQuery.split('?');
        const handled = await handleCoordinationRoutes(
          {
            req: { method, headers: { host: '127.0.0.1:4800', 'x-agent-os-actor': actorHeader } } as unknown as IncomingMessage,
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
          {
            coordinator,
            swarmBlackboardStore: desktopStore,
            getActiveWorkspaceId: () => 'desktop-ws',
            canAccessThread: (_ws, tid) => tid === 'desk-1' || tid === 'general',
            resolveBlackboardIdentity: (req, requestedAgentId) => {
              const actorId = String(req.headers['x-agent-os-actor'] ?? '');
              const targetAgent = requestedAgentId?.trim() || (actorId === 'operator:checker' ? 'desktop-reviewer' : 'desktop-coder');
              if (!desktopRoster[targetAgent]) {
                return { ok: false, status: 403, code: 'ROSTER_IDENTITY_UNBOUND', error: 'Unregistered desktop roster agent.' };
              }
              if (desktopRoster[targetAgent] !== actorId) {
                return { ok: false, status: 403, code: 'AGENT_IDENTITY_MISMATCH', error: 'Agent belongs to another authenticated Desktop session.' };
              }
              return { ok: true, actorIdentity: actorId, agentId: targetAgent, role: 'operator', isManager: actorId === 'operator:maker' };
            },
            linkBlackboardTask: (info) => {
              if (info.requestedRunId) {
                return { ok: false, status: 403, code: 'UNVERIFIED_LINKED_RUN_ID', error: 'Unverified Desktop linkedRunId refused.' };
              }
              const taskId = info.linkedTaskId || `dtask_${desktopTasks.size + 1}`;
              if (info.linkedTaskId && !desktopTasks.has(info.linkedTaskId)) {
                return { ok: false, status: 404, code: 'TASK_NOT_FOUND', error: 'Desktop task not found.' };
              }
              desktopTasks.set(taskId, { taskId, status: 'in_progress', ownerAgentId: info.ownerAgentId });
              return { ok: true, taskId, runId: null };
            },
            verifyBlackboardTaskCompleted: ({ taskId }) => {
              const rec = desktopTasks.get(taskId);
              if (!rec) return { ok: false, status: 404, code: 'TASK_NOT_FOUND', error: 'Desktop task missing.' };
              if (rec.status !== 'completed' || !rec.result || !rec.result.trim()) {
                return { ok: false, status: 409, code: 'CLAIM_EXECUTION_INCOMPLETE', error: `Desktop task "${taskId}" is "${rec.status}" without concrete execution output.` };
              }
              return { ok: true };
            },
            transitionBlackboardTask: ({ taskId, action }) => {
              const rec = desktopTasks.get(taskId);
              if (!rec) return { ok: false, status: 404, code: 'TASK_NOT_FOUND', error: 'Desktop task missing.' };
              if (action === 'release' && rec.status === 'in_progress') rec.status = 'assigned';
              return { ok: true };
            },
          },
        );
        assert.equal(handled, true);
        return { status, payload };
      };

      // Cross-workspace thread denied 403 on GET and POST
      const foreignRead = await callDesktop('GET', '/api/swarm-blackboard?threadId=other-ws-thread');
      assert.equal(foreignRead.status, 403);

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

      // Spoofed unregistered desktop agent denied 403
      const spoofDesk = await callDesktop('POST', '/api/swarm-blackboard/claims', {
        threadId: 'desk-1',
        unitId: 'desk-spoof',
        title: 'Spoof claim',
        ownerAgentId: 'ghost-agent',
        workspaceScope: 'wt/spoof',
        branchName: 'swarm/spoof',
      });
      assert.equal(spoofDesk.status, 403);

      // Spoofed caller-supplied linkedRunId on Desktop refused 403
      const spoofRunDesk = await callDesktop('POST', '/api/swarm-blackboard/claims', {
        threadId: 'desk-1',
        unitId: 'desk-spoof-run',
        title: 'Spoof run claim',
        ownerAgentId: 'desktop-coder',
        workspaceScope: 'wt/spoof-run',
        branchName: 'swarm/spoof-run',
        linkedRunId: 'fake-desk-run-1',
      });
      assert.equal(spoofRunDesk.status, 403);
      assert.equal(spoofRunDesk.payload.code, 'UNVERIFIED_LINKED_RUN_ID');

      const c1 = await callDesktop('POST', '/api/swarm-blackboard/claims', {
        threadId: 'desk-1',
        unitId: 'desk-unit-1',
        title: 'Desktop claim',
        ownerAgentId: 'desktop-coder',
        workspaceScope: 'wt/desk-1',
        branchName: 'swarm/desk-1',
        ttlMs: 4_000,
        leasePaths: ['apps/workbench-ui/src/App.tsx'],
      });
      assert.equal(c1.status, 201);
      assert.equal(c1.payload.claim.linkedRunId, null);
      assert.ok(c1.payload.claim.linkedTaskId && desktopTasks.get(c1.payload.claim.linkedTaskId)?.status === 'in_progress');
      assert.equal(c1.payload.claim.ownerActorId, 'operator:maker');

      // Completing Desktop claim while task is still in_progress MUST fail closed 409 without mutating claim or task!
      const deskPremature = await callDesktop('POST', `/api/swarm-blackboard/claims/${c1.payload.claim.claimId}/complete`, {
        threadId: 'desk-1',
        expectedClaimRevision: c1.payload.claim.revision,
        expectedFencingToken: c1.payload.claim.fencingToken,
        completionSummary: 'Premature Desktop claim completion',
      });
      assert.equal(deskPremature.status, 409);
      assert.equal(deskPremature.payload.code, 'CLAIM_EXECUTION_INCOMPLETE');
      assert.equal(desktopTasks.get(c1.payload.claim.linkedTaskId)?.status, 'in_progress');

      // Same session cannot self-verify; distinct authenticated checker succeeds
      const selfDesk = await callDesktop('POST', '/api/swarm-blackboard/findings', {
        threadId: 'desk-1',
        claimId: c1.payload.claim.claimId,
        verifierAgentId: 'desktop-reviewer',
        verdict: 'verified',
        summary: 'Attempted self-verify',
      }, 'operator:maker');
      assert.equal(selfDesk.status, 403);

      const okDeskVer = await callDesktop('POST', '/api/swarm-blackboard/findings', {
        threadId: 'desk-1',
        claimId: c1.payload.claim.claimId,
        verifierAgentId: 'desktop-reviewer',
        verdict: 'verified',
        summary: 'Verified by independent Desktop reviewer session',
      }, 'operator:checker');
      assert.equal(okDeskVer.status, 201);

      // Once Desktop task finishes with genuine output, completing the claim succeeds (200)
      const dt = desktopTasks.get(c1.payload.claim.linkedTaskId)!;
      dt.status = 'completed';
      dt.result = 'Desktop build verified clean.';
      const deskCompleteOk = await callDesktop('POST', `/api/swarm-blackboard/claims/${c1.payload.claim.claimId}/complete`, {
        threadId: 'desk-1',
        expectedClaimRevision: c1.payload.claim.revision,
        expectedFencingToken: c1.payload.claim.fencingToken,
        completionSummary: 'Verified Desktop deliverable',
      });
      assert.equal(deskCompleteOk.status, 200);

      // Restart store from disk and verify fencing rejects expired lease token
      deskNowMs += 5_000;
      desktopStore = new SwarmBlackboardStore(storePath, { nowMs: () => deskNowMs });
      const staleDeskFence = await callDesktop('POST', `/api/swarm-blackboard/leases/${c1.payload.lease.leaseId}/fence-check`, {
        threadId: 'desk-1',
        expectedFencingToken: c1.payload.lease.fencingToken,
        path: 'apps/workbench-ui/src/App.tsx',
      }, 'operator:maker');
      assert.equal(staleDeskFence.status, 409);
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
