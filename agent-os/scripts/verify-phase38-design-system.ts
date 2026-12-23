// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 38.0.0 Verification: Shared Experience Lab Design System,
 * byte-synced zero-CDN Wallet Signer CSS copy, CSP parity & safe shell escaping.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startWalletSignerServer } from '../../apps/wallet-signer/server.js';

const ROOT = resolve(process.cwd());

const REQUIRED_TOKENS = [
  '--base: #080f1d',
  '--paper: #101e31',
  '--header-bg: #0b1525',
  '--inside: #0a1424',
  '--aside-bg: #0c1829',
  '--edge: #263952',
  '--mint: #4ce4cd',
  '--mint-hover: #8cf5e4',
  '--head: #f3f7ff',
  '--ice: #c8d9ed',
  '--grey: #a4b9d2',
  '--purple: #bcb1ff',
  '--amber: #ffd18a',
  '--focus-ring: 3px solid #83d4ff',
];

const REQUIRED_BREAKPOINTS = [
  '@media (max-width: 930px)',
  '@media (max-width: 762px)',
  '@media (max-width: 374px)',
];

class MinimalNode {
  tagName: string;
  className = '';
  textContent = '';
  attrs: Record<string, string> = {};
  children: MinimalNode[] = [];
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = String(v);
  }
  getAttribute(k: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
  }
  appendChild(ch: MinimalNode): MinimalNode {
    this.children.push(ch);
    return ch;
  }
}

