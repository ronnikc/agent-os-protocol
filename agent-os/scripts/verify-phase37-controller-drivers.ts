// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 fix wave (A3) — real Browser (CDP) and Computer (native OS) controller drivers.
 *
 *  1. CDP session driver against a REAL loopback WebSocket server speaking CDP JSON-RPC
 *     (controller-test-harness.ts): loopback/browser-endpoint guard, own target + isolated context
 *     (the user's `/json/list` tab is never read or attached), requested AND final-URL allowlist
 *     (Fetch pre-load block and post-load check), `errorText`, load timeout, abort mid-navigation
 *     (Page.stopLoading), click/type/select via DOM + Input, in-page masking count before capture,
 *     transport reuse, target closed on session end, manager Take Over / Kill integration.
 *     The document guard stays on between actions (page-script navigations off the allowlist fail),
 *     off-allowlist subframes fail on the page session AND on auto-attached OOPIF child sessions
 *     (guarded before `Runtime.runIfWaitingForDebugger`), and popups of the session target are
 *     closed via target discovery without ever being attached, while the user's tabs are ignored.
 *  2. Native OS computer driver through an injected command runner (records argv, canned
 *     platform output) for Linux X11, macOS JXA and Windows UIAutomation: allowlist enforced against
 *     the REAL focused window, never titles; fixed argv with typed text only on stdin; probe → 501.
 *     Plus a REAL probe on this host and the `mock-verified` test-flag gate.
 *  3. REAL Panel (paired operator): computer session with `native-os` → 501 when the host lacks the
 *     bridge, and browser actions over HTTP through the CDP driver (ok, off-allowlist redirect refused).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROWSER_ACTION_ABORTED_CODE,
  BROWSER_CDP_ENDPOINT_REJECTED_CODE,
  BROWSER_CDP_ORIGIN_BLOCKED_CODE,
  BROWSER_ELEMENT_NOT_FOUND_CODE,
  BROWSER_NAVIGATION_FAILED_CODE,
  BROWSER_NAVIGATION_TIMEOUT_CODE,
  BROWSER_REDIRECT_BLOCKED_CODE,
  BROWSER_SCREENSHOT_MASKING_FAILED_CODE,
  COMPUTER_DRIVER_UNAVAILABLE_CODE,
  COMPUTER_FOCUS_MISMATCH_CODE,
  COMPUTER_SELECTOR_INVALID_CODE,
  COMPUTER_WINDOW_NOT_FOUND_CODE,
  HUMAN_TAKEOVER_ACTIVE_CODE,
  TargetControllerError,
  UnifiedTargetControllerManager,
  checkCdpEndpointConfig,
  createCdpBrowserDriverFromEnv,
  createCdpSessionBrowserDriver,
  createComputerDriverFromEnv,
  createNativeOsComputerDriver,
  encodePowerShell,
  escapeSendKeys,
  resolveCdpBrowserEndpoint,
  shortcutToSendKeys,
  shortcutToXdotool,
  windowsPowerShellPath,
  type BrowserDriverRequest,
  type ComputerDriverRequest,
  type NativeCommandResult,
  type NativeCommandRunner,
} from '@agent-os/browser-tools';
import { bootControllerPanel, startFakeCdpBrowser, type FakeCdpBrowser } from './controller-test-harness.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack ?? err.message : String(err));
  }
}

const ORIGIN = 'https://app.example';
const WIDGETS = 'https://widgets.example';
const ALLOWED = [ORIGIN];

