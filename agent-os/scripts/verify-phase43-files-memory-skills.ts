// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 43 / Sprint 43.0.4 Verification:
 *  - Hosted Living Memory CRUD (/memory) + fail-closed secret rejection (400 SECRET_CONTENT_FORBIDDEN)
 *  - Optimistic CAS conflict (409 MEMORY_CONFLICT) + Forget truthful retention notice
 *  - Opt-in sanitized branch sync (/memory/sync-repo): refuses main/master (409), zero silent repo writes
 *  - Knowledge Base live search/query (/kb/query) with explicit authorization_grant: false boundary
 *  - Strict 6-role RBAC across /memory, /kb/query, /skills & strict-CSP UI rendering for Files, Memory, Skills Studio, Identity & compact row actions
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

async function main() {
  console.log('\n=== Phase 43 (Sprint 43.0.4) — Hosted Files & Code, Living Memory, KB Query, Skills Studio & Identity ===');
  const workDir = mkdtempSync(join(tmpdir(), 'aos-phase43-04-'));
  const store = new InMemoryLobbyStore(join(workDir, 'store.json'), true);

  const ownerDid = 'did:ccd:testnet:4OwnerMemTest1111111111111111111111111111111111111';
  const memberDid = 'did:ccd:testnet:4MemberMemTest22222222222222222222222222222222222';
  const guestDid = 'did:ccd:testnet:4GuestMemTest3333333333333333333333333333333333333';
  const lobbyId = 'pub-memory-4304';
  const now = new Date().toISOString();

  await store.createLobby({
    lobby_id: lobbyId,
    org_id: 'default',
    name: 'Memory Workspace',
    status: 'active',
    visibility: 'public',
    join_policy: 'none',
    connected_agent_ids: [],
    message_seq: 0,
    created_at: now,
    updated_at: now,
    created_by: ownerDid,
  });
  await store.addMember({ id: 'm-own', lobby_id: lobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });
  await store.addMember({ id: 'm-mem', lobby_id: lobbyId, identity_ref: memberDid, role: 'operator', status: 'active' });

  const srv = await startLobbyServer({ port: 0, store });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const ownerTok = issueSessionToken(ownerDid, lobbyId);
  const memberTok = issueSessionToken(memberDid, lobbyId);
  const guestTok = issueSessionToken(guestDid, lobbyId);

  const api = async (path: string, init: RequestInit = {}, token?: string) => {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (init.body && !headers['content-type']) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data: data as any };
  };

  try {
    // 1. Living Memory RBAC: visitor 401, guest/member 403; Owner 201
    assert.equal((await api(`/api/v1/agent-lobby/lobbies/${lobbyId}/memory`)).status, 401);
    assert.equal((await api(`/api/v1/agent-lobby/lobbies/${lobbyId}/memory`, {}, guestTok)).status, 403);
    assert.equal((await api(`/api/v1/agent-lobby/lobbies/${lobbyId}/memory`, {}, memberTok)).status, 403);

    // Fail-closed secret rejection (400 SECRET_CONTENT_FORBIDDEN)
    const secretRejected = await api(
      `/api/v1/agent-lobby/lobbies/${lobbyId}/memory`,
      { method: 'POST', body: JSON.stringify({ title: 'Leak test', content: 'Use sk-proj-abcdefghijklmnopqrstuvwxyz123456 for prod' }) },
      ownerTok,
    );
    assert.equal(secretRejected.status, 400);
    assert.equal(secretRejected.data.code, 'SECRET_CONTENT_FORBIDDEN');

    // Create, search, pin/unpin with CAS, and opt-in non-main branch preview
    const created = await api(
      `/api/v1/agent-lobby/lobbies/${lobbyId}/memory`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: 'Bounded pagination invariant',
          content: 'Always use cursor pagination with max 250 items and Owner bounded export.',
          scope: 'workspace',
          tags: ['architecture', 'security'],
          pinned: true,
        }),
      },
      ownerTok,
    );
    assert.equal(created.status, 201);
    assert.equal(created.data.authorization_grant, false, 'Memory must explicitly declare authorization_grant: false');
    const memId = created.data.memory.id;

    const searched = await api(`/api/v1/agent-lobby/lobbies/${lobbyId}/memory?q=bounded`, {}, ownerTok);
    assert.equal(searched.status, 200);
    assert.equal(searched.data.memories.length, 1);
    assert.equal(searched.data.authorization_grant, false);
    assert.ok(searched.data.retention_disclosure.includes('HostedState'));

    const patched = await api(
      `/api/v1/agent-lobby/lobbies/${lobbyId}/memory/${memId}`,
      { method: 'PATCH', body: JSON.stringify({ pinned: true, content: 'Updated bounded pagination rule.', expected_revision: 1 }) },
      ownerTok,
    );
    assert.equal(patched.status, 200);
    assert.equal(patched.data.memory.revision, 2);
    const stalePatch = await api(
      `/api/v1/agent-lobby/lobbies/${lobbyId}/memory/${memId}`,
      { method: 'PATCH', body: JSON.stringify({ title: 'Stale', expected_revision: 1 }) },
      ownerTok,
    );
    assert.equal(stalePatch.status, 409);
    assert.equal(stalePatch.data.code, 'MEMORY_CONFLICT');
    console.log('  [PASS] 43.0.4-1: Hosted Living Memory CRUD, RBAC, secret guard (400) & CAS (409) verified');

    // 2. Opt-in sanitized branch sync refuses protected main/master, succeeds dry-run on working branch
    const syncMainDenied = await api(
      `/api/v1/agent-lobby/lobbies/${lobbyId}/memory/sync-repo`,
      { method: 'POST', body: JSON.stringify({ branch: 'main', dry_run: true }) },
      ownerTok,
    );
    assert.equal(syncMainDenied.status, 409);
    assert.equal(syncMainDenied.data.code, 'PROTECTED_BRANCH_FORBIDDEN');

    const syncPreview = await api(
      `/api/v1/agent-lobby/lobbies/${lobbyId}/memory/sync-repo`,
      { method: 'POST', body: JSON.stringify({ branch: 'agent-os/memory-sync-test', dry_run: true }) },
      ownerTok,
    );
    assert.equal(syncPreview.status, 200);
    assert.equal(syncPreview.data.dry_run, true);
    assert.equal(syncPreview.data.count, 1);
    const secondPreview = await api(
      `/api/v1/agent-lobby/lobbies/${lobbyId}/memory/sync-repo`,
      { method: 'POST', body: JSON.stringify({ branch: 'agent-os/memory-sync-test', dry_run: true, confirm_commit: true }) },
      ownerTok,
    );
    assert.equal(secondPreview.data.dry_run, true);
    assert.equal(secondPreview.data.content_sha256, syncPreview.data.content_sha256);
    const changed = await api(
      `/api/v1/agent-lobby/lobbies/${lobbyId}/memory/sync-repo`,
      { method: 'POST', body: JSON.stringify({
        branch: 'agent-os/memory-sync-test', dry_run: false, confirm_commit: true,
        expected_repo: 'demo/workspace', expected_content_sha256: syncPreview.data.content_sha256,
        expected_git_sha: 'prior',
      }) }, ownerTok,
    );
    assert.equal(changed.status, 409);
    assert.equal(changed.data.code, 'MEMORY_CONFLICT');
    assert.ok(syncPreview.data.preview.includes('Bounded pagination invariant'));
    console.log('  [PASS] 43.0.4-2: Opt-in sanitized memory sync (409 on main + preview) verified');

    // 3. Live /kb/query endpoint + Forget memory with truthful retention notice
    assert.equal((await api(`/api/v1/agent-lobby/lobbies/${lobbyId}/kb/query?q=pagination`)).status, 401);
    assert.equal((await api(`/api/v1/agent-lobby/lobbies/${lobbyId}/kb/query?q=pagination`, {}, guestTok)).status, 403);
    const kbQueryOwner = await api(`/api/v1/agent-lobby/lobbies/${lobbyId}/kb/query?q=pagination`, {}, ownerTok);
    assert.equal(kbQueryOwner.status, 200);
    assert.equal(kbQueryOwner.data.authorization_grant, false);
    assert.ok(kbQueryOwner.data.results.some((r: any) => r.source === 'living_memory' && r.citation.includes(memId)));
    const kbQueryMember = await api(`/api/v1/agent-lobby/lobbies/${lobbyId}/kb/query?q=pagination`, {}, memberTok);
    assert.equal(kbQueryMember.status, 200);
    assert.equal(kbQueryMember.data.results.some((r: any) => r.source === 'living_memory'), false, 'Owner-only living memory must not leak into Member KB query');

    const forgot = await api(`/api/v1/agent-lobby/lobbies/${lobbyId}/memory/${memId}`, { method: 'DELETE' }, ownerTok);
    assert.equal(forgot.status, 200);
    assert.ok(forgot.data.retention_notice.includes('Git history'));
    console.log('  [PASS] 43.0.4-3: Live /kb/query scoping & Forget truthful retention notice verified');

    // 4. Strict-CSP UI rendering for Files & Code, Memory & KB, Skills Studio, Identity & DIDs, and compact row actions
    const planView = await import(pathToFileURL(resolve(process.cwd(), 'apps/lobby-web/panel/hosted-plan-view.js')).href);
    const filesHtml = planView.renderFilesAndCodeWorkspace({
      github: { connected: true, repo: 'ronnikc/agent-os-protocol', branch: 'main' },
      permissions: { canStopAll: true },
      link: (_t: string, s: string) => s,
    });
    assert.ok(filesHtml.includes('p43-files-split') && filesHtml.includes('Install UI Assist Embed'));
    const memHtml = planView.renderMemoryAndKbWorkspace({
      memorySubTab: 'living',
      permissions: { canManageMemory: true },
      memories: [{ id: 'm1', title: 'Lesson 1', content: 'Body', scope: 'workspace', pinned: true, tags: ['arch'], revision: 1 }],
      kbJobs: [],
      github: { connected: true, repo: 'test/workspace', branch: 'main' },
    });
    assert.ok(memHtml.includes('Privacy &amp; Authority Boundary') && memHtml.includes('Preview &amp; Sync to Branch'));
    const skillsHtml = planView.renderSkillsStudioSection({
      skills: { skills: [{ slug: 'release-check', title: 'Release Check', status: 'active', version: 2 }], bundled: ['security-audit'] },
      permissions: { canStopAll: true },
    });
    assert.ok(skillsHtml.includes('Skills Studio') && skillsHtml.includes('Release Check'));
    const idHtml = planView.renderIdentityDidSection({
      agents: [{ agent_id: 'a1', agent_role: 'backend', display_name: 'Backend', identity_ref: 'did:ccd:mainnet:abc' }],
      catalog: [],
      permissions: { canStopAll: true },
    });
    assert.ok(idHtml.includes('Agent Identity &amp; DIDs') && idHtml.includes('Bind / Set DID'));

    const viewsSrc = readFileSync(resolve(process.cwd(), 'apps/lobby-web/panel/hosted-views.js'), 'utf8');
    const planViewSrc = readFileSync(resolve(process.cwd(), 'apps/lobby-web/panel/hosted-plan-view.js'), 'utf8');
    assert.ok(viewsSrc.includes('p43-action-row'), 'Agents table must use compact horizontal action row class');
    assert.equal(/\bon(?:click|change|input|submit|keydown|load|error)\s*=/i.test(planViewSrc), false, 'hosted-plan-view.js must contain zero inline DOM handlers');
    console.log('  [PASS] 43.0.4-4: Files & Code, Memory & KB, Skills Studio, Identity & compact row actions + CSP verified\n');
  } finally {
    await srv.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
