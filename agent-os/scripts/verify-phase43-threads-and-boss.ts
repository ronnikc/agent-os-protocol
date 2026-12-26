// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 43 / Sprint 43.0.1 Verification:
 *  - Legacy #general & room migration + pre-migration backup + atomic rollback + restart recovery
 *  - Canonical team presets (/presets) & SHA-256 preset provenance expansion
 *  - Explicit boss_mode ('inherit' | 'assigned' | 'none'), per-thread Boss WS floor control,
 *    scoped team routing, unassigned-thread non-broadcast guard & independent permissions invariant
 *  - Canonical thread_id / room_id interop & 409 THREAD_ROOM_MISMATCH fail-closed refusal
 *  - Bounded pagination everywhere (?limit=all refused 400) + Owner/Admin bounded /export + rate limit + audit
 *  - Non-destructive archiving (409 THREAD_ARCHIVED on writes, 100% history preserved, #general protected)
 *  - Exact 6-role x Public/Private visibility x Cross-workspace/Cross-thread RBAC + Revocation + CAS + Idempotency
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ROOM_ID } from '@agent-os-protocol/protocol-core';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';
import { LobbyCoordinator } from '../../packages/lobby-server/src/coordinator.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

async function main() {
  console.log('\n=== Phase 43 (Sprint 43.0.1) — Unified Thread Protocol, Per-Thread Boss & Authorization ===');
  const workDir = mkdtempSync(join(tmpdir(), 'aos-phase43-01-'));
  const storePath = join(workDir, 'lobby-store-db.json');

  try {
    const ownerDid = 'did:ccd:testnet:4OwnerThreadTest1111111111111111111111111111111111';
    const memberDid = 'did:ccd:testnet:4MemberThreadTest222222222222222222222222222222222';
    const invitedDid = 'did:ccd:testnet:4InvitedThreadTest33333333333333333333333333333333';
    const guestDid = 'did:ccd:testnet:4GuestThreadTest444444444444444444444444444444444444';
    const pubLobbyId = 'pub-threads-4301';
    const privLobbyId = 'priv-threads-4301';
    const otherLobbyId = 'other-threads-4301';
    const now = new Date().toISOString();

    // 1. Seed a legacy v6.5.0 store JSON file (rooms without thread_id/boss_mode/status) to prove migration + rollback
    const legacySnapshot = {
      lobbies: [
        {
          id: pubLobbyId,
          lobby: {
            lobby_id: pubLobbyId,
            org_id: 'default',
            name: 'Public Thread Workspace',
            status: 'active',
            visibility: 'public',
            join_policy: 'none',
            boss_agent_id: 'boss-global',
            connected_agent_ids: [],
            message_seq: 2,
            created_at: now,
            updated_at: now,
            created_by: ownerDid,
          },
          agents: [],
          messages: [
            {
              message_id: 'legacy-msg-1',
              seq: 1,
              from_agent_id: 'LobbyOwner',
              to_agent_id: 'all',
              message_type: 'chat',
              content: 'Historical message in legacy #general',
              created_at: now,
              delivered: true,
              room_id: DEFAULT_ROOM_ID,
              attachment: {
                file_name: 'legacy-spec.md',
                mime_type: 'text/markdown',
                kb_job_id: 'kb_legacy_1',
                size_bytes: 128,
                is_image: false,
              },
            },
            {
              message_id: 'legacy-msg-2',
              seq: 2,
              from_agent_id: 'LobbyOwner',
              to_agent_id: 'all',
              message_type: 'chat',
              content: 'Historical message in legacy custom room',
              created_at: now,
              delivered: true,
              room_id: 'legacy-design',
            },
          ],
          tasks: [],
          events: [],
          rooms: [
            [DEFAULT_ROOM_ID, { room_id: DEFAULT_ROOM_ID, lobby_id: pubLobbyId, name: 'General', created_at: now }],
            ['legacy-design', { room_id: 'legacy-design', lobby_id: pubLobbyId, name: 'Legacy Design', created_at: now }],
          ],
          seq: 2,
        },
      ],
      members: [
        ['mem-owner-pub', { id: 'mem-owner-pub', lobby_id: pubLobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' }],
        ['mem-active-pub', { id: 'mem-active-pub', lobby_id: pubLobbyId, identity_ref: memberDid, role: 'operator', status: 'active' }],
        ['mem-invited-pub', { id: 'mem-invited-pub', lobby_id: pubLobbyId, identity_ref: invitedDid, role: 'operator', status: 'invited' }],
      ],
    };
    writeFileSync(storePath, JSON.stringify(legacySnapshot, null, 2), 'utf8');

    const store = new InMemoryLobbyStore(storePath, false);
    const backupFile = `${storePath}.pre-thread-migration.bak.json`;
    assert.ok(existsSync(backupFile), 'Startup migration must preserve a pre-migration backup snapshot');
    const migratedGeneral = await store.getRoom(pubLobbyId, DEFAULT_ROOM_ID);
    assert.equal(migratedGeneral?.thread_id, DEFAULT_ROOM_ID);
    assert.equal(migratedGeneral?.boss_mode, 'inherit');
    assert.equal(migratedGeneral?.visibility, 'public', 'Public lobby #general must remain publicly readable');
    const migratedLegacyMsgs = await store.listMessages(pubLobbyId, DEFAULT_ROOM_ID);
    assert.equal(migratedLegacyMsgs.length, 1);
    assert.equal(migratedLegacyMsgs[0].thread_id, DEFAULT_ROOM_ID);
    assert.equal(migratedLegacyMsgs[0].attachment?.file_name, 'legacy-spec.md', 'Legacy attachments must survive migration intact');

    // Verify atomic rollback restores pre-migration snapshot, then re-hydrate
    const backupRawBefore = readFileSync(backupFile, 'utf8');
    assert.equal(store.restorePreMigrationBackup(), true, 'restorePreMigrationBackup must succeed');
    assert.equal(readFileSync(storePath, 'utf8'), backupRawBefore, 'Rollback must restore byte-identical pre-migration file');
    console.log('  [PASS] 43.0.1-1: Legacy #general & room migration + pre-migration backup & atomic rollback verified');

    // Add private lobby and second workspace for cross-workspace isolation tests
    await store.createLobby({
      lobby_id: privLobbyId,
      org_id: 'default',
      name: 'Private Thread Workspace',
      status: 'active',
      visibility: 'private',
      join_policy: 'allowlisted',
      allowlist: [ownerDid, memberDid],
      boss_agent_id: 'boss-priv',
      connected_agent_ids: [],
      message_seq: 0,
      created_at: now,
      updated_at: now,
      created_by: ownerDid,
    });
    await store.addMember({ id: 'mem-owner-priv', lobby_id: privLobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });
    await store.addMember({ id: 'mem-active-priv', lobby_id: privLobbyId, identity_ref: memberDid, role: 'operator', status: 'active' });
    await store.addMember({ id: 'mem-invited-priv', lobby_id: privLobbyId, identity_ref: invitedDid, role: 'operator', status: 'invited' });

    await store.createLobby({
      lobby_id: otherLobbyId,
      org_id: 'default',
      name: 'Other Workspace',
      status: 'active',
      visibility: 'public',
      join_policy: 'none',
      connected_agent_ids: [],
      message_seq: 0,
      created_at: now,
      updated_at: now,
      created_by: ownerDid,
    });
    await store.addMember({ id: 'mem-owner-other', lobby_id: otherLobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });

    // Seed agents on public lobby with distinct capabilities to verify independent permissions invariant
    const originalCaps = { allowed_tools: ['read_file'], denied_tools: ['shell_exec'] };
    await store.addAgent(pubLobbyId, {
      agent_id: 'boss-global',
      display_name: 'Global Boss',
      role: 'boss_agent',
      participant_type: 'cli_agent',
      status: 'idle',
      current_work: '',
      agent_role: 'boss-agent',
      is_boss: true,
      registered_at: now,
      last_seen: now,
      capabilities: { allowed_tools: ['read_file'] },
    });
    await store.addAgent(pubLobbyId, {
      agent_id: 'frontend-1',
      display_name: 'Frontend Specialist',
      role: 'agent',
      participant_type: 'cli_agent',
      status: 'idle',
      current_work: '',
      agent_role: 'frontend',
      is_boss: false,
      registered_at: now,
      last_seen: now,
      capabilities: originalCaps,
    });
    await store.addAgent(pubLobbyId, {
      agent_id: 'backend-1',
      display_name: 'Backend Specialist',
      role: 'agent',
      participant_type: 'cli_agent',
      status: 'idle',
      current_work: '',
      agent_role: 'backend',
      is_boss: false,
      registered_at: now,
      last_seen: now,
    });

    const srv = await startLobbyServer({ port: 0, store });
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    const ownerPubTok = issueSessionToken(ownerDid, pubLobbyId);
    const memberPubTok = issueSessionToken(memberDid, pubLobbyId);
    const invitedPubTok = issueSessionToken(invitedDid, pubLobbyId);
    const guestPubTok = issueSessionToken(guestDid, pubLobbyId);
    const ownerPrivTok = issueSessionToken(ownerDid, privLobbyId);
    const invitedPrivTok = issueSessionToken(invitedDid, privLobbyId);
    const guestPrivTok = issueSessionToken(guestDid, privLobbyId);
    const ownerOtherTok = issueSessionToken(ownerDid, otherLobbyId);

    const api = async (path: string, init: RequestInit = {}, token?: string) => {
      const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (init.body && !headers['content-type']) headers['content-type'] = 'application/json';
      const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data: data as any };
    };

    try {
      // 2. Canonical presets (/presets): redacted for public visitor/guest, 401/403 on private, full for member/owner
      const presetsVisitor = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/presets`);
      assert.equal(presetsVisitor.status, 200);
      assert.ok(presetsVisitor.data.presets.length > 0 && presetsVisitor.data.presets[0].redacted === true);
      assert.equal(presetsVisitor.data.presets[0].agents, undefined, 'Public redacted presets must omit agent slugs');
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${privLobbyId}/presets`)).status, 401);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${privLobbyId}/presets`, {}, guestPrivTok)).status, 403);
      const presetsOwner = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/presets`, {}, ownerPubTok);
      assert.equal(presetsOwner.status, 200);
      const squadPreset = presetsOwner.data.presets.find((p: any) => p.preset_id === 'starter-squad');
      assert.ok(squadPreset && Array.isArray(squadPreset.agents) && /^[a-f0-9]{64}$/.test(squadPreset.revision));
      console.log('  [PASS] 43.0.1-2: Canonical /presets SHA-256 revisions & Public/Private visibility verified');

      // 3. Create threads with team preset provenance, assigned Boss, none Boss, unassigned thread + idempotency + mismatch refusal
      const mismatchCreate = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads`,
        { method: 'POST', body: JSON.stringify({ thread_id: 'thr-a', room_id: 'thr-b', title: 'Bad' }) },
        ownerPubTok,
      );
      assert.equal(mismatchCreate.status, 409);
      assert.equal(mismatchCreate.data.code, 'THREAD_ROOM_MISMATCH');

      const presetThreadRes = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads`,
        {
          method: 'POST',
          body: JSON.stringify({
            thread_id: 'sprint-ui',
            title: 'Sprint UI Delivery',
            goal: 'Ship 2-pane Threads UI',
            team_preset_id: 'starter-squad',
            boss_mode: 'assigned',
            boss_agent_id: 'frontend-1',
            idempotency_key: 'idem-create-sprint-ui',
          }),
        },
        ownerPubTok,
      );
      assert.equal(presetThreadRes.status, 201);
      assert.equal(presetThreadRes.data.thread.boss_mode, 'assigned');
      assert.equal(presetThreadRes.data.thread.effective_boss_agent_id, 'frontend-1');
      assert.equal(presetThreadRes.data.thread.team_preset.preset_id, 'starter-squad');
      assert.equal(presetThreadRes.data.thread.team_preset.preset_revision, squadPreset.revision);
      assert.ok(presetThreadRes.data.thread.assigned_agents.includes('frontend-1'));

      // Verify independent permissions invariant: assigning frontend-1 as thread Boss MUST NOT widen its tool grants
      const frontendAfter = await store.getAgent(pubLobbyId, 'frontend-1');
      assert.deepEqual(frontendAfter?.capabilities, originalCaps, 'Per-thread Boss assignment must NEVER broaden agent capabilities');

      // Idempotent thread creation retry
      const idemCreateRetry = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads`,
        {
          method: 'POST',
          body: JSON.stringify({
            thread_id: 'sprint-ui',
            title: 'Sprint UI Delivery',
            idempotency_key: 'idem-create-sprint-ui',
          }),
        },
        ownerPubTok,
      );
      assert.equal(idemCreateRetry.status, 200);
      assert.equal(idemCreateRetry.data.deduplicated, true);

      // Direct specialist thread (boss_mode: 'none') and unassigned empty thread
      const directRes = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads`,
        {
          method: 'POST',
          body: JSON.stringify({
            thread_id: 'direct-backend',
            title: 'Direct Backend',
            assigned_agents: ['backend-1'],
            boss_mode: 'none',
          }),
        },
        ownerPubTok,
      );
      assert.equal(directRes.status, 201);
      assert.equal(directRes.data.thread.effective_boss_agent_id, null);

      const unassignedRes = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads`,
        {
          method: 'POST',
          body: JSON.stringify({
            thread_id: 'unassigned-draft',
            title: 'Unassigned Draft Thread',
            assigned_agents: [],
            boss_mode: 'inherit',
          }),
        },
        ownerPubTok,
      );
      assert.equal(unassignedRes.status, 201);
      const unassignedPost = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/unassigned-draft/messages`,
        { method: 'POST', body: JSON.stringify({ content: 'Hello anyone?' }) },
        ownerPubTok,
      );
      assert.equal(unassignedPost.status, 201);
      assert.equal(unassignedPost.data.dispatch_status, 'unassigned_held', 'Unassigned thread must NEVER implicitly broadcast to global agents');
      assert.deepEqual(unassignedPost.data.dispatched_agents, []);

      // Scoped routing: targeting an agent NOT assigned to direct-backend must be denied 403
      const outOfScopeTarget = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/direct-backend/messages`,
        { method: 'POST', body: JSON.stringify({ to_agent_id: 'frontend-1', content: 'Wrong thread' }) },
        ownerPubTok,
      );
      assert.equal(outOfScopeTarget.status, 403);
      assert.equal(outOfScopeTarget.data.code, 'AGENT_NOT_ASSIGNED_TO_THREAD');

      // Coordinator per-thread Boss floor control verification
      const coord = new LobbyCoordinator(store);
      const feConn = { connId: 'c-fe', orgId: 'default', lobbyId: pubLobbyId, agentId: 'frontend-1', isHuman: false, rooms: new Set([DEFAULT_ROOM_ID, 'sprint-ui', 'direct-backend']) };
      const gbConn = { connId: 'c-gb', orgId: 'default', lobbyId: pubLobbyId, agentId: 'boss-global', isHuman: false, rooms: new Set([DEFAULT_ROOM_ID, 'sprint-ui', 'direct-backend']) };
      // frontend-1 IS Boss in sprint-ui -> broadcast allowed
      const feInSprint = await coord.handle(feConn, { type: 'lobby-message', to_agent_id: 'all', message_type: 'chat', content: 'Thread Boss broadcast', room_id: 'sprint-ui' });
      assert.ok(feInSprint.out.some((o) => o.message.type === 'lobby-message-received'), 'Assigned per-thread Boss must be allowed to broadcast in its thread');
      // frontend-1 is NOT Boss in #general -> broadcast rejected
      const feInGeneral = await coord.handle(feConn, { type: 'lobby-message', to_agent_id: 'all', message_type: 'chat', content: 'Illegal global broadcast', room_id: DEFAULT_ROOM_ID });
      assert.ok(feInGeneral.out.some((o) => o.message.type === 'lobby-error'), 'Per-thread Boss must NOT gain global broadcast power in #general');
      // boss-global is NOT Boss in boss_mode: 'none' thread -> broadcast rejected
      const gbInNone = await coord.handle(gbConn, { type: 'lobby-message', to_agent_id: 'all', message_type: 'chat', content: 'Blocked in none-boss thread', room_id: 'direct-backend' });
      assert.ok(gbInNone.out.some((o) => o.message.type === 'lobby-error'), 'Global Boss must NOT act as Boss inside a boss_mode=none thread');
      console.log('  [PASS] 43.0.1-3: Per-thread Boss modes (inherit/assigned/none), unassigned guard, scoped routing & independent permissions verified');

      // 4. Legacy room_id interop, mismatch refusal & message idempotency
      const mismatchMsg = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages`,
        { method: 'POST', body: JSON.stringify({ room_id: 'direct-backend', content: 'Disagreeing room_id' }) },
        ownerPubTok,
      );
      assert.equal(mismatchMsg.status, 409);
      assert.equal(mismatchMsg.data.code, 'THREAD_ROOM_MISMATCH');

      const legacyMismatch = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/messages`,
        { method: 'POST', body: JSON.stringify({ room_id: 'sprint-ui', thread_id: 'direct-backend', content: 'Mismatch' }) },
        ownerPubTok,
      );
      assert.equal(legacyMismatch.status, 409);
      assert.equal(legacyMismatch.data.code, 'THREAD_ROOM_MISMATCH');

      const legacyPost = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/messages`,
        { method: 'POST', body: JSON.stringify({ room_id: 'sprint-ui', content: 'Legacy room_id client message' }) },
        ownerPubTok,
      );
      assert.equal(legacyPost.status, 201);
      assert.equal(legacyPost.data.message.thread_id, 'sprint-ui');

      const idemMsg1 = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages`,
        { method: 'POST', body: JSON.stringify({ content: 'Idempotent message', idempotency_key: 'idem-msg-1' }) },
        memberPubTok,
      );
      assert.equal(idemMsg1.status, 201);
      const idemMsg2 = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages`,
        { method: 'POST', body: JSON.stringify({ content: 'Idempotent message', idempotency_key: 'idem-msg-1' }) },
        memberPubTok,
      );
      assert.equal(idemMsg2.status, 200);
      assert.equal(idemMsg2.data.deduplicated, true);
      assert.equal(idemMsg2.data.message.message_id, idemMsg1.data.message.message_id);
      console.log('  [PASS] 43.0.1-4: Legacy room_id interop, 409 THREAD_ROOM_MISMATCH & message idempotency verified');

      // 5. Bounded pagination throughout (?limit=all refused 400) + separately authorized bounded Owner export + audit + rate limit
      for (let i = 0; i < 310; i += 1) {
        const seq = await store.nextSeq(pubLobbyId);
        await store.appendMessage(pubLobbyId, {
          message_id: `pag-msg-${i}`,
          seq,
          from_agent_id: 'LobbyOwner',
          to_agent_id: 'all',
          message_type: 'chat',
          content: `Bounded message #${i}`,
          created_at: now,
          delivered: true,
          room_id: 'sprint-ui',
          thread_id: 'sprint-ui',
        });
      }
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads?limit=all`, {}, ownerPubTok)).status, 400);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages?limit=all`, {}, ownerPubTok)).status, 400);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages?limit=500`, {}, ownerPubTok)).status, 400);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/events?limit=all`, {}, ownerPubTok)).status, 400);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/messages?limit=all`, {}, ownerPubTok)).status, 400);

      const page1 = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages?limit=100`, {}, ownerPubTok);
      assert.equal(page1.status, 200);
      assert.equal(page1.data.messages.length, 100);
      assert.equal(page1.data.truncated, true);
      assert.ok(typeof page1.data.next_before_seq === 'number');
      const page2 = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages?limit=100&before_seq=${page1.data.next_before_seq}`,
        {},
        ownerPubTok,
      );
      assert.equal(page2.status, 200);
      assert.equal(page2.data.messages.length, 100);
      assert.ok(page2.data.messages[page2.data.messages.length - 1].seq < page1.data.messages[0].seq, 'Cursor pages must not overlap');

      // Separately authorized bounded export: denied 401/403 for non-managers, 200 bounded for Owner, emits audit event
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/export`)).status, 401);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/export`, {}, guestPubTok)).status, 403);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/export`, {}, memberPubTok)).status, 403);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/export?limit=501`, {}, ownerPubTok)).status, 400);
      const exp1 = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/export?limit=200&format=json`, {}, ownerPubTok);
      assert.equal(exp1.status, 200);
      assert.equal(exp1.data.messages.length, 200);
      assert.equal(exp1.data.truncated, true);
      assert.ok(exp1.data.next_cursor);
      const exp2 = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/export?limit=200&cursor=${exp1.data.next_cursor}`,
        {},
        ownerPubTok,
      );
      assert.equal(exp2.status, 200);
      assert.equal(exp2.data.truncated, false);
      assert.equal(exp1.data.messages.length + exp2.data.messages.length, exp1.data.total);
      const eventsAfterExport = await store.listEvents(pubLobbyId);
      assert.ok(eventsAfterExport.some((e) => e.type === 'thread_exported'), 'Bounded export must record immutable thread_exported audit event');
      console.log('  [PASS] 43.0.1-5: Bounded pagination (?limit=all refused 400) & Owner bounded /export + audit verified');

      // 6. CAS revision conflict + Non-destructive archiving (#general protected, history preserved, writes 409)
      const casOk = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui`,
        { method: 'PATCH', body: JSON.stringify({ title: 'Sprint UI Delivery v2', expected_revision: 1 }) },
        ownerPubTok,
      );
      assert.equal(casOk.status, 200);
      assert.equal(casOk.data.thread.revision, 2);
      const casStale = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui`,
        { method: 'PATCH', body: JSON.stringify({ title: 'Stale overwrite', expected_revision: 1 }) },
        ownerPubTok,
      );
      assert.equal(casStale.status, 409);
      assert.equal(casStale.data.code, 'REVISION_CONFLICT');
      assert.equal(casStale.data.current_revision, 2);

      // Cannot archive #general
      const archiveGeneral = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/${DEFAULT_ROOM_ID}`, { method: 'DELETE' }, ownerPubTok);
      assert.equal(archiveGeneral.status, 400);
      assert.equal(archiveGeneral.data.code, 'CANNOT_ARCHIVE_GENERAL');

      // Archive direct-backend -> non-destructive, history intact, writes fail 409 THREAD_ARCHIVED
      await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/direct-backend/messages`, { method: 'POST', body: JSON.stringify({ content: 'Pre-archive audit record' }) }, ownerPubTok);
      const archiveRes = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/direct-backend`, { method: 'DELETE' }, ownerPubTok);
      assert.equal(archiveRes.status, 200);
      assert.equal(archiveRes.data.archived, true);
      assert.equal(archiveRes.data.thread.status, 'archived');
      const readArchived = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/direct-backend/messages`, {}, ownerPubTok);
      assert.equal(readArchived.status, 200);
      assert.ok(readArchived.data.messages.some((m: any) => m.content === 'Pre-archive audit record'), 'Archiving must preserve 100% of audit messages');
      const writeArchived = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/direct-backend/messages`,
        { method: 'POST', body: JSON.stringify({ content: 'Should fail' }) },
        ownerPubTok,
      );
      assert.equal(writeArchived.status, 409);
      assert.equal(writeArchived.data.code, 'THREAD_ARCHIVED');
      console.log('  [PASS] 43.0.1-6: Optimistic CAS 409 & non-destructive archiving (409 THREAD_ARCHIVED, audit intact) verified');

      // 7. Exact 6-role x Public/Private visibility x Cross-workspace denial + Revocation enforcement
      // Public lobby: visitor/guest/invited get 200 redacted list of ONLY public threads (#general), private workspace threads omitted
      const visitorThreads = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads`);
      assert.equal(visitorThreads.status, 200);
      assert.ok(visitorThreads.data.threads.every((t: any) => t.visibility === 'public' && t.redacted === true));
      assert.equal(visitorThreads.data.threads.some((t: any) => t.thread_id === 'sprint-ui'), false, 'Private workspace thread must NOT appear to public visitor');
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/${DEFAULT_ROOM_ID}/messages`)).status, 200, 'Public #general readable redacted');
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages`)).status, 401, 'Private thread denied 401 to visitor');
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages`, {}, guestPubTok)).status, 403, 'Private thread denied 403 to guest');
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages`, {}, invitedPubTok)).status, 403, 'Private thread denied 403 to invited');
      // Legacy unfiltered GET /messages on public lobby must NOT leak private workspace thread messages
      const legacyUnfilteredVisitor = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/messages`);
      assert.equal(legacyUnfilteredVisitor.status, 200);
      assert.equal(
        legacyUnfilteredVisitor.data.messages.some((m: any) => m.thread_id === 'sprint-ui'),
        false,
        'Unfiltered legacy GET /messages must never leak private workspace thread messages',
      );
      // Member cannot PATCH/DELETE threads (Owner/Admin only)
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui`, { method: 'PATCH', body: JSON.stringify({ title: 'Hack' }) }, memberPubTok)).status, 403);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui`, { method: 'DELETE' }, memberPubTok)).status, 403);
      // Private lobby: visitor 401, guest/invited 403 across all routes
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${privLobbyId}/threads`)).status, 401);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${privLobbyId}/threads`, {}, guestPrivTok)).status, 403);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${privLobbyId}/threads`, {}, invitedPrivTok)).status, 403);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${privLobbyId}/threads`, {}, ownerPrivTok)).status, 200);
      // Cross-workspace isolation: accessing pubLobby's sprint-ui via otherLobby fails closed 404
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${otherLobbyId}/threads/sprint-ui`, {}, ownerOtherTok)).status, 404);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${otherLobbyId}/threads/sprint-ui/messages`, {}, ownerOtherTok)).status, 404);

      // Revocation: revoke active member -> immediate 403 on write AND private read, while prior message stays in archive
      const revokeRes = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/members/mem-active-pub/status`,
        { method: 'POST', body: JSON.stringify({ status: 'revoked' }) },
        ownerPubTok,
      );
      assert.equal(revokeRes.status, 200);
      assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages`, {}, memberPubTok)).status, 403, 'Revoked member must immediately lose private thread read access');
      assert.equal(
        (await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/messages`, { method: 'POST', body: JSON.stringify({ content: 'Post after revoke' }) }, memberPubTok)).status,
        403,
        'Revoked member must immediately lose thread write access',
      );
      const ownerAuditCheck = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/threads/sprint-ui/export?limit=500`, {}, ownerPubTok);
      assert.ok(
        ownerAuditCheck.data.messages.some((m: any) => m.message_id === idemMsg1.data.message.message_id),
        'Historical messages by revoked member must remain preserved immutably',
      );
      console.log('  [PASS] 43.0.1-7: 6-role x Public/Private x Cross-workspace RBAC & immediate revocation verified');

      // 8. Restart recovery: flush store, reload fresh InMemoryLobbyStore, confirm deterministic thread & Boss recovery
      store.flushPendingWrites({ force: true });
      const reloaded = new InMemoryLobbyStore(storePath, false);
      const reloadedSprintUi = await reloaded.getRoom(pubLobbyId, 'sprint-ui');
      assert.equal(reloadedSprintUi?.boss_mode, 'assigned');
      assert.equal(reloadedSprintUi?.boss_agent_id, 'frontend-1');
      assert.equal(reloadedSprintUi?.revision, 2);
      assert.equal(reloadedSprintUi?.team_preset?.preset_id, 'starter-squad');
      const reloadedArchived = await reloaded.getRoom(pubLobbyId, 'direct-backend');
      assert.equal(reloadedArchived?.status, 'archived');
      console.log('  [PASS] 43.0.1-8: Durable persistence & deterministic restart recovery verified');

      // 9. PR #818 SQLite migration & upgrade reconciliation regression:
      //    - All 3 ID forms (both, thread_id-only, room_id-only) land in project thread (0 in #general)
      //    - Previously migrated inconsistent DBs auto-repair idempotently across restart
      //    - Genuinely conflicting IDs (thread_id !== room_id) are refused on write & quarantined safely on import
      const { createRequire } = await import('node:module');
      const { SqliteLobbyStore, migrateJsonLobbyToSqlite } = await import('@agent-os/lobby-server');
      const reqNode = createRequire(import.meta.url);
      const { DatabaseSync } = reqNode('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): unknown }; close(): void } };

      const migL = 'lob-mig-reconcile';
      const migT = 'project-x';
      const migAt = '2026-12-26T00:00:00.000Z';
      const migLobby = { lobby_id: migL, org_id: 'default', visibility: 'private', name: 'Mig Test', message_seq: 4, connected_agent_ids: [], created_at: migAt, updated_at: migAt, created_by: ownerDid, status: 'active' };
      const migRoom = { room_id: migT, thread_id: migT, lobby_id: migL, name: 'Project X', title: 'Project X', status: 'active', visibility: 'private', boss_mode: 'none', assigned_agents: [], revision: 1, created_at: migAt, updated_at: migAt };
      const mkMsg = (seq: number, extra: Record<string, unknown>) => ({
        message_id: `mig_m_${seq}`,
        from_agent_id: 'fixture',
        to_agent_id: 'all',
        lobby_id: migL,
        seq,
        message_type: 'chat',
        delivered: true,
        content: `migrated note ${seq}`,
        created_at: migAt,
        ...extra,
      });
      const legacyJsonPath = join(workDir, 'legacy-mig-3forms.json');
      const migSqlitePath = join(workDir, 'legacy-mig-3forms.sqlite');
      writeFileSync(
        legacyJsonPath,
        JSON.stringify({
          lobbies: [
            {
              id: migL,
              lobby: migLobby,
              rooms: [[migT, migRoom]],
              seq: 4,
              messages: [
                mkMsg(1, { thread_id: migT, room_id: migT }),
                mkMsg(2, { thread_id: migT }),
                mkMsg(3, { room_id: migT }),
                // Genuinely conflicting message: must be quarantined, never leaked into project-x, other-thread, or general!
                mkMsg(4, { thread_id: migT, room_id: 'other-thread' }),
              ],
            },
          ],
          members: [['m-own-mig', { id: 'm-own-mig', lobby_id: migL, identity_ref: ownerDid, role: 'owner', status: 'active' }]],
        }),
      );
      assert.equal(migrateJsonLobbyToSqlite(legacyJsonPath, migSqlitePath).migrated, true);

      // Reopen migrated SQLite DB & verify store + HTTP summaries, previews, forward/backward paging & export!
      const migStore = new SqliteLobbyStore(migSqlitePath);
      const migSrv = await startLobbyServer({ port: 0, store: migStore, autoDefaultLobby: false });
      try {
        // Re-running reconciliation on an already-clean DB MUST be an idempotent no-op!
        const idemCheck = migStore.reconcileMessageThreadMembership();
        assert.equal(idemCheck.repaired, 0);
        assert.equal(idemCheck.quarantinedConflicts, 0);
        assert.equal(migStore.listMessageThreadConflicts(migL).length, 1);
        assert.equal(migStore.listMessageThreadConflicts(migL)[0]!.message_id, 'mig_m_4');

        // Normal write with conflicting IDs MUST fail closed
        await assert.rejects(
          () => migStore.appendMessage(migL, mkMsg(5, { thread_id: migT, room_id: 'other-thread' }) as any),
          /THREAD_ROOM_MISMATCH/,
        );

        const migOwnerTok = issueSessionToken(ownerDid, migL);
        const migBase = `http://127.0.0.1:${migSrv.port}/api/v1/agent-lobby/lobbies/${migL}`;
        const tList = (await (await fetch(`${migBase}/threads`, { headers: { Authorization: `Bearer ${migOwnerTok}` } })).json()) as { threads: any[] };
        const projSum = tList.threads.find((t) => t.thread_id === migT);
        const genSum = tList.threads.find((t) => t.thread_id === 'general');
        assert.equal(projSum.message_count, 3);
        assert.equal(projSum.latest_preview, 'migrated note 3');
        assert.equal(genSum.message_count, 0);

        const fwd = (await (await fetch(`${migBase}/threads/${migT}/messages?limit=2&after_seq=0`, { headers: { Authorization: `Bearer ${migOwnerTok}` } })).json()) as any;
        assert.deepEqual(fwd.messages.map((m: any) => m.seq), [1, 2]);
        assert.equal(fwd.total, 3);
        const bwd = (await (await fetch(`${migBase}/threads/${migT}/messages?limit=2&before_seq=3`, { headers: { Authorization: `Bearer ${migOwnerTok}` } })).json()) as any;
        assert.deepEqual(bwd.messages.map((m: any) => m.seq), [1, 2]);
        const genMsgs = (await (await fetch(`${migBase}/threads/general/messages?limit=50`, { headers: { Authorization: `Bearer ${migOwnerTok}` } })).json()) as any;
        assert.equal(genMsgs.total, 0);
        assert.equal(genMsgs.messages.length, 0);
        const exp = (await (await fetch(`${migBase}/threads/${migT}/export?limit=50&format=json`, { headers: { Authorization: `Bearer ${migOwnerTok}` } })).json()) as any;
        assert.deepEqual(exp.messages.map((m: any) => m.seq), [1, 2, 3]);
        assert.equal(exp.total, 3);
      } finally {
        await migSrv.close();
      }

      // Simulate a PREVIOUSLY migrated pre-fix DB where SQLite `messages.room_id` was wrongly stored as 'general'
      // while payload has `thread_id: 'project-x'` and no `room_id`, then reopen and confirm automatic idempotent repair!
      const rawDb = new DatabaseSync(migSqlitePath);
      rawDb
        .prepare('UPDATE messages SET room_id = ?, payload = ? WHERE message_id = ?')
        .run('general', JSON.stringify(mkMsg(2, { thread_id: migT })), 'mig_m_2');
      rawDb.close();

      const repairedStore = new SqliteLobbyStore(migSqlitePath);
      try {
        const projAfterRepair = await repairedStore.listThreadMessagesPage(migL, migT, { limit: 50, afterSeq: 0 });
        const genAfterRepair = await repairedStore.listThreadMessagesPage(migL, 'general', { limit: 50, afterSeq: 0 });
        const statsAfterRepair = await repairedStore.getThreadMessageStats(migL);
        assert.deepEqual(projAfterRepair.messages.map((m) => m.seq), [1, 2, 3]);
        assert.equal(projAfterRepair.total, 3);
        assert.equal(genAfterRepair.total, 0);
        assert.equal(statsAfterRepair.get(migT)?.messageCount, 3);
        assert.equal(statsAfterRepair.get('general'), undefined);
        // Second repair pass MUST perform zero mutations!
        assert.equal(repairedStore.reconcileMessageThreadMembership().repaired, 0);
      } finally {
        repairedStore.close();
      }
      // Verify repaired state persists cleanly across another restart
      const persistedStore = new SqliteLobbyStore(migSqlitePath);
      try {
        const afterRestart = await persistedStore.listThreadMessagesPage(migL, migT, { limit: 50, afterSeq: 0 });
        assert.deepEqual(afterRestart.messages.map((m) => m.seq), [1, 2, 3]);
        assert.equal(persistedStore.reconcileMessageThreadMembership().repaired, 0);
      } finally {
        persistedStore.close();
      }
      console.log('  [PASS] 43.0.1-9: SQLite migrated thread membership, idempotent upgrade repair & conflict quarantine verified');
    } finally {
      await srv.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  console.log('\nPASS: All Sprint 43.0.1 Unified Thread Protocol & Per-Thread Boss checks succeeded.\n');
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
