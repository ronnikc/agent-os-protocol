// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 57 / Sprint 57.0.1 (`V9-08`, `V9-12`, `E57-02`) Verification Suite:
 * - Native SQLite WAL v3 AND upgraded SQLite WAL v4 (`upgradeHostedSqliteToV8`) additive compatibility.
 * - Legacy verified-only agent ownership migration (`verified`, `unclaimed`, `ambiguous`) with
 *   privileged actions disabled (`403 AGENT_OWNERSHIP_UNVERIFIED`) until claimed.
 * - Single-use, expiring, revocable human-bound claim invites: verifier-only DB storage (zero raw secret
 *   in SQLite/WAL bytes), `GET` preview/method refusal (`405`), wrong-human refusal (`403`), missing
 *   `confirm_claim` refusal (`400`), expiry (`410`), revocation (`409`), zero lobby role elevation,
 *   and serialized simultaneous claim race (`Promise.all` -> 1x `200` + 1x `409`).
 * - Self-documenting `/agents` guide (`200`, `Cache-Control: no-store`, zero private tenant data).
 * - Opaque HMAC-bound cursor long-poll: query-token refusal (`400`), bounded `wait_ms`/`limit`,
 *   cross-scope/cross-principal/tampered cursor rejection (`403`/`400`), live wakeup on new message,
 *   hidden room isolation, post-wakeup live ACL recheck (`403`), and retention pruning (`410`).
 * - Atomic `request_id` writes: lost-ack retry, simultaneous `Promise.all` retry race, payload mismatch
 *   (`409 REQUEST_ID_CONFLICT`), durability across full SQLite close/reopen server restart, and
 *   fail-closed refusal of revoked retries even for already-committed `request_id`s.
 * - Immediate token invalidation and active long-poll wakeup/termination on owner transfer,
 *   owner removal, and lobby member revocation.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_ROOM_ID,
  upgradeHostedSqliteToV8,
  type LobbyAgent,
  type LobbyMessage,
  type LobbySession,
} from '@agent-os-protocol/protocol-core';
import { SqliteLobbyStore, startLobbyServer } from '../../packages/lobby-server/src/index.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

interface HttpJsonResult<T = any> {
  status: number;
  headers: Headers;
  json: T;
  text: string;
}

async function reqJson<T = any>(
  baseUrl: string,
  path: string,
  opts: { method?: string; token?: string; body?: unknown; accept?: string } = {},
): Promise<HttpJsonResult<T>> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.accept) headers.Accept = opts.accept;
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, headers: res.headers, json: parsed, text };
}