async function main(): Promise<void> {
  console.log('\n=== Phase 38 Sprint 38.0.0: Shared Design System & CSP Parity ===');

  const websiteCssPath = join(ROOT, 'apps/website/shared/phase38-design-system.css');
  const walletCssPath = join(ROOT, 'apps/wallet-signer/public/design-system.css');
  const websiteCss = readFileSync(websiteCssPath, 'utf8');
  const walletCss = readFileSync(walletCssPath, 'utf8');

  // 1. SPDX Apache-2.0 header check
  assert.ok(websiteCss.includes('SPDX-License-Identifier: Apache-2.0'), 'Website CSS must carry Apache-2.0 header');
  assert.ok(walletCss.includes('SPDX-License-Identifier: Apache-2.0'), 'Wallet CSS must carry Apache-2.0 header');

  // 2. All Experience Lab tokens and breakpoints present
  for (const token of REQUIRED_TOKENS) {
    assert.ok(websiteCss.includes(token), `Missing design token in storefront CSS: ${token}`);
  }
  for (const bp of REQUIRED_BREAKPOINTS) {
    assert.ok(websiteCss.includes(bp), `Missing responsive breakpoint: ${bp}`);
  }
  assert.ok(websiteCss.includes('overflow-wrap: anywhere'), 'Long address/URL wrapping utility must exist');
  assert.ok(websiteCss.includes('[aria-busy="true"]'), 'Accessible loading/disabled button state must exist');

  // 3. Byte-sync & zero external URLs in isolated wallet copy
  assert.equal(walletCss, websiteCss, 'Wallet CSS copy must remain byte-synced with storefront canonical CSS');
  assert.equal(/https?:\/\//i.test(walletCss), false, 'Wallet design-system.css must contain zero external URLs');
  assert.equal(/esm\.sh|fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(walletCss), false, 'Zero CDN references allowed in wallet CSS');
  console.log('  [PASS] 38.0.0-1: Tokens, breakpoints, byte-sync & zero external URLs verified');

  // 4. Live wallet-signer HTTP server serves /design-system.css with strict CSP
  const srv = await startWalletSignerServer({ port: 0, host: '127.0.0.1', revision: 'p38-0-0-test' });
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/design-system.css`);
    assert.equal(res.status, 200, 'Wallet server must serve /design-system.css');
    assert.ok((res.headers.get('content-type') || '').includes('text/css'), 'Content-Type must be text/css');
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'self'"), 'CSP must enforce default-src self');
    assert.ok(csp.includes("frame-ancestors 'none'"), 'CSP must block framing');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const served = await res.text();
    assert.equal(served, walletCss, 'Served CSS must match disk bytes');
  } finally {
    await srv.close();
  }
  console.log('  [PASS] 38.0.0-2: Isolated wallet server serves /design-system.css under strict CSP');

  // 5. Safe textContent-only shell escaping check
  const shellMod = (await import(new URL('../../apps/website/shared/surface-shell.js', import.meta.url).href)) as any;
  const xssPayload = '<script>alert("xss")</script>';
  assert.equal(shellMod.escapeDisplayText(xssPayload), '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');

  const shellSrc = readFileSync(join(ROOT, 'apps/website/shared/surface-shell.js'), 'utf8');
  assert.equal(/\.innerHTML\s*=|insertAdjacentHTML|document\.write/i.test(shellSrc), false, 'surface-shell.js must never assign innerHTML or insert raw HTML');

  const fakeDoc = {
    createElement: (tag: string) => new MinimalNode(tag),
  };
  const headerMount = new MinimalNode('div');
  const asideMount = new MinimalNode('div');
  shellMod.mountPhase38Shell(headerMount, {
    document: fakeDoc,
    headerMount,
    asideMount,
    activeSurface: 'wallet',
    ownerStatus: xssPayload,
    walletStatus: 'Locked',
    autoSpend: '$0 · Off',
    activeOrder: { label: 'Order A-1042', href: '/services/#order-A-1042' },
  });
  assert.equal(headerMount.children.length, 1);
  assert.equal(asideMount.children.length, 1);
  const nav = headerMount.children[0].children[0].children[1];
  assert.equal(nav.children.length, 4, 'Shared nav must expose Launch, Marketplace, Services, Wallet');
  assert.equal(nav.children[3].getAttribute('aria-current'), 'page', 'Active surface must set aria-current=page');
  const asideOwnerVal = asideMount.children[0].children[1].children[1].textContent;
  assert.equal(asideOwnerVal, xssPayload, 'Untrusted string must remain literal textContent');
  console.log('  [PASS] 38.0.0-3: surface-shell.js renders 4-surface nav, context rail & safe textContent escaping');

  // 6. Rendered wallet HTML & JS class parity against canonical design-system.css
  //    Proves wallet markup actually uses defined .p38-* classes (zero undefined shorthand classes!)
  const definedClasses = new Set<string>();
  for (const m of walletCss.matchAll(/\.(p38-[a-z0-9-]+)/gi)) {
    definedClasses.add(m[1]);
  }
  const walletFiles = [
    'apps/wallet-signer/public/index.html',
    'apps/wallet-signer/public/app.js',
    'apps/wallet-signer/public/wallet-core.js',
  ];
  const undefinedRefs: string[] = [];
  for (const rel of walletFiles) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    for (const m of src.matchAll(/\b(p38-[a-z0-9-]+)\b/g)) {
      if (!definedClasses.has(m[1])) {
        undefinedRefs.push(`${rel}:${m[1]}`);
      }
    }
  }
  assert.deepEqual(
    [...new Set(undefinedRefs)],
    [],
    `Wallet files reference undefined p38-* CSS classes: ${[...new Set(undefinedRefs)].join(', ')}`,
  );
  const walletHtml = readFileSync(join(ROOT, 'apps/wallet-signer/public/index.html'), 'utf8');
  for (const requiredClass of ['p38-shell', 'p38-main', 'p38-panel', 'p38-btn-primary', 'p38-btn-secondary']) {
    assert.ok(
      walletHtml.includes(requiredClass),
      `apps/wallet-signer/public/index.html must use canonical ${requiredClass} class`,
    );
  }
  console.log('  [PASS] 38.0.0-4: Wallet HTML/JS use canonical .p38-* stylesheet classes with zero undefined references');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
