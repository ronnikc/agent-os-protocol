// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprints 38.0.4, 38.0.5 & 38.0.6 Verification Suite:
 * `/launch/` Task-First Hub, `/marketplace/` Discovery & Disconnected 4-Step Creator Flow,
 * `/services/` Wallet-Free Preview, 6-Field Checkout Review, Double-Tap Guard & Fizzl Pilot Card.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => map.set(k, String(v)),
    removeItem: (k: string) => map.delete(k),
  };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 38 Sprints 38.0.4-38.0.6: Storefront UX Redesign ===');

  const sfUrl = pathToFileURL(join(ROOT, 'apps/website/shared/phase38-storefront.js')).href;
  const sf = await import(sfUrl);

  // 1. Sprint 38.0.4: /launch/ 4 task tiles, Browse-Only $0, secret-free resume state
  const launchHtml = readFileSync(join(ROOT, 'apps/website/launch/index.html'), 'utf8');
  assert.ok(launchHtml.includes('/shared/phase38-design-system.css'));
  assert.ok(launchHtml.includes('id="p38-launch-hub"'));
  assert.ok(launchHtml.includes('Browse only · $0'));
  assert.ok(launchHtml.includes('Try Desktop Wallet'));
  assert.equal(sf.LAUNCH_TASK_TILES.length, 4);

  const memStore = makeMemoryStorage();
  const savedResume = sf.saveLaunchResumeProgress(memStore, {
    lastStep: 'handoff',
    selectedTask: 'create-agent',
    agentName: 'Nordic Shopper',
  });
  assert.equal(savedResume.automaticSpendUsd, 0);
  assert.equal(savedResume.browseOnlyDefault, true);
  const loadedResume = sf.readLaunchResumeProgress(memStore);
  assert.equal(loadedResume?.lastStep, 'handoff');
  assert.equal(loadedResume?.agentName, 'Nordic Shopper');
  console.log('  [PASS] 38.0.4: /launch/ 4-tile hub, Browse-Only $0 & secret-free resume verified');

  // 2. Sprint 38.0.5: /marketplace/ discovery tiles, editable examples, strictly disconnected Creator dry run, R-23 unwrap
  const mktHtml = readFileSync(join(ROOT, 'apps/website/marketplace/index.html'), 'utf8');
  assert.ok(mktHtml.includes('/shared/phase38-design-system.css'));
  assert.ok(mktHtml.includes('id="p38-market-hub"'));
  assert.ok(mktHtml.includes('id="p38-creator-wizard"'));
  assert.equal(sf.MARKETPLACE_DISCOVERY_TILES.length, 4);
  assert.ok(sf.EDITABLE_CREATOR_EXAMPLES.length >= 2);

  // Guard global fetch to prove Creator Step 3 dry run makes ZERO network calls
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  (globalThis as any).fetch = () => {
    fetchCalls += 1;
    throw new Error('NETWORK_FORBIDDEN_IN_CREATOR_DRY_RUN');
  };
  try {
    const dryRun = sf.runDisconnectedCreatorDryRun({
      agentId: 'agent-custom-reviewer',
      title: 'Custom Compliance Brief',
      inputs: 'Markdown release notes and target checklist',
      deliverable: 'Structured review with risk tags',
      priceDisplay: '1.25 CCD',
    });
    assert.equal(dryRun.mode, 'disconnected_dry_run');
    assert.equal(dryRun.networkCallsMade, 0);
    assert.equal(dryRun.fundsSpentAtomic, '0');
    assert.equal(dryRun.liveProviderInvoked, false);
    assert.equal(dryRun.requiresVerifiedControlToPublish, true);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.throws(
    () => sf.runDisconnectedCreatorDryRun({ agentId: 'bad id!', title: 'x', inputs: '', deliverable: '' }),
    /CREATOR_DRAFT_INVALID/,
  );

  const custom = sf.runDisconnectedCreatorDryRun({
    agentId: 'did:ccd:mainnet:agent:mobile-review', title: 'Mobile report',
    inputs: 'URL and target width', deliverable: 'Touch target report', priceDisplay: '1.20 CCD',
  });
  assert.equal(custom.previewSummary.agentId, 'did:ccd:mainnet:agent:mobile-review');
  assert.equal(custom.liveProviderInvoked, false);
  const mktUnwrapped = sf.unwrapMarketplaceList({ data: [{ id: 1 }, { id: 2 }], total: 42 });
  assert.equal(mktUnwrapped.items.length, 2);
  assert.equal(mktUnwrapped.total, 42);
  console.log('  [PASS] 38.0.5: /marketplace/ discovery, disconnected Creator dry run & R-23 unwrap verified');

  // 3. Sprint 38.0.6: /services/ wallet-free preview, 6-field Checkout Review, double-tap guard, mobile draft & Fizzl pilot
  const svcHtml = readFileSync(join(ROOT, 'apps/website/services/index.html'), 'utf8');
  assert.ok(svcHtml.includes('/shared/phase38-design-system.css'));
  assert.ok(svcHtml.includes('id="p38-free-preview-panel"'));
  assert.ok(svcHtml.includes('id="p38-checkout-review-panel"'));
  assert.ok(svcHtml.includes('id="p38-fizzl-pilot-card"'));
  assert.equal(sf.FORGE_FIZZL_PILOT_CARD.liveExecutionEnabled, false);
  assert.ok(svcHtml.includes('id="p38-inspect-forge"'));
  const example = { amountCcd: '1', callPriceMicroCcd: '50000', expiresAt: 2000 };
  assert.match(sf.inspectForgeExample(example, 1000), /1,000,000 microCCD.*0\.05 CCD/);
  assert.throws(() => sf.inspectForgeExample(example, 2000), /expired/);
  assert.throws(() => sf.inspectForgeExample({ ...example, callPriceMicroCcd: '1000000' }), /unavailable/);

  const preview = sf.buildFreeServicePreview({ slug: 'quote-check', title: 'Quote Check', priceDisplay: '0.50 CCD' });
  assert.equal(preview.isFreeSample, true);
  assert.equal(preview.walletRequired, false);

  const nowMs = Date.parse('2026-12-22T12:00:00Z');
  const review = sf.buildCheckoutReviewModel(
    {
      payer: '4payerAccountAddress',
      recipient: '4merchantAddress',
      servicePrice: '1.00 CCD',
      networkFeeCap: '0.02 CCD',
      sponsor: 'Concordium Sponsor (fee covered)',
      quoteExpiresAt: '2026-12-22T12:10:00Z',
      maxTotalExpenditure: '1.02 CCD',
    },
    nowMs,
  );
  assert.equal(review.maxTotalExpenditure, '1.02 CCD');
  assert.equal(review.secondsRemaining, 600);

  // Expired quote must fail closed
  assert.throws(
    () =>
      sf.buildCheckoutReviewModel(
        {
          payer: '4payerAccountAddress',
          recipient: '4merchantAddress',
          servicePrice: '1.00 CCD',
          quoteExpiresAt: '2026-12-22T11:59:00Z',
          maxTotalExpenditure: '1.02 CCD',
        },
        nowMs,
      ),
    /QUOTE_EXPIRED/,
  );

  // Double-tap guard accepts only 1 in-flight request for the exact quote key
  const guard = sf.createCheckoutSubmitGuard();
  const tap1 = guard.begin(review.immutableQuoteKey);
  const tap2 = guard.begin(review.immutableQuoteKey);
  assert.equal(tap1.accepted, true);
  assert.equal(tap2.accepted, false);
  assert.equal(tap2.duplicate, true);
  assert.equal(tap1.idempotencyKey, tap2.idempotencyKey);
  guard.finish(review.immutableQuoteKey);

  // Mobile draft survives simulated reload
  sf.saveCheckoutDraft(memStore, { slug: 'avatar-studio', brief: 'Nordic cyberpunk fox', selectedRail: 'ccd:mainnet' });
  const restoredDraft = sf.readCheckoutDraft(memStore);
  assert.equal(restoredDraft?.slug, 'avatar-studio');
  assert.equal(restoredDraft?.brief, 'Nordic cyberpunk fox');

  const svcUnwrapped = sf.unwrapServicesCatalog({ services: [{ slug: 'a' }], total: 19 });
  assert.equal(svcUnwrapped.services.length, 1);
  assert.equal(svcUnwrapped.total, 19);
  console.log('  [PASS] 38.0.6: /services/ free preview, 6-field review, double-tap guard, draft & Fizzl pilot verified');

  // 4. CSS class parity & live DOM wiring across all storefront pages and shared modules
  const cssSrc = readFileSync(join(ROOT, 'apps/website/shared/phase38-design-system.css'), 'utf8');
  const definedClasses = new Set<string>();
  for (const m of cssSrc.matchAll(/\.(p38-[a-z0-9-]+)/gi)) {
    definedClasses.add(m[1]);
  }
  const undefinedClassRefs: string[] = [];
  for (const rel of [
    'apps/website/launch/index.html',
    'apps/website/marketplace/index.html',
    'apps/website/services/index.html',
  ]) {
    const html = readFileSync(join(ROOT, rel), 'utf8');
    assert.ok(html.includes('/shared/phase38-storefront-mount.js'), `${rel} must load phase38-storefront-mount.js`);
    for (const cm of html.matchAll(/\bclass="([^"]+)"/gi)) {
      for (const tok of cm[1].split(/\s+/)) {
        if (tok.startsWith('p38-') && !definedClasses.has(tok)) {
          undefinedClassRefs.push(`${rel}:${tok}`);
        }
      }
    }
  }
  for (const rel of [
    'apps/website/shared/phase38-storefront.js',
    'apps/website/shared/phase38-storefront-mount.js',
    'apps/website/shared/orders-client.js',
  ]) {
    const js = readFileSync(join(ROOT, rel), 'utf8');
    assert.equal(/\.innerHTML\s*=|insertAdjacentHTML|document\.write/i.test(js), false, `${rel} must never assign innerHTML`);
    for (const cm of js.matchAll(/className\s*=\s*['"]([^'"]+)['"]/g)) {
      for (const tok of cm[1].split(/\s+/)) {
        if (tok.startsWith('p38-') && !definedClasses.has(tok)) {
          undefinedClassRefs.push(`${rel}:${tok}`);
        }
      }
    }
  }
  assert.deepEqual(
    [...new Set(undefinedClassRefs)],
    [],
    `Storefront HTML/JS reference undefined p38-* CSS classes: ${[...new Set(undefinedClassRefs)].join(', ')}`,
  );
  console.log('  [PASS] 38.0.4-CSS: Zero undefined p38-* CSS classes & live DOM wiring verified across Launch, Marketplace & Services');
}

main().catch((err) => {
  console.error('FAIL verify-phase38-storefront-ux:', err);
  process.exit(1);
});