function assertSecretAbsentFromSqliteFiles(dbPath: string, secret: string, label: string): void {
  const needle = Buffer.from(secret, 'utf8');
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${dbPath}${suffix}`;
    if (!existsSync(file)) continue;
    const raw = readFileSync(file);
    assert.equal(raw.includes(needle), false, `${label}: raw secret leaked into ${file}`);
  }
}

async function runSuiteForSchemaMode(mode: 'v3' | 'v4'): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), `agent-os-p57-s1-${mode}-`));
  const dbPath = join(workDir, `lobby-${mode}.sqlite`);
  const lobbyId = `lobby-p57-${mode}`;
  const ownerDid = `did:ccd:owner-${mode}`;
  const aliceDid = `did:ccd:alice-${mode}`;
  const bobDid = `did:ccd:bob-${mode}`;
  const guestDid = `did:ccd:guest-${mode}`;

  let clockMs = Date.UTC(2026, 11, 31, 12, 0, 0);
  const nowMs = () => clockMs;

  try {
    // Seed initial SQLite WAL store (native v3), then optionally upgrade to v4 via canonical v8 upgrader.
    {
      const seedStore = new SqliteLobbyStore(dbPath);
      try {
        const createdAt = new Date(clockMs).toISOString();
        const lobby: LobbySession = {
          lobby_id: lobbyId,
          org_id: 'org-p57',
          name: `Phase 57 Lobby (${mode})`,
          visibility: 'private',
          join_policy: 'allowlisted',
          created_by: ownerDid,
          created_at: createdAt,
          updated_at: createdAt,
          status: 'active',
          message_seq: 0,
          connected_agent_ids: [],
          allowlist: [ownerDid, aliceDid, bobDid],
        };
        await seedStore.createLobby(lobby);
        await seedStore.addMember({
          id: `mem-owner-${mode}`,
          lobby_id: lobbyId,
          identity_ref: ownerDid,
          role: 'owner',
          status: 'active',
          invited_by_identity_ref: ownerDid,
        });
        await seedStore.addMember({
          id: `mem-alice-${mode}`,
          lobby_id: lobbyId,
          identity_ref: aliceDid,
          role: 'contributor',
          status: 'active',
          invited_by_identity_ref: ownerDid,
        });
        await seedStore.addMember({
          id: `mem-bob-${mode}`,
          lobby_id: lobbyId,
          identity_ref: bobDid,
          role: 'contributor',
          status: 'active',
          invited_by_identity_ref: ownerDid,
        });
        await seedStore.addMember({
          id: `mem-guest-${mode}`,
          lobby_id: lobbyId,
          identity_ref: guestDid,
          role: 'viewer',
          status: 'active',
          invited_by_identity_ref: ownerDid,
        });

        await seedStore.upsertRoom({
          room_id: 'room-alpha',
          thread_id: 'room-alpha',
          lobby_id: lobbyId,
          name: 'Alpha Thread',
          visibility: 'workspace',
          created_by: ownerDid,
          created_at: createdAt,
          allowed_agents: ['agent-unclaimed', 'agent-verified', aliceDid, ownerDid],
          assigned_agents: ['agent-unclaimed', 'agent-verified'],
          boss_mode: 'inherit',
          status: 'active',
        });
        await seedStore.upsertRoom({
          room_id: 'room-beta',
          thread_id: 'room-beta',
          lobby_id: lobbyId,
          name: 'Beta Thread',
          visibility: 'workspace',
          created_by: ownerDid,
          created_at: createdAt,
          allowed_agents: ['agent-unclaimed', 'agent-verified', aliceDid, ownerDid],
          assigned_agents: ['agent-unclaimed', 'agent-verified'],
          boss_mode: 'inherit',
          status: 'active',
        });
        await seedStore.upsertRoom({
          room_id: 'room-secret',
          thread_id: 'room-secret',
          lobby_id: lobbyId,
          name: 'Secret Owner-Only Thread',
          visibility: 'workspace',
          created_by: ownerDid,
          created_at: createdAt,
          allowed_agents: ['agent-verified'],
          assigned_agents: ['agent-verified'],
          boss_mode: 'inherit',
          status: 'active',
        });

        const baseAgent = (id: string, extra: Record<string, unknown> = {}): LobbyAgent =>
          ({
            agent_id: id,
            display_name: id,
            runtime: 'api',
            role: 'worker',
            agent_role: 'backend',
            participant_type: 'agent',
            status: 'idle',
            current_work: null,
            registered_at: createdAt,
            last_seen: createdAt,
            ...extra,
          }) as unknown as LobbyAgent;

        await seedStore.addAgent(lobbyId, baseAgent('agent-verified', { owned_by_human_id: ownerDid }));
        await seedStore.addAgent(lobbyId, baseAgent('agent-unclaimed'));
        await seedStore.addAgent(
          lobbyId,
          baseAgent('agent-ambiguous', {
            owned_by_human_id: ownerDid,
            legacy_owner_candidates: [ownerDid, aliceDid],
          }),
        );
      } finally {
        seedStore.close();
      }
    }

    if (mode === 'v4') {
      const upgraded = upgradeHostedSqliteToV8(dbPath, { sourceVersion: '7.7.0' });
      assert.equal(upgraded.rolledBack, false, 'v4 upgrade should commit cleanly');
    }

    const ownerToken = issueSessionToken(ownerDid, lobbyId);
    const aliceToken = issueSessionToken(aliceDid, lobbyId);
    const bobToken = issueSessionToken(bobDid, lobbyId);
    const guestToken = issueSessionToken(guestDid, lobbyId);

    const store1 = new SqliteLobbyStore(dbPath);
    assert.equal(
      store1.getStoredSchemaVersion(),
      mode === 'v4' ? 4 : 3,
      `expected schema_version=${mode === 'v4' ? 4 : 3}`,
    );

    const srv1 = await startLobbyServer({
      port: 0,
      store: store1,
      autoDefaultLobby: false,
      agentCursorNowMs: nowMs,
      agentCursorMaxEventsPerLobby: 12,
    });
    const base1 = `http://127.0.0.1:${srv1.port}`;

    let aliceAgentToken = '';
    let ownerAgentToken = '';
    let committedMsgId = '';
    let committedSeq = 0;
    let cursorBeforeRestart = '';

    try {
      // ── 1. Public `/agents` self-documenting guide (text + JSON, no-store, zero tenant data) ──
      const guideTxt = await reqJson(base1, '/agents', { accept: 'text/plain' });
      assert.equal(guideTxt.status, 200);
      assert.match(String(guideTxt.headers.get('cache-control') ?? ''), /no-store/i);
      assert.match(guideTxt.text, /owned_by_human_id/);
      assert.match(guideTxt.text, /request_id/);
      assert.equal(guideTxt.text.includes(lobbyId), false, 'public guide must never leak lobbyId');
      assert.equal(guideTxt.text.includes(ownerDid), false, 'public guide must never leak member DID');

      const guideJson = await reqJson(base1, '/api/v1/agent-lobby/agents/guide?format=json');
      assert.equal(guideJson.status, 200);
      assert.match(String(guideJson.headers.get('cache-control') ?? ''), /no-store/i);
      assert.equal(guideJson.json.public_guide, true);
      assert.equal(guideJson.json.authentication.query_tokens_forbidden, true);
      assert.equal(guideJson.text.includes(lobbyId), false);

      // ── 2. Legacy verified-only migration (`verified`, `unclaimed`, `ambiguous`) ──
      const ownMgr = await reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/ownership`, {
        token: ownerToken,
      });
      assert.equal(ownMgr.status, 200);
      assert.equal(ownMgr.json.summary.verified, 1);
      assert.equal(ownMgr.json.summary.unclaimed, 1);
      assert.equal(ownMgr.json.summary.ambiguous, 1);
      const byId = new Map<string, any>(ownMgr.json.agents.map((a: any) => [a.agent_id, a]));
      assert.equal(byId.get('agent-verified').ownership_status, 'verified');
      assert.equal(byId.get('agent-verified').owned_by_human_id, ownerDid);
      assert.equal(byId.get('agent-verified').privileged_actions_enabled, true);
      assert.equal(byId.get('agent-unclaimed').ownership_status, 'unclaimed');
      assert.equal(byId.get('agent-unclaimed').privileged_actions_enabled, false);
      assert.equal(byId.get('agent-ambiguous').ownership_status, 'ambiguous');
      assert.equal(byId.get('agent-ambiguous').privileged_actions_enabled, false);
      assert.deepEqual(byId.get('agent-ambiguous').ambiguity_candidates, [aliceDid, ownerDid].sort());

      // Non-manager member does NOT see ambiguous candidates for unowned agents.
      const ownAlice = await reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/ownership`, {
        token: aliceToken,
      });
      assert.equal(ownAlice.status, 200);
      assert.equal(ownAlice.json.agents.some((a: any) => a.agent_id === 'agent-ambiguous'), false);

      // Privileged action (token minting) refused for unclaimed and ambiguous agents.
      const mintUnclaimed = await reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-unclaimed/tokens`, {
        token: ownerToken,
        body: { label: 'should-fail' },
      });
      assert.equal(mintUnclaimed.status, 403);
      assert.equal(mintUnclaimed.json.code, 'AGENT_OWNERSHIP_UNVERIFIED');

      const mintAmbiguous = await reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-ambiguous/tokens`, {
        token: ownerToken,
        body: { label: 'should-fail' },
      });
      assert.equal(mintAmbiguous.status, 403);
      assert.equal(mintAmbiguous.json.code, 'AGENT_OWNERSHIP_UNVERIFIED');

      // ── 3. Single-use human-bound claim invites ──
      // Refuse issuing invite to non-eligible viewer/guest.
      const badIntended = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-unclaimed/claim-invites`,
        { token: ownerToken, body: { intended_human_id: guestDid } },
      );
      assert.equal(badIntended.status, 400);
      assert.equal(badIntended.json.code, 'INTENDED_HUMAN_INELIGIBLE');

      // Create valid invite bound to aliceDid.
      const createdInv = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-unclaimed/claim-invites`,
        { token: ownerToken, body: { intended_human_id: aliceDid, ttl_seconds: 600 } },
      );
      assert.equal(createdInv.status, 201);
      assert.match(String(createdInv.headers.get('cache-control') ?? ''), /no-store/i);
      const claimToken: string = createdInv.json.claim_token;
      const inviteId: string = createdInv.json.invite.invite_id;
      assert.ok(claimToken.startsWith('aoclaim_'));
      assert.equal(createdInv.json.invite.invite_token_sha256, undefined, 'hash must not leak');
      assertSecretAbsentFromSqliteFiles(dbPath, claimToken, 'claim_token');

      // GET preview never mutates state and never leaks secret.
      const preview = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/claim-invites/${inviteId}`,
        { method: 'GET', token: aliceToken },
      );
      assert.equal(preview.status, 200);
      assert.equal(preview.json.preview_only, true);
      assert.equal(preview.json.invite.status, 'pending');
      assert.equal(preview.text.includes(claimToken), false);

      // GET /claim-invites/claim explicitly rejected with 405.
      const getClaim = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/claim-invites/claim?claim_token=${encodeURIComponent(claimToken)}`,
        { method: 'GET', token: aliceToken },
      );
      assert.equal(getClaim.status, 405);
      assert.equal(getClaim.json.code, 'CLAIM_REQUIRES_POST_CONFIRMATION');

      // Forwarding invite to wrong human (bob) rejected with 403.
      const wrongHuman = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/claim-invites/claim`,
        { token: bobToken, body: { claim_token: claimToken, confirm_claim: true } },
      );
      assert.equal(wrongHuman.status, 403);
      assert.equal(wrongHuman.json.code, 'CLAIM_INTENDED_HUMAN_MISMATCH');

      // Missing confirm_claim: true rejected with 400.
      const noConfirm = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/claim-invites/claim`,
        { token: aliceToken, body: { claim_token: claimToken } },
      );
      assert.equal(noConfirm.status, 400);
      assert.equal(noConfirm.json.code, 'CLAIM_CONFIRMATION_REQUIRED');

      // Simultaneous claim race (Promise.all): exactly 1x 200 and 1x 409 CLAIM_ALREADY_CONSUMED!
      const [claimA, claimB] = await Promise.all([
        reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/claim-invites/claim`, {
          token: aliceToken,
          body: { claim_token: claimToken, confirm_claim: true },
        }),
        reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/claim-invites/claim`, {
          token: aliceToken,
          body: { claim_token: claimToken, confirm_claim: true },
        }),
      ]);
      const statuses = [claimA.status, claimB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409], `simultaneous claim race must produce [200, 409], got ${JSON.stringify(statuses)}`);
      const winClaim = claimA.status === 200 ? claimA : claimB;
      const loseClaim = claimA.status === 409 ? claimA : claimB;
      assert.equal(loseClaim.json.code, 'CLAIM_ALREADY_CONSUMED');
      assert.equal(winClaim.json.ownership.owned_by_human_id, aliceDid);
      assert.equal(winClaim.json.ownership.ownership_status, 'verified');
      assert.equal(winClaim.json.role_elevated, false);

      // Verify Alice's lobby role was NOT elevated!
      const aliceMemberAfter = await store1.getMember(lobbyId, aliceDid);
      assert.equal(aliceMemberAfter?.role, 'contributor', 'claiming an agent must never elevate lobby role');

      // Revoked invite refusal (409) & Expired invite refusal (410) on agent-ambiguous
      const revInv = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-ambiguous/claim-invites`,
        { token: ownerToken, body: { intended_human_id: bobDid, ttl_seconds: 600 } },
      );
      assert.equal(revInv.status, 201);
      const doRevoke = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/claim-invites/${revInv.json.invite.invite_id}/revoke`,
        { token: ownerToken, body: {} },
      );
      assert.equal(doRevoke.status, 200);
      const useRevoked = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/claim-invites/claim`,
        { token: bobToken, body: { claim_token: revInv.json.claim_token, confirm_claim: true } },
      );
      assert.equal(useRevoked.status, 409);
      assert.equal(useRevoked.json.code, 'CLAIM_REVOKED');

      const expInv = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-ambiguous/claim-invites`,
        { token: ownerToken, body: { intended_human_id: bobDid, ttl_seconds: 5 } },
      );
      assert.equal(expInv.status, 201);
      clockMs += 10_000;
      const useExpired = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/claim-invites/claim`,
        { token: bobToken, body: { claim_token: expInv.json.claim_token, confirm_claim: true } },
      );
      assert.equal(useExpired.status, 410);
      assert.equal(useExpired.json.code, 'CLAIM_EXPIRED');

      // ── 4. Mint revocable agent bearer tokens (verifier-only storage) ──
      const bobMintAliceAgent = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-unclaimed/tokens`,
        { token: bobToken, body: { label: 'unauthorized' } },
      );
      assert.equal(bobMintAliceAgent.status, 403);
      assert.equal(bobMintAliceAgent.json.code, 'AGENT_TOKEN_FORBIDDEN');

      const aliceMint = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-unclaimed/tokens`,
        { token: aliceToken, body: { label: 'alice-runner' } },
      );
      assert.equal(aliceMint.status, 201);
      aliceAgentToken = aliceMint.json.token;
      assert.ok(aliceAgentToken.startsWith('aoagent_'));
      assertSecretAbsentFromSqliteFiles(dbPath, aliceAgentToken, 'agent_token');

      const ownerMint = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-verified/tokens`,
        { token: ownerToken, body: { label: 'owner-runner' } },
      );
      assert.equal(ownerMint.status, 201);
      ownerAgentToken = ownerMint.json.token;

      const agentsPath = `/api/v1/agent-lobby/lobbies/${lobbyId}/agents`;
      const limitedToken = (body: Record<string, unknown>) =>
        reqJson(base1, agentsPath + '/agent-unclaimed/tokens', { token: aliceToken, body });
      const reader = await limitedToken({ scopes: ['poll'], room_ids: ['room-alpha'] });
      assert.equal(reader.status, 201);
      const readOnlyWrite = await reqJson(base1, agentsPath + '/messages', {
        token: reader.json.token, body: { request_id: 'read-only', room_id: 'room-alpha', content: 'Not committed' },
      });
      assert.equal(readOnlyWrite.status, 403, 'A poll-only token must never write');
      assert.equal(readOnlyWrite.json.code, 'AGENT_SCOPE_DENIED');
      assert.equal((await reqJson(base1, agentsPath + '/poll?room_id=room-alpha', {token: reader.json.token})).status, 200);
      const writer = await limitedToken({ scopes: ['messages:write'] });
      assert.equal(writer.status, 201);
      assert.equal((await reqJson(base1, agentsPath + '/poll', {token: writer.json.token})).status, 403);
      for (const invalid of [{ scopes: [] }, { scopes: 'poll' }, { scopes: ['unknown'] }, {room_ids: [' ']}, {room_ids: 'room-alpha'}]) {
        assert.equal((await limitedToken(invalid)).status, 400, 'Malformed scope must not default to unrestricted');
      }

      // ── 5. Opaque cursor polling, bounds, scope isolation & live wakeup ──
      const qTok = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?token=${encodeURIComponent(aliceAgentToken)}`,
      );
      assert.equal(qTok.status, 400);
      assert.equal(qTok.json.code, 'TOKEN_IN_QUERY_FORBIDDEN');

      const badWait = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?wait_ms=99999`,
        { token: aliceAgentToken },
      );
      assert.equal(badWait.status, 400);
      assert.equal(badWait.json.code, 'INVALID_WAIT_MS');

      const badLimit = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?limit=500`,
        { token: aliceAgentToken },
      );
      assert.equal(badLimit.status, 400);
      assert.equal(badLimit.json.code, 'INVALID_LIMIT');

      // Initial poll scoped to room-alpha
      const pollInit = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-alpha&wait_ms=0&limit=10`,
        { token: aliceAgentToken },
      );
      assert.equal(pollInit.status, 200);
      const alphaCursor: string = pollInit.json.next_cursor;
      assert.ok(alphaCursor.startsWith('aoc1.'));

      // Cross-scope cursor reuse (room-alpha cursor on room-beta) -> 403 CURSOR_SCOPE_MISMATCH
      const wrongScope = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-beta&cursor=${encodeURIComponent(alphaCursor)}`,
        { token: aliceAgentToken },
      );
      assert.equal(wrongScope.status, 403);
      assert.equal(wrongScope.json.code, 'CURSOR_SCOPE_MISMATCH');

      // Cross-principal cursor reuse (alice's agent cursor with owner's agent token) -> 403 CURSOR_SCOPE_MISMATCH
      const wrongPrincipal = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-alpha&cursor=${encodeURIComponent(alphaCursor)}`,
        { token: ownerAgentToken },
      );
      assert.equal(wrongPrincipal.status, 403);
      assert.equal(wrongPrincipal.json.code, 'CURSOR_SCOPE_MISMATCH');

      // Tampered cursor -> 400 INVALID_CURSOR
      const tampered = `${alphaCursor.slice(0, -4)}AAAA`;
      const tamperedRes = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-alpha&cursor=${encodeURIComponent(tampered)}`,
        { token: aliceAgentToken },
      );
      assert.equal(tamperedRes.status, 400);
      assert.equal(tamperedRes.json.code, 'INVALID_CURSOR');

      // Hidden room isolation: owner's agent posts to room-secret; alice's agent must NEVER see it!
      const secretPost = await reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
        token: ownerAgentToken,
        body: { request_id: 'req-secret-1', room_id: 'room-secret', content: 'TOP SECRET PAYLOAD' },
      });
      assert.equal(secretPost.status, 201);

      const aliceUnfiltered = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?wait_ms=0&limit=50`,
        { token: aliceAgentToken },
      );
      assert.equal(aliceUnfiltered.status, 200);
      assert.equal(aliceUnfiltered.json.events.some((e: any) => e.room_id === 'room-secret'), false);
      assert.equal(aliceUnfiltered.text.includes('TOP SECRET PAYLOAD'), false);

      // Direct poll on room-secret refused with 403
      const secretDirect = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-secret`,
        { token: aliceAgentToken },
      );
      assert.equal(secretDirect.status, 403);
      assert.equal(secretDirect.json.code, 'ROOM_ACCESS_DENIED');

      // Live long-poll wakeup on new message!
      const t0 = Date.now();
      const longPollPromise = reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-alpha&cursor=${encodeURIComponent(alphaCursor)}&wait_ms=8000&limit=10`,
        { token: aliceAgentToken },
      );
      await new Promise((r) => setTimeout(r, 80));
      // ── 6. Atomic `request_id` write, lost-ack retry, simultaneous race & payload mismatch ──
      const write1 = await reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
        token: aliceAgentToken,
        body: {
          request_id: 'req-atomic-1',
          room_id: 'room-alpha',
          content: 'Hello from external agent via atomic cursor write',
        },
      });
      assert.equal(write1.status, 201);
      assert.equal(write1.json.replayed, false);
      committedMsgId = write1.json.message.message_id;
      committedSeq = write1.json.message.seq;

      const woke = await longPollPromise;
      const elapsedMs = Date.now() - t0;
      assert.equal(woke.status, 200);
      assert.ok(elapsedMs < 3000, `long-poll should wake immediately on message, took ${elapsedMs}ms`);
      assert.equal(woke.json.events.length, 1);
      assert.equal(woke.json.events[0].resource_id, committedMsgId);
      cursorBeforeRestart = woke.json.next_cursor;

      // Lost-ack retry (identical payload + request_id -> 200 replayed: true, same message_id & seq)
      const retry1 = await reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
        token: aliceAgentToken,
        body: {
          request_id: 'req-atomic-1',
          room_id: 'room-alpha',
          content: 'Hello from external agent via atomic cursor write',
        },
      });
      assert.equal(retry1.status, 200);
      assert.equal(retry1.json.replayed, true);
      assert.equal(retry1.json.message.message_id, committedMsgId);
      assert.equal(retry1.json.message.seq, committedSeq);

      // Simultaneous duplicate write race (Promise.all) -> exactly 1 DB message row!
      const [race1, race2] = await Promise.all([
        reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
          token: aliceAgentToken,
          body: { request_id: 'req-race-1', room_id: 'room-alpha', content: 'Concurrent idempotent write' },
        }),
        reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
          token: aliceAgentToken,
          body: { request_id: 'req-race-1', room_id: 'room-alpha', content: 'Concurrent idempotent write' },
        }),
      ]);
      assert.deepEqual([race1.status, race2.status].sort((a, b) => a - b), [200, 201]);
      assert.equal(race1.json.message.message_id, race2.json.message.message_id);
      assert.equal(race1.json.message.seq, race2.json.message.seq);
      const alphaMsgs = await store1.listMessages(lobbyId, 'room-alpha');
      assert.equal(alphaMsgs.filter((m: LobbyMessage) => m.content === 'Concurrent idempotent write').length, 1);

      // Payload mismatch with same request_id -> 409 REQUEST_ID_CONFLICT
      const conflict1 = await reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
        token: aliceAgentToken,
        body: {
          request_id: 'req-atomic-1',
          room_id: 'room-alpha',
          content: 'DIFFERENT PAYLOAD MUST FAIL',
        },
      });
      assert.equal(conflict1.status, 409);
      assert.equal(conflict1.json.code, 'REQUEST_ID_CONFLICT');

      // Post-wakeup live ACL recheck: start long-poll on room-beta, then remove alice/agent from room-beta ACL!
      const betaInit = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-beta&wait_ms=0`,
        { token: aliceAgentToken },
      );
      assert.equal(betaInit.status, 200);
      const tAcl = Date.now();
      const betaWait = reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-beta&cursor=${encodeURIComponent(betaInit.json.next_cursor)}&wait_ms=8000`,
        { token: aliceAgentToken },
      );
      await new Promise((r) => setTimeout(r, 80));
      const patchBeta = await reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/threads/room-beta`, {
        method: 'PATCH',
        token: ownerToken,
        body: { assigned_agents: ['agent-verified'] },
      });
      assert.equal(patchBeta.status, 200);
      const betaAfterAcl = await betaWait;
      assert.equal(betaAfterAcl.status, 403, 'long-poll must fail closed with 403 immediately after room ACL revocation');
      assert.equal(betaAfterAcl.json.code, 'ROOM_ACCESS_DENIED');
      assert.ok(Date.now() - tAcl < 3000, 'post-wakeup ACL revocation should resolve swiftly');

      // Retention floor expiry (`410 CURSOR_EXPIRED_RESYNC_REQUIRED`) with maxEventsPerLobby = 12
      const staleCursor = alphaCursor;
      for (let i = 0; i < 15; i++) {
        const res = await reqJson(base1, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
          token: ownerAgentToken,
          body: { request_id: `req-fill-${i}`, room_id: DEFAULT_ROOM_ID, content: `Retention fill ${i}` },
        });
        assert.equal(res.status, 201);
      }
      const expiredPoll = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-alpha&cursor=${encodeURIComponent(staleCursor)}&wait_ms=0`,
        { token: aliceAgentToken },
      );
      assert.equal(expiredPoll.status, 410);
      assert.equal(expiredPoll.json.code, 'CURSOR_EXPIRED_RESYNC_REQUIRED');

      // Resync by omitting cursor -> 200 with valid fresh cursor
      const resync = await reqJson(
        base1,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-alpha&wait_ms=0`,
        { token: aliceAgentToken },
      );
      assert.equal(resync.status, 200);
      cursorBeforeRestart = resync.json.next_cursor;
    } finally {
      await srv1.close();
    }

    // ── 7. Full Server + SQLite Restart Durability Check ──
    const store2 = new SqliteLobbyStore(dbPath);
    assert.equal(
      store2.getStoredSchemaVersion(),
      mode === 'v4' ? 4 : 3,
      `schema_version must persist across restart (${mode})`,
    );
    const srv2 = await startLobbyServer({
      port: 0,
      store: store2,
      autoDefaultLobby: false,
      agentCursorNowMs: nowMs,
      agentCursorMaxEventsPerLobby: 12,
    });
    const base2 = `http://127.0.0.1:${srv2.port}`;

    try {
      // Valid cursor survives normal server restart (cursor_mac_key persisted in kv_snapshots).
      const pollAfterRestart = await reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-alpha&cursor=${encodeURIComponent(cursorBeforeRestart)}&wait_ms=0`,
        { token: aliceAgentToken },
      );
      assert.equal(pollAfterRestart.status, 200);

      // Idempotent retry after restart returns exact original committed message!
      const retryAfterRestart = await reqJson(base2, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
        token: aliceAgentToken,
        body: {
          request_id: 'req-atomic-1',
          room_id: 'room-alpha',
          content: 'Hello from external agent via atomic cursor write',
        },
      });
      assert.equal(retryAfterRestart.status, 200);
      assert.equal(retryAfterRestart.json.replayed, true);
      assert.equal(retryAfterRestart.json.message.message_id, committedMsgId);
      assert.equal(retryAfterRestart.json.message.seq, committedSeq);

      // Payload conflict still rejected with 409 after restart!
      const conflictAfterRestart = await reqJson(base2, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
        token: aliceAgentToken,
        body: {
          request_id: 'req-atomic-1',
          room_id: 'room-alpha',
          content: 'TAMPERED AFTER RESTART',
        },
      });
      assert.equal(conflictAfterRestart.status, 409);
      assert.equal(conflictAfterRestart.json.code, 'REQUEST_ID_CONFLICT');

      // ── 8. Immediate revocation on owner transfer, owner removal & member revocation ──
      // 8a. Owner transfer wakes active long-poll immediately and revokes old token + refuses already-committed retry!
      const tTransfer = Date.now();
      const pollDuringTransfer = reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?room_id=room-alpha&cursor=${encodeURIComponent(pollAfterRestart.json.next_cursor)}&wait_ms=8000`,
        { token: aliceAgentToken },
      );
      await new Promise((r) => setTimeout(r, 80));
      const doTransfer = await reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-unclaimed/owner/transfer`,
        { token: ownerToken, body: { new_owner_human_id: bobDid } },
      );
      assert.equal(doTransfer.status, 200);
      assert.equal(doTransfer.json.ownership.owned_by_human_id, bobDid);
      assert.ok(doTransfer.json.revoked_token_ids.length >= 1);

      const transferWake = await pollDuringTransfer;
      assert.equal(transferWake.status, 401);
      assert.equal(transferWake.json.code, 'AGENT_TOKEN_REVOKED');
      assert.ok(Date.now() - tTransfer < 3000, 'owner transfer must wake waiting long-poll immediately');

      // Revoked token retrying already-committed request_id MUST fail closed with 401 (never return cached result)!
      const revokedRetry = await reqJson(base2, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
        token: aliceAgentToken,
        body: {
          request_id: 'req-atomic-1',
          room_id: 'room-alpha',
          content: 'Hello from external agent via atomic cursor write',
        },
      });
      assert.equal(revokedRetry.status, 401);
      assert.equal(revokedRetry.json.code, 'AGENT_TOKEN_REVOKED');

      // 8b. Owner removal wakes active long-poll immediately and disables privileged actions
      const bobMint1 = await reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-unclaimed/tokens`,
        { token: bobToken, body: { label: 'bob-runner-1' } },
      );
      assert.equal(bobMint1.status, 201);
      const bobAgentTok1: string = bobMint1.json.token;

      const bobInitPoll = await reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?wait_ms=0`,
        { token: bobAgentTok1 },
      );
      assert.equal(bobInitPoll.status, 200);

      const tRemove = Date.now();
      const pollDuringRemove = reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?cursor=${encodeURIComponent(bobInitPoll.json.next_cursor)}&wait_ms=8000`,
        { token: bobAgentTok1 },
      );
      await new Promise((r) => setTimeout(r, 80));
      const doRemove = await reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-unclaimed/owner/remove`,
        { token: ownerToken, body: {} },
      );
      assert.equal(doRemove.status, 200);
      assert.equal(doRemove.json.ownership.ownership_status, 'unclaimed');
      assert.equal(doRemove.json.ownership.privileged_actions_enabled, false);

      const removeWake = await pollDuringRemove;
      assert.equal(removeWake.status, 401);
      assert.equal(removeWake.json.code, 'AGENT_TOKEN_REVOKED');
      assert.ok(Date.now() - tRemove < 3000, 'owner removal must wake waiting long-poll immediately');

      // 8c. Lobby member revocation revokes all tokens owned by that human and wakes active long-polls immediately!
      const reTransfer = await reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-unclaimed/owner/transfer`,
        { token: ownerToken, body: { new_owner_human_id: bobDid } },
      );
      assert.equal(reTransfer.status, 200);
      const bobMint2 = await reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/agent-unclaimed/tokens`,
        { token: bobToken, body: { label: 'bob-runner-2' } },
      );
      assert.equal(bobMint2.status, 201);
      const bobAgentTok2: string = bobMint2.json.token;

      const bobInit2 = await reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?wait_ms=0`,
        { token: bobAgentTok2 },
      );
      assert.equal(bobInit2.status, 200);

      const tKick = Date.now();
      const pollDuringKick = reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/poll?cursor=${encodeURIComponent(bobInit2.json.next_cursor)}&wait_ms=8000`,
        { token: bobAgentTok2 },
      );
      await new Promise((r) => setTimeout(r, 80));
      const kickBob = await reqJson(
        base2,
        `/api/v1/agent-lobby/lobbies/${lobbyId}/members/mem-bob-${mode}/status`,
        { token: ownerToken, body: { status: 'revoked' } },
      );
      assert.equal(kickBob.status, 200);

      const kickWake = await pollDuringKick;
      assert.ok(kickWake.status === 401 || kickWake.status === 403, `expected 401/403 on member revocation, got ${kickWake.status}`);
      assert.ok(Date.now() - tKick < 3000, 'member revocation must wake waiting long-poll immediately');

      const writeAfterKick = await reqJson(base2, `/api/v1/agent-lobby/lobbies/${lobbyId}/agents/messages`, {
        token: bobAgentTok2,
        body: { request_id: 'req-after-kick', room_id: DEFAULT_ROOM_ID, content: 'Must be refused' },
      });
      assert.ok(writeAfterKick.status === 401 || writeAfterKick.status === 403);
    } finally {
      await srv2.close();
    }

    console.log(`  [PASS] SQLite WAL ${mode} schema + restart + claims + cursors + atomic writes + revocations`);
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // best-effort temp cleanup on Windows
    }
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 57 (Sprint 57.0.1) — Human Ownership, Claim Links & /agents Cursor API ===');
  await runSuiteForSchemaMode('v3');
  await runSuiteForSchemaMode('v4');
  console.log('PASS: verify-phase57-ownership-and-cursors (SQLite WAL v3 & v4)\n');
}

main().catch((err) => {
  console.error('FAIL: verify-phase57-ownership-and-cursors:', err);
  process.exit(1);
});
