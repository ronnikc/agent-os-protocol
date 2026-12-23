// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Sprint 41.0.8 Final 6.x Zero-Legacy Exit Proof (`W64-14`, `DEL-01`..`DEL-09`):
 * Proves zero reachable classic UI, zero shipped classic assets, zero `/panel/?legacy=1`
 * escape links, and clean modern redirects across website, hosted Lobby/Panel, desktop packaging,
 * and repository tree.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startLobbyServer } from '../../packages/lobby-server/src/server.js';
import { InMemoryLobbyStore } from '../../packages/lobby-server/src/store.js';

const ROOT = process.cwd();

function collectFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...collectFiles(p, exts));
    else if (exts.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}

async function main(): Promise<void> {
  console.log('\n=== Phase 41 (Sprint 41.0.8) — Final 6.x Zero-Legacy Retirement Gate (W64-14, DEL-07/DEL-08) ===');

  // 1. DEL-08: Classic agent-os-panel/ directory deleted; canonical data & embed widget cleanly relocated
  assert.equal(existsSync(join(ROOT, 'agent-os-panel')), false, 'DEL-08 FAILED: classic agent-os-panel/ directory still exists');
  assert.equal(existsSync(join(ROOT, 'agent-os/sub-agents/agents-list.json')), true, 'Canonical agents-list.json missing in agent-os/sub-agents/');
  assert.equal(existsSync(join(ROOT, 'agent-os/sub-agents/presets.json')), true, 'Canonical presets.json missing in agent-os/sub-agents/');
  assert.equal(existsSync(join(ROOT, 'packages/ui-assist-embed/ui-assist-widget.js')), true, 'Relocated ui-assist-widget.js missing');
  assert.equal(existsSync(join(ROOT, 'apps/lobby-web/panel/index.html')), true, 'Modern Hosted Panel missing in apps/lobby-web/panel/');
  assert.equal(existsSync(join(ROOT, 'apps/lobby-web/panel/hosted-role-shell.js')), true, 'Modern hosted-role-shell.js missing');
  console.log('  [PASS] DEL-08: Classic agent-os-panel/ deleted; canonical data, widget & modern Hosted Panel verified');

  // 2. Packaging, CI deploy & Workbench source have ZERO classic UI or ?legacy=1 links
  const deployYml = readFileSync(join(ROOT, '.github/workflows/deploy.yml'), 'utf8');
  assert.equal(deployYml.includes('agent-os-panel'), false, '.github/workflows/deploy.yml must not reference deleted agent-os-panel/');

  const tauriConf = readFileSync(join(ROOT, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8');
  assert.equal(tauriConf.includes('agent-os-panel'), false, 'tauri.conf.json must not bundle classic agent-os-panel/');

  const wbFiles = collectFiles(join(ROOT, 'apps/workbench-ui/src'), ['.ts', '.tsx']);
  for (const f of wbFiles) {
    const src = readFileSync(f, 'utf8');
    assert.equal(src.includes('legacy=1'), false, `Workbench source ${f} must not contain ?legacy=1 links`);
  }

  // DEL-09: Pure-data upgrade reader stays isolated with zero UI/HTML imports
  const migReader = readFileSync(join(ROOT, 'packages/relay/src/migration-reader.ts'), 'utf8');
  assert.equal(/^\s*import\s+.*(?:agent-os-panel|\.html|react|dom)/im.test(migReader), false, 'DEL-09: migration-reader must remain pure data');
  console.log('  [PASS] DEL-01..DEL-09: Deploy workflow, Tauri packaging, Workbench UI & migration-reader zero-legacy verified');

  // 3. DEL-07: Live Hosted Lobby/Panel server proves zero classic UI on /panel/, /panel/?legacy=1 & retired utility URLs
  const store = new InMemoryLobbyStore();
  const lobby = await startLobbyServer({ port: 0, host: '127.0.0.1', store });
  const baseUrl = `http://127.0.0.1:${lobby.port}`;

  try {
    const caps = (await (await fetch(`${baseUrl}/api/workbench/capabilities`)).json()) as {
      defaultSurface: string;
      legacyFallbackPath: string | null;
      legacyRetired: boolean;
    };
    assert.equal(caps.defaultSurface, 'hosted-modern', 'Hosted capabilities must report defaultSurface=hosted-modern');
    assert.equal(caps.legacyFallbackPath, null, 'Hosted capabilities must report legacyFallbackPath=null');
    assert.equal(caps.legacyRetired, true, 'Hosted capabilities must report legacyRetired=true');

    const cfgText = await (await fetch(`${baseUrl}/panel/__hosted-config.js`)).text();
    assert.equal(cfgText.includes('Open legacy view'), false, '__hosted-config.js must not link to retired legacy view');
    assert.equal(cfgText.includes('/panel/?legacy=1'), false, '__hosted-config.js must not reference /panel/?legacy=1');

    for (const path of ['/panel/', '/panel/?legacy=1', '/panel/?legacy=1&tab=requests']) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 200, `${path} should return 200 modern Hosted Panel`);
      const html = await res.text();
      assert.ok(html.includes('id="p41-hosted-panel-root"'), `${path} must serve modern Hosted Panel root`);
      assert.equal(html.includes('tab-requests'), false, `${path} must NEVER serve classic agent-os-panel HTML`);
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /script-src-attr 'none'/);
      assert.equal(/script-src[^;]*'unsafe-inline'/.test(csp), false, `${path} CSP must forbid unsafe-inline in script-src`);
    }

    const shellJs = await (await fetch(`${baseUrl}/panel/hosted-role-shell.js`)).text();
    assert.ok(shellJs.includes('legacyRetired: true'), 'Served hosted-role-shell.js must set legacyRetired: true');
    assert.equal(shellJs.includes('/panel/?legacy=1'), false, 'Served hosted-role-shell.js must contain zero /panel/?legacy=1 links');

    // Retired classic HTML utility endpoints redirect cleanly (301) to canonical modern pages
    for (const [oldPath, expectedDest] of [
      ['/panel/x401-test.html', 'https://agent-os-protocol.com/trust/#proof-identity'],
      ['/panel/x402-merchant.html', 'https://agent-os-protocol.com/services/'],
      ['/panel/mainnet-proof.html', 'https://agent-os-protocol.com/mainnet-proof/'],
    ] as const) {
      const r = await fetch(`${baseUrl}${oldPath}`, { redirect: 'manual' });
      assert.equal(r.status, 301, `${oldPath} must return 301 permanent redirect`);
      assert.equal(r.headers.get('location'), expectedDest, `${oldPath} redirect target mismatch`);
    }

    const agentsJsonRes = await fetch(`${baseUrl}/panel/agents-list.json`);
    assert.equal(agentsJsonRes.status, 200);
    const agentsPayload = (await agentsJsonRes.json()) as { agents: unknown[] };
    assert.equal(agentsPayload.agents.length, 142, '/panel/agents-list.json must serve all 142 canonical agents');

    console.log('  [PASS] DEL-07: Live Hosted Lobby/Panel serves modern strict-CSP UI on /panel/ & /panel/?legacy=1 with zero classic fallback');
  } finally {
    await lobby.close();
  }
}

main().catch((err) => {
  console.error('[verify-phase41-zero-legacy] FAILED:', err);
  process.exit(1);
});
