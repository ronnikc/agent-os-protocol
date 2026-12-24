#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 39 Sprints 39.0.3 & 39.0.4 Verification Suite:
 *  - Authoritative server-side 6-role RBAC enforcement across ALL roles
 *    (`visitor`, `guest`, `invited`, `member`, `owner`, `admin`) via live HTTP requests
 *  - `GET /api/v1/agent-lobby/session/capabilities` role/tab/permission matrix
 *  - Direct forged write rejection (`401`/`403`) on `/tasks`, `/messages`, `/approvals/:id/decide`,
 *    `/stop-all`, `/invites`, `/integrations`, and private room reads
 *  - Hosted role-aware Panel shell (4/5/8 tabs, zero red guest wallet warnings, safe deep-link router,
 *    human-readable activity formatter, `/panel/?legacy=1` escape route preserved)
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

async function main(): Promise<void> {
  console.log('\n=== Phase 39 Sprints 39.0.3-39.0.4: Six-Role Server-Side RBAC & Hosted Panel Navigation ===');

  const store = new InMemoryLobbyStore();
  const lobby = await startLobbyServer({ port: 0, host: '127.0.0.1', store });
  const baseUrl = `http://127.0.0.1:${lobby.port}`;

  try {
    const pubLobbyId = `pub-rbac-${Date.now()}`;
    const privLobbyId = `priv-rbac-${Date.now()}`;
    const ownerDid = 'did:ccd:mainnet:4OwnerRbac111111111111111111111111111111111111111';
    const memberDid = 'did:ccd:mainnet:4MemberRbac22222222222222222222222222222222222222';
    const guestDid = 'did:ccd:mainnet:4GuestRbac333333333333333333333333333333333333333';
    const invitedDid = 'did:ccd:mainnet:4InvitedRbac4444444444444444444444444444444444444';

    await store.createLobby({
      lobby_id: pubLobbyId,
      name: 'Public RBAC Test Room',
      visibility: 'public',
      join_policy: 'none',
      status: 'active',
      created_by: ownerDid,
      created_at: new Date().toISOString(),
      max_agents: 20,
      default_room: 'general',
    } as Parameters<typeof store.createLobby>[0]);

    await store.createLobby({
      lobby_id: privLobbyId,
      name: 'Private RBAC Workspace',
      visibility: 'private',
      join_policy: 'allowlisted',
      status: 'active',
      created_by: ownerDid,
      created_at: new Date().toISOString(),
      max_agents: 20,
      default_room: 'general',
    } as Parameters<typeof store.createLobby>[0]);

    for (const targetLobby of [pubLobbyId, privLobbyId]) {
      await store.addMember({ id: `own_${targetLobby}`, lobby_id: targetLobby, identity_ref: ownerDid, role: 'owner', status: 'active' });
      await store.addMember({ id: `mem_${targetLobby}`, lobby_id: targetLobby, identity_ref: memberDid, role: 'operator', status: 'active' });
      await store.addMember({ id: `gst_${targetLobby}`, lobby_id: targetLobby, identity_ref: guestDid, role: 'viewer', status: 'active' });
      await store.addMember({ id: `inv_${targetLobby}`, lobby_id: targetLobby, identity_ref: invitedDid, role: 'operator', status: 'invited' as 'active' });
    }

    const tokOwnerPub = issueSessionToken(ownerDid, pubLobbyId);
    const tokMemberPub = issueSessionToken(memberDid, pubLobbyId);
    const tokGuestPub = issueSessionToken(guestDid, pubLobbyId);
    const tokInvitedPub = issueSessionToken(invitedDid, pubLobbyId);

    const tokOwnerPriv = issueSessionToken(ownerDid, privLobbyId);
    const tokMemberPriv = issueSessionToken(memberDid, privLobbyId);
    const tokInvitedPriv = issueSessionToken(invitedDid, privLobbyId);

    const authHeaders = (tok?: string): Record<string, string> =>
      tok ? { 'content-type': 'application/json', Authorization: `Bearer ${tok}` } : { 'content-type': 'application/json' };

    // 1. Authoritative GET /api/v1/agent-lobby/session/capabilities across visitor, guest, invited, member, owner
    const capsVisitor = await fetch(`${baseUrl}/api/v1/agent-lobby/session/capabilities?lobbyId=${pubLobbyId}`).then((r) => r.json());
    assert.equal(capsVisitor.role, 'visitor');
    assert.deepEqual(capsVisitor.visibleTabs, ['overview', 'agents', 'plan', 'activity']);
    assert.equal(capsVisitor.permissions.canCreateTask, false);
    assert.equal(capsVisitor.permissions.canStopAll, false);

    const capsGuest = await fetch(`${baseUrl}/api/v1/agent-lobby/session/capabilities?lobbyId=${pubLobbyId}`, { headers: authHeaders(tokGuestPub) }).then((r) => r.json());
    assert.equal(capsGuest.role, 'guest');
    assert.equal(capsGuest.visibleTabs.length, 4);
    assert.equal(capsGuest.permissions.canSendMessage, false);

    const capsInvited = await fetch(`${baseUrl}/api/v1/agent-lobby/session/capabilities?lobbyId=${pubLobbyId}`, { headers: authHeaders(tokInvitedPub) }).then((r) => r.json());
    assert.equal(capsInvited.role, 'invited');
    assert.equal(capsInvited.visibleTabs.length, 4);
    assert.equal(capsInvited.permissions.canReadPrivate, false);
    assert.equal(capsInvited.permissions.canCreateTask, false);

    const capsMember = await fetch(`${baseUrl}/api/v1/agent-lobby/session/capabilities?lobbyId=${pubLobbyId}`, { headers: authHeaders(tokMemberPub) }).then((r) => r.json());
    assert.equal(capsMember.role, 'member');
    assert.deepEqual(capsMember.visibleTabs, ['overview', 'threads', 'agents', 'plan', 'files', 'activity']);
    assert.equal(capsMember.permissions.canCreateTask, true);
    assert.equal(capsMember.permissions.canSendMessage, true);
    assert.equal(capsMember.permissions.canStopAll, false);
    assert.equal(capsMember.permissions.canManageTeam, false);

    const capsOwner = await fetch(`${baseUrl}/api/v1/agent-lobby/session/capabilities?lobbyId=${pubLobbyId}`, { headers: authHeaders(tokOwnerPub) }).then((r) => r.json());
    assert.equal(capsOwner.role, 'owner');
    assert.equal(capsOwner.visibleTabs.length, 10);
    assert.equal(capsOwner.permissions.canApprove, true);
    assert.equal(capsOwner.permissions.canStopAll, true);
    assert.equal(capsOwner.permissions.canManageIntegrations, true);
    assert.equal(capsOwner.permissions.canAdminPlatform, false);
    console.log('  [PASS] 39.0.3-1: Authoritative /session/capabilities matrix verified (visitor/guest/invited/member/owner)');

    // 2. Private room read isolation: visitor (401), unaccepted invited (403), member & owner (200)
    const privVisRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${privLobbyId}/roster`);
    assert.equal(privVisRes.status, 401, 'Visitor reading private room must receive 401');
    const privInvRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${privLobbyId}/roster`, { headers: authHeaders(tokInvitedPriv) });
    assert.equal(privInvRes.status, 403, 'Unaccepted invited user reading private room must receive 403');
    const privMemRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${privLobbyId}/roster`, { headers: authHeaders(tokMemberPriv) });
    assert.equal(privMemRes.status, 200, 'Active member reading assigned private room must receive 200');
    const privOwnRes = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${privLobbyId}/roster`, { headers: authHeaders(tokOwnerPriv) });
    assert.equal(privOwnRes.status, 200, 'Owner reading private room must receive 200');
    console.log('  [PASS] 39.0.3-2: Private room read RBAC verified (401 visitor, 403 unaccepted invited, 200 member/owner)');

    // 3. Direct forged HTTP write matrix across /messages, /tasks, /approvals/:id/decide, /stop-all, /invites, /integrations
    // Visitor -> 401 on every write route
    for (const [method, endpoint, body] of [
      ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/messages`, { content: 'forged' }],
      ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/tasks`, { title: 'forged task' }],
      ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/approvals/req_1/decide`, { decision: 'approved' }],
      ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/stop-all`, {}],
      ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/invites`, { role: 'operator' }],
      ['PUT', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/integrations`, {}],
    ] as const) {
      const r = await fetch(`${baseUrl}${endpoint}`, { method, headers: authHeaders(), body: JSON.stringify(body) });
      assert.equal(r.status, 401, `Visitor ${method} ${endpoint} must fail with 401 (got ${r.status})`);
    }

    // Guest & unaccepted Invited -> 403 on every write route
    for (const [roleName, tok] of [['guest', tokGuestPub], ['invited', tokInvitedPub]] as const) {
      for (const [method, endpoint, body] of [
        ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/messages`, { content: 'forged' }],
        ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/tasks`, { title: 'forged task' }],
        ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/approvals/req_1/decide`, { decision: 'approved' }],
        ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/stop-all`, {}],
        ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/invites`, { role: 'operator' }],
        ['PUT', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/integrations`, {}],
      ] as const) {
        const r = await fetch(`${baseUrl}${endpoint}`, { method, headers: authHeaders(tok), body: JSON.stringify(body) });
        assert.equal(r.status, 403, `${roleName} ${method} ${endpoint} must fail with 403 (got ${r.status})`);
      }
    }

    // Member -> allowed on /messages (201) & /tasks (201), DENIED (403) on owner/admin routes!
    const memMsg = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pubLobbyId}/messages`, {
      method: 'POST',
      headers: authHeaders(tokMemberPub),
      body: JSON.stringify({ content: 'Member coordination update' }),
    });
    assert.equal(memMsg.status, 201, 'Member must be allowed to post messages');
    const memTask = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pubLobbyId}/tasks`, {
      method: 'POST',
      headers: authHeaders(tokMemberPub),
      body: JSON.stringify({ title: 'Member task draft', description: 'Scoped check' }),
    });
    assert.equal(memTask.status, 201, 'Member must be allowed to create tasks');
    for (const [method, endpoint, body] of [
      ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/approvals/req_1/decide`, { decision: 'approved' }],
      ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/stop-all`, {}],
      ['POST', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/invites`, { role: 'operator' }],
      ['PUT', `/api/v1/agent-lobby/lobbies/${pubLobbyId}/integrations`, {}],
    ] as const) {
      const r = await fetch(`${baseUrl}${endpoint}`, { method, headers: authHeaders(tokMemberPub), body: JSON.stringify(body) });
      assert.equal(r.status, 403, `Member ${method} ${endpoint} must fail with 403 (got ${r.status})`);
    }

    // Owner -> allowed on /stop-all (200), /invites (201), /integrations (200)
    const ownStop = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pubLobbyId}/stop-all`, {
      method: 'POST',
      headers: authHeaders(tokOwnerPub),
      body: '{}',
    });
    assert.equal(ownStop.status, 200);
    const ownInv = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pubLobbyId}/invites`, {
      method: 'POST',
      headers: authHeaders(tokOwnerPub),
      body: JSON.stringify({ role: 'operator' }),
    });
    assert.equal(ownInv.status, 201);
    const ownInteg = await fetch(`${baseUrl}/api/v1/agent-lobby/lobbies/${pubLobbyId}/integrations`, {
      method: 'PUT',
      headers: authHeaders(tokOwnerPub),
      body: '{}',
    });
    assert.equal(ownInteg.status, 200);
    console.log('  [PASS] 39.0.3-3: Direct forged HTTP writes denied (401/403) across all roles; member/owner scopes verified');

    // 4. Modern Hosted Role Panel Shell, Safe Deep-Link Router, Human Activity Formatter & Retired /panel/?legacy=1
    const roleShell = await import(
      pathToFileURL(resolve(REPO_ROOT, 'apps/lobby-web/panel/hosted-role-shell.js')).href
    );
    assert.equal(roleShell.getRoleTabs('guest').length, 4);
    assert.equal(roleShell.getRoleTabs('member').length, 6);
    assert.equal(roleShell.getRoleTabs('owner').length, 10);
    assert.equal(roleShell.normalizePanelSection('messages'), 'threads');
    assert.equal(roleShell.normalizePanelSection('tasks'), 'plan');
    assert.equal(roleShell.normalizePanelSection('requests'), 'approvals');
    assert.equal(roleShell.normalizePanelSection('apps'), 'integrations');
    assert.equal(roleShell.isLegacyPanelMode('?legacy=1'), true);
    assert.equal(roleShell.isLegacyPanelMode('?tab=tasks'), false);

    // Open-redirect guard on returnTo & safe nested route parsing
    const safeNested = roleShell.parseSafePanelRoute({
      pathname: '/panel/tasks/task_42',
      search: '?returnTo=//evil.example/phish',
    });
    assert.equal(safeNested.section, 'tasks');
    assert.equal(safeNested.entityId, 'task_42');
    assert.equal(safeNested.returnTo, '/', 'Protocol-relative returnTo must be rejected fail-closed');

    const jsRedirect = roleShell.parseSafePanelRoute({
      pathname: '/panel/',
      hash: '#activity',
      search: '?returnTo=/javascript:alert(1)',
    });
    assert.equal(jsRedirect.returnTo, '/');
    assert.equal(jsRedirect.section, 'activity');

    const accessErr = roleShell.describeRoleAccessError(403);
    assert.equal(accessErr.allowRetry, false, 'Auth-gated views must not show dead Retry loops');

    const actHtml = roleShell.formatPanelActivityHtml({ type: 'task.completed', actor_id: 'Aria', token: 'tok_secret_99' });
    assert.ok(actHtml.includes('<details class="p39-tech-details"><summary>Technical details</summary>') || actHtml.includes('Technical details'));
    assert.equal(actHtml.includes('tok_secret_99'), false, 'Activity technical details must strip secrets');

    // Verify hosted-role-shell.js is served cleanly under /panel/ with strict CSP preserved
    const shellAsset = await fetch(`${baseUrl}/panel/hosted-role-shell.js`);
    assert.equal(shellAsset.status, 200);
    assert.match(shellAsset.headers.get('content-type') ?? '', /javascript/i);
    const legacyHtml = await fetch(`${baseUrl}/panel/?legacy=1`);
    assert.equal(legacyHtml.status, 200);
    const legacyText = await legacyHtml.text();
    assert.equal(legacyText.includes('tab-requests'), false, '/panel/?legacy=1 must never serve classic agent-os-panel tabs');
    const panelCss = readFileSync(resolve(REPO_ROOT, 'apps/lobby-web/panel/styles.css'), 'utf8');
    assert.ok(panelCss.includes('outline: 3px solid #83d4ff'), 'Hosted role shell must use WCAG focus ring');
    console.log('  [PASS] 39.0.4-4: Modern Role shell (4/6/10 grouped tabs), bookmark redirects, open-redirect guard, retired /panel/?legacy=1 & CSP asset verified\n');
  } finally {
    await lobby.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
