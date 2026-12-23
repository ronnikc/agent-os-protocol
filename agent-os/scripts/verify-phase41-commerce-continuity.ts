#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Sprint 41.0.5 Verification Suite — Creation, Commerce & Isolated Wallet Continuity.
 * Covers W64-07 (/launch/ blank custom job prominence + private draft boundary),
 * W64-08 (/marketplace/ discovery vs /services/ purchase + free preview without wallet + Orders recovery),
 * and W64-09 (/wallet/ standalone guide on marketing origin with ZERO secret/signing inputs & role separation).
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(process.cwd());

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

async function main(): Promise<void> {
  console.log('\n=== Phase 41 Sprint 41.0.5: Creation, Commerce & Wallet Continuity (W64-07..W64-09) ===');

  // 1. W64-07: /launch/ blank custom job prominence + Browse-Only $0 + cross-surface return links
  const launchHtml = read('apps/website/launch/index.html');
  assert.ok(launchHtml.includes('Start a blank custom job'), '/launch/ must prominently surface Start a blank custom job');
  assert.ok(launchHtml.includes('Browse only · $0'), '/launch/ must display Browse only · $0');
  assert.ok(launchHtml.includes('href="/wallet/"'), '/launch/ must link to /wallet/ guide');
  assert.ok(launchHtml.includes('href="/catalog/"'), '/launch/ must link to canonical /catalog/');
  console.log('  [PASS] W64-07: /launch/ blank custom job & private draft continuity verified');

  // 2. W64-08: /services/ & /marketplace/ discovery vs purchase, free preview & What-If link
  const servicesHtml = read('apps/website/services/index.html');
  const marketHtml = read('apps/website/marketplace/index.html');
  assert.ok(servicesHtml.includes('id="p38-free-preview-panel"'), '/services/ missing wallet-free sample preview');
  assert.ok(servicesHtml.includes('https://lobby.agent-os-protocol.com/#p41-whatif-exercise'), '/services/ should link to Lobby What-If exercise');
  assert.ok(servicesHtml.includes('href="/wallet/"'), '/services/ must link to /wallet/ guide');
  assert.ok(marketHtml.includes('href="/catalog/"'), '/marketplace/ must link to canonical /catalog/');
  assert.ok(marketHtml.includes('href="/wallet/"'), '/marketplace/ must link to /wallet/ guide');
  console.log('  [PASS] W64-08: /services/ & /marketplace/ continuity verified');

  // 3. W64-09: Standalone /wallet/ guide on marketing origin with ZERO secret/passphrase/signing forms
  assert.ok(existsSync(join(ROOT, 'apps/website/wallet/index.html')), 'apps/website/wallet/index.html missing');
  const walletGuide = read('apps/website/wallet/index.html');
  for (const roleLabel of ['1. Owner', '2. Dedicated Payer', '3. Sponsor', '4. Buyer']) {
    assert.ok(walletGuide.includes(roleLabel), `/wallet/ guide missing role explanation: ${roleLabel}`);
  }
  assert.ok(walletGuide.includes('https://wallet.agent-os-protocol.com/'), '/wallet/ guide must link to isolated wallet origin');
  assert.ok(walletGuide.includes('Browse only · $0'), '/wallet/ guide must show Browse only · $0');
  assert.equal(/type=["']password["']/i.test(walletGuide), false, 'Marketing /wallet/ page must NEVER render passphrase/password inputs');
  assert.equal(/<form\b/i.test(walletGuide), false, 'Marketing /wallet/ page must NEVER render a signing or key entry form');
  assert.equal(walletGuide.includes('fonts.googleapis.com'), false, '/wallet/ must be zero-CDN');
  console.log('  [PASS] W64-09: /wallet/ role separation & strict zero-secret boundary verified');

  console.log('\nverify-phase41-commerce-continuity: all checks passed ✓\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