async function waitFor(pred: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const until = performance.now() + timeoutMs;
  while (!pred()) {
    if (performance.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function req(sessionId: string, action: BrowserDriverRequest['action'], url: string, extra: Partial<BrowserDriverRequest> = {}): BrowserDriverRequest {
  return { sessionId, action, url, allowedOrigins: ALLOWED, signal: new AbortController().signal, ...extra };
}

function standardPages(): FakeCdpBrowser['pages'] {
  return {
    [`${ORIGIN}/`]: {
      loadDelayMs: 30,
      elements: [
        { tag: 'button', id: 'next', box: { x: 10, y: 10, width: 80, height: 20 }, clickNavigatesTo: `${ORIGIN}/next` },
        { tag: 'a', id: 'leak', box: { x: 10, y: 40, width: 80, height: 20 }, clickNavigatesTo: 'https://evil.example/steal' },
        { tag: 'input', id: 'name', attrs: { type: 'text', name: 'fullname' }, box: { x: 10, y: 70, width: 200, height: 20 } },
        { tag: 'input', id: 'pw', attrs: { type: 'password', name: 'pw' }, box: { x: 10, y: 100, width: 200, height: 20 } },
        { tag: 'div', id: 'ssn', dataset: { sensitive: '1' }, box: { x: 10, y: 130, width: 200, height: 20 } },
        { tag: 'div', id: 'card', box: { x: 10, y: 160, width: 200, height: 20 } },
        { tag: 'select', id: 'plan', box: { x: 10, y: 190, width: 200, height: 20 }, options: [{ value: 'free', label: 'Free' }, { value: 'team', label: 'Team' }] },
        { tag: 'div', id: 'hidden', box: null },
      ],
    },
    [`${ORIGIN}/next`]: { elements: [] },
    [`${ORIGIN}/go`]: { redirectTo: `${ORIGIN}/landing` },
    [`${ORIGIN}/landing`]: { elements: [] },
    [`${ORIGIN}/out`]: { redirectTo: 'https://evil.example/landing' },
    'https://evil.example/landing': { elements: [] },
    'https://evil.example/steal': { elements: [] },
    [`${ORIGIN}/broken`]: { errorText: 'net::ERR_NAME_NOT_RESOLVED' },
    [`${ORIGIN}/slow`]: { hang: true },
    [`${ORIGIN}/noload`]: { neverLoad: true },
    [`${ORIGIN}/frames`]: {
      loadDelayMs: 40,
      subframes: [`${ORIGIN}/frame-ok`, 'https://evil.example/frame'],
      oopifs: [
        { url: `${WIDGETS}/widget`, navigatesTo: 'https://evil.example/oopif-nav' },
        { url: `${WIDGETS}/widget2`, navigatesTo: `${WIDGETS}/widget2b` },
        { url: 'https://evil.example/oopif' },
      ],
      worker: true,
    },
    [`${ORIGIN}/popup`]: { loadDelayMs: 40, popup: { url: 'https://evil.example/popup' } },
    [`${ORIGIN}/popup-noopener`]: { loadDelayMs: 40, popup: { url: 'https://evil.example/popup-noopener', noopener: true } },
  };
}

// ---------------------------------------------------------------------------
// Fake native command runner
// ---------------------------------------------------------------------------

interface RecordedCall {
  file: string;
  args: string[];
  input?: string;
}

function ok(stdout: string | Buffer = ''): NativeCommandResult {
  return { exitCode: 0, signal: null, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout), stderr: '' };
}
function exit(code: number, stderr = ''): NativeCommandResult {
  return { exitCode: code, signal: null, stdout: Buffer.alloc(0), stderr };
}
const NOT_FOUND: NativeCommandResult = { exitCode: null, signal: null, stdout: Buffer.alloc(0), stderr: '', error: 'not_found' };

interface X11Win {
  id: string;
  cls: string;
  instance: string;
  pid: number;
  comm: string;
  title: string;
}

function fakeX11(opts: { windows: X11Win[]; active: string; activateWorks?: boolean; driftAfterReads?: { after: number; to: string }; xdotoolMissing?: boolean; typeHangs?: boolean }) {
  const calls: RecordedCall[] = [];
  let active = opts.active;
  let activeReads = 0;
  const runner: NativeCommandRunner = async (file, args, o) => {
    calls.push({ file, args: [...args], ...(o.input !== undefined ? { input: o.input } : {}) });
    const a = [...args];
    if (file === 'xdotool' && opts.xdotoolMissing) return NOT_FOUND;
    if (file === 'xdotool' && a[0] === 'version') return ok('xdotool version 3.20160805.1\n');
    if (file === 'xprop' && a[0] === '-root') return ok('_NET_ACTIVE_WINDOW(WINDOW): window id # 0x65\n');
    if (file === 'import') return a[0] === '-version' ? ok('Version: ImageMagick 6.9\n') : ok(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    if (file === 'python3') return exit(1, 'ModuleNotFoundError: gi');
    if (file === 'pgrep') {
      const name = a[a.length - 1];
      const pids = opts.windows.filter((w) => w.comm === name).map((w) => w.pid);
      return pids.length ? ok(pids.join('\n')) : exit(1);
    }
    if (file === 'xdotool' && a[0] === 'search') {
      const mode = a[2];
      const pattern = a[3]!;
      let hits: X11Win[];
      if (mode === '--pid') hits = opts.windows.filter((w) => String(w.pid) === pattern);
      else {
        const re = new RegExp(pattern, 'i');
        // Deliberately sloppy pre-filter: it also "matches" on the first word of the title.
        hits = opts.windows.filter((w) => re.test(mode === '--class' ? w.cls : w.instance) || re.test(w.title.split(' ')[0]!));
      }
      return hits.length ? ok(hits.map((w) => w.id).join('\n')) : exit(1);
    }
    if (file === 'xprop' && a[0] === '-id') {
      const w = opts.windows.find((x) => x.id === a[1]);
      if (!w) return exit(1);
      return ok(`WM_CLASS(STRING) = "${w.instance}", "${w.cls}"\n_NET_WM_PID(CARDINAL) = ${w.pid}\n_NET_WM_NAME(UTF8_STRING) = "${w.title}"\n`);
    }
    if (file === 'xdotool' && a[0] === 'getactivewindow') {
      activeReads += 1;
      if (opts.driftAfterReads && activeReads > opts.driftAfterReads.after) active = opts.driftAfterReads.to;
      return ok(`${active}\n`);
    }
    if (file === 'xdotool' && a[0] === 'windowactivate') {
      if (opts.activateWorks !== false) active = a[2]!;
      return ok();
    }
    if (file === 'xdotool' && a[0] === 'getwindowgeometry') return ok('WINDOW=1\nX=100\nY=50\nWIDTH=800\nHEIGHT=600\nSCREEN=0\n');
    if (file === 'xdotool' && (a[0] === 'mousemove' || a[0] === 'key')) return ok();
    if (file === 'xdotool' && a[0] === 'type') {
      if (opts.typeHangs) {
        return new Promise((r) => {
          o.signal?.addEventListener('abort', () => r({ exitCode: null, signal: 'SIGKILL', stdout: Buffer.alloc(0), stderr: '', error: 'aborted' }), { once: true });
        });
      }
      return ok();
    }
    return exit(99, `unexpected ${file} ${a.join(' ')}`);
  };
  const readTextFile = async (p: string) => {
    const pid = Number(/\/proc\/(\d+)\/comm/.exec(p)?.[1]);
    const w = opts.windows.find((x) => x.pid === pid);
    if (!w) throw new Error('ENOENT');
    return `${w.comm}\n`;
  };
  return { calls, runner, readTextFile };
}

const GEDIT: X11Win = { id: '101', cls: 'Gedit', instance: 'gedit', pid: 501, comm: 'gedit', title: 'notes.txt' };
const FIREFOX_SPOOF: X11Win = { id: '202', cls: 'Firefox', instance: 'Navigator', pid: 777, comm: 'firefox', title: 'Gedit - phishing page' };

async function linuxDriver(fx: ReturnType<typeof fakeX11>, env: Record<string, string> = { DISPLAY: ':99' }) {
  const d = createNativeOsComputerDriver({ platform: 'linux', env, runner: fx.runner, readTextFile: fx.readTextFile, probeOnCreate: false });
  await d.probe();
  return d;
}

function creq(action: ComputerDriverRequest['action'], extra: Partial<ComputerDriverRequest> = {}): ComputerDriverRequest {
  return { sessionId: 's1', targetApp: 'gedit', appAllowlist: ['gedit'], action, signal: new AbortController().signal, ...extra };
}

function assertNoShell(calls: RecordedCall[]): void {
  for (const c of calls) {
    assert.ok(!/(^|[\\/])(sh|bash|zsh|dash|cmd(\.exe)?)$/i.test(c.file), `no shell binaries: ${c.file}`);
  }
}

async function main(): Promise<void> {
  console.log(`\nverify-phase37-controller-drivers — real CDP + native OS controller drivers (${process.platform}/${process.arch})\n`);
  const root = mkdtempSync(join(tmpdir(), 'aos-ctl-drv-'));
  const cdp = await startFakeCdpBrowser({ pages: standardPages() });
  try {
    // ------------------------------------------------------------------ CDP
    await check('CDP endpoint is loopback + browser-endpoint only (page sockets, remote hosts, wss, credentials and discovery pivots refused)', async () => {
      for (const bad of ['http://10.0.0.5:9222', 'ws://192.168.1.2:9222/devtools/browser/x', 'wss://127.0.0.1:9222/devtools/browser/x', 'ws://127.0.0.1:9222/devtools/page/ABC', 'http://user:pw@127.0.0.1:9222', 'http://127.0.0.1:9222/json/list', 'file:///tmp/x', 'http://example.com:9222']) {
        assert.equal(checkCdpEndpointConfig(bad).ok, false, `refused: ${bad}`);
      }
      for (const good of ['http://127.0.0.1:9222', 'http://[::1]:9222', 'http://localhost:9222', 'ws://127.0.0.1:9222/devtools/browser/abc']) {
        assert.equal(checkCdpEndpointConfig(good).ok, true, `accepted: ${good}`);
      }
      const pivot = await resolveCdpBrowserEndpoint('http://localhost:9222', { lookupImpl: async () => [{ address: '10.1.2.3' }] });
      assert.equal(pivot.ok, false, 'localhost resolving off-loopback refused');
      cdp.versionWsOverride = `ws://127.0.0.1:${cdp.port + 1}/devtools/browser/other`;
      assert.equal((await resolveCdpBrowserEndpoint(cdp.httpUrl)).ok, false, 'port pivot refused');
      cdp.versionWsOverride = `ws://127.0.0.1:${cdp.port}/devtools/page/user-tab`;
      assert.equal((await resolveCdpBrowserEndpoint(cdp.httpUrl)).ok, false, 'page endpoint refused');
      cdp.versionWsOverride = null;
      assert.equal((await resolveCdpBrowserEndpoint(cdp.httpUrl)).wsUrl, cdp.browserWsUrl);
      const before = cdp.wsPaths.length;
      const bad = createCdpBrowserDriverFromEnv({ AGENT_OS_BROWSER_CDP_URL: 'ws://10.0.0.5:9222/devtools/browser/x' })!;
      const res = await bad.run(req('bad', 'navigate', `${ORIGIN}/`));
      assert.equal(res.ok, false);
      assert.equal(res.code, BROWSER_CDP_ENDPOINT_REJECTED_CODE);
      assert.equal(cdp.wsPaths.length, before, 'nothing connected');
      assert.equal(createCdpBrowserDriverFromEnv({}), undefined, 'unset → recorded_only (no driver)');
    });

    await check('CDP: each session owns a dedicated target in an isolated context; the user tab (/json/list) is never read, attached or captured', async () => {
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.httpUrl, settleMs: 40 });
      const r1 = await d.run(req('own-a', 'navigate', `${ORIGIN}/`));
      assert.equal(r1.ok, true, r1.summary);
      const r2 = await d.run(req('own-b', 'navigate', `${ORIGIN}/next`));
      assert.equal(r2.ok, true, r2.summary);
      assert.equal(cdp.httpPaths.includes('/json/list'), false, 'never lists existing tabs');
      assert.equal(cdp.wsPaths.some((p) => p.includes('/devtools/page/')), false, 'never attaches to a page socket');
      const owned = d.ownedTargets();
      assert.equal(owned.length, 2);
      assert.ok(owned.every((t) => t.browserContextId && t.fetchGuard), 'isolated context + Fetch guard per session');
      assert.notEqual(owned[0]!.targetId, owned[1]!.targetId);
      const shot = await d.run(req('own-a', 'screenshot', `${ORIGIN}/`));
      assert.equal(shot.ok, true, shot.summary);
      const frame = JSON.parse(Buffer.from(shot.screenshot!.imageBase64, 'base64').toString('utf8')) as { targetId: string; url: string };
      assert.equal(frame.targetId, owned.find((t) => t.sessionId === 'own-a')!.targetId, 'screenshot is of the session target');
      assert.equal(frame.url, `${ORIGIN}/`);
      await d.dispose();
      assert.ok(owned.every((t) => cdp.closedTargets.includes(t.targetId)), 'targets closed on session end');
      assert.ok(owned.every((t) => cdp.disposedContexts.includes(t.browserContextId!)), 'contexts disposed on session end');
    });

    await check('CDP: requested URL checked before navigating; allowed redirect lands; no allowlist fails closed', async () => {
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
      const navBefore = cdp.count('Page.navigate');
      assert.equal((await d.run(req('pre', 'navigate', 'https://evil.example/landing'))).code, BROWSER_CDP_ORIGIN_BLOCKED_CODE);
      assert.equal((await d.run(req('pre', 'navigate', 'http://app.example/'))).code, BROWSER_CDP_ORIGIN_BLOCKED_CODE, 'http refused');
      assert.equal(cdp.count('Page.navigate'), navBefore, 'no Page.navigate for an off-allowlist request');
      const r = await d.run(req('pre', 'navigate', `${ORIGIN}/go`));
      assert.equal(r.ok, true, r.summary);
      assert.ok(r.summary.includes('/landing'), r.summary);
      assert.equal(cdp.target(d.ownedTargets()[0]!.targetId)!.url, `${ORIGIN}/landing`);
      const none = await d.run({ sessionId: 'pre', action: 'navigate', url: `${ORIGIN}/`, signal: new AbortController().signal });
      assert.equal(none.code, BROWSER_CDP_ORIGIN_BLOCKED_CODE);
      await d.dispose();
    });

    await check('CDP: off-allowlist redirect refused (Fetch pre-load block AND post-load final-URL check), target reset to about:blank', async () => {
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
      const failsBefore = cdp.count('Fetch.failRequest');
      const r = await d.run(req('redir', 'navigate', `${ORIGIN}/out`));
      assert.equal(r.ok, false);
      assert.equal(r.code, BROWSER_REDIRECT_BLOCKED_CODE, r.summary);
      assert.ok(r.summary.includes('https://evil.example'), r.summary);
      assert.equal(cdp.count('Fetch.failRequest'), failsBefore + 1, 'the evil hop was blocked before loading');
      assert.equal(cdp.target(d.ownedTargets()[0]!.targetId)!.url, 'about:blank');
      await d.dispose();

      cdp.fetchSupported = false;
      try {
        const d2 = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
        const stopsBefore = cdp.count('Page.stopLoading');
        const r2 = await d2.run(req('redir2', 'navigate', `${ORIGIN}/out`));
        assert.equal(r2.code, BROWSER_REDIRECT_BLOCKED_CODE, r2.summary);
        assert.equal(d2.ownedTargets()[0]!.fetchGuard, false);
        assert.ok(cdp.count('Page.stopLoading') > stopsBefore, 'loading stopped');
        assert.equal(cdp.target(d2.ownedTargets()[0]!.targetId)!.url, 'about:blank', 'reset to about:blank');
        await d2.dispose();
      } finally {
        cdp.fetchSupported = true;
      }
    });

    await check('CDP: Page.navigate errorText fails the action; a load that never fires times out (loading stopped)', async () => {
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40, navigationTimeoutMs: 300 });
      const r = await d.run(req('err', 'navigate', `${ORIGIN}/broken`));
      assert.equal(r.ok, false);
      assert.equal(r.code, BROWSER_NAVIGATION_FAILED_CODE);
      assert.ok(r.summary.includes('net::ERR_NAME_NOT_RESOLVED'));
      const stops = cdp.count('Page.stopLoading');
      const t0 = performance.now();
      const r2 = await d.run(req('err', 'navigate', `${ORIGIN}/noload`));
      assert.equal(r2.code, BROWSER_NAVIGATION_TIMEOUT_CODE, r2.summary);
      assert.ok(performance.now() - t0 < 2000);
      assert.ok(cdp.count('Page.stopLoading') > stops);
      await d.dispose();
    });

    await check('CDP: abort mid-navigation returns aborted at once and stops loading in the browser; transport reused afterwards', async () => {
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
      await d.run(req('abort', 'navigate', `${ORIGIN}/`));
      const ac = new AbortController();
      let stopAt = 0;
      const off = cdp.onCommand((e) => {
        if (e.method === 'Page.stopLoading' && !stopAt) stopAt = e.t;
      });
      const p = d.run(req('abort', 'navigate', `${ORIGIN}/slow`, { signal: ac.signal }));
      await new Promise((r) => setTimeout(r, 60));
      const t0 = performance.now();
      ac.abort();
      const r = await p;
      const dt = performance.now() - t0;
      assert.equal(r.aborted, true);
      assert.equal(r.code, BROWSER_ACTION_ABORTED_CODE);
      assert.ok(dt < 100, `aborted result within 100 ms (${dt.toFixed(1)} ms)`);
      await new Promise((res) => setTimeout(res, 100));
      off();
      assert.ok(stopAt > 0, 'browser received Page.stopLoading');
      const createsBefore = cdp.count('Target.createTarget');
      const again = await d.run(req('abort', 'navigate', `${ORIGIN}/next`));
      assert.equal(again.ok, true, again.summary);
      assert.equal(cdp.count('Target.createTarget'), createsBefore, 'transport reused');
      const pre = new AbortController();
      pre.abort();
      const n = cdp.log.length;
      assert.equal((await d.run(req('abort', 'click', `${ORIGIN}/`, { selector: '#next', signal: pre.signal }))).aborted, true);
      assert.equal(cdp.log.length, n, 'nothing sent for an already-aborted action');
      await d.dispose();
    });

    await check('CDP: click / type / select run in the session target via DOM + Input, reusing the page (no re-navigation per action)', async () => {
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 60 });
      assert.equal((await d.run(req('ui', 'navigate', `${ORIGIN}/`))).ok, true);
      const tid = d.ownedTargets()[0]!.targetId;
      const navs = cdp.count('Page.navigate');
      const typed = await d.run(req('ui', 'type', `${ORIGIN}/`, { selector: '#name', text: 'Ada Lovelace' }));
      assert.equal(typed.ok, true, typed.summary);
      const sel = await d.run(req('ui', 'select', `${ORIGIN}/`, { selector: '#plan', text: 'Team' }));
      assert.equal(sel.ok, true, sel.summary);
      const doc = cdp.target(tid)!.doc;
      assert.equal(doc.querySelector('#name')!.value, 'Ada Lovelace', 'Input.insertText after DOM.focus');
      const plan = doc.querySelector('#plan')!;
      assert.equal(plan.value, 'team', 'select matched by label, value set');
      assert.deepEqual(plan.events, ['input', 'change'], 'input + change dispatched in-page');
      assert.equal(cdp.count('Page.navigate'), navs, 'no re-navigation for in-place actions');
      assert.equal((await d.run(req('ui', 'select', `${ORIGIN}/`, { selector: '#plan', text: 'Enterprise' }))).ok, false);
      assert.equal((await d.run(req('ui', 'click', `${ORIGIN}/`, { selector: '#nope' }))).code, BROWSER_ELEMENT_NOT_FOUND_CODE);
      assert.equal((await d.run(req('ui', 'click', `${ORIGIN}/`, { selector: '#hidden' }))).ok, false, 'no layout box → not clickable');
      const click = await d.run(req('ui', 'click', `${ORIGIN}/`, { selector: '#next' }));
      assert.equal(click.ok, true, click.summary);
      assert.equal(doc.querySelector('#next')!.clicks, 1, 'mouse events hit the element');
      assert.equal(cdp.target(tid)!.url, `${ORIGIN}/next`, 'click navigated within the allowlist and load was awaited');
      const back = await d.run(req('ui', 'type', `${ORIGIN}/`, { selector: '#name', text: 'x\ny' }));
      assert.equal(back.ok, true, back.summary);
      assert.deepEqual(cdp.target(tid)!.doc.querySelector('#name')!.events, ['enter'], 'newline sent as an Enter key event');
      const leak = await d.run(req('ui', 'click', `${ORIGIN}/`, { selector: '#leak' }));
      assert.equal(leak.code, BROWSER_REDIRECT_BLOCKED_CODE, leak.summary);
      assert.equal(cdp.target(tid)!.url.startsWith('https://evil.example'), false, 'never left the allowlist');
      await d.dispose();
    });

    await check('CDP: screenshot masks sensitive fields in-page BEFORE capture (count reported), restores after; masking failure → no capture', async () => {
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40, extraMaskSelectors: ['#card'] });
      const r = await d.run(req('shot', 'screenshot', `${ORIGIN}/`));
      assert.equal(r.ok, true, r.summary);
      assert.equal(r.maskedElementsCount, 3, 'password input + [data-sensitive] + extra #card');
      assert.equal(r.screenshot?.alreadyMasked, true);
      const frame = JSON.parse(Buffer.from(r.screenshot!.imageBase64, 'base64').toString('utf8')) as { elements: Array<{ id: string; masked: boolean }> };
      const masked = Object.fromEntries(frame.elements.map((e) => [e.id, e.masked]));
      assert.deepEqual({ pw: masked.pw, ssn: masked.ssn, card: masked.card, name: masked.name }, { pw: true, ssn: true, card: true, name: false }, 'captured frame shows masked sensitive fields only');
      assert.equal(cdp.target(d.ownedTargets()[0]!.targetId)!.doc.querySelector('#pw')!.style.backgroundColor, '', 'masking restored after capture');
      cdp.failMasking = true;
      try {
        const caps = cdp.count('Page.captureScreenshot');
        const f = await d.run(req('shot', 'screenshot', `${ORIGIN}/`));
        assert.equal(f.ok, false);
        assert.equal(f.code, BROWSER_SCREENSHOT_MASKING_FAILED_CODE);
        assert.equal(f.screenshot, undefined);
        assert.equal(cdp.count('Page.captureScreenshot'), caps, 'nothing captured when masking did not run');
      } finally {
        cdp.failMasking = false;
      }
      await d.dispose();
    });

    await check('CDP: off-allowlist subframes fail on the page session; OOPIFs are auto-attached, guarded on their OWN session before resuming; the action is not failed', async () => {
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
      const loadsFrom = cdp.frameLoads.length;
      const childrenFrom = cdp.children.length;
      const r = await d.run(req('frames', 'navigate', `${ORIGIN}/frames`, { allowedOrigins: [ORIGIN, WIDGETS] }));
      assert.equal(r.ok, true, r.summary);
      assert.ok(r.summary.includes('off-allowlist subframe document'), `summary reports subframe blocks: ${r.summary}`);
      const own = d.ownedTargets()[0]!;
      assert.equal(own.autoAttach, true, 'Target.setAutoAttach accepted on the page session');
      const aa = cdp.log.find((e) => e.method === 'Target.setAutoAttach' && e.sessionId);
      assert.deepEqual(aa?.params, { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await waitFor(() => cdp.frameLoads.length - loadsFrom >= 7, 'subframe + OOPIF loads');
      const loads = cdp.frameLoads.slice(loadsFrom);
      const by = (kind: string, url: string) => loads.find((l) => l.kind === kind && l.url === url);
      const pageSession = by('subframe', `${ORIGIN}/frame-ok`)!.sessionId;
      assert.ok(pageSession);
      assert.equal(by('subframe', `${ORIGIN}/frame-ok`)!.decision, 'continue', 'allowlisted subframe continued');
      assert.deepEqual(by('subframe', 'https://evil.example/frame'), { kind: 'subframe', url: 'https://evil.example/frame', sessionId: pageSession, decision: 'fail' }, 'off-allowlist subframe failed');
      assert.equal(by('oopif-initial', `${WIDGETS}/widget`)!.decision, 'continue');
      assert.deepEqual(by('oopif-initial', 'https://evil.example/oopif'), { kind: 'oopif-initial', url: 'https://evil.example/oopif', sessionId: pageSession, decision: 'fail' }, 'OOPIF initial document failed on the parent session');
      const kids = cdp.children.slice(childrenFrom);
      const iframes = kids.filter((k) => k.type === 'iframe');
      assert.equal(iframes.length, 2, 'only the two allowlisted OOPIFs were created and attached');
      for (const k of iframes) {
        assert.equal(k.parentSessionId, pageSession);
        assert.ok(k.fetchEnabled && k.autoAttach && k.resumed, `child ${k.targetId} guarded (Fetch + recursive auto-attach) and resumed`);
        const fetchAt = cdp.log.findIndex((e) => e.method === 'Fetch.enable' && e.sessionId === k.sessionId);
        const runAt = cdp.log.findIndex((e) => e.method === 'Runtime.runIfWaitingForDebugger' && e.sessionId === k.sessionId);
        assert.ok(fetchAt >= 0 && runAt > fetchAt, 'child Fetch.enable BEFORE Runtime.runIfWaitingForDebugger');
      }
      const evilNav = by('oopif-navigation', 'https://evil.example/oopif-nav')!;
      assert.equal(evilNav.decision, 'fail', 'OOPIF navigation off the allowlist failed');
      assert.notEqual(evilNav.sessionId, pageSession, 'blocked on the CHILD session, not the page session');
      assert.ok(iframes.some((k) => k.sessionId === evilNav.sessionId));
      assert.ok(cdp.log.some((e) => e.method === 'Fetch.failRequest' && e.sessionId === evilNav.sessionId && e.params.errorReason === 'BlockedByClient'), 'Fetch.failRequest(BlockedByClient) sent on the child session');
      assert.equal(by('oopif-navigation', `${WIDGETS}/widget2b`)!.decision, 'continue', 'allowlisted OOPIF navigation continued');
      const worker = kids.find((k) => k.type === 'worker')!;
      assert.ok(worker && worker.resumed && worker.detached && !worker.fetchEnabled, 'worker resumed and detached, never guarded as a document');
      assert.equal(cdp.target(own.targetId)!.url, `${ORIGIN}/frames`, 'main frame unaffected');
      await waitFor(() => d.guardStats('frames')!.subframesBlocked === 3, 'three subframe blocks');
      assert.equal(d.guardStats('frames')!.backgroundNavigationsBlocked, 0);
      await d.dispose();

      // Browser without Target.setAutoAttach: carry on; the parent Fetch still blocks an OOPIF's initial load.
      cdp.autoAttachSupported = false;
      try {
        const d2 = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
        const from2 = cdp.frameLoads.length;
        const kids2 = cdp.children.length;
        const r2 = await d2.run(req('frames2', 'navigate', `${ORIGIN}/frames`, { allowedOrigins: [ORIGIN, WIDGETS] }));
        assert.equal(r2.ok, true, r2.summary);
        assert.equal(d2.ownedTargets()[0]!.autoAttach, false);
        await waitFor(() => cdp.frameLoads.slice(from2).filter((l) => l.kind === 'oopif-initial').length === 3, 'OOPIF initial loads');
        assert.equal(cdp.frameLoads.slice(from2).find((l) => l.url === 'https://evil.example/oopif')!.decision, 'fail');
        assert.equal(cdp.children.length, kids2, 'nothing attached without auto-attach');
        await d2.dispose();
      } finally {
        cdp.autoAttachSupported = true;
      }
    });

    await check('CDP: popups of the session target are closed via discovery (Target.closeTarget) and never attached; the user\'s tabs and their popups are ignored', async () => {
      const userTab = cdp.openUserTab('https://bank.example/account');
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
      const popsFrom = cdp.popups.length;
      const r = await d.run(req('pop', 'navigate', `${ORIGIN}/popup`));
      assert.equal(r.ok, true, r.summary);
      const own = d.ownedTargets()[0]!;
      assert.equal(own.popupDiscovery, true);
      const disc = cdp.log.find((e) => e.method === 'Target.setDiscoverTargets');
      assert.ok(disc && !disc.sessionId, 'discovery enabled on the browser connection');
      assert.deepEqual(disc.params, { discover: true, filter: [{ type: 'page' }] });
      const pop = cdp.popups[popsFrom]!;
      assert.equal(pop.openerId, own.targetId);
      await waitFor(() => cdp.closedTargets.includes(pop.targetId), 'popup closed');
      assert.ok(r.summary.includes('closed 1 popup window'), `summary reports the closed popup: ${r.summary}`);
      // noopener popup: no openerId, but it is in the session's own isolated context.
      const r2 = await d.run(req('pop', 'navigate', `${ORIGIN}/popup-noopener`));
      assert.equal(r2.ok, true, r2.summary);
      const pop2 = cdp.popups[popsFrom + 1]!;
      assert.equal(pop2.openerId, null);
      await waitFor(() => cdp.closedTargets.includes(pop2.targetId), 'noopener popup closed');
      await waitFor(() => cdp.frameLoads.filter((l) => l.kind === 'popup' && l.url.startsWith('https://evil.example/popup')).length === 2, 'popup load attempts');
      assert.ok(cdp.frameLoads.filter((l) => l.kind === 'popup' && l.url.startsWith('https://evil.example/popup')).every((l) => l.decision === 'closed-before-load'), 'popups closed before they loaded');
      // The user's own tabs (another browser context) and a popup the user's tab opens: ignored.
      const userTab2 = cdp.openUserTab('https://mail.example/inbox');
      const userPopup = cdp.openUserTab('https://bank.example/statement', { openerId: userTab });
      await new Promise((res) => setTimeout(res, 120));
      for (const id of [userTab, userTab2, userPopup, pop.targetId, pop2.targetId]) {
        assert.equal(cdp.log.some((e) => e.method === 'Target.attachToTarget' && e.params.targetId === id), false, `${id} never attached`);
      }
      for (const id of [userTab, userTab2, userPopup]) {
        assert.equal(cdp.closedTargets.includes(id), false, `user target ${id} not closed`);
        assert.equal(cdp.log.some((e) => Object.values(e.params).includes(id)), false, `no command ever named user target ${id}`);
      }
      assert.equal(d.guardStats('pop')!.popupsClosed, 2);
      await d.dispose();

      // Default context (no isolation): only targets opened BY the session target are closed.
      const d2 = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40, isolatedContext: false });
      const sharedTab = cdp.openUserTab('https://bank.example/shared', { browserContextId: null });
      const from = cdp.popups.length;
      assert.equal((await d2.run(req('pop2', 'navigate', `${ORIGIN}/popup`))).ok, true);
      await waitFor(() => cdp.closedTargets.includes(cdp.popups[from]!.targetId), 'default-context popup closed');
      const later = cdp.openUserTab('https://bank.example/later', { browserContextId: null });
      await new Promise((res) => setTimeout(res, 80));
      assert.equal(cdp.closedTargets.includes(sharedTab) || cdp.closedTargets.includes(later), false, 'tabs in the shared default context are never closed');
      await d2.dispose();

      // A close the browser acknowledges but loses is verified (no Target.targetDestroyed) and retried.
      cdp.ignoreNextPopupCloses = 1;
      try {
        const d4 = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
        const from4 = cdp.popups.length;
        assert.equal((await d4.run(req('pop4', 'navigate', `${ORIGIN}/popup`))).ok, true);
        const lost = cdp.popups[from4]!.targetId;
        await waitFor(() => cdp.closedTargets.includes(lost), 'lost popup close retried');
        assert.equal(cdp.log.filter((e) => e.method === 'Target.closeTarget' && e.params.targetId === lost).length, 2, 'closed again after the first close was lost');
        assert.equal(d4.guardStats('pop4')!.popupsClosed, 1, 'counted once');
        await d4.dispose();
      } finally {
        cdp.ignoreNextPopupCloses = 0;
      }

      // No discovery support: Page.windowOpen triggers the same check.
      cdp.discoverySupported = false;
      try {
        const d3 = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
        const from3 = cdp.popups.length;
        assert.equal((await d3.run(req('pop3', 'navigate', `${ORIGIN}/popup`))).ok, true);
        assert.equal(d3.ownedTargets()[0]!.popupDiscovery, false);
        await waitFor(() => cdp.closedTargets.includes(cdp.popups[from3]!.targetId), 'popup closed via Page.windowOpen fallback');
        assert.equal(cdp.closedTargets.includes(userTab), false);
        await d3.dispose();
      } finally {
        cdp.discoverySupported = true;
      }
    });

    await check('CDP: the guard stays on BETWEEN actions (page-script navigation off the allowlist fails) without failing the next action', async () => {
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
      assert.equal((await d.run(req('bg', 'navigate', `${ORIGIN}/`))).ok, true);
      const tid = d.ownedTargets()[0]!.targetId;
      const evil = await cdp.pageScriptNavigate(tid, 'https://evil.example/landing');
      assert.equal(evil.errorText, 'net::ERR_BLOCKED_BY_CLIENT', 'off-allowlist navigation between actions failed before loading');
      assert.equal(cdp.target(tid)!.url.startsWith('https://evil.example'), false);
      const plain = await cdp.pageScriptNavigate(tid, 'http://app.example/');
      assert.equal(plain.errorText, 'net::ERR_BLOCKED_BY_CLIENT', 'http downgrade between actions failed');
      const fine = await cdp.pageScriptNavigate(tid, `${ORIGIN}/next`);
      assert.equal(fine.errorText, undefined, 'allowlisted navigation between actions continues');
      assert.equal(cdp.target(tid)!.url, `${ORIGIN}/next`);
      assert.equal(d.guardStats('bg')!.backgroundNavigationsBlocked, 2);
      const next = await d.run(req('bg', 'click', `${ORIGIN}/`, { selector: '#next' }));
      assert.equal(next.ok, true, `a block between actions does not fail the next action: ${next.summary}`);
      assert.ok(next.summary.includes('2 off-allowlist main-frame navigation(s) between actions'), next.summary);
      const again = await d.run(req('bg', 'assert', `${ORIGIN}/next`));
      assert.equal(again.ok, true);
      assert.equal(again.summary.includes('Origin guard'), false, 'each guard event is reported once');
      await d.dispose();
    });

    await check('CDP + manager: ok outcome, masked screenshot persisted, Take Over aborts an in-flight navigation (Page.stopLoading), Kill closes the target', async () => {
      const driver = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 40 });
      const mgr = new UnifiedTargetControllerManager({ stateDir: join(root, 'mgr-cdp'), getTrustedSignerKeys: () => [], browserDriver: driver });
      try {
        const { session, grantId } = mgr.startSession({ controllers: ['browser'], mode: 'native', targetBackend: 'local-os-sandbox', allowedOrigins: [ORIGIN], optInScreenshots: true });
        const nav = await mgr.dispatchAction(session.sessionId, { controller: 'browser', action: 'navigate', url: `${ORIGIN}/`, grantId });
        assert.equal(nav.result.outcome, 'ok', nav.result.summary);
        const shot = await mgr.dispatchAction(session.sessionId, { controller: 'browser', action: 'screenshot', url: `${ORIGIN}/`, grantId });
        assert.equal(shot.result.outcome, 'ok');
        assert.ok(mgr.getAuditReplay(session.sessionId).data.some((s) => s.screenshotRef), 'masked + attested CDP screenshot persisted');
        const redir = await mgr.dispatchAction(session.sessionId, { controller: 'browser', action: 'navigate', url: `${ORIGIN}/out`, grantId });
        assert.equal(redir.result.outcome, 'failed');
        assert.ok(redir.result.summary.includes(BROWSER_REDIRECT_BLOCKED_CODE));
        const stops = cdp.count('Page.stopLoading');
        const inflight = mgr.dispatchAction(session.sessionId, { controller: 'browser', action: 'navigate', url: `${ORIGIN}/slow`, grantId });
        await new Promise((r) => setTimeout(r, 80));
        const takeover = mgr.takeOver(session.sessionId, { inputSource: 'keyboard' });
        const timing = takeover.session.stopTiming;
        assert.ok(timing?.lastDispatchedAt);
        assert.ok(timing.lastDispatchedAt <= timing.requestedAt && timing.requestedAt <= timing.acknowledgedAt);
        assert.ok(timing.localAbortedAt >= timing.acknowledgedAt);
        assert.equal(timing.remoteCompletionStatus, 'pending_unknown');
        assert.deepEqual(mgr.takeOver(session.sessionId).session.stopTiming, timing);
        await assert.rejects(inflight, (e: unknown) => e instanceof TargetControllerError && e.code === HUMAN_TAKEOVER_ACTIVE_CODE);
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(cdp.count('Page.stopLoading') > stops, 'in-flight navigation stopped in the browser');
        const tid = driver.ownedTargets()[0]!.targetId;
        await mgr.kill(session.sessionId);
        await new Promise((r) => setTimeout(r, 100));
        assert.ok(cdp.closedTargets.includes(tid), 'session target closed on kill');
      } finally {
        mgr.dispose();
        await driver.dispose();
      }
    });

    // ------------------------------------------------------------------ native OS
    await check('native-os (Linux X11): allowlist enforced on the REAL window identity (WM_CLASS + /proc comm), never the title', async () => {
      const fx = fakeX11({ windows: [GEDIT, FIREFOX_SPOOF], active: '202' });
      const d = await linuxDriver(fx);
      assert.equal(d.availability().available, true, d.availability().reason);
      const r = await d.run(creq('click', { selector: '40,20' }));
      assert.equal(r.ok, true, r.summary);
      const clicks = fx.calls.filter((c) => c.file === 'xdotool' && c.args[0] === 'mousemove');
      assert.equal(clicks.length, 1);
      assert.deepEqual(clicks[0]!.args, ['mousemove', '--window', '101', '--sync', '40', '20', 'click', '1'], 'click targets the verified gedit window only');
      assert.ok(fx.calls.some((c) => c.args[0] === 'windowactivate' && c.args[2] === '101'));
      assert.equal(fx.calls.some((c) => c.args.includes('202') && (c.args[0] === 'windowactivate' || c.args[0] === 'mousemove')), false, 'spoofed title window never targeted');
      const fx2 = fakeX11({ windows: [FIREFOX_SPOOF], active: '202' });
      const d2 = await linuxDriver(fx2);
      const r2 = await d2.run(creq('click', { selector: '1,1' }));
      assert.equal(r2.code, COMPUTER_WINDOW_NOT_FOUND_CODE);
      assert.equal(fx2.calls.some((c) => c.args[0] === 'mousemove'), false);
      const r3 = await d.run(creq('focus', { targetApp: 'firefox' }));
      assert.equal(r3.ok, false, 'target outside the received allowlist refused by the driver too');
      assertNoShell([...fx.calls, ...fx2.calls]);
    });

    await check('native-os (Linux X11): focus not obtained or stolen before input → COMPUTER_FOCUS_MISMATCH and NO input sent', async () => {
      const fx = fakeX11({ windows: [GEDIT, FIREFOX_SPOOF], active: '202', activateWorks: false });
      const d = await linuxDriver(fx);
      const r = await d.run(creq('type', { text: 'secret' }));
      assert.equal(r.code, COMPUTER_FOCUS_MISMATCH_CODE, r.summary);
      assert.equal(fx.calls.some((c) => c.args[0] === 'type' || c.args[0] === 'mousemove' || c.args[0] === 'key'), false);
      // Focus verified once, then stolen by Firefox before the pre-input re-check.
      const fx2 = fakeX11({ windows: [GEDIT, FIREFOX_SPOOF], active: '202', driftAfterReads: { after: 2, to: '202' } });
      const d2 = await linuxDriver(fx2);
      const r2 = await d2.run(creq('type', { text: 'secret' }));
      assert.equal(r2.code, COMPUTER_FOCUS_MISMATCH_CODE, r2.summary);
      assert.equal(fx2.calls.some((c) => c.args[0] === 'type'), false);
    });

    await check('native-os (Linux X11): fixed argv, typed text only on stdin, shortcuts mapped, bounds checked, abort kills the helper', async () => {
      const fx = fakeX11({ windows: [GEDIT], active: '101' });
      const d = await linuxDriver(fx);
      const secret = 'hunter2; rm -rf / $(id) `x`';
      const r = await d.run(creq('type', { text: secret }));
      assert.equal(r.ok, true, r.summary);
      const t = fx.calls.find((c) => c.args[0] === 'type')!;
      assert.deepEqual(t.args, ['type', '--clearmodifiers', '--delay', '8', '--file', '-']);
      assert.equal(t.input, secret, 'text delivered on stdin');
      assert.equal(fx.calls.some((c) => c.args.some((a) => a.includes('hunter2'))), false, 'typed text never in argv');
      assert.equal((await d.run(creq('shortcut', { shortcut: 'ctrl+s' }))).ok, true);
      assert.deepEqual(fx.calls.filter((c) => c.args[0] === 'key').at(-1)!.args, ['key', '--clearmodifiers', 'ctrl+s']);
      assert.equal((await d.run(creq('submit'))).ok, true);
      assert.deepEqual(fx.calls.filter((c) => c.args[0] === 'key').at(-1)!.args, ['key', '--clearmodifiers', 'Return']);
      assert.equal(shortcutToXdotool('alt+meta+f4'), 'alt+super+F4');
      assert.equal((await d.run(creq('click', { selector: '900,10' }))).code, COMPUTER_SELECTOR_INVALID_CODE);
      assert.equal((await d.run(creq('click', { selector: 'Save button' }))).ok, false, 'element names need AT-SPI (absent) → honest refusal');
      const shot = await d.run(creq('screenshot'));
      assert.equal(shot.ok, true, shot.summary);
      assert.equal(shot.screenshot?.alreadyMasked, false, 'OS screenshots are never attested as masked');
      const fxh = fakeX11({ windows: [GEDIT], active: '101', typeHangs: true });
      const dh = await linuxDriver(fxh);
      const ac = new AbortController();
      const p = dh.run(creq('type', { text: 'abc', signal: ac.signal }));
      await new Promise((res) => setTimeout(res, 30));
      ac.abort();
      assert.equal((await p).aborted, true);
      assertNoShell(fx.calls);
    });

    await check('native-os probe: no DISPLAY / Wayland-only / xdotool missing / still probing → startSession 501 COMPUTER_DRIVER_UNAVAILABLE', async () => {
      const cases: Array<[Record<string, string>, boolean, RegExp]> = [
        [{}, false, /DISPLAY/],
        [{ WAYLAND_DISPLAY: 'wayland-0' }, false, /Wayland/],
        [{ DISPLAY: ':0' }, true, /xdotool is not installed/],
      ];
      for (const [env, missing, re] of cases) {
        const fx = fakeX11({ windows: [GEDIT], active: '101', xdotoolMissing: missing });
        const d = await linuxDriver(fx, env);
        const av = d.availability();
        assert.equal(av.available, false);
        assert.match(av.reason, re);
        assert.equal((await d.run(creq('focus'))).ok, false, 'an unavailable driver never acts');
        const mgr = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [], computerDriver: d });
        assert.throws(
          () => mgr.startSession({ controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['gedit'] }),
          (e: unknown) => e instanceof TargetControllerError && e.statusCode === 501 && e.code === COMPUTER_DRIVER_UNAVAILABLE_CODE && re.test(e.message),
        );
        mgr.dispose();
      }
      const slow = createNativeOsComputerDriver({ platform: 'linux', env: { DISPLAY: ':0' }, runner: () => new Promise(() => undefined) });
      assert.equal(slow.availability().state, 'probing');
      const mgr = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [], computerDriver: slow });
      assert.throws(() => mgr.startSession({ controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['gedit'] }), (e: unknown) => e instanceof TargetControllerError && e.statusCode === 501);
      mgr.dispose();
    });

    await check('native-os (macOS JXA): constant scripts, JSON params on argv, typed text on stdin, front-app identity enforced; no Accessibility → unavailable', async () => {
      const calls: RecordedCall[] = [];
      let frontPid = 900;
      const win = (pid: number, name: string, bundle: string, id: string, title: string) => ({ id, pid, processName: name, appId: name, altIds: [bundle], title, bounds: { x: 0, y: 25, width: 1200, height: 800 } });
      const notes = win(42, 'Notes', 'com.apple.Notes', '311', 'My notes');
      const spoof = win(900, 'Safari', 'com.apple.Safari', '500', 'Notes');
      const runner: NativeCommandRunner = async (file, args, o) => {
        calls.push({ file, args: [...args], ...(o.input !== undefined ? { input: o.input } : {}) });
        assert.equal(file, '/usr/bin/osascript');
        const script = args[3]!;
        const param = args[4] ? (JSON.parse(args[4]) as Record<string, unknown>) : {};
        if (script.includes('uiElementsEnabled')) return ok(JSON.stringify({ ax: true, screenRecording: false }));
        if (script.includes('return JSON.stringify(windows())')) return ok(JSON.stringify([notes, spoof]));
        if (script.includes('activateWithOptions')) {
          frontPid = Number(param.pid);
          return ok('{}');
        }
        if (script.includes('return JSON.stringify(front())')) return ok(JSON.stringify(frontPid === 42 ? notes : spoof));
        if (script.includes('keystroke(text)')) return frontPid === 42 ? ok('ok') : exit(1, 'Error: FOCUS_MISMATCH');
        return exit(1, 'unexpected');
      };
      const d = createNativeOsComputerDriver({ platform: 'darwin', env: {}, runner, probeOnCreate: false });
      await d.probe();
      assert.equal(d.availability().available, true);
      const r = await d.run({ sessionId: 'm', targetApp: 'com.apple.Notes', appAllowlist: ['com.apple.Notes'], action: 'type', text: 'top secret', signal: new AbortController().signal });
      assert.equal(r.ok, true, r.summary);
      assert.equal(calls.find((c) => c.args[3]!.includes('keystroke(text)'))!.input, 'top secret');
      assert.equal(calls.some((c) => c.args.some((a) => a.includes('top secret'))), false, 'typed text never in argv');
      assert.ok(calls.every((c) => c.args[0] === '-l' && c.args[1] === 'JavaScript' && c.args[2] === '-e'));
      // Safari's window titled "Notes" is never treated as the Notes app: focus goes to the Notes pid.
      frontPid = 900;
      assert.equal((await d.run({ sessionId: 'm', targetApp: 'Notes', appAllowlist: ['Notes'], action: 'focus', signal: new AbortController().signal })).ok, true);
      assert.equal(frontPid, 42);
      const noAx = createNativeOsComputerDriver({ platform: 'darwin', env: {}, runner: async () => ok(JSON.stringify({ ax: false })), probeOnCreate: false });
      await noAx.probe();
      assert.equal(noAx.availability().available, false);
      assert.match(noAx.availability().reason, /Accessibility permission/);
    });

    await check('native-os (Windows UIA): absolute powershell.exe, -EncodedCommand constant script, params + text on stdin, foreground check; no desktop → unavailable', async () => {
      const calls: RecordedCall[] = [];
      let fg = '2002';
      const note = { id: '1001', pid: 10, processName: 'notepad', appId: 'notepad', altIds: [], title: 'x', bounds: { x: 0, y: 0, width: 640, height: 480 } };
      const other = { id: '2002', pid: 20, processName: 'chrome', appId: 'chrome', altIds: [], title: 'notepad', bounds: { x: 0, y: 0, width: 640, height: 480 } };
      const runner: NativeCommandRunner = async (file, args, o) => {
        calls.push({ file, args: [...args], ...(o.input !== undefined ? { input: o.input } : {}) });
        assert.equal(file, windowsPowerShellPath({ SystemRoot: 'C:\\Windows' }));
        const script = Buffer.from(args[args.indexOf('-EncodedCommand') + 1]!, 'base64').toString('utf16le');
        const p = JSON.parse(o.input ?? '{}') as Record<string, unknown>;
        if (script.includes('UserInteractive')) return ok(JSON.stringify({ interactive: true, desktop: true, uia: true }));
        if (script.includes('TreeScope]::Children')) return ok(JSON.stringify([note, other]));
        if (script.includes('SetForegroundWindow($h)')) {
          fg = String(p.hwnd);
          return ok('ok');
        }
        if (script.includes('$f = Front')) return ok(JSON.stringify(fg === '1001' ? note : other));
        if (script.includes('SendKeys]::SendWait')) return fg === String(p.hwnd) ? ok('ok') : exit(3, 'FOCUS_MISMATCH');
        return exit(1, 'unexpected');
      };
      const d = createNativeOsComputerDriver({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, runner, probeOnCreate: false });
      await d.probe();
      assert.equal(d.availability().available, true, d.availability().reason);
      const r = await d.run({ sessionId: 'w', targetApp: 'notepad.exe', appAllowlist: ['notepad.exe'], action: 'type', text: 'a+b (c)', signal: new AbortController().signal });
      assert.equal(r.ok, true, r.summary);
      const send = calls.filter((c) => Buffer.from(c.args.at(-1)!, 'base64').toString('utf16le').includes('SendWait')).at(-1)!;
      assert.deepEqual(JSON.parse(send.input!), { hwnd: '1001', keys: 'a{+}b {(}c{)}' });
      assert.equal(calls.some((c) => c.args.some((a) => a.includes('a+b'))), false, 'text never in argv');
      assert.ok(calls.every((c) => c.args.slice(0, 6).join(' ') === '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand'));
      assert.equal(escapeSendKeys('100%~'), '100{%}{~}');
      assert.equal(shortcutToSendKeys('ctrl+shift+s'), '^+s');
      assert.throws(() => shortcutToSendKeys('meta+r'));
      assert.equal(encodePowerShell('x'), Buffer.from('x', 'utf16le').toString('base64'));
      const noDesk = createNativeOsComputerDriver({ platform: 'win32', env: {}, runner: async () => ok(JSON.stringify({ interactive: true, desktop: false, uia: true })), probeOnCreate: false });
      await noDesk.probe();
      assert.equal(noDesk.availability().available, false);
      assert.match(noDesk.availability().reason, /interactive desktop/);
    });

    await check(`native-os REAL probe on this host (${process.platform}) is honest and drives the 501 gate`, async () => {
      const d = createNativeOsComputerDriver({ probeOnCreate: false });
      const av = await d.probe();
      console.log(`    (info) real probe: available=${av.available} backend=${av.backend} reason="${av.reason}"`);
      const mgr = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [], computerDriver: d });
      try {
        if (!av.available) {
          assert.throws(
            () => mgr.startSession({ controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['Calculator'] }),
            (e: unknown) => e instanceof TargetControllerError && e.statusCode === 501 && e.code === COMPUTER_DRIVER_UNAVAILABLE_CODE,
          );
        } else {
          assert.ok(mgr.startSession({ controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['Calculator'] }).grantId);
        }
        if (process.platform === 'linux' && !process.env.DISPLAY) assert.equal(av.available, false, 'headless Linux has no window bridge');
      } finally {
        mgr.dispose();
      }
    });

    await check('mock-verified is test-only (AGENT_OS_CONTROLLER_ALLOW_MOCK_DRIVERS=1) and always reported simulated', async () => {
      assert.equal(createComputerDriverFromEnv({ AGENT_OS_COMPUTER_DRIVER: 'mock-verified' }), undefined);
      const mock = createComputerDriverFromEnv({ AGENT_OS_COMPUTER_DRIVER: 'mock-verified', AGENT_OS_CONTROLLER_ALLOW_MOCK_DRIVERS: '1' })!;
      assert.equal(mock.kind, 'simulated');
      const mgr = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [], computerDriver: mock });
      try {
        const { session, grantId } = mgr.startSession({ controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['Calc'] });
        const r = await mgr.dispatchAction(session.sessionId, { controller: 'computer', action: 'focus', target: 'Calc', grantId });
        assert.equal(r.result.ok, false);
        assert.equal(r.result.outcome, 'simulated');
      } finally {
        mgr.dispose();
      }
      const native = createComputerDriverFromEnv({ AGENT_OS_COMPUTER_DRIVER: 'native-os' })!;
      assert.equal(native.kind, 'os');
      assert.ok(native.availability);
    });

    // ------------------------------------------------------------------ real Panel
    await check('REAL Panel (paired operator): native-os computer session → 501 without a host bridge; CDP browser actions over HTTP (ok, redirect refused)', async () => {
      const panel = await bootControllerPanel({
        env: {
          AGENT_OS_USER_DATA_DIR: join(root, 'panel-ud'),
          AGENT_OS_ACTIVE_WORKSPACE_DIR: join(root, 'panel-ws'),
          AGENT_OS_COMPUTER_DRIVER: 'native-os',
          AGENT_OS_BROWSER_CDP_URL: cdp.httpUrl,
          AGENT_OS_CONTROLLER_ALLOW_MOCK_DRIVERS: '',
        },
      });
      try {
        const av = await createNativeOsComputerDriver({ probeOnCreate: false }).probe();
        const comp = await panel.request('POST', '/api/controllers/session/start', { controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['gedit'] });
        if (!av.available) {
          assert.equal(comp.status, 501, comp.text);
          assert.equal(comp.json.code, COMPUTER_DRIVER_UNAVAILABLE_CODE);
        } else {
          assert.equal(comp.status, 201, comp.text);
        }
        console.log(`    (info) operator factor used: ${panel.operatorFactor()}`);
        const st = await panel.request('POST', '/api/controllers/session/start', { controllers: ['browser'], mode: 'native', targetBackend: 'local-os-sandbox', allowedOrigins: [ORIGIN] });
        assert.equal(st.status, 201, st.text);
        const sid = (st.json.session as { sessionId: string }).sessionId;
        const grantId = st.json.grantId as string;
        const act = (body: Record<string, unknown>) => panel.request('POST', `/api/controllers/session/${sid}/action`, { controller: 'browser', grantId, ...body });
        const nav = await act({ action: 'navigate', url: `${ORIGIN}/` });
        assert.equal(nav.status, 200, nav.text);
        assert.equal((nav.json.result as { outcome: string }).outcome, 'ok', nav.text);
        const typed = await act({ action: 'type', url: `${ORIGIN}/`, selector: '#name', text: 'Grace' });
        assert.equal((typed.json.result as { outcome: string }).outcome, 'ok', typed.text);
        const out = await act({ action: 'navigate', url: `${ORIGIN}/out` });
        assert.equal((out.json.result as { outcome: string }).outcome, 'failed', out.text);
        assert.ok(String((out.json.result as { summary: string }).summary).includes(BROWSER_REDIRECT_BLOCKED_CODE), out.text);
        assert.equal(cdp.httpPaths.includes('/json/list'), false, 'Panel never lists the user tabs');
        const created = cdp.targets().length;
        const kill = await panel.request('POST', `/api/controllers/session/${sid}/kill`, { inputSource: 'pointer' });
        assert.equal(kill.status, 200, kill.text);
        await new Promise((r) => setTimeout(r, 300));
        assert.ok(cdp.targets().length < created, 'Kill closed the session target');
      } finally {
        await panel.stop();
      }
    });
  } finally {
    await cdp.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  console.log(`\nverify-phase37-controller-drivers: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

void main();
