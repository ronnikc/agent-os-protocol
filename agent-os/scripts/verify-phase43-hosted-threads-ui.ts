// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 43 / Sprint 43.0.2 Verification:
 *  - Hosted Web Panel 4 / 6 / 10 grouped sidebar destinations backed by server /session/capabilities
 *  - Safe modern bookmark redirects (#messages -> threads, #tasks -> plan, #requests -> approvals, #apps -> integrations, ?legacy=1)
 *  - Strict-CSP 2-pane Threads UI rendering (Boss badges, preset provenance, unassigned guidance, archived read-only banner, bounded pagination)
 *  - Zero inline event handlers / zero inline scripts / zero eval across apps/lobby-web/panel/**
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = process.cwd();

async function main() {
  console.log('\n=== Phase 43 (Sprint 43.0.2) — Hosted Panel 2-Pane Threads & 6-Role Grouped Sidebar ===');

  const roleShell = await import(
    pathToFileURL(resolve(REPO_ROOT, 'apps/lobby-web/panel/hosted-role-shell.js')).href
  );
  const threadsView = await import(
    pathToFileURL(resolve(REPO_ROOT, 'apps/lobby-web/panel/hosted-threads-view.js')).href
  );

  // 1. Verify grouped 4 / 6 / 10 navigation contract
  const guestTabs = roleShell.getRoleTabs('guest');
  const memberTabs = roleShell.getRoleTabs('member');
  const ownerTabs = roleShell.getRoleTabs('owner');
  assert.deepEqual(guestTabs.map((t: any) => t.id), ['overview', 'agents', 'plan', 'activity']);
  assert.deepEqual(memberTabs.map((t: any) => t.id), ['overview', 'threads', 'agents', 'plan', 'files', 'activity']);
  assert.deepEqual(
    ownerTabs.map((t: any) => t.id),
    ['overview', 'threads', 'agents', 'plan', 'files', 'memory', 'approvals', 'activity', 'team', 'integrations'],
  );
  const ownerGroups = [...new Set(ownerTabs.map((t: any) => t.group))];
  assert.deepEqual(ownerGroups, ['Workspace', 'Delivery', 'Governance', 'Admin']);

  // Verify Approver member sees 7 destinations (+approvals)
  const approverTabs = roleShell.hostedTabs({
    role: 'member',
    authenticated: true,
    visibleTabs: ['overview', 'threads', 'agents', 'plan', 'files', 'approvals', 'activity'],
    permissions: { canApprove: true, canSendMessage: true, canCreateTask: true, canReadFiles: true },
  });
  assert.equal(approverTabs.length, 7);
  assert.ok(approverTabs.some((t: any) => t.id === 'approvals'));
  console.log('  [PASS] 43.0.2-1: Grouped 4/6/10 (+Approver 7) role navigation verified');

  // 2. Verify safe modern bookmark redirects & zero legacy escape path
  assert.equal(roleShell.normalizePanelSection('messages'), 'threads');
  assert.equal(roleShell.normalizePanelSection('tasks'), 'plan');
  assert.equal(roleShell.normalizePanelSection('requests'), 'approvals');
  assert.equal(roleShell.normalizePanelSection('apps'), 'integrations');
  assert.equal(roleShell.HOSTED_CAPABILITY_LABELS.legacyRetired, true);
  assert.equal(roleShell.HOSTED_CAPABILITY_LABELS.legacyEscapePath, null);
  console.log('  [PASS] 43.0.2-2: Safe modern bookmark redirects & zero legacy escape path verified');

  // 3. Verify 2-pane Threads UI rendering across active, unassigned, preset+Boss, archived & XSS-escaped states
  const activeHtml = threadsView.renderThreadsWorkspace({
    room: { lobby_id: 'pub-1', name: 'Public', visibility: 'public' },
    role: 'owner',
    permissions: { canManageThreads: true, canSendMessage: true, canCreateTask: true, canExportThreads: true },
    activeThreadId: 'sprint-ui',
    threads: [
      {
        thread_id: 'general',
        title: 'General',
        visibility: 'public',
        boss_mode: 'inherit',
        effective_boss_agent_id: 'boss-global',
        assigned_agents: [],
        assigned_agent_count: 0,
        status: 'active',
        message_count: 12,
      },
      {
        thread_id: 'sprint-ui',
        title: 'Sprint <script>alert(1)</script> UI',
        goal: 'Ship 2-pane Threads',
        visibility: 'workspace',
        boss_mode: 'assigned',
        boss_agent_id: 'frontend-1',
        effective_boss_agent_id: 'frontend-1',
        assigned_agents: ['frontend-1', 'backend-1'],
        assigned_agent_count: 2,
        team_preset: {
          preset_id: 'starter-squad',
          preset_name: 'Full-Stack Squad',
          preset_revision: 'abcdef0123456789',
        },
        status: 'active',
        revision: 3,
        message_count: 42,
      },
    ],
    threadMessages: [
      {
        message_id: 'm1',
        seq: 1,
        from_agent_id: 'LobbyOwner',
        to_agent_id: 'frontend-1',
        content: 'Build <b>threads</b> cleanly',
        created_at: new Date().toISOString(),
      },
    ],
    threadNextBeforeSeq: 1,
    threadsNextCursor: '50',
    agents: [{ agent_id: 'frontend-1', display_name: 'Frontend Specialist' }],
    catalog: [],
  });
  assert.ok(activeHtml.includes('p43-threads-split'), '2-pane split layout required');
  assert.ok(activeHtml.includes('Boss: Frontend Specialist'), 'Assigned per-thread Boss badge required');
  assert.ok(activeHtml.includes('Preset: Full-Stack Squad (abcdef01)'), 'Preset provenance badge required');
  assert.ok(activeHtml.includes('Load older messages'), 'Bounded cursor Load older button required');
  assert.ok(activeHtml.includes('Load more threads'), 'Bounded cursor Load more threads button required');
  assert.ok(activeHtml.includes('Export JSON'), 'Owner bounded Export JSON action required');
  assert.ok(activeHtml.includes('Archive'), 'Non-destructive Archive action required');
  assert.equal(activeHtml.includes('<script>alert(1)</script>'), false, 'HTML escaping must neutralize XSS in thread titles');

  // Unassigned non-general thread must show inline guidance banner
  const unassignedHtml = threadsView.renderThreadsWorkspace({
    room: { lobby_id: 'pub-1', name: 'Public', visibility: 'public' },
    role: 'owner',
    permissions: { canManageThreads: true, canSendMessage: true },
    activeThreadId: 'empty-draft',
    threads: [
      {
        thread_id: 'empty-draft',
        title: 'Empty Draft',
        visibility: 'workspace',
        boss_mode: 'inherit',
        assigned_agents: [],
        assigned_agent_count: 0,
        status: 'active',
      },
    ],
    threadMessages: [],
    agents: [],
    catalog: [],
  });
  assert.ok(unassignedHtml.includes('Unassigned thread:'), 'Unassigned thread must disclose non-broadcast guidance inline');

  // Archived thread must show read-only audit banner and omit composer
  const archivedHtml = threadsView.renderThreadsWorkspace({
    room: { lobby_id: 'pub-1', name: 'Public', visibility: 'public' },
    role: 'owner',
    permissions: { canManageThreads: true, canSendMessage: true, canExportThreads: true },
    activeThreadId: 'old-sprint',
    threads: [
      {
        thread_id: 'old-sprint',
        title: 'Old Sprint',
        visibility: 'workspace',
        boss_mode: 'none',
        assigned_agents: ['backend-1'],
        assigned_agent_count: 1,
        status: 'archived',
      },
    ],
    threadMessages: [],
    agents: [],
    catalog: [],
  });
  assert.ok(archivedHtml.includes('Archived thread (read-only audit)'), 'Archived thread banner required');
  assert.equal(archivedHtml.includes('data-thread-composer'), false, 'Archived thread must disable/omit composer');
  console.log('  [PASS] 43.0.2-3: 2-pane Threads UI states (Boss, preset provenance, unassigned, archived, XSS escape) verified');

  // Reloading a selection beyond the first page must not jump to general.
  const filters = { search: 'demo & 1', statusFilter: 'active' };
  const query = new URLSearchParams(roleShell.threadListQuery(filters, '50'));
  assert.equal(query.get('cursor'), '50');
  assert.equal(query.get('status'), 'active');
  assert.equal(query.get('q'), filters.search);
  const more = await roleShell.loadThreadWorkspace(async (path: string) => {
    if (path.includes('threads?')) return { threads: [{ thread_id: 'general' }], next_cursor: '50' };
    if (path.endsWith('threads/later')) return { thread: { thread_id: 'later', title: 'Demo & 1', status: 'active' } };
    if (path.includes('later/messages')) return { messages: [{ content: 'kept' }] };
    return {};
  }, async () => [], '/', { ...filters, activeThreadId: 'later' });
  assert.equal(more.activeThreadId, 'later');
  assert.equal(more.threadMessages[0].content, 'kept');
  const pages: string[] = [];
  const result = await threadsView.collectThreadExport({ base: '/' }, 'demo', async (path: string) => {
    pages.push(path);
    const last = path.includes('cursor=2');
    return { total: 3, messages: last ? [{ seq: 3 }] : [{ seq: 1 }, { seq: 2 }], truncated: !last, next_cursor: last ? null : '2' };
  });
  assert.equal(pages.length, 2);
  assert.equal(result.returned, 3);
  assert.deepEqual(result.messages.map((m: any) => m.seq), [1, 2, 3]);
  await assert.rejects(threadsView.collectThreadExport({ base: '/' }, 'demo', async () => ({
    total: 3, messages: [{ seq: 1 }], truncated: true, next_cursor: '1',
  })), /cursor/i);

  // 4. Static strict-CSP scan of hosted-threads-view.js & hosted-role-shell.js
  for (const rel of ['apps/lobby-web/panel/hosted-threads-view.js', 'apps/lobby-web/panel/hosted-role-shell.js']) {
    const src = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
    assert.equal(/\bon(?:click|change|input|submit|keydown|load|error)\s*=/i.test(src), false, `${rel} must contain zero inline DOM event handlers`);
    assert.equal(/\beval\s*\(|new\s+Function\s*\(/i.test(src), false, `${rel} must contain zero eval/new Function`);
  }
  console.log('  [PASS] 43.0.2-4: Strict CSP hygiene verified across Hosted Panel thread modules\n');
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
