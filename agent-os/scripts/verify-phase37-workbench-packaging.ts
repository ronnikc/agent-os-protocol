#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.1.0 (PR 1 of 3) Verification — Compiled React 19 Workbench UI package,
 * bundled Desktop bootstrap & strict script CSP, installed resource paths,
 * offline startup verification, and `?legacy=1` fallback preservation.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolvePanelAssetTarget, resolveRuntimePaths } from '@agent-os-protocol/protocol-core';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failures.push(name);
  }
}

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

async function waitForPanelUrl(child: ChildProcess, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let buffer = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for panel server. Output:\n${buffer}`)), timeoutMs);
    const scan = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const match = buffer.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${match[1]}`);
      }
    };
    child.stdout?.on('data', scan);
    child.stderr?.on('data', scan);
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Panel server exited early with code ${code}. Output:\n${buffer}`));
    });
  });
}

async function main() {
  console.log('verify-phase37-workbench-packaging — Sprint 37.1.0 PR 1 of 3 verification\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p37-pr1-'));
  let panelProc: ChildProcess | null = null;

  try {
    const wbDistDir = join(REPO_ROOT, 'dist', 'workbench-ui');

    await check('Workbench UI builds offline to dist/workbench-ui with zero CDN URLs and zero inline <script>', () => {
      if (!existsSync(join(wbDistDir, 'index.html'))) {
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        execFileSync(npmCmd, ['run', 'build-workbench-ui'], {
          cwd: REPO_ROOT,
          stdio: 'inherit',
          shell: process.platform === 'win32',
        });
      }
      const indexHtml = readFileSync(join(wbDistDir, 'index.html'), 'utf8');
      assert.ok(indexHtml.includes('<div id="root"></div>'), 'Workbench index.html missing #root container');

      const inlineScriptRe = /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi;
      const inlineMatches = indexHtml.match(inlineScriptRe) ?? [];
      assert.equal(inlineMatches.length, 0, `Unexpected inline <script> in dist/workbench-ui/index.html: ${inlineMatches[0]}`);

      const files = collectFiles(wbDistDir);
      assert.ok(files.some((f) => f.endsWith('.js')), 'missing bundled .js asset');
      assert.ok(files.some((f) => f.endsWith('.css')), 'missing bundled .css asset');
      assert.ok(files.some((f) => f.endsWith('.woff2')), 'missing bundled offline .woff2 font asset');

      const bannedCdnPatterns = [
        'fonts.googleapis.com',
        'fonts.gstatic.com',
        'unpkg.com',
        'cdn.jsdelivr.net',
        'cdnjs.cloudflare.com',
      ];
      for (const file of files) {
        if (!/\.(html|js|css)$/i.test(file)) continue;
        const text = readFileSync(file, 'utf8');
        for (const pattern of bannedCdnPatterns) {
          assert.equal(text.includes(pattern), false, `External CDN reference '${pattern}' found in ${file}`);
        }
      }
    });

    await check('Desktop bootstrap uses bundled script/css with zero inline <script> and opens canonical unified `/`', () => {
      const desktopSrc = join(REPO_ROOT, 'apps', 'desktop', 'src');
      const html = readFileSync(join(desktopSrc, 'index.html'), 'utf8');
      const inlineScriptRe = /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi;
      assert.equal((html.match(inlineScriptRe) ?? []).length, 0, 'apps/desktop/src/index.html must have zero inline <script>');
      assert.equal(/<style\b/i.test(html), false, 'apps/desktop/src/index.html must use external bootstrap.css');
      assert.ok(html.includes('src="./bootstrap.js"'), 'apps/desktop/src/index.html must load ./bootstrap.js');
      assert.ok(existsSync(join(desktopSrc, 'bootstrap.css')), 'missing apps/desktop/src/bootstrap.css');

      const js = readFileSync(join(desktopSrc, 'bootstrap.js'), 'utf8');
      assert.ok(js.includes('get_sidecar_info'), 'bootstrap.js must invoke get_sidecar_info');
      assert.equal(js.includes('legacy=1'), false, 'bootstrap.js must open unified desktop shell on / by default');
    });

    await check('tauri.conf.json enforces strict script-src CSP, packages dist/workbench-ui/, and matches root package.json version', () => {
      const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
      const conf = JSON.parse(
        readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'),
      ) as {
        version: string;
        app: { security: { csp: string } };
        bundle: { resources: Record<string, string>; longDescription: string };
      };
      assert.equal(conf.version, rootPkg.version, 'tauri.conf.json version must match root package.json version');
      const csp = conf.app.security.csp;
      const scriptDirective = csp.split(';').map((s) => s.trim()).find((d) => d.startsWith('script-src'));
      assert.ok(scriptDirective, 'tauri.conf.json CSP missing script-src directive');
      assert.equal(scriptDirective!.includes("'unsafe-inline'"), false, 'script-src must not allow unsafe-inline');
      assert.equal(conf.bundle.resources['../../../dist/workbench-ui/'], 'dist/workbench-ui/');
      assert.equal('../../../agent-os-panel/' in conf.bundle.resources, false, 'DEL-02: tauri.conf.json must not bundle classic agent-os-panel/');
      assert.equal(conf.bundle.longDescription.includes('69 specialist AI agents'), false, 'stale catalog count in tauri.conf.json');
      assert.ok(conf.bundle.longDescription.includes('142 specialist AI agents'));
    });

    await check('resolveRuntimePaths and resolvePanelAssetTarget enforce unified desktop shell, zero local ?legacy=1 HTML (DEL-04), and traversal block', () => {
      const paths = resolveRuntimePaths({ defaultRepoRoot: REPO_ROOT, env: {}, desktopMode: false });
      assert.equal(paths.workbenchUiDir, join(REPO_ROOT, 'dist', 'workbench-ui'));

      const fakePanel = join(scratch, 'legacy-panel');
      const fakeWb = join(scratch, 'wb-built');
      const emptyWb = join(scratch, 'wb-missing');
      mkdirSync(fakePanel, { recursive: true });
      mkdirSync(fakeWb, { recursive: true });
      mkdirSync(emptyWb, { recursive: true });
      writeFileSync(join(fakePanel, 'index.html'), '<html>legacy</html>');
      writeFileSync(join(fakeWb, 'index.html'), '<html>workbench</html>');

      // Default `/` serves unified desktop shell (DEL-01)
      const def = resolvePanelAssetTarget({ pathname: '/', panelDir: fakePanel, workbenchUiDir: fakeWb, env: {} });
      assert.ok(!('error' in def));
      assert.equal(def.surface, 'workbench');
      assert.equal(def.strictCsp, true, 'unified desktop shell is served under a strict CSP');

      // DEL-04: local `?legacy=1` never serves classic HTML when unified shell is built
      const retiredLegacy = resolvePanelAssetTarget({
        pathname: '/workbench/',
        searchParams: new URLSearchParams('legacy=1'),
        panelDir: fakePanel,
        workbenchUiDir: fakeWb,
        env: {},
      });
      assert.ok(!('error' in retiredLegacy));
      assert.equal(retiredLegacy.surface, 'workbench');

      // `/workbench/` and `/?workbench=1` select workbench when built
      const wbRoute = resolvePanelAssetTarget({ pathname: '/workbench/', panelDir: fakePanel, workbenchUiDir: fakeWb, env: {} });
      assert.ok(!('error' in wbRoute));
      assert.equal(wbRoute.surface, 'workbench');
      assert.equal(wbRoute.relativePath, '/index.html');
      assert.equal(wbRoute.strictCsp, true);

      const wbQuery = resolvePanelAssetTarget({
        pathname: '/',
        searchParams: new URLSearchParams('workbench=1'),
        panelDir: fakePanel,
        workbenchUiDir: fakeWb,
        env: {},
      });
      assert.ok(!('error' in wbQuery));
      assert.equal(wbQuery.surface, 'workbench');

      // Missing build falls back gracefully to legacy
      const fallback = resolvePanelAssetTarget({ pathname: '/workbench/', panelDir: fakePanel, workbenchUiDir: emptyWb, env: {} });
      assert.ok(!('error' in fallback));
      assert.equal(fallback.surface, 'legacy');

      // Traversal blocked fail-closed
      const trav = resolvePanelAssetTarget({ pathname: '/workbench/../../etc/passwd', panelDir: fakePanel, workbenchUiDir: fakeWb, env: {} });
      assert.ok('error' in trav);
      assert.equal(trav.status, 403);
      assert.equal(trav.error, 'FORBIDDEN_PATH');
    });

    await check('CI workflows build Workbench UI before sidecar/Tauri steps', () => {
      for (const wfName of ['release-desktop.yml', 'verify-desktop-rust.yml']) {
        const wf = readFileSync(join(REPO_ROOT, '.github', 'workflows', wfName), 'utf8');
        const wbIdx = wf.indexOf('npm run build-workbench-ui');
        const sidecarIdx = wf.indexOf('npm run build-desktop-sidecar');
        assert.ok(wbIdx > 0, `${wfName} missing npm run build-workbench-ui`);
        assert.ok(wbIdx < sidecarIdx, `${wfName} must build Workbench UI before sidecar`);
      }
    });

    await check('Offline panel server serves legacy default, /?legacy=1, strict-CSP /workbench/, bundled assets, and capabilities', async () => {
      const userDataDir = join(scratch, 'user-data');
      mkdirSync(userDataDir, { recursive: true });
      panelProc = spawn(
        process.execPath,
        [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            AGENT_OS_USER_DATA_DIR: userDataDir,
            AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      const baseUrl = await waitForPanelUrl(panelProc);

      // 1. Default `/` serves unified desktop shell (DEL-01)
      const rootRes = await fetch(`${baseUrl}/`);
      assert.equal(rootRes.status, 200);
      const rootHtml = await rootRes.text();
      assert.ok(rootHtml.includes('<div id="root"></div>'), 'GET / must serve unified desktop shell by default');

      // 2. DEL-04: local `/?legacy=1` never serves classic Agent OS Panel HTML
      const legacyRes = await fetch(`${baseUrl}/?legacy=1`);
      assert.equal(legacyRes.status, 200);
      const legacyBody = await legacyRes.text();
      assert.ok(legacyBody.includes('<div id="root"></div>'), 'DEL-04: local /?legacy=1 must resolve safely to unified desktop shell');
      assert.equal(legacyBody.includes('tab-requests'), false, 'DEL-04: local /?legacy=1 must never serve classic panel HTML');

      // 3. `/workbench/` serves compiled React 19 UI with strict script CSP
      const wbRes = await fetch(`${baseUrl}/workbench/`);
      assert.equal(wbRes.status, 200);
      const csp = wbRes.headers.get('content-security-policy') ?? '';
      assert.ok(csp.includes("script-src 'self'"), `Missing strict script-src in CSP header: ${csp}`);
      assert.equal(csp.includes("'unsafe-inline'") && /script-src[^;]*'unsafe-inline'/.test(csp), false, 'script-src CSP must not permit unsafe-inline');
      const wbHtml = await wbRes.text();
      assert.ok(wbHtml.includes('Agent OS Protocol — Workbench'), 'Expected Workbench title in /workbench/ HTML');

      // 4. Referenced JS, CSS, and font assets load cleanly offline
      const assetRefs = [...wbHtml.matchAll(/(?:src|href)="(\/workbench\/assets\/[^"]+)"/g)].map((m) => m[1]);
      assert.ok(assetRefs.length >= 2, 'Expected bundled JS & CSS references in Workbench HTML');
      let sawWoff2 = false;
      for (const ref of assetRefs) {
        const assetRes = await fetch(`${baseUrl}${ref}`);
        assert.equal(assetRes.status, 200, `Failed to load ${ref}: HTTP ${assetRes.status}`);
        if (ref.endsWith('.css')) {
          const cssText = await assetRes.text();
          const fontMatch = cssText.match(/url\((\/workbench\/assets\/[^)]+\.woff2)\)/);
          if (fontMatch) {
            const fontRes = await fetch(`${baseUrl}${fontMatch[1]}`);
            assert.equal(fontRes.status, 200, `Failed to load font ${fontMatch[1]}`);
            assert.ok((fontRes.headers.get('content-type') ?? '').includes('font/woff2'));
            sawWoff2 = true;
          }
        }
      }
      assert.ok(sawWoff2, 'Expected at least one bundled .woff2 font served with font/woff2 MIME type');

      // 5. Server-resolved capabilities endpoint
      const capRes = await fetch(`${baseUrl}/api/workbench/capabilities`);
      assert.equal(capRes.status, 200);
      const caps = (await capRes.json()) as Record<string, unknown>;
      assert.equal(caps.ok, true);
      assert.equal(caps.defaultSurface, 'workbench');
      assert.equal(caps.workbenchUiAvailable, true);
      assert.equal(caps.legacyFallbackPath, null);
      assert.equal(caps.desktopLegacyRemoved, true);
      assert.equal(caps.ptyAllowed, true);
      assert.equal(caps.cliConfigWriteAllowed, true);
    });

    await check('37.6.0-1: non-ASCII + space installed path resolves UI, forgeWorkerDir, bundled assets, and ?legacy=1 fallback', () => {
      const unicodeApp = join(scratch, 'Agent OS ÆØÅ App');
      const unicodeData = join(scratch, 'User Data ÆØÅ');
      const unicodeWs = join(scratch, 'Repo ÆØÅ');
      const wbDir = join(unicodeApp, 'dist', 'workbench-ui');
      const workerDir = join(unicodeApp, 'forge-worker');
      const legacyDir = join(unicodeApp, 'agent-os-panel');
      mkdirSync(wbDir, { recursive: true });
      mkdirSync(workerDir, { recursive: true });
      mkdirSync(legacyDir, { recursive: true });
      mkdirSync(unicodeWs, { recursive: true });
      writeFileSync(join(wbDir, 'index.html'), '<html>wb-unicode</html>');
      writeFileSync(join(legacyDir, 'index.html'), '<html>legacy-unicode</html>');

      const paths = resolveRuntimePaths({
        defaultRepoRoot: REPO_ROOT,
        desktopMode: true,
        env: {
          AGENT_OS_APP_RESOURCES_DIR: unicodeApp,
          AGENT_OS_USER_DATA_DIR: unicodeData,
          AGENT_OS_ACTIVE_WORKSPACE_DIR: unicodeWs,
        },
      });
      assert.equal(paths.mode, 'desktop');
      assert.equal(paths.workbenchUiDir, wbDir);
      assert.equal(paths.forgeWorkerDir, workerDir);
      assert.equal(paths.activeWorkspaceDir, unicodeWs);

      const retiredTarget = resolvePanelAssetTarget({
        pathname: '/',
        searchParams: new URLSearchParams('legacy=1'),
        panelDir: paths.panelDir,
        workbenchUiDir: paths.workbenchUiDir,
        env: {},
      });
      assert.ok(!('error' in retiredTarget));
      assert.equal(retiredTarget.surface, 'workbench');
      assert.equal(retiredTarget.fullPath, join(wbDir, 'index.html'));
      const wbTarget = resolvePanelAssetTarget({
        pathname: '/workbench/',
        panelDir: paths.panelDir,
        workbenchUiDir: paths.workbenchUiDir,
        env: {},
      });
      assert.ok(!('error' in wbTarget));
      assert.equal(wbTarget.surface, 'workbench');
      assert.equal(wbTarget.fullPath, join(wbDir, 'index.html'));
    });
  } finally {
    const procToKill = panelProc as ChildProcess | null;
    if (procToKill && procToKill.exitCode === null && !procToKill.killed) {
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(resolveExit, 3_000);
        procToKill.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
        procToKill.kill();
      });
    }
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Windows handle release delay on temp dir
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-phase37-workbench-packaging: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
