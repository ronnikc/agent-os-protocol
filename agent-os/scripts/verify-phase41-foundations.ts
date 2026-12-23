#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Sprint 41.0.1 Verification Suite — Foundations, Navigation, DESIGN.md Parity & No-JS HTML.
 * Covers W64-12 (skip link, 320px GitHub, dialog focus), W64-13 (no-JS resilience & zero external font CDN),
 * and W64-15 (open-source GitHub visibility & native links without login/wallet prompts).
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = resolve(process.cwd());
const WEBSITE = join(ROOT, 'apps', 'website');

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

async function waitForServer(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // keep waiting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Website server did not start at ${url}`);
}

async function main(): Promise<void> {
  console.log('\n=== Phase 41 Sprint 41.0.1: Foundations, DESIGN.md & Navigation Verification ===');

  // 1. Root DESIGN.md token parity against shared phase38-design-system.css
  const designMd = read('DESIGN.md');
  const p38Css = read('apps/website/shared/phase38-design-system.css');
  const walletCss = read('apps/wallet-signer/public/design-system.css');
  assert.equal(p38Css, walletCss, 'phase38-design-system.css must stay byte-synced with wallet-signer/public/design-system.css');
  for (const token of ['--base', '--header-bg', '--paper', '--inside', '--aside-bg', '--edge', '--head', '--ice', '--grey', '--mint', '--mint-ink', '--mint-hover', '--purple', '--amber', '--danger-ink', '--focus-ring']) {
    assert.ok(designMd.includes(token), `DESIGN.md missing ${token}`);
    assert.ok(p38Css.includes(token), `phase38-design-system.css missing ${token}`);
  }
  console.log('  [PASS] Root DESIGN.md tokens match byte-synced phase38-design-system.css');

  // 2. Shared site-shell.css & site-shell.js invariants (320px GitHub, dialog focus, zero innerHTML)
  const shellCss = read('apps/website/shared/site-shell.css');
  const shellJs = read('apps/website/shared/site-shell.js');
  assert.ok(shellCss.includes('.p41-github-link'), 'site-shell.css missing .p41-github-link');
  assert.ok(shellCss.includes('@media (max-width: 1120px)'), 'site-shell.css missing mobile breakpoint');
  assert.ok(shellCss.includes('prefers-reduced-motion'), 'site-shell.css missing prefers-reduced-motion');
  assert.equal(/\.innerHTML\s*=/.test(shellJs), false, 'site-shell.js must never assign innerHTML');
  assert.ok(shellJs.includes('initSiteMenuDialog'), 'site-shell.js missing initSiteMenuDialog');
  assert.ok(shellJs.includes('copyCodeWithFallback'), 'site-shell.js missing copyCodeWithFallback');
  console.log('  [PASS] Shared site-shell CSS/JS meets DESIGN.md & strict DOM safety rules');

  // 3. Homepage & core public templates: real .p38-skip-link, zero Google Fonts CDN, 11-item nav, 320px GitHub
  const pagesToCheck = [
    'apps/website/index.html',
    'apps/website/features/index.html',
    'apps/website/catalog/index.html',
    'apps/website/404.html',
  ];
  for (const p of pagesToCheck) {
    assert.ok(existsSync(join(ROOT, p)), `Missing page ${p}`);
    const html = read(p);
    assert.ok(
      html.includes('class="p38-skip-link" href="#main-content">Skip to main content</a>'),
      `${p} must ship a real labeled .p38-skip-link pointing to #main-content`,
    );
    assert.equal(html.includes('fonts.googleapis.com'), false, `${p} must not load external Google Fonts CDN`);
    assert.equal(html.includes('fonts.gstatic.com'), false, `${p} must not preconnect Google Fonts CDN`);
    assert.ok(html.includes('id="main-content"'), `${p} missing #main-content target`);
    assert.ok(html.includes('class="p41-github-link"'), `${p} missing always-visible .p41-github-link`);
    assert.ok(html.includes('https://github.com/ronnikc/agent-os-protocol'), `${p} missing canonical GitHub link`);
    assert.ok(html.includes('rel="noopener noreferrer"'), `${p} missing rel="noopener noreferrer"`);
    assert.ok(html.includes('id="p41-site-menu-btn"'), `${p} missing accessible Site menu trigger`);
    assert.ok(html.includes('id="p41-site-menu-dialog"'), `${p} missing Site menu <dialog>`);
    for (const navHref of ['/features/', '/catalog/', '/quickstart/', 'https://lobby.agent-os-protocol.com/', '/launch/', '/services/', '/marketplace/', '/resources/', '/download/']) {
      assert.ok(html.includes(`href="${navHref}"`), `${p} missing primary nav href="${navHref}"`);
    }
    for (const secHref of ['/trust/', '/wallet/', '/news/', 'https://lobby.agent-os-protocol.com/panel/']) {
      assert.ok(html.includes(`href="${secHref}"`), `${p} missing secondary destination href="${secHref}"`);
    }
  }
  console.log(`  [PASS] All ${pagesToCheck.length} core public templates satisfy 11-item nav, 320px GitHub, real skip link & zero-CDN rules`);

  // 4. Live HTTP check on apps/website/server.ts (canonical 301s, practical HTML 404, non-HTML asset 404)
  const port = 49100 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, ['--import', 'tsx', join(WEBSITE, 'server.ts')], {
    cwd: ROOT,
    env: { ...process.env, AGENT_OS_WEBSITE_PORT: String(port), AGENT_OS_REVISION: 'phase41-test' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitForServer(`${base}/health`);

    for (const dir of ['/features', '/catalog', '/agents', '/skills', '/teams']) {
      const r = await fetch(`${base}${dir}`, { redirect: 'manual' });
      assert.equal(r.status, 301, `${dir} must 301 to ${dir}/`);
      assert.equal(r.headers.get('location'), `${dir}/`);
    }

    const okHome = await fetch(`${base}/`);
    assert.equal(okHome.status, 200);
    assert.equal(okHome.headers.get('x-content-type-options'), 'nosniff');
    const homeHtml = await okHome.text();
    assert.ok(homeHtml.includes('Node.js 22.19.0'), 'Homepage must reference Node.js 22.19.0 (not stale Node 20+)');
    assert.equal(/Node\.js\s+20\b/i.test(homeHtml), false, 'Homepage must not contain stale Node.js 20 copy');

    const html404 = await fetch(`${base}/definitely-does-not-exist-phase41`);
    assert.equal(html404.status, 404);
    assert.match(html404.headers.get('content-type') ?? '', /^text\/html/i);
    const body404 = await html404.text();
    assert.ok(body404.includes('This page does not exist or has moved'), '404 must render practical recovery HTML, never blind redirect');

    const asset404 = await fetch(`${base}/missing-script-phase41.js`);
    assert.equal(asset404.status, 404);
    assert.match(asset404.headers.get('content-type') ?? '', /^application\/json/i);
    assert.equal(/<html/i.test(await asset404.text()), false, 'Missing static asset must never return HTML');

    console.log('  [PASS] Website HTTP server verified (301 canonicals, nosniff, practical HTML 404, JSON asset 404)');
  } finally {
    child.kill();
  }

  console.log('\nverify-phase41-foundations: all checks passed ✓\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
