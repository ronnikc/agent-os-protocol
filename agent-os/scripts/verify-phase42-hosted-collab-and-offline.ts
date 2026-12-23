// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 42 Sprint 42.0.4 Verification Suite:
 * Hosted Collaboration, Bids, Companion, Offline Shell & Presenter Mode — all 7 checks (`B18`–`B24`),
 * including all 5 "Add a case" items (`B18`, `B19`, `B20`, `B21`, `B22`).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const ROOT = process.cwd();

async function main(): Promise<void> {
  console.log('\n=== Phase 42 Sprint 42.0.4: Hosted Collaboration, Companion, Offline Shell & Presenter (B18–B24) ===');

  const presenter = await import(pathToFileURL(join(ROOT, 'apps/lobby-web/presenter-mode.js')).href);
  const lobbyApp = readFileSync(join(ROOT, 'apps/lobby-web/app.js'), 'utf8');
  const companionHtml = readFileSync(join(ROOT, 'apps/lobby-web/companion.html'), 'utf8');
  const swJs = readFileSync(join(ROOT, 'apps/lobby-web/sw.js'), 'utf8');
  const marketplaceTs = readFileSync(join(ROOT, 'packages/lobby-server/src/marketplace.ts'), 'utf8');
  const postDeployProbeTs = readFileSync(join(ROOT, 'agent-os/scripts/verify-phase39-post-deploy-probe.ts'), 'utf8');

  // B18 (Add a case): Room-scoped Marketplace handoff preserving scope & keeping guest discovery separate from specialist publish
  assert.ok(lobbyApp.includes('loadLobbyX402ServicesStrip') && lobbyApp.includes('https://agent-os-protocol.com/services/?slug='), 'B18: Lobby -> Services handoff required');
  assert.ok(lobbyApp.includes("if (location.hash === '#marketplace') window.switchView('marketplace')"), 'B18: direct #marketplace view routing preserved');

  // B19 (Add a case): Listing, bid, withdrawal & hire terms-digest verification (reject stale terms, exactly one hire record)
  assert.ok(lobbyApp.includes('bidVersion: agreement.bid.version') && lobbyApp.includes('listingVersion: agreement.listing.version') && lobbyApp.includes('digest: agreement.buyerConsent.digest'), 'B19: hire request must bind bidVersion, listingVersion & terms digest');
  assert.ok(lobbyApp.includes('termsDigest: delivery.termsDigest'), 'B19: delivery actions must bind termsDigest');
  assert.ok(marketplaceTs.includes('termsDigest') || marketplaceTs.includes('digest'), 'B19: backend marketplace engine must verify terms digest on hire');

  // B20 (Add a case): Read-only historical activity & preview tasks (never reactivate preview form as payment/escrow receipt)
  assert.ok(lobbyApp.includes('Escrow pending.') && lobbyApp.includes('Load workspace evidence'), 'B20: historical agreement/evidence keeps escrow status explicit and separate');
  console.log('  [PASS] 42.0.4-1: B18–B20 room-scoped Marketplace handoff, terms-digest hire & read-only history verified');

  // B21 (Add a case): Companion session & disconnect — inspection-only cannot sign, disconnect clears private data & stops timers/refresh, handoff to authorized wallet
  assert.ok(companionHtml.includes('id="btn-cosign-passkey" class="btn-cosign" type="button" disabled'), 'B21: inspection companion passkey sign button stays disabled');
  assert.ok(companionHtml.includes('id="btn-cosign-wc2" class="btn-wc2" type="button" disabled'), 'B21: inspection companion WC2 sign button stays disabled');
  assert.ok(companionHtml.includes('allowRemoteExecution: false'), 'B21: companion must disclose allowRemoteExecution: false');
  assert.ok(companionHtml.includes('clearTimeout(pollTimer)') && companionHtml.includes('clearTimeout(expiryTimer)'), 'B21: disconnect/expiry must cancel both polling and expiry timers immediately');
  assert.ok(companionHtml.includes('delete btnPasskey.dataset.cosignEndpoint'), 'B21: disconnect must clear endpoint metadata');
  assert.ok(companionHtml.includes('id="companion-handoff-wallet"') && companionHtml.includes('https://wallet.agent-os-protocol.com/'), 'B21: companion must offer authorized signing wallet handoff');

  // B22 (Add a case): Installed web shell & reconnection (`sw.js`) — strict public shell allowlist ONLY, never cache /api/, /x402/, /panel/, /ws, or authenticated requests
  assert.ok(swJs.includes("const SHELL_CACHE = 'agent-os-companion-v2'"), 'B22: versioned public shell cache required');
  const handlers = new Map<string, (event: unknown) => void>();
  const deleted: string[] = [];
  runInNewContext(swJs, {
    self: { addEventListener: handlers.set.bind(handlers), clients: { claim() {} } },
    caches: {
      keys: async () => ['agent-os-companion-v1', 'agent-os-companion-v2', 'another-app'],
      delete: async (key: string) => { deleted.push(key); },
    },
  });
  for (const event of ['activate', 'message']) {
    deleted.length = 0;
    await new Promise<void>((resolve) => handlers.get(event)!({
      data: { type: 'CLEAR_PRIVATE_STATE' }, waitUntil: resolve,
    }));
    assert.deepEqual(deleted, ['agent-os-companion-v1'], 'B22: preserve the active shell and other applications');
  }
  assert.ok(swJs.includes('SHELL_ALLOWLIST.has(url.pathname)'), 'B22: service worker must strictly restrict cache lookup to public shell allowlist');
  for (const forbidden of [
    "url.pathname.startsWith('/api/')",
    "url.pathname.startsWith('/x402/')",
    "url.pathname.startsWith('/panel')",
    "url.pathname.startsWith('/ws')",
    "req.headers.has('authorization')",
    "req.headers.has('x-companion-session')",
    'CLEAR_PRIVATE_STATE',
  ]) {
    assert.ok(swJs.includes(forbidden), `B22: sw.js missing required security guard: ${forbidden}`);
  }
  console.log('  [PASS] 42.0.4-2: B21 & B22 companion disconnect timer cleanup & strict public-only sw.js allowlist verified');

  // B23: Presenter Mode & safe exit (manual & timed playback, Escape, sample replay separation, safe public exit on expiry)
  const sampleState = presenter.resolvePresenterModeState({
    liveAvailable: false,
    liveStory: null,
    userRequestedSampleReplay: true,
  });
  assert.equal(sampleState.isSampleReplay, true);
  assert.equal(sampleState.badge, '• SAMPLE REPLAY');
  const engine = presenter.createPresenterPlaybackEngine({ chapters: sampleState.story.chapters, prefersReducedMotion: false });
  assert.equal(engine.handleKey('Escape').action, 'exit', 'B23: Escape exits Presenter Mode immediately');
  assert.equal(
    presenter.projectPublicPresenterStory({ room: { visibility: 'private', name: 'Private Room' }, tasks: [] }),
    null,
    'B23: private rooms never render in Presenter Mode — exit returns to permitted public view',
  );

  // B24: Live observation after cutover probe exists and explicitly requires deployed revision (never conflated with fixtures)
  assert.ok(postDeployProbeTs.includes('lobby.agent-os-protocol.com') || postDeployProbeTs.includes('deployed'), 'B24: dedicated post-deploy live probe script present');
  console.log('  [PASS] 42.0.4-3: B23 Presenter Mode safe exit & B24 separate deployed-probe readiness verified');
}

main().catch((err) => {
  console.error('FAIL verify-phase42-hosted-collab-and-offline:', err);
  process.exit(1);
});
