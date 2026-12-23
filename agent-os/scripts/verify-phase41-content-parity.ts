// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Sprint 41.0.8 Verification Gate (W64-20):
 * Full 453-Row Website Coverage Ledger Parity, SEO/Metadata Integrity
 * (sitemap.xml, llms.txt, robots.txt, rss.xml, canonical & OG tags, noopener/noreferrer).
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const WEB = join(ROOT, 'apps', 'website');

function parseCsvRow(line: string): string[] {
  const cols: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur);
  return cols;
}

async function main(): Promise<void> {
  console.log('\n=== Phase 41 (Sprint 41.0.8) — 453-Row Content Parity & SEO Integrity Gate (W64-20) ===');

  const csvRaw = readFileSync(join(ROOT, 'docs/phase-41/website-coverage-ledger.csv'), 'utf8').trim();
  const lines = csvRaw.split(/\r?\n/);
  const rows = lines.slice(1).map((ln) => parseCsvRow(ln));
  assert.equal(rows.length, 453, `Expected 453 coverage ledger rows, found ${rows.length}`);

  const indexHtml = readFileSync(join(WEB, 'index.html'), 'utf8');
  const sitemap = readFileSync(join(WEB, 'sitemap.xml'), 'utf8');
  const llms = readFileSync(join(WEB, 'llms.txt'), 'utf8');
  const robots = readFileSync(join(WEB, 'robots.txt'), 'utf8');
  const rss = readFileSync(join(WEB, 'news/rss.xml'), 'utf8');

  let checkedHomepage = 0;
  let checkedTour = 0;
  let checkedNews = 0;
  let checkedCatalog = 0;
  let checkedDestinations = 0;

  for (const [type, source] of rows) {
    if (type === 'Homepage section' || type === 'Technical topic' || type === 'Operating mode') {
      const hashIdx = source!.indexOf('#');
      assert.ok(hashIdx >= 0, `Expected anchor in ${source}`);
      const id = source!.slice(hashIdx + 1);
      assert.ok(indexHtml.includes(`id="${id}"`), `apps/website/index.html missing required anchor id="${id}"`);
      checkedHomepage += 1;
    } else if (type === 'Visual tour') {
      const m = /\/images\/([a-z0-9._-]+)$/i.exec(source!);
      assert.ok(m, `Unexpected visual tour URL: ${source}`);
      assert.equal(existsSync(join(WEB, 'images', m[1]!)), true, `Missing visual tour image apps/website/images/${m[1]}`);
      checkedTour += 1;
    } else if (type === 'News article') {
      const m = /\/news\/(v[0-9.]+\.html)$/i.exec(source!);
      assert.ok(m, `Unexpected news article URL: ${source}`);
      assert.equal(existsSync(join(WEB, 'news', m[1]!)), true, `Missing news article apps/website/news/${m[1]}`);
      assert.ok(sitemap.includes(`/news/${m[1]}`), `sitemap.xml missing /news/${m[1]}`);
      assert.ok(rss.includes(`/news/${m[1]}`), `rss.xml missing /news/${m[1]}`);
      checkedNews += 1;
    } else if (type === 'Catalog agents' || type === 'Catalog skills' || type === 'Catalog teams') {
      const slug = source!.trim();
      const folder = type === 'Catalog agents' ? 'agents' : type === 'Catalog skills' ? 'skills' : 'teams';
      const detailPath = join(WEB, folder, slug, 'index.html');
      assert.equal(existsSync(detailPath), true, `Missing canonical detail page apps/website/${folder}/${slug}/index.html`);
      checkedCatalog += 1;
    } else if (type === 'Public destination' && source!.startsWith('https://agent-os-protocol.com/')) {
      const rel = source!.slice('https://agent-os-protocol.com/'.length);
      if (rel && !rel.startsWith('#')) {
        const clean = rel.replace(/\/$/, '');
        const candidateFile = join(WEB, clean);
        const candidateDirIndex = join(WEB, clean, 'index.html');
        assert.ok(
          existsSync(candidateFile) || existsSync(candidateDirIndex),
          `Public destination missing on disk: ${source}`,
        );
      }
      checkedDestinations += 1;
    }
  }

  assert.equal(checkedHomepage, 23, `Expected 23 homepage/topic/mode anchors, checked ${checkedHomepage}`);
  assert.equal(checkedTour, 17, `Expected 17 visual tour images, checked ${checkedTour}`);
  assert.ok(checkedNews >= 53, `Expected >= 53 news articles, checked ${checkedNews}`);
  assert.equal(checkedCatalog, 315, `Expected 315 canonical catalog pages, checked ${checkedCatalog}`);
  console.log(
    `  [PASS] All 453 ledger rows reconciled (${checkedHomepage} homepage anchors, ${checkedTour} tour visuals, ${checkedNews} news posts, ${checkedCatalog} catalog pages, ${checkedDestinations} local destinations)`,
  );

  // 2. Machine-readable SEO & AI files (`sitemap.xml`, `llms.txt`, `robots.txt`, `rss.xml`)
  assert.ok(robots.includes('Sitemap: https://agent-os-protocol.com/sitemap.xml'), 'robots.txt missing canonical sitemap URL');
  assert.ok(rss.includes('<rss version="2.0"'), 'rss.xml must be valid RSS 2.0');
  const requiredTopLevel = [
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
    '/launch/',
    '/services/',
    '/marketplace/',
    '/try/',
    '/news/',
  ];
  for (const route of requiredTopLevel) {
    assert.ok(sitemap.includes(`https://agent-os-protocol.com${route}`), `sitemap.xml missing ${route}`);
    assert.ok(llms.includes(`https://agent-os-protocol.com${route}`), `llms.txt missing ${route}`);
  }

  // 3. Canonical <link>, OG metadata & external target="_blank" rel="noopener noreferrer" hygiene across all new Phase 41 templates
  const phase41Pages = [
    'features/index.html',
    'catalog/index.html',
    'agents/index.html',
    'skills/index.html',
    'teams/index.html',
    'quickstart/index.html',
    'download/index.html',
    'resources/index.html',
    'trust/index.html',
    'verify/index.html',
    'mainnet-proof/index.html',
    'wallet/index.html',
    'news/index.html',
  ];
  for (const rel of phase41Pages) {
    const html = readFileSync(join(WEB, rel), 'utf8');
    assert.ok(html.includes('rel="canonical"'), `${rel} missing canonical link`);
    assert.ok(html.includes('property="og:title"') && html.includes('property="og:image"'), `${rel} missing OG metadata`);
    assert.ok(html.includes('p38-skip-link'), `${rel} missing skip-to-content link`);
    assert.ok(!html.includes('fonts.googleapis.com'), `${rel} must not depend on Google Fonts CDN`);
    for (const m of html.matchAll(/<a\b([^>]*target="_blank"[^>]*)>/gi)) {
      const attrs = m[1]!;
      assert.ok(
        /rel="[^"]*\bnoopener\b[^"]*\bnoreferrer\b[^"]*"/i.test(attrs),
        `${rel} has target="_blank" anchor without rel="noopener noreferrer": <a${attrs}>`,
      );
    }
  }
  // 4. Isolated Agent Wallet, Swarm Lobby, Hosted Panel & Website per-surface OG/SEO/Icon/Manifest/JSON-LD parity
  const iconFiles = ['favicon.ico', 'favicon-32x32.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'site.webmanifest'];
  for (const dir of ['apps/wallet-signer/public', 'apps/website', 'apps/lobby-web']) {
    for (const f of iconFiles) {
      assert.equal(existsSync(join(ROOT, dir, f)), true, `Missing ${dir}/${f}`);
    }
  }
  const bespokeOgFiles = [
    'apps/wallet-signer/public/og-wallet.png',
    'apps/website/images/og-wallet.png',
    'apps/website/images/og-launch.png',
    'apps/website/images/og-marketplace.png',
    'apps/website/images/og-services.png',
    'apps/website/images/og-features.png',
    'apps/website/images/og-catalog.png',
    'apps/website/images/og-download.png',
    'apps/website/images/og-quickstart.png',
    'apps/website/images/og-trust.png',
    'apps/website/images/og-try.png',
    'apps/lobby-web/og-lobby.png',
    'apps/lobby-web/panel/og-panel.png',
  ];
  for (const ogFile of bespokeOgFiles) {
    assert.equal(existsSync(join(ROOT, ogFile)), true, `Missing bespoke OG visual ${ogFile}`);
  }

  const seoTargets: Array<{ rel: string; expectedOgImg: string; requireFaq?: boolean }> = [
    { rel: 'apps/wallet-signer/public/index.html', expectedOgImg: 'https://wallet.agent-os-protocol.com/og-wallet.png' },
    { rel: 'apps/lobby-web/index.html', expectedOgImg: 'https://lobby.agent-os-protocol.com/og-lobby.png' },
    { rel: 'apps/lobby-web/panel/index.html', expectedOgImg: 'https://lobby.agent-os-protocol.com/panel/og-panel.png' },
    { rel: 'apps/lobby-web/companion.html', expectedOgImg: 'https://lobby.agent-os-protocol.com/og-lobby.png' },
    { rel: 'apps/website/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-card.jpg', requireFaq: true },
    { rel: 'apps/website/launch/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-launch.png' },
    { rel: 'apps/website/marketplace/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-marketplace.png' },
    { rel: 'apps/website/services/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-services.png' },
    { rel: 'apps/website/features/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-features.png', requireFaq: true },
    { rel: 'apps/website/catalog/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-catalog.png' },
    { rel: 'apps/website/download/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-download.png' },
    { rel: 'apps/website/quickstart/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-quickstart.png' },
    { rel: 'apps/website/resources/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-quickstart.png' },
    { rel: 'apps/website/trust/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-trust.png' },
    { rel: 'apps/website/verify/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-trust.png' },
    { rel: 'apps/website/mainnet-proof/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-trust.png' },
    { rel: 'apps/website/wallet/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-wallet.png' },
    { rel: 'apps/website/try/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-try.png' },
    { rel: 'apps/website/news/index.html', expectedOgImg: 'https://agent-os-protocol.com/images/og-card.jpg' },
  ];
  for (const t of seoTargets) {
    const html = readFileSync(join(ROOT, t.rel), 'utf8');
    assert.ok(html.includes(`property="og:image" content="${t.expectedOgImg}"`), `${t.rel} missing expected og:image ${t.expectedOgImg}`);
    assert.ok(html.includes('property="og:locale" content="en_US"'), `${t.rel} missing og:locale`);
    assert.ok(html.includes('name="twitter:card" content="summary_large_image"'), `${t.rel} missing twitter:card`);
    assert.ok(html.includes('name="twitter:site" content="@VikingTechGuy"'), `${t.rel} missing twitter:site @VikingTechGuy`);
    assert.ok(html.includes('rel="apple-touch-icon"'), `${t.rel} missing apple-touch-icon`);
    assert.ok(html.includes('href="/favicon.ico"'), `${t.rel} missing /favicon.ico`);
    assert.ok(html.includes('href="/favicon-32x32.png"'), `${t.rel} missing /favicon-32x32.png`);
    assert.ok(html.includes('rel="manifest"'), `${t.rel} missing web app manifest`);
    assert.ok(html.includes('name="theme-color"'), `${t.rel} missing theme-color`);
    const descMatch = /<meta\s+name="description"\s+content="([^"]+)"/i.exec(html);
    assert.ok(descMatch, `${t.rel} missing meta description`);
    const decodedDesc = descMatch[1]!.replace(/&amp;/g, '&').replace(/&quot;/g, '"');
    assert.ok(decodedDesc.length <= 160, `${t.rel} meta description too long (${decodedDesc.length} > 160)`);
    const ldBlocks = [...html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(ldBlocks.length >= 1, `${t.rel} missing JSON-LD structured data`);
    let hasFaqLd = false;
    for (const blk of ldBlocks) {
      const parsed = JSON.parse(blk[1]!);
      if (parsed['@type'] === 'FAQPage') {
        assert.equal(Array.isArray(parsed.mainEntity) && parsed.mainEntity.length, 10, `${t.rel} FAQPage JSON-LD must have 10 questions`);
        hasFaqLd = true;
      }
    }
    if (t.requireFaq) {
      assert.equal(hasFaqLd, true, `${t.rel} missing 10-question FAQPage JSON-LD`);
      assert.ok(html.includes('id="faq"'), `${t.rel} missing visible #faq section`);
    }
  }

  console.log(`  [PASS] SEO files (sitemap.xml, llms.txt, robots.txt, rss.xml), 3-origin icons/manifests, ${bespokeOgFiles.length} bespoke OG visuals, JSON-LD/FAQPage & ${seoTargets.length} primary pages verified`);
}

main().catch((err) => {
  console.error('[verify-phase41-content-parity] FAILED:', err);
  process.exit(1);
});
