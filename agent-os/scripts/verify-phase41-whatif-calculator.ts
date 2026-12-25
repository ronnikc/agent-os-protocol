#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Sprints 41.0.3 & 41.0.4 Verification Suite:
 *  - W64-06: Deterministic synthetic What-If quote calculator across all 4 required limit cases,
 *            reset, zero source mutation, zero network writes, and persistent illustrative label.
 *  - W64-05: Presenter Mode canary scrubbing, zero silent substitution, and tab-hide auto-pause.
 *  - W64-03 / W64-04: Safe cross-origin returnTo allowlist (zero open redirect) and snapshot provenance labels.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(process.cwd());

async function main(): Promise<void> {
  console.log('\n=== Phase 41 Sprints 41.0.3–41.0.4: Lobby Continuity, Presenter & What-If Calculator (W64-04..W64-06) ===');

  const whatif = await import(pathToFileURL(join(ROOT, 'apps/lobby-web/whatif-calculator.js')).href);
  const lobbyState = await import(pathToFileURL(join(ROOT, 'apps/lobby-web/lobby-state.js')).href);
  const presenter = await import(pathToFileURL(join(ROOT, 'apps/lobby-web/presenter-mode.js')).href);
  const roleShell = await import(pathToFileURL(join(ROOT, 'apps/lobby-web/panel/hosted-role-shell.js')).href);

  // 1. W64-06: Guard global fetch to prove What-If performs ZERO network calls
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  (globalThis as unknown as { fetch: unknown }).fetch = () => {
    fetchCalled = true;
    throw new Error('NETWORK_FORBIDDEN_IN_WHATIF');
  };
  try {
    const sourceBefore = JSON.stringify(whatif.WHATIF_SAMPLE_QUOTES);

    // Case 1: $750 & 12 days -> Birch Paper ($620, 8 days, $130 under budget)
    const c1 = whatif.evaluateWhatIfQuotes({ maxBudgetUsd: 750, maxDeliveryDays: 12 });
    assert.equal(c1.illustrativeOnly, true);
    assert.equal(c1.networkWritesMade, 0);
    assert.ok(c1.label.includes('Illustrative example'));
    assert.equal(c1.winner?.name, 'Birch Paper');
    assert.equal(c1.winner?.totalUsd, 620);
    assert.equal(c1.winner?.deliveryDays, 8);
    assert.equal(c1.winner?.underBudgetUsd, 130);

    // Case 2: $750 & 7 days -> Fjord Print ($710, 6 days, $40 under budget)
    const c2 = whatif.evaluateWhatIfQuotes({ maxBudgetUsd: 750, maxDeliveryDays: 7 });
    assert.equal(c2.winner?.name, 'Fjord Print');
    assert.equal(c2.winner?.totalUsd, 710);
    assert.equal(c2.winner?.deliveryDays, 6);
    assert.equal(c2.winner?.underBudgetUsd, 40);

    // Case 3: $650 & 7 days -> No quote qualifies (Cedar Late, Birch Late, Fjord Over budget)
    const c3 = whatif.evaluateWhatIfQuotes({ maxBudgetUsd: 650, maxDeliveryDays: 7 });
    assert.equal(c3.winner, null);
    assert.equal(c3.rows.find((r: { id: string }) => r.id === 'cedar')?.status, 'Late');
    assert.equal(c3.rows.find((r: { id: string }) => r.id === 'birch')?.status, 'Late');
    assert.equal(c3.rows.find((r: { id: string }) => r.id === 'fjord')?.status, 'Over budget');

    // Case 4: $650 & 17 days -> Cedar Pack ($560, 16 days, $90 under budget)
    const c4 = whatif.evaluateWhatIfQuotes({ maxBudgetUsd: 650, maxDeliveryDays: 17 });
    assert.equal(c4.winner?.name, 'Cedar Pack');
    assert.equal(c4.winner?.totalUsd, 560);
    assert.equal(c4.winner?.deliveryDays, 16);
    assert.equal(c4.winner?.underBudgetUsd, 90);

    // Reset restores original defaults ($750 / 12d) & confirms zero source mutation
    const resetRes = whatif.evaluateWhatIfQuotes(whatif.WHATIF_DEFAULT_LIMITS);
    assert.equal(resetRes.winner?.name, 'Birch Paper');
    assert.equal(JSON.stringify(whatif.WHATIF_SAMPLE_QUOTES), sourceBefore);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = origFetch;
  }
  console.log('  [PASS] W64-06: All 4 What-If cases + reset + zero mutation + zero network writes verified');

  // 2. W64-03 / W64-04: Safe cross-origin return URL allowlist (reject open redirects) & provenance labels
  assert.equal(lobbyState.validateSafeReturnUrl('/?lobby=demo'), '/?lobby=demo');
  assert.equal(lobbyState.validateSafeReturnUrl('https://agent-os-protocol.com/'), 'https://agent-os-protocol.com/');
  assert.equal(lobbyState.validateSafeReturnUrl('https://agent-os-protocol.com/features/'), 'https://agent-os-protocol.com/features/');
  assert.equal(lobbyState.validateSafeReturnUrl('https://evil.example/phish'), '/');
  assert.equal(lobbyState.validateSafeReturnUrl('javascript:alert(1)'), '/');
  assert.equal(lobbyState.validateSafeReturnUrl('//evil.example/'), '/');
  assert.equal(roleShell.parseSafePanelRoute({ search: '?returnTo=https://agent-os-protocol.com/' }).returnTo, 'https://agent-os-protocol.com/');
  assert.equal(roleShell.parseSafePanelRoute({ search: '?returnTo=https://evil.example/' }).returnTo, '/');

  assert.match(lobbyState.formatSnapshotProvenance({ mode: 'live' }), /Live public room/i);
  assert.match(lobbyState.formatSnapshotProvenance({ mode: 'snapshot', updatedAt: '2026-12-23T06:00:00Z' }), /Last verified snapshot/i);
  assert.match(lobbyState.formatSnapshotProvenance({ mode: 'sample' }), /Explicit sample replay/i);
  assert.match(lobbyState.formatSnapshotProvenance({ mode: 'empty' }), /Confirmed empty room/i);
  console.log('  [PASS] W64-03/W64-04: Safe returnTo allowlist & live/snapshot/sample/empty provenance verified');

  // 3. W64-05: Presenter tab-hide auto-pause & private canary scrubbing
  const presenterSrc = readFileSync(join(ROOT, 'apps/lobby-web/presenter-mode.js'), 'utf8');
  assert.ok(presenterSrc.includes('visibilitychange'), 'Presenter Mode must pause timed replay when browser tab hides');
  const scrubbed = presenter.scrubPresenterText('Private token Bearer secretToken123 at C:\\Users\\ronni\\vault.json did:ccd:mainnet:abc123');
  assert.equal(scrubbed.includes('secretToken123'), false);
  assert.equal(scrubbed.includes('C:\\Users\\ronni'), false);
  assert.equal(scrubbed.includes('did:ccd:mainnet:abc123'), false);
  const unavailable = presenter.resolvePresenterModeState({ liveAvailable: false, userRequestedSampleReplay: false });
  assert.equal(unavailable.mode, 'unavailable_prompt', 'Unavailable live room must never silently substitute sample replay');

  const lobbyHtml = readFileSync(join(ROOT, 'apps/lobby-web/index.html'), 'utf8');
  assert.ok(lobbyHtml.includes('https://agent-os-protocol.com/'), 'Public Lobby must expose explicit Back to Home link');
  assert.equal(lobbyHtml.includes('id="p41-whatif-exercise"'), false, 'What-If quote exercise removed from Public Lobby per owner decision');
  assert.equal(lobbyHtml.includes('whatif-calculator.js'), false, 'whatif-calculator.js unmounted from Public Lobby per owner decision');
  console.log('  [PASS] W64-05: Presenter/What-If library invariants & Lobby HTML continuity verified');

  console.log('\nverify-phase41-whatif-calculator: all checks passed ✓\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
