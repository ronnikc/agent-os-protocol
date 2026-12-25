// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Sprint 41.0.7 Verification Gate:
 * Verified Desktop Downloads, Developer Quickstart (Node 22.19.0+),
 * Misspelling-Tolerant Resources Hub & Refreshed News Archive / RSS / Sitemap.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error Browser ESM module
import { evaluateReleaseAsset, releasePlatform } from '../../apps/website/download/download.js';
// @ts-expect-error Browser ESM module
import { filterResources, RESOURCE_ITEMS } from '../../apps/website/resources/resources.js';
// @ts-expect-error Canonical news source
import { NEWS_POSTS } from '../../apps/website/news-posts.mjs';

const ROOT = process.cwd();

async function main() {
  console.log('\n=== Phase 41 (Sprint 41.0.7) — Desktop Downloads, Quickstart, Resources & News Gate ===');

  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    version: string;
    engines: { node: string };
  };
  assert.ok(pkg.engines.node.includes('22.19.0'), `Expected engines.node >= 22.19.0, got ${pkg.engines.node}`);

  // 1. /download/ release manifest integrity & fail-closed withheld behavior (W64-10)
  const manifestPath = join(ROOT, 'apps/website/download/release-manifest.json');
  assert.equal(existsSync(manifestPath), true, 'Missing apps/website/download/release-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    version: string;
    tag: string;
    bundledLlm: boolean;
    autoUpdaterEnabled: boolean;
    platforms: Array<{
      id: string;
      signingStatus: string;
      assets: Array<{ filename: string; url: string; sha256: string; status: string }>;
    }>;
  };
  // The next source version can precede the release build. Anchor public downloads
  // to the published checksums, never to a tag whose installers have yet to build.
  const downloadHtml = readFileSync(join(ROOT, 'apps/website/download/index.html'), 'utf8');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.version.localeCompare(pkg.version, 'en', { numeric: true }) <= 0, 'Cannot advertise a future release');
  assert.equal(manifest.tag, 'v' + manifest.version);
  assert.ok(downloadHtml.includes(`data-release-version="${manifest.version}"`), 'Chooser must pin the published version');
  assert.ok(downloadHtml.includes('/releases/tag/' + manifest.tag + '"'));
  assert.ok(downloadHtml.includes('/releases/download/' + manifest.tag + '/SHA256SUMS.txt"'));
  assert.doesNotMatch(downloadHtml, /href="[^"]*\.(exe|msi|dmg|deb|AppImage)"/i, 'Do not expose unverified static installers');
  const checksumCandidates = [
    join(ROOT, 'docs/phase-43/evidence', manifest.tag + '-SHA256SUMS.txt'),
    join(ROOT, 'docs/phase-41/evidence', manifest.tag + '-SHA256SUMS.txt'),
  ];
  const publishedPath = checksumCandidates.find((p) => existsSync(p));
  assert.ok(publishedPath, `Missing published checksum evidence for ${manifest.tag} (checked ${checksumCandidates.join(', ')})`);
  const published = readFileSync(publishedPath, 'utf8')
    .trim().split(/\r?\n/).sort();
  const recorded = manifest.platforms.flatMap((p) => p.assets.map((a) => a.sha256 + '  ' + a.filename)).sort();
  assert.deepEqual(recorded, published, 'Manifest disagrees with the published desktop checksums');
  assert.equal(manifest.bundledLlm, false, 'Desktop must declare bundledLlm=false');
  assert.equal(manifest.autoUpdaterEnabled, false, 'Auto-updater must honestly report disabled until signing keys configured');
  assert.equal(manifest.platforms.length, 4, 'Must cover Windows x64, macOS Apple silicon, macOS Intel, Linux x86-64');

  for (const id of ['windows-x64', 'macos-arm64', 'macos-x64', 'linux-x64']) {
    const selected = releasePlatform(manifest, manifest.version, id);
    assert.equal(selected?.id, id);
    const missing = manifest.platforms.filter((p) => p.id !== id);
    assert.equal(releasePlatform({ ...manifest, platforms: missing }, manifest.version, id), null);
    assert.equal(releasePlatform({ ...manifest, platforms: [...manifest.platforms, selected] }, manifest.version, id), null);
    const swapped = { ...selected, assets: [manifest.platforms.find((p) => p.id !== id)!.assets[0]] };
    assert.equal(releasePlatform({ ...manifest, platforms: [swapped] }, manifest.version, id), null);
    for (const change of [{ arch: '' }, { verifyCmd: 'sha256sum AgentOS_0.0.0_old.deb' },
      { packageManagerCmd: 'sudo dpkg -i AgentOS_0.0.0_old.deb' }]) {
      const platforms = [{ ...selected, ...change }];
      assert.equal(releasePlatform({ ...manifest, platforms }, manifest.version, id), null);
    }
  }
  assert.equal(releasePlatform(manifest, '0.0.0', 'linux-x64'), null);
  assert.equal(releasePlatform({ ...manifest, platforms: [] }, manifest.version, 'windows-x64'), null);

  let assetCount = 0;
  for (const plat of manifest.platforms) {
    assert.ok(plat.assets.length >= 1, `Platform ${plat.id} must have >=1 asset`);
    for (const asset of plat.assets) {
      const verdict = evaluateReleaseAsset(asset, manifest.version);
      assert.equal(verdict.allowed, true, `Valid published asset ${asset.filename} rejected: ${verdict.reason}`);
      assetCount += 1;
    }
  }
  assert.equal(assetCount, 6, 'Expected 6 verified desktop release assets');

  // Fail-closed withheld checks on broken/stale/missing checksum assets
  assert.equal(evaluateReleaseAsset(null, manifest.version).allowed, false, 'Null asset must be withheld');
  const valid = manifest.platforms[0].assets[0];
  for (const changed of [
    { status: 'withheld' }, { sha256: 'not-a-sha256' }, { filename: 'wrong.exe' },
    { url: valid.url.replace(manifest.tag, 'v0.0.0') }, { url: manifest.platforms[1].assets[0].url },
  ]) {
    const broken = { ...valid, ...changed };
    assert.equal(evaluateReleaseAsset(broken, manifest.version).allowed, false);
    const platform = { ...manifest.platforms[0], assets: [broken, ...manifest.platforms[0].assets.slice(1)] };
    assert.equal(releasePlatform({ ...manifest, platforms: [platform] }, manifest.version, platform.id), null);
  }
  assert.ok(!/xattr\s+-cr|spctl\s+--master-disable|bypass\s+gatekeeper/i.test(downloadHtml), 'Download page must NEVER advise bypassing OS security');
  assert.ok(downloadHtml.includes('SHA256SUMS.txt'), 'Download page must reference SHA256SUMS.txt');
  console.log(`  [PASS] /download/ manifest verified (${assetCount} SHA-256 assets for v${manifest.version}) + fail-closed withhold checks (W64-10)`);

  // 2. /quickstart/ Node 22.19.0+, npm ci, 3 operational tracks, pinned Docker tag & zero stale Node 20+ copy
  const quickstartHtml = readFileSync(join(ROOT, 'apps/website/quickstart/index.html'), 'utf8');
  for (const required of [
    'Node.js 22.19.0 or later',
    'npm ci',
    'localhost:4800',
    '--port 5000',
    'bin/agent-os.mjs doctor',
    '127.0.0.1:4730/health',
    '127.0.0.1:4810:4810',
  ]) {
    assert.ok(quickstartHtml.includes(required), `/quickstart/index.html missing required guidance: ${required}`);
  }
  assert.ok(
    quickstartHtml.includes(`agent-os-lobby:v${pkg.version}`) || quickstartHtml.includes(`agent-os-lobby:v${manifest.version}`),
    `/quickstart/index.html must pin Docker tag to v${pkg.version} or v${manifest.version}`,
  );
  assert.equal(quickstartHtml.includes('id="track-website-preview"'), false, 'Guide 4 local website preview removed per owner decision');
  assert.ok(!quickstartHtml.includes(':latest'), '/quickstart/ must pin Docker tag and never use :latest');
  for (const page of [
    'apps/website/index.html',
    'apps/website/quickstart/index.html',
    'apps/website/download/index.html',
    'apps/website/resources/index.html',
    'apps/website/features/index.html',
  ]) {
    const content = readFileSync(join(ROOT, page), 'utf8');
    assert.ok(!/Node(?:\.js)?\s+20\+/i.test(content), `Stale Node 20+ copy found in ${page}`);
  }
  console.log('  [PASS] /quickstart/ 3 tracks, Node 22.19.0+, npm ci, pinned Docker tag & zero stale Node 20+ copy verified (W64-16, W64-17)');

  // 3. /resources/ 40+ items & misspelling-tolerant search (W64-11)
  assert.ok(RESOURCE_ITEMS.length >= 40, `Expected >= 40 resources, got ${RESOURCE_ITEMS.length}`);
  assert.ok(filterResources('walet').some((i: { href: string }) => i.href === '/wallet/'), 'Misspelling "walet" must match /wallet/');
  assert.ok(filterResources('quikstart').some((i: { href: string }) => i.href === '/quickstart/'), 'Misspelling "quikstart" must match /quickstart/');
  assert.ok(filterResources('concodium').some((i: { href: string }) => i.href === '/trust/'), 'Misspelling "concodium" must match /trust/');
  assert.equal(filterResources('zzzznonexistenttoken999').length, 0, 'Unmatched query must return 0 for clean No matches state');
  assert.ok(filterResources('', 'trust').every((i: { category: string }) => i.category === 'trust'), 'Category filter must isolate matching category');
  console.log(`  [PASS] /resources/ hub (${RESOURCE_ITEMS.length} destinations) & misspelling-tolerant search verified (W64-11)`);

  // 4. All archived News posts + RSS + Sitemap refreshed to DESIGN.md shell
  const newsIndex = readFileSync(join(ROOT, 'apps/website/news/index.html'), 'utf8');
  assert.ok(newsIndex.includes('/shared/site-shell.css'), 'news/index.html must use Phase 41 DESIGN.md shell');
  assert.ok(newsIndex.includes('/news/news-filter.js'), 'news/index.html must use external news-filter.js');
  assert.ok(!newsIndex.includes("'unsafe-inline'"), 'news/index.html must enforce strict CSP without unsafe-inline');

  for (const post of NEWS_POSTS as Array<{ slug: string; version: string; date: string }>) {
    const postPath = join(ROOT, 'apps/website/news', `${post.slug}.html`);
    assert.equal(existsSync(postPath), true, `Missing archived post ${post.slug}.html`);
    const postHtml = readFileSync(postPath, 'utf8');
    assert.ok(postHtml.includes('/shared/site-shell.css'), `${post.slug}.html missing DESIGN.md site-shell.css`);
    assert.ok(postHtml.includes(`datetime="${post.date}"`), `${post.slug}.html drifted historical date ${post.date}`);
    assert.ok(postHtml.includes(`rel="canonical" href="https://agent-os-protocol.com/news/${post.slug}.html"`), `${post.slug}.html missing canonical URL`);
    assert.ok(!postHtml.includes('fonts.googleapis.com'), `${post.slug}.html must use zero external CDNs`);
  }

  const rss = readFileSync(join(ROOT, 'apps/website/news/rss.xml'), 'utf8');
  assert.ok(rss.includes('<rss version="2.0"'), 'rss.xml must be valid RSS 2.0');
  assert.ok(rss.includes(`/news/${NEWS_POSTS[0].slug}.html`), 'rss.xml missing latest release');

  const sitemap = readFileSync(join(ROOT, 'apps/website/sitemap.xml'), 'utf8');
  for (const route of [
    '/features/',
    '/catalog/',
    '/agents/',
    '/skills/',
    '/teams/',
    '/quickstart/',
    '/download/',
    '/resources/',
    '/trust/',
    '/verify/',
    '/mainnet-proof/',
    '/wallet/',
    '/news/',
  ]) {
    assert.ok(sitemap.includes(`https://agent-os-protocol.com${route}`), `sitemap.xml missing canonical route ${route}`);
  }
  console.log(`  [PASS] All ${NEWS_POSTS.length} archived News articles (v1.0.0..v${NEWS_POSTS[0].version}), rss.xml & sitemap.xml verified`);
}

main().catch((err) => {
  console.error('[verify-phase41-downloads-and-news] FAILED:', err);
  process.exit(1);
});
