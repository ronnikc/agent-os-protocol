// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 43 / Sprint 43.0.3 Verification:
 *  - Authoritative HostedState.planning CRUD (works without GitHub) + optimistic CAS 409 PLANNING_CONFLICT
 *  - Completion evidence guard (idle/empty cannot mark phase or task complete)
 *  - Opt-in sanitized planning.json branch sync: refuses protected main/master (409), returns dry-run preview
 *  - One active implementation claim per work unit (409 WORK_UNIT_ALREADY_CLAIMED) & separate review authorization (403 SELF_REVIEW_FORBIDDEN)
 *  - Enriched GET /scheduled next-run UTC, timezone & status badges + Hosted Plan & Sprints 4-subtab UI rendering
 */

import { GitHubRepoClient } from '../../packages/lobby-server/src/hosted/github-repo-client.js';
import { computeScheduledTaskStatus } from '../../packages/lobby-server/src/routes/planning-memory-routes.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

async function main() {
  console.log('\n=== Phase 43 (Sprint 43.0.3) — Hosted Plan & Sprints (Kanban, Phases/Gantt, Scheduled & Loop) ===');
  const workDir = mkdtempSync(join(tmpdir(), 'aos-phase43-03-'));
  const store = new InMemoryLobbyStore(join(workDir, 'store.json'), true);

  const ownerDid = 'did:ccd:testnet:4OwnerPlanTest111111111111111111111111111111111111';
  const memberDid = 'did:ccd:testnet:4MemberPlanTest2222222222222222222222222222222222';
  const guestDid = 'did:ccd:testnet:4GuestPlanTest333333333333333333333333333333333333';
  const pubLobbyId = 'pub-plan-4303';
  const now = new Date().toISOString();

  await store.createLobby({
    lobby_id: pubLobbyId,
    org_id: 'default',
    name: 'Plan Workspace',
    status: 'active',
    visibility: 'public',
    join_policy: 'none',
    connected_agent_ids: [],
    message_seq: 0,
    created_at: now,
    updated_at: now,
    created_by: ownerDid,
  });
  await store.addMember({ id: 'm-own', lobby_id: pubLobbyId, identity_ref: ownerDid, role: 'owner', status: 'active' });
  await store.addMember({ id: 'm-mem', lobby_id: pubLobbyId, identity_ref: memberDid, role: 'operator', status: 'active' });
  await store.addAgent(pubLobbyId, {
    agent_id: 'backend-1',
    display_name: 'Backend Specialist',
    role: 'agent',
    participant_type: 'cli_agent',
    status: 'idle',
    current_work: '',
    agent_role: 'backend',
    registered_at: now,
    last_seen: now,
  });

  const srv = await startLobbyServer({ port: 0, store });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const ownerTok = issueSessionToken(ownerDid, pubLobbyId);
  const memberTok = issueSessionToken(memberDid, pubLobbyId);
  const guestTok = issueSessionToken(guestDid, pubLobbyId);

  const api = async (path: string, init: RequestInit = {}, token?: string) => {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (init.body && !headers['content-type']) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data: data as any };
  };

  try {
    // 1. Authoritative HostedState.planning CRUD + RBAC + CAS + Completion Evidence Guard
    assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases`, { method: 'POST', body: JSON.stringify({ name: 'Unauthorized' }) })).status, 401);
    assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases`, { method: 'POST', body: JSON.stringify({ name: 'Guest' }) }, guestTok)).status, 403);
    assert.equal((await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases`, { method: 'POST', body: JSON.stringify({ name: 'Member' }) }, memberTok)).status, 403);

    const createPhase = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases`,
      {
        method: 'POST',
        body: JSON.stringify({
          id: 'phase-43',
          name: 'Phase 43 — Unified Threads',
          status: 'active',
          target_date: '2026-12-31',
          sprints: [
            { id: '43.0.1', name: 'Thread Protocol', status: 'complete', completion_evidence: 'PR #797 CI green' },
            { id: '43.0.3', name: 'Plan & Sprints UI', status: 'in_progress' },
          ],
        }),
      },
      ownerTok,
    );
    assert.equal(createPhase.status, 201);
    assert.equal(createPhase.data.revision, 1);

    // Public lobby redacted GET /gantt/phases succeeds for visitor
    const pubGantt = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases`);
    assert.equal(pubGantt.status, 200);
    assert.equal(pubGantt.data.redacted, true);
    assert.ok(pubGantt.data.phases.some((p: any) => p.id === 'phase-43'));

    // Marking phase complete without completion_evidence fails 400
    const noEvidenceComplete = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases/phase-43`,
      { method: 'PATCH', body: JSON.stringify({ status: 'complete', sprints: [{ id: '43.0.3', name: 'Plan', status: 'complete' }], expected_revision: 1 }) },
      ownerTok,
    );
    assert.equal(noEvidenceComplete.status, 400);
    assert.equal(noEvidenceComplete.data.code, 'COMPLETION_EVIDENCE_REQUIRED');

    // 43.0.7: a sibling sprint cannot supply another sprint's evidence.
    const phasesUrl = `/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases`;
    for (const payload of [
      { name: 'Empty proof', status: 'complete', completion_evidence: '   ' },
      { name: 'Unevidenced sprint', sprints: [{ name: 'A', status: 'done' }] },
      { name: 'Unfinished', status: 'complete', sprints: [
        { name: 'A', status: 'complete', completion_evidence: 'a' }, { name: 'B', status: 'active' },
      ] },
    ]) {
      const invalid = await api(phasesUrl, { method: 'POST', body: JSON.stringify(payload) }, ownerTok);
      assert.equal(invalid.status, 400, payload.name);
      assert.equal(invalid.data.code, 'COMPLETION_EVIDENCE_REQUIRED');
    }

    // Valid update increments revision; stale CAS returns 409 PLANNING_CONFLICT
    const patchOk = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases/phase-43`,
      { method: 'PATCH', body: JSON.stringify({ status: 'complete', completion_evidence: 'All 43.0.x suites passed', expected_revision: 1 }) },
      ownerTok,
    );
    assert.equal(patchOk.status, 200);
    assert.equal(patchOk.data.revision, 2);
    const tooMany = await api(phasesUrl + '/phase-43', {
      method: 'PATCH', body: JSON.stringify({ sprints: Array.from({ length: 65 }, () => ({ name: 'Sprint' })) }),
    }, ownerTok);
    assert.equal(tooMany.data.code, 'INVALID_SPRINTS');
    const staleCreate = await api(phasesUrl, { method: 'POST', body: JSON.stringify({ name: 'New', expected_revision: 0 }) }, ownerTok);
    assert.equal(staleCreate.data.code, 'PLANNING_CONFLICT');
    const afterSave = await api(phasesUrl, {}, ownerTok);
    const publicAfter = await api(phasesUrl);
    assert.equal(publicAfter.data.phases[0].completion_evidence, undefined);
    assert.equal(afterSave.data.phases[0].completion_evidence, 'All 43.0.x suites passed');
    const patchStale = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases/phase-43`,
      { method: 'PATCH', body: JSON.stringify({ name: 'Stale', expected_revision: 1 }) },
      ownerTok,
    );
    assert.equal(patchStale.status, 409);
    assert.equal(patchStale.data.code, 'PLANNING_CONFLICT');
    console.log('  [PASS] 43.0.3-1: Authoritative HostedState.planning CRUD, CAS 409 & completion evidence guard verified');

    // 2. Opt-in planning.json branch sync: refuses protected main/master (409), returns sanitized dry-run preview on working branch
    for (const protectedBranch of ['main', 'master', 'refs/heads/main']) {
      const denied = await api(
        `/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases/sync-repo`,
        { method: 'POST', body: JSON.stringify({ branch: protectedBranch, dry_run: true }) },
        ownerTok,
      );
      assert.equal(denied.status, 409, `Direct sync to ${protectedBranch} must fail closed 409`);
      assert.equal(denied.data.code, 'PROTECTED_BRANCH_FORBIDDEN');
    }
    const preview = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/gantt/phases/sync-repo`,
      { method: 'POST', body: JSON.stringify({ branch: 'agent-os/planning-preview', dry_run: true }) },
      ownerTok,
    );
    assert.equal(preview.status, 200);
    assert.equal(preview.data.dry_run, true);
    const stalePreview = await api(phasesUrl + '/sync-repo', {
      method: 'POST', body: JSON.stringify({ branch: 'agent-os/planning-preview', dry_run: false, confirm_commit: true,
        expected_repo: 'demo/workspace', expected_git_sha: null, expected_content_sha256: 'f'.repeat(64) }),
    }, ownerTok);
    assert.equal(stalePreview.status, 409);
    assert.equal(stalePreview.data.code, 'PLANNING_CONFLICT');
    assert.ok(preview.data.preview.includes('Phase 43 — Unified Threads'));
    assert.equal(JSON.parse(preview.data.preview).phases[0].completion_evidence, 'All 43.0.x suites passed');
    assert.match(preview.data.content_sha256, /^[a-f0-9]{64}$/);
    console.log('  [PASS] 43.0.3-2: Opt-in planning.json branch sync (409 on main/master + dry-run preview) verified');

    // GitHub fixture: use the reviewed parent, never update existing branch refs.
    const writes: string[] = [];
    let occupied = false;
    const client = new GitHubRepoClient('demo', 'workspace', 'fixture', async (url, init) => {
      const path = String(url).split('/demo/workspace')[1];
      if (init?.method === 'POST') writes.push(path);
      if (path === '/git/ref/heads/main') return Response.json({ object: { sha: 'parent' } });
      if (path === '/contents/plan.json?ref=parent') return new Response('', { status: 404 });
      if (path === '/git/commits/parent') return Response.json({ tree: { sha: 'tree' } });
      if (path === '/git/trees') return Response.json({ sha: 'updated' });
      if (path === '/git/commits') return Response.json({ sha: 'new' });
      if (path === '/git/refs') {
        assert.deepEqual(JSON.parse(String(init?.body)), { ref: 'refs/heads/work', sha: 'new' });
        return occupied ? new Response('', { status: 422 }) : Response.json({});
      }
      throw new Error('Unexpected GitHub request ' + path);
    });
    const publish = (sha: string | null) => client.commitSnapshot('plan.json', '{}', 'fixture', 'main', 'work', sha);
    await assert.rejects(publish('removed-file'), /SYNC_CONFLICT/);
    assert.equal(writes.length, 0);
    assert.equal(await publish(null), 'new');
    assert.deepEqual(writes, ['/git/trees', '/git/commits', '/git/refs']);
    occupied = true;
    await assert.rejects(publish(null), /SYNC_CONFLICT/);

    // 3. One active claim per work unit (409) & Separate review authorization (403 self-review)
    const createdTask = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/tasks`,
      { method: 'POST', body: JSON.stringify({ title: 'Build Kanban', description: '4-column board', assigned_to: 'backend-1' }) },
      ownerTok,
    );
    assert.equal(createdTask.status, 201);
    const taskId = createdTask.data.task.task_id;
    const claim1 = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/tasks/${taskId}/claim`,
      { method: 'POST', body: JSON.stringify({ agent_id: 'backend-1' }) },
      memberTok,
    );
    assert.equal(claim1.status, 200);
    const claimConflict = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/tasks/${taskId}/claim`,
      { method: 'POST', body: JSON.stringify({ agent_id: 'frontend-1' }) },
      memberTok,
    );
    assert.equal(claimConflict.status, 409);
    assert.equal(claimConflict.data.code, 'WORK_UNIT_ALREADY_CLAIMED');

    // Self-review must be denied 403
    const selfReview = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/tasks/${taskId}/review`,
      { method: 'POST', body: JSON.stringify({ reviewer_id: 'backend-1', decision: 'approved', completion_evidence: 'Self OK' }) },
      ownerTok,
    );
    assert.equal(selfReview.status, 403);
    assert.equal(selfReview.data.code, 'SELF_REVIEW_FORBIDDEN');

    // Independent review without evidence fails 400; with evidence succeeds 200
    const noEvReview = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/tasks/${taskId}/review`,
      { method: 'POST', body: JSON.stringify({ reviewer_id: ownerDid, decision: 'approved', completion_evidence: '' }) },
      ownerTok,
    );
    assert.equal(noEvReview.status, 400);
    const okReview = await api(
      `/api/v1/agent-lobby/lobbies/${pubLobbyId}/tasks/${taskId}/review`,
      { method: 'POST', body: JSON.stringify({ reviewer_id: ownerDid, decision: 'approved', completion_evidence: 'Verified Kanban tests pass' }) },
      ownerTok,
    );
    assert.equal(okReview.status, 200);
    console.log('  [PASS] 43.0.3-3: Exclusive work-unit claim (409) & separate review authorization (403 self-review) verified');

    // 4. Enriched GET /scheduled metadata & Plan & Sprints 4-subtab UI rendering
    const schedule = (time_utc: string, last_status?: string) => computeScheduledTaskStatus({
      name: 'review', config: { enabled: true, time_utc }, state: { last_status },
    });
    assert.equal(schedule('03:00').status, 'scheduled');
    assert.equal(schedule('03:00', 'paused').next_run_utc, null);
    assert.equal(schedule('27:80').next_run_utc, null);
    const schedRes = await api(`/api/v1/agent-lobby/lobbies/${pubLobbyId}/scheduled`, {}, ownerTok);
    assert.equal(schedRes.status, 200);
    assert.ok(Array.isArray(schedRes.data.tasks) && schedRes.data.tasks.length >= 3);
    assert.equal(schedRes.data.tasks[0].timezone, 'UTC');
    assert.ok(['running', 'scheduled', 'paused', 'failed', 'missed', 'disabled', 'unknown'].includes(schedRes.data.tasks[0].status));

    const planView = await import(pathToFileURL(resolve(process.cwd(), 'apps/lobby-web/panel/hosted-plan-view.js')).href);
    const kanbanHtml = planView.renderPlanAndSprintsWorkspace({
      planSubTab: 'kanban',
      permissions: { canCreateTask: true, canStopAll: true },
      tasks: [{ task_id: taskId, title: 'Build Kanban', assigned_to: 'backend-1', status: 'in_progress' }],
      agents: [{ agent_id: 'backend-1', display_name: 'Backend Specialist' }],
      gantt: { phases: [{ id: 'phase-43', name: 'Phase 43', sprintCount: 2, completedSprints: 1, tasks: [] }], revision: 2 },
      scheduled: schedRes.data,
      hostedRuns: { runs: [] },
      link: (_tab: string, text: string) => `<a href="#">${text}</a>`,
    });
    assert.ok(kanbanHtml.includes('Backlog / Planned') && kanbanHtml.includes('In Progress') && kanbanHtml.includes('Needs Review / Blocked') && kanbanHtml.includes('Complete'));
    assert.ok(kanbanHtml.includes('p43-kanban-grid'));
    console.log('  [PASS] 43.0.3-4: Scheduled UTC/status enrichment & 4-column Kanban/Gantt/Scheduled/Loop UI verified\n');
  } finally {
    await srv.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
