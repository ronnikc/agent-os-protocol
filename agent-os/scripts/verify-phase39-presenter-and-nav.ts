#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 39 Sprints 39.0.4 & 39.0.5 Verification Suite:
 *  - Privacy-safe 5-chapter Presenter Mode (`01 Brief` -> `05 Delivery`, `0:00 / 0:45`)
 *  - Seeded private canary redaction (wallet address, private path, internal ID, invite token,
 *    private workspace, pending approval notice -> asserts 0 occurrences in Presenter output)
 *  - Zero silent fallback: unavailable live room prompts explicit `Watch sample replay` with
 *    persistent `• SAMPLE REPLAY` pill & explicit `Return to live data`
 *  - Keyboard playback (`Space`, `ArrowLeft`, `ArrowRight`, `Escape`) & `prefers-reduced-motion`
 *  - Deep-link allowlist & hosted-vs-local capability labels
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

async function main(): Promise<void> {
  console.log('\n=== Phase 39 Sprints 39.0.4-39.0.5: Presenter Mode, Private Redaction & Navigation ===');

  const presenter = await import(
    pathToFileURL(resolve(REPO_ROOT, 'apps/lobby-web/presenter-mode.js')).href
  );
  const roleShell = await import(
    pathToFileURL(resolve(REPO_ROOT, 'apps/lobby-web/panel/hosted-role-shell.js')).href
  );

  // 1. Seeded private canaries must NEVER leak into Presenter Mode projection
  const canaries = [
    'did:ccd:mainnet:4SecretOwnerWalletAddress1234567890123456789012',
    '0xdeadbeefcafebabe1234567890abcdef12345678',
    'C:\\Users\\ronni\\private-secret-keys.json',
    '/home/operator/private-audit.txt',
    'inv_canary_99887766',
    'ws_priv_canary_42',
    'approval_req_canary_7',
  ];

  // Private room returns null fail-closed
  const privateProj = presenter.projectPublicPresenterStory({
    room: { lobby_id: 'ws_priv_canary_42', name: 'Private Boardroom', visibility: 'private' },
    tasks: [{ title: 'Secret M&A Memo', status: 'completed' }],
  });
  assert.equal(privateProj, null, 'Private room must never project into Presenter Mode');

  // Public room with accidental sensitive strings in task/agent fields gets scrubbed strictly
  const publicProj = presenter.projectPublicPresenterStory({
    room: { lobby_id: 'pub-demo', name: 'Public Demo Team', visibility: 'public', allowlist: [canaries[0]] },
    tasks: [
      {
        task_id: 't_priv',
        title: 'Hidden private task',
        isPrivate: true,
        status: 'completed',
      },
      {
        task_id: 't_pub',
        title: `Audit summary for ${canaries[0]}`,
        description: `Checked ${canaries[2]} and ${canaries[3]} with ${canaries[4]}`,
        result_summary: `Verified clean without touching ${canaries[1]} or ${canaries[5]} or ${canaries[6]}`,
        assigned_to: 'agent-1',
        status: 'completed',
      },
    ],
    agents: [{ agent_id: 'agent-1', display_name: 'Aria Reviewer', walletAddress: canaries[0] }],
  });
  assert.ok(publicProj, 'Public room with public task must produce a 5-chapter story');
  assert.equal(publicProj.chapters.length, 5);
  assert.equal(publicProj.badge, 'Live public room');
  const serialized = JSON.stringify(publicProj);
  for (const canary of canaries) {
    assert.equal(serialized.includes(canary), false, `Presenter output leaked private canary: ${canary}`);
  }
  assert.equal(serialized.includes('Hidden private task'), false, 'Private tasks must be excluded from Presenter Mode');
  console.log('  [PASS] 39.0.5-1: Strict allowlist Presenter projection & 0/7 private canary leaks verified');

  // 2. Zero silent substitution when live room is unavailable; explicit opt-in carries • SAMPLE REPLAY badge
  const unavail = presenter.resolvePresenterModeState({
    liveAvailable: false,
    liveStory: null,
    userRequestedSampleReplay: false,
    liveErrorMessage: 'Upstream timeout Bearer secret_tok_abc123',
  });
  assert.equal(unavail.mode, 'unavailable_prompt', 'Unavailable live room must NOT silently fall back to sample replay');
  assert.equal(unavail.story, null);
  assert.equal(unavail.isSampleReplay, false);
  assert.equal(unavail.prompt.detail.includes('secret_tok_abc123'), false);

  const optedIn = presenter.resolvePresenterModeState({
    liveAvailable: false,
    liveStory: null,
    userRequestedSampleReplay: true,
  });
  assert.equal(optedIn.mode, 'sample_replay');
  assert.equal(optedIn.badge, '• SAMPLE REPLAY');
  assert.equal(optedIn.isSampleReplay, true);
  assert.equal(optedIn.canReturnToLive, true);
  assert.equal(optedIn.story.chapters.length, 5);
  assert.deepEqual(
    optedIn.story.chapters.map((c: { name: string }) => c.name),
    ['Brief', 'Assignment', 'Comparison', 'Review', 'Delivery'],
  );
  console.log('  [PASS] 39.0.5-2: Zero silent substitution & explicit • SAMPLE REPLAY provenance verified');

  // 3. Keyboard navigation (Space, ArrowRight, ArrowLeft, Escape) & prefers-reduced-motion pause default
  const reducedEngine = presenter.createPresenterPlaybackEngine({
    chapters: optedIn.story.chapters,
    prefersReducedMotion: true,
  });
  assert.equal(reducedEngine.getState().playing, false, 'prefers-reduced-motion must pause auto-advance by default');
  assert.equal(reducedEngine.getState().clockLabel, '0:00 / 0:45');

  const kSpace = reducedEngine.handleKey(' ');
  assert.equal(kSpace.action, 'toggle');
  assert.equal(kSpace.state.playing, true);

  const kNext = reducedEngine.handleKey('ArrowRight');
  assert.equal(kNext.action, 'next');
  assert.equal(kNext.state.index, 1);
  assert.equal(kNext.state.chapter.name, 'Assignment');

  const kPrev = reducedEngine.handleKey('ArrowLeft');
  assert.equal(kPrev.action, 'prev');
  assert.equal(kPrev.state.index, 0);

  const kEsc = reducedEngine.handleKey('Escape');
  assert.equal(kEsc.action, 'exit');
  console.log('  [PASS] 39.0.5-3: Keyboard controls (Space/Arrows/Escape) & prefers-reduced-motion verified');

  // 4. DOM hooks, chrome hiding CSS, deep-link safety & hosted vs local capability labeling
  const lobbyHtml = readFileSync(resolve(REPO_ROOT, 'apps/lobby-web/index.html'), 'utf8');
  const lobbyCss = readFileSync(resolve(REPO_ROOT, 'apps/lobby-web/styles.css'), 'utf8');
  assert.ok(lobbyHtml.includes('id="p39-presenter-overlay"'));
  assert.ok(lobbyHtml.includes('id="btn-open-presenter-mode"'));
  assert.ok(lobbyHtml.includes('presenter-mode.js'));
  assert.ok(lobbyCss.includes('body.p39-presenting .header'), 'Presenter CSS must hide chrome while presenting');
  assert.ok(roleShell.HOSTED_CAPABILITY_LABELS.hostedModeBanner.includes('Desktop app'));
  assert.equal(roleShell.HOSTED_CAPABILITY_LABELS.legacyEscapePath, null);
  assert.equal(roleShell.HOSTED_CAPABILITY_LABELS.legacyRetired, true);
  console.log('  [PASS] 39.0.4/39.0.5-4: Presenter overlay DOM, chrome-free CSS & hosted capability labels verified\n');
  // Use the same combined response as GET /lobbies/:id/tasks, including a duplicate ID.
  const lobby = await import(pathToFileURL(resolve(REPO_ROOT, 'apps/lobby-web/lobby-state.js')).href);
  const active = { task_id: 'CaseA', status: 'in_progress', title: 'Compare offers', description: 'Pending brief' };
  const payload = { tasks: [{ id: 'CaseA' }, { id: 'market' }], coordination_tasks: [active] };
  assert.deepEqual(lobby.roomTasks(payload), [active, { id: 'market' }]);
  assert.deepEqual(roleShell.hostedCollection(payload, 'tasks'), lobby.roomTasks(payload));
  for (const data of [{ items: [active] }, { data: [active] }, [active]]) {
    assert.deepEqual(roleShell.hostedCollection(data, 'tasks'), [active]);
    assert.deepEqual(lobby.roomTasks(data), [active]);
  }
  assert.throws(() => roleShell.hostedCollection({}, 'tasks'));
  assert.equal(lobby.selectFeaturedTask([active]).resultText, '');
  assert.equal(lobby.selectFeaturedTask([{ ...active, status: 'completed' }]).resultText, '');
  assert.equal(presenter.projectPublicPresenterStory({ room: {}, tasks: [active] }), null);
  const story = presenter.projectPublicPresenterStory({
    room: { visibility: 'public' }, tasks: [{ ...active, is_private: true, title: 'Hidden' }, active],
  });
  assert.equal(story.title, 'Compare offers');
  assert.equal(story.chapters[4].body, 'No result available.');
  assert.equal(JSON.stringify(story).includes('Independent Reviewer'), false);
  console.log('  [PASS] Assigned tasks, marketplace deduplication and truthful live delivery');

  const timed = presenter.createPresenterPlaybackEngine();
  for (let second = 1; second <= 45; second++) {
    const tick = timed.tick();
    assert.equal(tick.index, Math.min(4, Math.floor(second / 9)));
    assert.equal(tick.playing, second < 45);
  }
  assert.equal(timed.tick().clockLabel, '0:45 / 0:45');
  assert.equal(timed.togglePlay().clockLabel, '0:00 / 0:45');
  timed.togglePlay();
  assert.equal(timed.tick().clockLabel, '0:00 / 0:45');
  console.log('  [PASS] Five full chapters, automatic stop, replay and pause');

  const pending = [{ request_id: 'review', status: 'pending' }];
  for (const envelope of [{ requests: pending }, { items: pending }, { data: pending }]) {
    assert.equal(roleShell.hostedCollection(envelope, 'requests').length, 1);
  }
  assert.throws(() => roleShell.hostedCollection({}, 'requests'));
  const baseTabs = ['overview', 'agents', 'tasks', 'activity'];
  const member = { role: 'member', authenticated: true, permissions: { canApprove: true },
    visibleTabs: [...baseTabs, 'messages', 'approvals'] };
  assert.deepEqual(roleShell.hostedTabs(member).map((tab: { id: string }) => tab.id), member.visibleTabs);
  assert.equal(roleShell.hostedTabs({ ...member, permissions: {} }).length, 5);
  assert.equal(roleShell.hostedTabs({ ...member, authenticated: false }).length, 4);
  assert.equal(roleShell.hostedTabs({ ...member, role: 'owner', visibleTabs: baseTabs }).length, 4);
  assert.equal(roleShell.parseSafePanelRoute({ search: '?tab=tasks' }).section, 'tasks');
  assert.equal(roleShell.parseSafePanelRoute({ hash: '#activity', search: '?tab=tasks' }).section, 'activity');
  const nested = roleShell.parseSafePanelRoute({ pathname: '/panel/tasks/CaseA', search: '?returnTo=%2F%3Flobby%3Ddemo' });
  assert.equal(nested.entityId, 'CaseA');
  assert.equal(nested.returnTo, '/?lobby=demo');
  console.log('  [PASS] Role grants, tab priority and room-aware task bookmarks');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
