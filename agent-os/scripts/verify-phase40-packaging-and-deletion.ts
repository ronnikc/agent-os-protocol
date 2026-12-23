#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.9 Deletion PR B Verification (`D14` & `DEL-01`..`DEL-09`):
 * Positive unified-shell checks + negative zero-legacy-shipped checks:
 * - DEL-01: Default local desktop `/` serves unified 11-workspace shell under strict CSP.
 * - DEL-02 / DEL-05: `apps/desktop/src-tauri/tauri.conf.json` bundles ZERO `agent-os-panel/`
 *   resources (including `x401-test.html` and `x402-merchant.html`).
 * - DEL-03: `apps/workbench-ui/src/App.tsx` contains ZERO `LEGACY_SHORTCUTS` and ZERO `/?legacy=1` links.
 * - DEL-04: Local desktop `/?legacy=1` never serves classic `Agent OS Panel` HTML and never replays writes.
 * - DEL-09: Modern DESK-03 repair shell and `migration-reader.ts` have zero classic UI dependency.
 * - DEL-07 / DEL-08 boundary: Hosted `/panel/?legacy=1` in `packages/lobby-server/` stays intact for Phase 41 (`6.4.0`).
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

async function waitForPanelUrl(child: ChildProcess, timeoutMs = 45_000): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let buf = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for panel server.\n${buf}`)), timeoutMs);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (m) { clearTimeout(timer); resolveUrl(`http://127.0.0.1:${m[1]}`); }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); rejectUrl(new Error(`Panel exited (${code})\n${buf}`)); });
  });
}

async function main() {
  console.log('\n=== Phase 40 Sprint 40.0.9: Desktop Legacy Deletion & Zero-Classic-Bundle Proof (D14) ===');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p40-d14-'));
  let proc: ChildProcess | null = null;

  try {
    // 1. DEL-02 & DEL-05: Zero agent-os-panel resources in Tauri desktop bundle config
    const tauriConf = JSON.parse(
      readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'),
    ) as { bundle: { resources: Record<string, string> } };
    const resourceKeys = Object.keys(tauriConf.bundle.resources);
    const resourceVals = Object.values(tauriConf.bundle.resources);
    assert.equal(resourceKeys.some((k) => k.includes('agent-os-panel')), false, 'DEL-02: tauri.conf.json must not bundle agent-os-panel/');
    assert.equal(resourceVals.some((v) => v.includes('agent-os-panel')), false, 'DEL-02: tauri.conf.json resource targets must not include agent-os-panel/');
    assert.equal(resourceKeys.some((k) => k.includes('x401-test') || k.includes('x402-merchant')), false, 'DEL-05: legacy test harnesses excluded');
    assert.equal(tauriConf.bundle.resources['../../../dist/workbench-ui/'], 'dist/workbench-ui/');
    console.log('  [PASS] 40.0.9-1: DEL-02/DEL-05 zero classic agent-os-panel/ resources in tauri.conf.json verified');

    // 2. DEL-03 & DEL-09: Zero LEGACY_SHORTCUTS in App.tsx, zero classic UI deps in DESK-03 / migration-reader
    const appSrc = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'App.tsx'), 'utf8');
    assert.equal(appSrc.includes('LEGACY_SHORTCUTS'), false);
    assert.equal(appSrc.includes('legacy=1'), false, 'DEL-03: App.tsx must contain zero ?legacy=1 links');

    const bootJs = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src', 'bootstrap.js'), 'utf8');
    assert.equal(bootJs.includes('agent-os-panel'), false, 'DEL-09: DESK-03 bootstrap has zero classic panel dependency');

    const migReader = readFileSync(join(REPO_ROOT, 'packages', 'relay', 'src', 'migration-reader.ts'), 'utf8');
    assert.equal(/^\s*import\s+.*(?:agent-os-panel|\.html|react)/im.test(migReader), false, 'DEL-09: migration-reader is pure data');
    console.log('  [PASS] 40.0.9-2: DEL-03 zero LEGACY_SHORTCUTS & DEL-09 modern-only repair/migration verified');

    // 3. DEL-01 & DEL-04: Live local desktop server serves unified shell on / and /?legacy=1 with zero classic HTML
    const userDataDir = join(scratch, 'user-data');
    mkdirSync(userDataDir, { recursive: true });
    proc = spawn(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
      { cwd: REPO_ROOT, env: { ...process.env, AGENT_OS_USER_DATA_DIR: userDataDir, AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const baseUrl = await waitForPanelUrl(proc);

    for (const target of ['/', '/?legacy=1', '/?legacy=1&tab=requests&token=stripme']) {
      const r = await fetch(`${baseUrl}${target}`);
      assert.equal(r.status, 200, `${target} should return 200`);
      const body = await r.text();
      assert.ok(body.includes('<div id="root"></div>'), `${target} must serve unified desktop shell`);
      assert.equal(body.includes('tab-requests'), false, `${target} must NEVER serve classic panel HTML`);
      const csp = r.headers.get('content-security-policy') ?? '';
      assert.ok(csp.includes("script-src 'self'"), `${target} missing strict CSP`);
    }

    const caps = (await (await fetch(`${baseUrl}/api/workbench/capabilities`)).json()) as {
      defaultSurface: string;
      legacyFallbackPath: string | null;
      desktopLegacyRemoved: boolean;
    };
    assert.equal(caps.defaultSurface, 'workbench');
    assert.equal(caps.legacyFallbackPath, null);
    assert.equal(caps.desktopLegacyRemoved, true);
    console.log('  [PASS] 40.0.9-3: DEL-01/DEL-04 unified default & retired local /?legacy=1 verified live');

    // 4. Phase 41 (6.4.0) DEL-07 / DEL-08 completion: classic agent-os-panel/ retired; modern hosted panel in apps/lobby-web/panel/
    assert.equal(existsSync(join(REPO_ROOT, 'agent-os-panel')), false, 'DEL-08: retired classic agent-os-panel/ directory must be deleted');
    assert.ok(existsSync(join(REPO_ROOT, 'apps', 'lobby-web', 'panel', 'hosted-role-shell.js')), 'Modern hosted role shell must exist in apps/lobby-web/panel/');
    const hostedShell = readFileSync(join(REPO_ROOT, 'apps', 'lobby-web', 'panel', 'hosted-role-shell.js'), 'utf8');
    assert.equal(hostedShell.includes('/panel/?legacy=1'), false, 'DEL-07: Hosted panel must contain zero /panel/?legacy=1 escape links');
    assert.ok(existsSync(join(REPO_ROOT, 'docs', 'phase-40', 'codex-handover.md')), 'Missing docs/phase-40/codex-handover.md');
    console.log('  [PASS] 40.0.9-4: Phase 41 DEL-07/DEL-08 zero-legacy retirement & Astra handover docs verified');
  } finally {
    if (proc && proc.exitCode === null && !proc.killed) {
      await new Promise<void>((r) => { const t = setTimeout(r, 3_000); proc!.once('exit', () => { clearTimeout(t); r(); }); proc!.kill(); });
    }
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
