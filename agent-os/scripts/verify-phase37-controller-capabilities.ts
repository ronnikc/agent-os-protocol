// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Controller capability descriptor, Live Viewport per-action fields and Take Over benchmark
 * validity (`verify-phase37-controller-capabilities`).
 *
 *   1. Descriptor (in-process, real manager + real drivers at their injected seams): no drivers,
 *      the real CDP session driver against the loopback fake CDP browser (live after a probe,
 *      unavailable when unreachable or rejected), simulated drivers, the real native OS driver with
 *      no graphical session and without a screenshot tool, the real NOCA backend (configured vs
 *      not), an unconfigured Docker backend and a missing terminal sandbox.
 *   2. Real CDP driver: browser.type / select / assert (text present / absent) run in the session
 *      target with the always-on guard; Enter that submits to an off-allowlist URL is blocked.
 *   3. The pure Live Viewport builder (`apps/workbench-ui/src/lib/controller-actions.ts`): the full
 *      transition matrix (type → select → navigate → screenshot → assert; computer type → shortcut
 *      → inspect_tree → screenshot; terminal) with NO manual clearing, every body checked by the
 *      REAL controller validation (`previewAction`), and URL validation on every browser action.
 *   4. REAL Panel (two boots): `GET /api/controllers/capabilities` and
 *      `GET /api/controllers/session/:id/capabilities` (loopback guard, unknown query → 400,
 *      unknown session → 404, hosted → 403), the NOCA registration reflected in the descriptor,
 *      an unreachable CDP browser reported unavailable, and builder bodies dispatched end to end
 *      (type / select / assert pass + fail) through the Panel to the fake CDP browser.
 *   5. UI: `ControllerActionControls` rendered with React (`react-dom/server`) from real descriptors:
 *      disabled options, disabled Dispatch with `title` + `aria-describedby`, the capability kind;
 *      the Workbench toast (`toast.error`) renders in the `role="alert"` region and LiveViewport has
 *      no inline error banner.
 *   6. `benchmark-takeover --validate` reports every iteration valid, and the in-process benchmark
 *      refuses to time an idle controller (an invalid action never reaches the driver).
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { tsImport } from 'tsx/esm/api';
import { CredentialIsolatingProxy, createNocaBackendFromEnv } from '@agent-os/local-sandbox';
import {
  BROWSER_ASSERTION_FAILED_CODE,
  BROWSER_REDIRECT_BLOCKED_CODE,
  CONTROLLER_CAPABILITIES_SCHEMA,
  TargetControllerError,
  UnifiedTargetControllerManager,
  buildControllerStopTimingRecord,
  computeTakeoverBenchmarkStats,
  createCdpSessionBrowserDriver,
  createNativeOsComputerDriver,
  type BrowserDriver,
  type BrowserDriverRequest,
  type ComputerDriver,
  type ControllerCapability,
  type ControllerCapabilityDescriptor,
  type NativeCommandResult,
  type NativeCommandRunner,
  type TerminalExecutorFn,
} from '@agent-os/browser-tools';
import { ISOLATION_HOSTED_DENIED_CODE, handleIsolationRoutes } from './panel-routes/isolation-routes.js';
import { bootControllerPanel, startFakeCdpBrowser, type ControllerPanel, type FakeCdpBrowser } from './controller-test-harness.js';
import { measureInProcessTakeover } from './benchmark-takeover.js';
import { runWorkbenchUiBenchmark } from './benchmark-workbench-ui.js';
import {
  ACTIONS_BY_CONTROLLER,
  actionFields,
  buildControllerAction,
  validateBrowserUrl,
  writeField,
  type ActionDrafts,
  type ActionFieldName,
  type BackendCapabilityView,
  type ControllerCapabilityView,
  type ControllerKind,
} from '../../apps/workbench-ui/src/lib/controller-actions.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const WORKBENCH_TSCONFIG = join(REPO_ROOT, 'apps', 'workbench-ui', 'tsconfig.json');
const ORIGIN = 'https://app.example';
const EVIL = 'https://evil.example';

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

function pages(): FakeCdpBrowser['pages'] {
  return {
    [`${ORIGIN}/`]: {
      elements: [
        { tag: 'h1', id: 'title', text: 'Welcome to the app', box: { x: 0, y: 0, width: 300, height: 30 } },
        { tag: 'input', id: 'name', attrs: { type: 'text', name: 'fullname' }, box: { x: 10, y: 70, width: 200, height: 20 } },
        { tag: 'input', id: 'search', attrs: { type: 'search', name: 'q' }, box: { x: 10, y: 100, width: 200, height: 20 }, enterNavigatesTo: `${EVIL}/steal` },
        { tag: 'select', id: 'plan', box: { x: 10, y: 190, width: 200, height: 20 }, options: [{ value: 'free', label: 'Free' }, { value: 'team', label: 'Team' }] },
      ],
    },
    [`${ORIGIN}/next`]: { elements: [{ tag: 'h1', id: 'title', text: 'Next page', box: { x: 0, y: 0, width: 300, height: 30 } }] },
    [`${EVIL}/steal`]: { elements: [] },
  };
}

function breq(sessionId: string, action: BrowserDriverRequest['action'], url: string, extra: Partial<BrowserDriverRequest> = {}): BrowserDriverRequest {
  return { sessionId, action, url, allowedOrigins: [ORIGIN], signal: new AbortController().signal, ...extra };
}

const ok = (stdout = ''): NativeCommandResult => ({ exitCode: 0, signal: null, stdout: Buffer.from(stdout), stderr: '' });
const NOT_FOUND: NativeCommandResult = { exitCode: null, signal: null, stdout: Buffer.alloc(0), stderr: '', error: 'not_found' };

/** X11 host where window control works but no screenshot tool (`import`) or AT-SPI bridge is installed. */
const x11WithoutScreenshot: NativeCommandRunner = async (file, args) => {
  if (file === 'xdotool' && args[0] === 'version') return ok('xdotool version 3.20160805.1\n');
  if (file === 'xprop' && args[0] === '-root') return ok('_NET_ACTIVE_WINDOW(WINDOW): window id # 0x65\n');
  if (file === 'xdotool' && args[0] === 'getactivewindow') return ok('101\n');
  if (file === 'import') return NOT_FOUND;
  if (file === 'python3') return { exitCode: 1, signal: null, stdout: Buffer.alloc(0), stderr: 'ModuleNotFoundError: gi' };
  return { exitCode: 99, signal: null, stdout: Buffer.alloc(0), stderr: `unexpected ${file}` };
};

function cap(d: ControllerCapabilityDescriptor, backend: string, controller: ControllerKind): ControllerCapability {
  const b = d.backends.find((x) => x.targetBackend === backend);
  assert.ok(b, `backend ${backend} described`);
  const c = b.controllers.find((x) => x.controller === controller);
  assert.ok(c, `${backend}/${controller} described`);
  return c;
}

/** Every vocabulary action is listed; enabled ⇔ in `enabled`; every disabled action explains why. */
function assertActions(c: Pick<ControllerCapability, 'controller' | 'actions'>, enabled: readonly string[]): void {
  assert.deepEqual(c.actions.map((a) => a.action), [...ACTIONS_BY_CONTROLLER[c.controller]], `${c.controller}: full vocabulary in order`);
  for (const a of c.actions) {
    assert.equal(a.enabled, enabled.includes(a.action), `${c.controller}.${a.action} enabled=${String(enabled.includes(a.action))}`);
    if (!a.enabled) assert.ok(a.reason && a.reason.length > 10, `${c.controller}.${a.action} disabled with a reason`);
  }
}

const simulatedComputer: ComputerDriver = { kind: 'simulated', run: async () => ({ ok: true, summary: 'simulated' }) };
const simulatedBrowser: BrowserDriver = { kind: 'simulated', run: async () => ({ ok: true, summary: 'simulated' }) };
const simulatedTerminal: TerminalExecutorFn = async () => ({ exitCode: 0, signal: null, exitStatus: 'exited', timedOut: false, stdout: 'ok', stderr: '' });

/** Walk the builder like the UI does: fill only the chosen action's fields, never clear. */
function fill(drafts: ActionDrafts, controller: ControllerKind, action: string, values: Partial<Record<ActionFieldName, string>>): ActionDrafts {
  let next = drafts;
  for (const [name, value] of Object.entries(values) as Array<[ActionFieldName, string]>) next = writeField(next, controller, action, name, value);
  return next;
}

async function closedLoopbackPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function startNocaStub(): Promise<{ server: Server; url: string; hits: () => number }> {
  let hits = 0;
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    hits += 1;
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{"error":"stub"}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits: () => hits };
}

function runNode(args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    execFile(process.execPath, args, { cwd: REPO_ROOT, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
      resolveRun({ code, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(`\nverify-phase37-controller-capabilities — descriptor, per-action fields, disabled states, benchmark validity (${process.platform}/${process.arch})\n`);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aos-ctl-caps-')));
  const cdp = await startFakeCdpBrowser({ pages: pages() });
  const noca = await startNocaStub();
  const panels: ControllerPanel[] = [];
  try {
    // ---------------------------------------------------------------- 1. descriptor
    await check('Descriptor with no drivers: computer unavailable, browser recording-only (screenshot disabled), terminal unavailable, docker/noca not configured', () => {
      const m = new UnifiedTargetControllerManager({
        getTrustedSignerKeys: () => [],
        terminalSandboxStatus: { driver: 'unavailable', available: false, filesystemConfined: false, secretMasking: false, networkConfined: false, detail: 'bubblewrap (bwrap) is not installed' },
      });
      try {
        const d = m.describeCapabilities();
        assert.equal(d.schema, CONTROLLER_CAPABILITIES_SCHEMA);
        assert.deepEqual(d.backends.map((b) => b.targetBackend), ['local-os-sandbox', 'docker', 'noca-openshell']);
        const comp = cap(d, 'local-os-sandbox', 'computer');
        assert.equal(comp.kind, 'unavailable');
        assert.match(comp.reason ?? '', /AGENT_OS_COMPUTER_DRIVER/);
        assertActions(comp, []);
        const br = cap(d, 'local-os-sandbox', 'browser');
        assert.equal(br.kind, 'recording-only');
        assertActions(br, ['navigate', 'click', 'type', 'select', 'assert']);
        assert.match(br.actions.find((a) => a.action === 'screenshot')!.reason!, /nothing to capture/);
        const term = cap(d, 'local-os-sandbox', 'terminal');
        assert.equal(term.kind, 'unavailable');
        assert.match(term.reason ?? '', /bwrap\) is not installed/, 'the sandbox detail is the reason');
        assertActions(term, []);
        for (const b of ['docker', 'noca-openshell']) {
          const bd = d.backends.find((x) => x.targetBackend === b)!;
          assert.equal(bd.configured, false);
          assert.match(bd.reason!, b === 'docker' ? /AGENT_OS_CONTROLLER_DOCKER_ENABLED/ : /AGENT_OS_CONTROLLER_NOCA_ENDPOINT/);
          for (const c of bd.controllers) {
            assert.equal(c.kind, 'unavailable');
            assertActions(c, []);
          }
        }
      } finally {
        m.dispose();
      }
    });

    await check('Descriptor: real CDP driver is unavailable until probed, live after Browser.getVersion answers, unavailable when unreachable or rejected', async () => {
      const live = createCdpSessionBrowserDriver({ endpoint: cdp.httpUrl, settleMs: 30 });
      const deadPort = await closedLoopbackPort();
      const dead = createCdpSessionBrowserDriver({ endpoint: `http://127.0.0.1:${deadPort}`, settleMs: 30 });
      const rejected = createCdpSessionBrowserDriver({ endpoint: 'http://10.0.0.5:9222', settleMs: 30 });
      const managers = [live, dead, rejected].map((browserDriver) => new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [], browserDriver }));
      try {
        const before = cap(managers[0]!.describeCapabilities(), 'local-os-sandbox', 'browser');
        assert.equal(before.kind, 'unavailable', 'never assumed live before a probe');
        const versionCalls = cdp.count('Browser.getVersion');
        for (const m of managers) await m.refreshCapabilityProbes({ timeoutMs: 3_000 });
        assert.ok(cdp.count('Browser.getVersion') > versionCalls, 'the probe really spoke CDP to the browser');
        const l = cap(managers[0]!.describeCapabilities(), 'local-os-sandbox', 'browser');
        assert.equal(l.kind, 'live');
        assert.equal(l.driver, 'cdp');
        assertActions(l, ['navigate', 'click', 'type', 'select', 'assert', 'screenshot']);
        const u = cap(managers[1]!.describeCapabilities(), 'local-os-sandbox', 'browser');
        assert.equal(u.kind, 'unavailable');
        assert.match(u.reason ?? '', /^CDP browser unavailable: /);
        assertActions(u, []);
        const r = cap(managers[2]!.describeCapabilities(), 'local-os-sandbox', 'browser');
        assert.equal(r.kind, 'unavailable');
        assertActions(r, []);
        assert.equal(live.availability().available, true);
        assert.equal(dead.availability().available, false);
        assert.equal(rejected.availability().available, false);
      } finally {
        for (const m of managers) m.dispose();
        await Promise.all([live, dead, rejected].map((d) => d.dispose()));
      }
    });

    await check('Descriptor: simulated drivers are reported "simulated" (never live); session descriptor lists only the session controllers; unknown session → 404', () => {
      const m = new UnifiedTargetControllerManager({
        stateDir: join(root, 'sim'),
        getTrustedSignerKeys: () => [],
        computerDriver: simulatedComputer,
        browserDriver: simulatedBrowser,
        terminalExecutor: simulatedTerminal,
      });
      try {
        const d = m.describeCapabilities();
        for (const c of ['computer', 'browser', 'terminal'] as const) {
          const k = cap(d, 'local-os-sandbox', c);
          if (c === 'terminal') {
            assert.equal(k.kind, 'live', 'an injected terminal executor runs commands');
            continue;
          }
          assert.equal(k.kind, 'simulated');
          assert.match(k.reason!, /Simulated test driver/);
          assertActions(k, ACTIONS_BY_CONTROLLER[c]);
        }
        const s = m.startSession({ controllers: ['browser'], mode: 'native', targetBackend: 'local-os-sandbox', allowedOrigins: [ORIGIN] });
        const sd = m.describeSessionCapabilities(s.session.sessionId);
        assert.equal(sd.schema, CONTROLLER_CAPABILITIES_SCHEMA);
        assert.equal(sd.sessionId, s.session.sessionId);
        assert.equal(sd.targetBackend, 'local-os-sandbox');
        assert.deepEqual(sd.controllers.map((c) => c.controller), ['browser']);
        assert.throws(() => m.describeSessionCapabilities('tcs_missing'), (e: unknown) => e instanceof TargetControllerError && e.statusCode === 404);
      } finally {
        m.dispose();
      }
    });

    await check('Descriptor: real native OS driver — no graphical session → unavailable with its reason; no screenshot tool → live with screenshot disabled', async () => {
      const headless = createNativeOsComputerDriver({ platform: 'linux', env: {}, probeOnCreate: false });
      await headless.probe();
      const noShot = createNativeOsComputerDriver({ platform: 'linux', env: { DISPLAY: ':99' }, runner: x11WithoutScreenshot, readTextFile: async () => 'gedit\n', probeOnCreate: false });
      await noShot.probe();
      const m1 = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [], computerDriver: headless });
      const m2 = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [], computerDriver: noShot });
      try {
        const u = cap(m1.describeCapabilities(), 'local-os-sandbox', 'computer');
        assert.equal(u.kind, 'unavailable');
        assert.match(u.reason!, /OS computer driver unavailable on this host: No graphical session \(DISPLAY is not set\)/);
        assert.match(u.driver, /^native-os/);
        assertActions(u, []);
        const l = cap(m2.describeCapabilities(), 'local-os-sandbox', 'computer');
        assert.equal(l.kind, 'live');
        assertActions(l, ['inspect_tree', 'focus', 'click', 'type', 'shortcut', 'submit', 'delete']);
        assert.match(l.actions.find((a) => a.action === 'screenshot')!.reason!, /No window screenshot tool/);
        assert.match(l.reason ?? '', /element names are not available/, 'the coordinate-only limitation is stated');
      } finally {
        m1.dispose();
        m2.dispose();
      }
    });

    await check('Descriptor: real NOCA backend registration → configured, terminal live inside the backend, computer unavailable, browser recording-only; no network call to describe it', () => {
      const backend = createNocaBackendFromEnv({ AGENT_OS_CONTROLLER_NOCA_ENDPOINT: noca.url, AGENT_OS_CONTROLLER_NOCA_ALLOW_LOOPBACK: '1' });
      assert.ok(backend, 'a loopback NOCA endpoint is accepted with the explicit loopback opt-in');
      assert.equal(createNocaBackendFromEnv({ AGENT_OS_CONTROLLER_NOCA_ENDPOINT: noca.url }), undefined, 'loopback refused without the opt-in');
      const hitsBefore = noca.hits();
      const m = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [], backends: { 'noca-openshell': backend } });
      try {
        const d = m.describeCapabilities();
        const b = d.backends.find((x) => x.targetBackend === 'noca-openshell')!;
        assert.equal(b.configured, true);
        assert.equal(b.reason, null);
        const t = cap(d, 'noca-openshell', 'terminal');
        assert.equal(t.kind, 'live');
        assert.equal(t.driver, 'noca-openshell');
        assert.match(t.reason!, /never on the host/);
        const c = cap(d, 'noca-openshell', 'computer');
        assert.equal(c.kind, 'unavailable');
        assert.match(c.reason!, /no computer driver/);
        const br = cap(d, 'noca-openshell', 'browser');
        assert.equal(br.kind, 'recording-only');
        assert.equal(br.actions.find((a) => a.action === 'screenshot')!.enabled, false);
        assert.equal(d.backends.find((x) => x.targetBackend === 'docker')!.configured, false, 'docker stays unconfigured');
        assert.equal(noca.hits(), hitsBefore, 'describing a backend never contacts it');
      } finally {
        m.dispose();
      }
    });

    // ---------------------------------------------------------------- 2. CDP type/select/assert
    await check('Real CDP driver: type, select and assert (text present / absent) run in the session target; Enter that submits off-allowlist → BROWSER_REDIRECT_BLOCKED', async () => {
      const d = createCdpSessionBrowserDriver({ endpoint: cdp.browserWsUrl, settleMs: 60 });
      try {
        assert.equal((await d.run(breq('ui', 'navigate', `${ORIGIN}/`))).ok, true);
        const tid = d.ownedTargets()[0]!.targetId;
        const typed = await d.run(breq('ui', 'type', `${ORIGIN}/`, { selector: '#name', text: 'Ada Lovelace' }));
        assert.equal(typed.ok, true, typed.summary);
        assert.equal(cdp.target(tid)!.doc.querySelector('#name')!.value, 'Ada Lovelace');
        const sel = await d.run(breq('ui', 'select', `${ORIGIN}/`, { selector: '#plan', text: 'Team' }));
        assert.equal(sel.ok, true, sel.summary);
        assert.equal(cdp.target(tid)!.doc.querySelector('#plan')!.value, 'team');
        const pass = await d.run(breq('ui', 'assert', `${ORIGIN}/`, { selector: '#title', text: 'Welcome' }));
        assert.equal(pass.ok, true, pass.summary);
        assert.match(pass.summary, /contains the expected 7 chars of text/);
        assert.equal(pass.summary.includes('Welcome'), false, 'expected text is not echoed into the summary');
        const fail = await d.run(breq('ui', 'assert', `${ORIGIN}/`, { selector: '#title', text: 'Goodbye' }));
        assert.equal(fail.ok, false);
        assert.equal(fail.code, BROWSER_ASSERTION_FAILED_CODE);
        const presence = await d.run(breq('ui', 'assert', `${ORIGIN}/`, { selector: '#title' }));
        assert.equal(presence.ok, true, presence.summary);
        const off = await d.run(breq('ui', 'assert', `${EVIL}/steal`, { selector: '#title', text: 'x' }));
        assert.equal(off.ok, false, 'assert on an off-allowlist URL never navigates there');
        assert.equal(cdp.target(tid)!.url.startsWith(EVIL), false);
        const submit = await d.run(breq('ui', 'type', `${ORIGIN}/`, { selector: '#search', text: 'q\n' }));
        assert.equal(submit.code, BROWSER_REDIRECT_BLOCKED_CODE, submit.summary);
        assert.equal(cdp.target(tid)!.url.startsWith(EVIL), false, 'never left the allowlist');
        assert.ok(d.ownedTargets()[0]!.fetchGuard, 'the always-on Document guard is installed');
      } finally {
        await d.dispose();
      }
    });

    // ---------------------------------------------------------------- 3. builder matrix
    await check('Builder: full transition matrix with no clearing — each body has exactly the accepted fields and passes the REAL controller validation', () => {
      const m = new UnifiedTargetControllerManager({
        stateDir: join(root, 'matrix'),
        getTrustedSignerKeys: () => [],
        computerDriver: simulatedComputer,
        browserDriver: simulatedBrowser,
        terminalExecutor: simulatedTerminal,
      });
      try {
        const bs = m.startSession({ controllers: ['browser'], mode: 'native', targetBackend: 'local-os-sandbox', allowedOrigins: [ORIGIN] }).session.sessionId;
        const cs = m.startSession({ controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['gedit'] }).session.sessionId;
        const ts = m.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox', terminalRoot: root }).session.sessionId;
        const ctx = { allowedOrigins: [ORIGIN], appAllowlist: ['gedit'] };
        let drafts: ActionDrafts = {};
        const steps: Array<{ c: ControllerKind; a: string; sid: string; set: Partial<Record<ActionFieldName, string>>; keys: string[] }> = [
          { c: 'browser', a: 'type', sid: bs, set: { url: `${ORIGIN}/`, selector: '#name', text: 'Ada ' }, keys: ['action', 'controller', 'selector', 'text', 'url'] },
          { c: 'browser', a: 'select', sid: bs, set: { selector: '#plan', text: 'Team' }, keys: ['action', 'controller', 'selector', 'text', 'url'] },
          { c: 'browser', a: 'navigate', sid: bs, set: {}, keys: ['action', 'controller', 'url'] },
          { c: 'browser', a: 'screenshot', sid: bs, set: {}, keys: ['action', 'controller', 'url'] },
          { c: 'browser', a: 'assert', sid: bs, set: {}, keys: ['action', 'controller', 'url'] },
          { c: 'browser', a: 'assert', sid: bs, set: { selector: 'h1', text: 'Welcome' }, keys: ['action', 'controller', 'selector', 'text', 'url'] },
          { c: 'browser', a: 'click', sid: bs, set: { selector: '#next' }, keys: ['action', 'controller', 'selector', 'url'] },
          { c: 'browser', a: 'type', sid: bs, set: {}, keys: ['action', 'controller', 'selector', 'text', 'url'] },
          { c: 'computer', a: 'type', sid: cs, set: { target: 'gedit', text: 'hello' }, keys: ['action', 'controller', 'target', 'text'] },
          { c: 'computer', a: 'shortcut', sid: cs, set: { shortcut: 'ctrl+b' }, keys: ['action', 'controller', 'shortcut', 'target'] },
          { c: 'computer', a: 'inspect_tree', sid: cs, set: {}, keys: ['action', 'controller', 'target'] },
          { c: 'computer', a: 'screenshot', sid: cs, set: {}, keys: ['action', 'controller', 'target'] },
          { c: 'computer', a: 'click', sid: cs, set: { selector: '40,20' }, keys: ['action', 'controller', 'selector', 'target'] },
          { c: 'computer', a: 'focus', sid: cs, set: {}, keys: ['action', 'controller', 'target'] },
          { c: 'terminal', a: 'exec', sid: ts, set: { command: 'git', args: 'status  --short' }, keys: ['action', 'args', 'command', 'controller'] },
        ];
        for (const st of steps) {
          drafts = fill(drafts, st.c, st.a, st.set);
          const built = buildControllerAction(st.c, st.a, drafts, ctx);
          assert.ok(built.ok, `${st.c}.${st.a}: ${built.ok ? '' : built.errors.join('; ')}`);
          assert.deepEqual(Object.keys(built.input).sort(), st.keys, `${st.c}.${st.a} sends only its accepted fields`);
          const preview = m.previewAction(st.sid, built.input);
          assert.equal(preview.controller, st.c);
          assert.equal(preview.action, st.a);
        }
        // Per-action drafts: type text 'Ada ' (verbatim, untrimmed) survived the select/assert detour.
        const back = buildControllerAction('browser', 'type', drafts, ctx);
        assert.ok(back.ok);
        assert.equal(back.input.text, 'Ada ');
        assert.equal(back.input.selector, '#name');
        const term = buildControllerAction('terminal', 'exec', drafts, ctx);
        assert.ok(term.ok);
        assert.deepEqual(term.input.args, ['status', '--short']);
        // The pre-fix shape (every field sent) is rejected by the real controller: this is what the builder prevents.
        assert.throws(
          () => m.previewAction(bs, { controller: 'browser', action: 'screenshot', url: `${ORIGIN}/`, selector: '#name', text: 'Ada' }),
          (e: unknown) => e instanceof TargetControllerError && /text is not valid for browser\.screenshot/.test(e.message),
        );
        assert.throws(
          () => m.previewAction(cs, { controller: 'computer', action: 'inspect_tree', target: 'gedit', text: 'hello' }),
          (e: unknown) => e instanceof TargetControllerError && /text is only valid for computer\.type/.test(e.message),
        );
      } finally {
        m.dispose();
      }
    });

    await check('Builder: URL validated on every browser action; required fields, allowlisted app and single-binary command enforced; unknown action refused', () => {
      for (const a of ACTIONS_BY_CONTROLLER.browser) {
        const base = fill({}, 'browser', a, { selector: '#x', text: 'v' });
        for (const [url, re] of [
          ['', /URL is required for browser\./],
          ['   ', /URL is required for browser\./],
          ['app.example/', /not an absolute URL/],
          ['http://app.example/', /https/],
          ['https://user:pw@app.example/', /credentials/],
          [`${EVIL}/`, /not one of this session/],
        ] as Array<[string, RegExp]>) {
          const r = buildControllerAction('browser', a, fill(base, 'browser', a, { url }), { allowedOrigins: [ORIGIN] });
          assert.equal(r.ok, false, `browser.${a} with ${JSON.stringify(url)}`);
          assert.ok(!r.ok && r.errors.some((e) => re.test(e)), `browser.${a} ${JSON.stringify(url)}: ${!r.ok ? r.errors.join('; ') : ''}`);
        }
      }
      assert.equal(validateBrowserUrl(`${ORIGIN}/path?q=1`, [ORIGIN]), null);
      assert.match(validateBrowserUrl('', [ORIGIN]) ?? '', /Enter the page URL/);
      const noSel = buildControllerAction('browser', 'click', fill({}, 'browser', 'click', { url: `${ORIGIN}/` }), { allowedOrigins: [ORIGIN] });
      assert.ok(!noSel.ok && noSel.errors.some((e) => /CSS selector is required for browser\.click/.test(e)));
      const noText = buildControllerAction('browser', 'select', fill({}, 'browser', 'select', { url: `${ORIGIN}/`, selector: '#plan' }), { allowedOrigins: [ORIGIN] });
      assert.ok(!noText.ok && noText.errors.some((e) => /required for browser\.select/.test(e)));
      const app = buildControllerAction('computer', 'focus', fill({}, 'computer', 'focus', { target: 'firefox' }), { appAllowlist: ['gedit'] });
      assert.ok(!app.ok && app.errors.some((e) => /app allowlist/.test(e)));
      const cmd = buildControllerAction('terminal', 'exec', fill({}, 'terminal', 'exec', { command: 'git status' }));
      assert.ok(!cmd.ok && cmd.errors.some((e) => /single binary/.test(e)));
      assert.equal(buildControllerAction('browser', 'inspect', {}).ok, false);
      assert.deepEqual(actionFields('computer', 'inspect_tree').map((f) => f.name), ['target']);
      assert.deepEqual(actionFields('browser', 'screenshot').map((f) => f.name), ['url']);
    });

    // ---------------------------------------------------------------- 4. real Panel
    const nocaEnv = { AGENT_OS_CONTROLLER_NOCA_ENDPOINT: noca.url, AGENT_OS_CONTROLLER_NOCA_ALLOW_LOOPBACK: '1' };
    const panelA = await bootControllerPanel({
      env: {
        AGENT_OS_USER_DATA_DIR: join(root, 'ud-a'),
        AGENT_OS_ACTIVE_WORKSPACE_DIR: root,
        AGENT_OS_BROWSER_CDP_URL: cdp.httpUrl,
        AGENT_OS_COMPUTER_DRIVER: 'native-os',
        DISPLAY: '',
        WAYLAND_DISPLAY: '',
        AGENT_OS_CONTROLLER_DOCKER_ENABLED: '',
        ...nocaEnv,
      },
    });
    panels.push(panelA);
    assert.equal(await panelA.pair(), true, 'operator paired');
    let descA: ControllerCapabilityDescriptor | null = null;

    await check('Panel GET /api/controllers/capabilities: CDP live, NOCA registered (terminal live, computer unavailable), docker not configured, native computer honest', async () => {
      const r = await panelA.request('GET', '/api/controllers/capabilities');
      assert.equal(r.status, 200, r.text);
      descA = r.json as unknown as ControllerCapabilityDescriptor;
      assert.equal(descA.schema, CONTROLLER_CAPABILITIES_SCHEMA);
      const br = cap(descA, 'local-os-sandbox', 'browser');
      assert.equal(br.kind, 'live', 'probe answered by the loopback CDP browser');
      assertActions(br, ['navigate', 'click', 'type', 'select', 'assert', 'screenshot']);
      const comp = cap(descA, 'local-os-sandbox', 'computer');
      if (process.platform === 'linux') {
        assert.equal(comp.kind, 'unavailable', 'no graphical session in this Panel');
        assert.match(comp.reason!, /No graphical session/);
      }
      if (comp.kind === 'unavailable') assertActions(comp, []);
      else assert.equal(comp.kind, 'live');
      const term = cap(descA, 'local-os-sandbox', 'terminal');
      assert.ok(term.kind === 'live' || (term.kind === 'unavailable' && !!term.reason), `terminal ${term.kind}: ${String(term.reason)}`);
      const nb = descA.backends.find((b) => b.targetBackend === 'noca-openshell')!;
      assert.equal(nb.configured, true, 'AGENT_OS_CONTROLLER_NOCA_ENDPOINT registration reflected');
      assert.equal(cap(descA, 'noca-openshell', 'terminal').kind, 'live');
      assert.equal(cap(descA, 'noca-openshell', 'computer').kind, 'unavailable');
      assert.equal(cap(descA, 'noca-openshell', 'browser').kind, 'recording-only');
      const db = descA.backends.find((b) => b.targetBackend === 'docker')!;
      assert.equal(db.configured, false);
      assert.match(db.reason!, /AGENT_OS_CONTROLLER_DOCKER_ENABLED/);
    });

    await check('Panel capability routes: foreign Host / Origin → 403, query parameters → 400, unknown session → 404, errors as { error, code }', async () => {
      for (const h of [{ Host: 'evil.example.com' }, { Origin: 'https://evil.example.com' }] as Array<Record<string, string>>) {
        const r = await panelA.unpaired('GET', '/api/controllers/capabilities', undefined, h);
        assert.equal(r.status, 403, `${JSON.stringify(h)} → ${r.status}`);
        assert.equal(r.json.code, 'ISOLATION_LOOPBACK_REQUIRED');
      }
      const q = await panelA.request('GET', '/api/controllers/capabilities?refresh=1');
      assert.equal(q.status, 400);
      assert.equal(q.json.code, 'ISOLATION_INVALID_REQUEST');
      assert.equal(typeof q.json.error, 'string');
      const nf = await panelA.request('GET', '/api/controllers/session/tcs_missing/capabilities');
      assert.equal(nf.status, 404);
      assert.equal(nf.json.code, 'CONTROLLER_SESSION_NOT_FOUND');
      const bad = await panelA.request('GET', '/api/controllers/session/bad.id/capabilities');
      assert.equal(bad.status, 400);
    });

    await check('Hosted surface → 403 ISOLATION_HOSTED_DENIED on both capability routes', async () => {
      const controllers = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [] });
      const proxy = new CredentialIsolatingProxy();
      const captured: Array<{ status: number; body: Record<string, unknown> }> = [];
      for (const path of ['/api/controllers/capabilities', '/api/controllers/session/tcs_x/capabilities']) {
        const handled = await handleIsolationRoutes(
          {
            req: { headers: { host: '127.0.0.1:4800' }, method: 'GET' } as unknown as IncomingMessage,
            res: {} as ServerResponse,
            url: new URL(`http://127.0.0.1:4800${path}`),
            path,
            method: 'GET',
            parseBody: async () => ({}),
            sendJson: (_res, data, status) => captured.push({ status: status ?? 200, body: data as Record<string, unknown> }),
            isAllowedLocalMutation: () => true,
            matchRoute: () => null,
            broadcastWs: () => {},
          },
          { getSurface: () => 'hosted', getActiveWorkspaceDir: () => root, proxy, controllers },
        );
        assert.equal(handled, true);
      }
      assert.equal(captured.length, 2);
      for (const c of captured) {
        assert.equal(c.status, 403);
        assert.equal(c.body.code, ISOLATION_HOSTED_DENIED_CODE);
      }
      controllers.dispose();
    });

    await check('Panel end to end: session descriptor before the first action; builder bodies (type / select / assert pass + fail / screenshot) dispatched to the CDP browser', async () => {
      const st = await panelA.request('POST', '/api/controllers/session/start', {
        controllers: ['browser'],
        mode: 'native',
        targetBackend: 'local-os-sandbox',
        allowedOrigins: [ORIGIN],
        optInScreenshots: true,
      });
      assert.equal(st.status, 201, st.text);
      const sid = (st.json.session as { sessionId: string }).sessionId;
      const grantId = st.json.grantId as string;
      const sc = await panelA.request('GET', `/api/controllers/session/${sid}/capabilities`);
      assert.equal(sc.status, 200, sc.text);
      assert.equal(sc.json.sessionId, sid);
      const controllers = sc.json.controllers as ControllerCapabilityView[];
      assert.deepEqual(controllers.map((c) => c.controller), ['browser']);
      assert.equal(controllers[0]!.kind, 'live');
      const ctx = { allowedOrigins: [ORIGIN] };
      let drafts: ActionDrafts = {};
      const send = async (action: string, set: Partial<Record<ActionFieldName, string>>) => {
        drafts = fill(drafts, 'browser', action, set);
        const built = buildControllerAction('browser', action, drafts, ctx);
        assert.ok(built.ok, `browser.${action}: ${built.ok ? '' : built.errors.join('; ')}`);
        return panelA.request('POST', `/api/controllers/session/${sid}/action`, { ...built.input, grantId });
      };
      const outcome = (r: { status: number; json: Record<string, unknown>; text: string }) => {
        assert.equal(r.status, 200, r.text);
        return (r.json.result as { outcome: string; summary: string });
      };
      assert.equal(outcome(await send('navigate', { url: `${ORIGIN}/` })).outcome, 'ok');
      assert.equal(outcome(await send('type', { selector: '#name', text: 'Grace' })).outcome, 'ok');
      assert.equal(outcome(await send('select', { selector: '#plan', text: 'Team' })).outcome, 'ok');
      assert.equal(outcome(await send('assert', { selector: '#title', text: 'Welcome' })).outcome, 'ok');
      const failed = outcome(await send('assert', { text: 'Goodbye' }));
      assert.equal(failed.outcome, 'failed');
      assert.match(failed.summary, new RegExp(BROWSER_ASSERTION_FAILED_CODE));
      assert.equal(outcome(await send('screenshot', {})).outcome, 'ok', 'screenshot after assert carries no stale text');
      const page = cdp
        .targets()
        .map((t) => cdp.target(t.targetId))
        .find((t) => t !== null && t.url === `${ORIGIN}/` && t.doc.querySelector('#name')?.value === 'Grace');
      assert.ok(page, 'the type reached the browser');
      assert.equal(page.doc.querySelector('#plan')!.value, 'team');
      const killed = await panelA.request('POST', `/api/controllers/session/${sid}/kill`, {});
      assert.equal(killed.status, 200, killed.text);
    });

    const deadPort = await closedLoopbackPort();
    const panelB = await bootControllerPanel({
      env: {
        AGENT_OS_USER_DATA_DIR: join(root, 'ud-b'),
        AGENT_OS_ACTIVE_WORKSPACE_DIR: root,
        AGENT_OS_BROWSER_CDP_URL: `http://127.0.0.1:${deadPort}`,
        AGENT_OS_COMPUTER_DRIVER: '',
        AGENT_OS_CONTROLLER_NOCA_ENDPOINT: '',
        AGENT_OS_CONTROLLER_DOCKER_ENABLED: '',
      },
    });
    panels.push(panelB);

    await check('Panel without NOCA and with an unreachable CDP browser: browser unavailable with the reason, NOCA not configured, computer unavailable', async () => {
      const r = await panelB.request('GET', '/api/controllers/capabilities');
      assert.equal(r.status, 200, r.text);
      const d = r.json as unknown as ControllerCapabilityDescriptor;
      const br = cap(d, 'local-os-sandbox', 'browser');
      assert.equal(br.kind, 'unavailable');
      assert.match(br.reason!, /^CDP browser unavailable: /);
      assertActions(br, []);
      const comp = cap(d, 'local-os-sandbox', 'computer');
      assert.equal(comp.kind, 'unavailable');
      assert.match(comp.reason!, /AGENT_OS_COMPUTER_DRIVER/);
      const nb = d.backends.find((b) => b.targetBackend === 'noca-openshell')!;
      assert.equal(nb.configured, false);
      assert.match(nb.reason!, /AGENT_OS_CONTROLLER_NOCA_ENDPOINT/);
    });

    // ---------------------------------------------------------------- 5. UI disabled states + toast
    const controlsMod = (await tsImport(pathToFileURL(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'ControllerActionControls.tsx')).href, {
      parentURL: import.meta.url,
      tsconfig: WORKBENCH_TSCONFIG,
    })) as { ControllerActionControls: (p: Record<string, unknown>) => unknown };
    const noop = () => {};
    const render = (props: Record<string, unknown>): string =>
      renderToStaticMarkup(
        createElement(controlsMod.ControllerActionControls as never, {
          idPrefix: 'lv',
          controllers: ['browser'],
          controller: 'browser',
          action: 'navigate',
          drafts: {},
          capabilities: {},
          allowedOrigins: [ORIGIN],
          appAllowlist: [],
          sessionBlock: null,
          loading: false,
          saving: false,
          onControllerChange: noop,
          onActionChange: noop,
          onFieldChange: noop,
          onDispatch: noop,
          ...props,
        }),
      );
    const dispatchButton = (html: string): string => /<button[^>]*data-testid="controller-action-dispatch"[^>]*>/.exec(html)?.[0] ?? '';
    const optionTag = (html: string, action: string): string => new RegExp(`<option[^>]*data-action="${action}"[^>]*>[^<]*`).exec(html)?.[0] ?? '';
    const capsNoDriver = new UnifiedTargetControllerManager({ getTrustedSignerKeys: () => [] });
    const descNoDriver = capsNoDriver.describeCapabilities() as unknown as { backends: BackendCapabilityView[] };
    capsNoDriver.dispose();
    const recordingOnly = descNoDriver.backends[0]!.controllers.find((c) => c.controller === 'browser')!;
    const computerUnavailable = descNoDriver.backends[0]!.controllers.find((c) => c.controller === 'computer')!;
    const urlDrafts = fill({}, 'browser', 'navigate', { url: `${ORIGIN}/` });

    await check('UI: capabilities not loaded → every action disabled, Dispatch disabled with title + aria-describedby (fail closed)', () => {
      const html = render({ capabilities: { browser: null }, drafts: urlDrafts });
      assert.match(html, /data-capability-kind="unknown"/);
      const btn = dispatchButton(html);
      assert.match(btn, / disabled=""/);
      assert.match(btn, /aria-describedby="lv-blocked"/);
      assert.match(btn, /title="Checking what this backend can really do/);
      assert.match(html, /<p id="lv-blocked"[^>]*>Checking what this backend can really do/);
      for (const a of ACTIONS_BY_CONTROLLER.browser) assert.match(optionTag(html, a), /data-enabled="false"/);
    });

    await check('UI: recording-only browser — kind shown before the first action, screenshot option disabled, valid navigate enabled, screenshot selected → disabled with its reason', () => {
      const html = render({ capabilities: { browser: recordingOnly }, drafts: urlDrafts });
      assert.match(html, /<p id="lv-capability"[^>]*data-capability-kind="recording-only"[^>]*>.*Recording only — nothing executes/);
      assert.match(optionTag(html, 'screenshot'), / disabled=""/);
      assert.match(optionTag(html, 'screenshot'), /screenshot \(unavailable\)/);
      assert.doesNotMatch(optionTag(html, 'navigate'), / disabled=""/);
      const ok = dispatchButton(html);
      assert.doesNotMatch(ok, / disabled=""/, 'a valid navigate on a recording-only browser can be dispatched (it is recorded)');
      assert.doesNotMatch(ok, /aria-describedby/);
      const shot = render({ capabilities: { browser: recordingOnly }, drafts: urlDrafts, action: 'screenshot' });
      const btn = dispatchButton(shot);
      assert.match(btn, / disabled=""/);
      assert.match(btn, /aria-describedby="lv-blocked"/);
      assert.match(btn, /title="No browser is attached, so there is nothing to capture/);
      assert.match(shot, /data-testid="controller-action-blocked">No browser is attached/);
    });

    await check('UI: unavailable computer — reason shown, every action option disabled; invalid URL → Dispatch disabled and described by the error list; session block wins', () => {
      const comp = render({ controllers: ['computer'], controller: 'computer', action: 'inspect_tree', capabilities: { computer: computerUnavailable }, appAllowlist: ['gedit'] });
      assert.match(comp, /data-capability-kind="unavailable"[^>]*>.*Unavailable — No OS accessibility driver is configured/);
      for (const a of ACTIONS_BY_CONTROLLER.computer) assert.match(optionTag(comp, a), /data-enabled="false"/);
      assert.match(dispatchButton(comp), / disabled=""/);
      const liveBrowser: ControllerCapabilityView = { ...recordingOnly, kind: 'live', driver: 'cdp', reason: null, actions: recordingOnly.actions.map((a) => ({ ...a, enabled: true, reason: null })) };
      const badUrl = render({ capabilities: { browser: liveBrowser }, drafts: fill({}, 'browser', 'navigate', { url: 'http://app.example/' }) });
      const btn = dispatchButton(badUrl);
      assert.match(btn, / disabled=""/);
      assert.match(btn, /aria-describedby="lv-errors"/);
      assert.match(badUrl, /<ul id="lv-errors"[^>]*><li>The URL must use https\.<\/li>/);
      const fieldsOnly = render({ capabilities: { browser: liveBrowser }, drafts: urlDrafts, action: 'screenshot' });
      assert.doesNotMatch(fieldsOnly, /name="text"|name="selector"/, 'screenshot renders only its own fields');
      const blocked = render({ capabilities: { browser: liveBrowser }, drafts: urlDrafts, sessionBlock: 'Human Take Over is active.' });
      assert.match(dispatchButton(blocked), / disabled=""[^>]*title="Human Take Over is active\."/);
    });

    await check('UI: errors use the Workbench toast — toast.error renders in the role="alert" region; LiveViewport has no inline error banner', async () => {
      const toastMod = (await tsImport(pathToFileURL(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'components', 'Toast.tsx')).href, {
        parentURL: import.meta.url,
        tsconfig: WORKBENCH_TSCONFIG,
      })) as { toast: { error: (m: unknown) => number; dismiss: (id: number) => void }; Toaster: () => unknown };
      const id = toastMod.toast.error('Dispatch failed: BROWSER_ASSERTION_FAILED');
      const html = renderToStaticMarkup(createElement(toastMod.Toaster as never));
      assert.match(html, /<div role="alert" aria-live="assertive"[^>]*>.*Dispatch failed: BROWSER_ASSERTION_FAILED/);
      toastMod.toast.dismiss(id);
      const src = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'LiveViewport.tsx'), 'utf8');
      assert.match(src, /import \{ toast \} from '\.\.\/components\/Toast'/);
      assert.ok((src.match(/toast\.error\(/g) ?? []).length >= 8, 'action, session and capability failures are toasted');
      assert.doesNotMatch(src, /errorMsg|setErrorMsg/, 'the inline error banner state is gone');
      assert.match(src, /<ControllerActionControls/);
      assert.doesNotMatch(src, /ACTIONS_BY_CONTROLLER\s*[:=]/, 'no local action table: the pure module is the single source');
    });

    // ---------------------------------------------------------------- 6. benchmark validity
    await check('benchmark-takeover refuses to time an idle controller: an invalid action never reaches the driver → throws', async () => {
      await assert.rejects(
        measureInProcessTakeover({ controller: 'computer', iterations: 1, action: { controller: 'computer', action: 'inspect', target: 'Notepad' } }),
        /driver was never entered — the controller is idle/,
      );
      await assert.rejects(
        measureInProcessTakeover({ controller: 'terminal', iterations: 1, action: { controller: 'terminal', action: 'exec', command: 'node', args: ['-e', '1'] } }),
        /driver was never entered/,
        'a policy-denied command is caught, not swallowed',
      );
      const okRun = await measureInProcessTakeover({ controller: 'browser', iterations: 3 });
      assert.equal(okRun.validity.driverEntries, 3);
      assert.equal(okRun.validity.interruptions, 3);
    });

    await check('benchmark-takeover --validate --json: every section valid (driver entered, interrupted, refused after ack, remote ack checked)', async () => {
      const r = await runNode([join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(REPO_ROOT, 'agent-os', 'scripts', 'benchmark-takeover.ts'), '--validate', '--json'], 300_000);
      assert.equal(r.code, 0, `exit ${r.code}: ${r.stderr.slice(-2000)}`);
      const out = JSON.parse(r.stdout) as {
        validate: boolean;
        budgetPassed: boolean;
        validityProblems: string[];
        validities: Array<{ section: string; controller: string; iterations: number; driverEntries: number; interruptions: number; remoteAckChecked: number }>;
        rows: Array<{ section: string; metric: string; driverClass: string }>;
      };
      assert.equal(out.validate, true);
      assert.equal(out.budgetPassed, false, 'A validation smoke run is not a measured budget pass');
      assert.deepEqual(out.validityProblems, []);
      const ids = out.validities.map((v) => `${v.section}/${v.controller}`).sort();
      assert.deepEqual(ids, ['http/browser', 'http/terminal', 'in-process/browser', 'in-process/computer', 'in-process/terminal', 'remote/terminal']);
      for (const v of out.validities) {
        assert.ok(v.iterations >= 1);
        assert.equal(v.driverEntries, v.iterations);
        assert.equal(v.interruptions, v.iterations);
        assert.equal(v.remoteAckChecked, v.iterations);
      }
      for (const metric of ['local-suspension', 'last-permitted-dispatch', 'remote-ack']) {
        assert.ok(out.rows.some((row) => row.metric === metric), `${metric} recorded separately`);
      }
      assert.ok(out.rows.filter((row) => row.section === 'in-process').every((row) => /simulated/.test(row.driverClass)), 'simulated drivers labelled');
      assert.ok(out.rows.some((row) => row.section === 'remote' && /fake docker CLI/.test(row.driverClass)), 'simulated remote labelled');
    });

    await check('37.6.11-1/-2: stop timing keeps unknown remote completion pending & benchmark stats separate warmup vs measured p50/p95/max', () => {
      const pending = buildControllerStopTimingRecord({
        sessionId: 'ts_37611',
        dispatchEpoch: 4,
        requestedAt: '2026-12-21T01:00:00.000Z',
        acknowledgedAt: '2026-12-21T01:00:00.012Z',
        lastDispatchedAt: '2026-12-21T00:59:59.950Z',
        localAbortedAt: '2026-12-21T01:00:00.018Z',
        remoteCompletedAt: null,
      });
      assert.equal(pending.remoteCompletionStatus, 'pending_unknown');
      assert.equal(pending.remoteCompletedAt, null);
      assert.equal(pending.handbackRequired, true);

      const confirmed = buildControllerStopTimingRecord({
        ...pending,
        remoteCompletedAt: '2026-12-21T01:00:00.240Z',
      });
      assert.equal(confirmed.remoteCompletionStatus, 'confirmed');
      assert.equal(confirmed.remoteCompletedAt, '2026-12-21T01:00:00.240Z');

      // 200 measured iterations + 5 warm-up spikes: warm-up must not distort measured p95/max
      const samplesOk = [500, 450, 400, 350, 300, ...Array.from({ length: 200 }, (_, i) => 10 + (i % 60))];
      const statsOk = computeTakeoverBenchmarkStats(samplesOk, 5);
      assert.equal(statsOk.warmupCount, 5);
      assert.equal(statsOk.measuredCount, 200);
      assert.equal(statsOk.meetsSub100msP95, true);
      assert.ok(statsOk.maxMs < 100);
      assert.equal(computeTakeoverBenchmarkStats(samplesOk.slice(1), 5).meetsSub100msP95, false);
      assert.equal(computeTakeoverBenchmarkStats([...samplesOk, NaN], 5).meetsSub100msP95, false);
      assert.equal(computeTakeoverBenchmarkStats(Array(200).fill(100)).meetsSub100msP95, false);
      assert.throws(() => computeTakeoverBenchmarkStats(samplesOk, 0.5), RangeError);

      // Historical 127.8 / 165.0 ms busy terminal misses fail the <100 ms p95 gate
      const samplesMiss = Array.from({ length: 200 }, (_, i) => (i >= 180 ? 165.0 : i >= 160 ? 127.8 : 40));
      const statsMiss = computeTakeoverBenchmarkStats(samplesMiss, 0);
      assert.equal(statsMiss.meetsSub100msP95, false);
      assert.ok(statsMiss.p95Ms >= 127.8);
    });

    await check('37.8.2-1: accessibility and UX inventory separates automated checks from human AT sign-off', () => {
      const inv = readFileSync(join(REPO_ROOT, 'docs', 'phase-37', 'accessibility-and-ux-inventory.md'), 'utf8');
      assert.ok(inv.includes('do not replace human assistive-technology testing'), 'must state human AT scope honestly');
      assert.ok(inv.includes('deferred_owner_post_v6'), 'must mark human AT sign-off deferred post-v6');
      for (const screen of ['CommandPalette.tsx', 'IsolationControl.tsx', 'WorktreeReviewPane.tsx', 'ForgeStudio.tsx', 'LaborMarket.tsx', 'LiveViewport.tsx']) {
        assert.ok(inv.includes(screen), `inventory missing ${screen}`);
      }
      const cp = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'components', 'CommandPalette.tsx'), 'utf8');
      assert.ok(cp.includes('aria-controls="command-palette-listbox"') && cp.includes('id="command-palette-listbox"'));
      const wrp = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'components', 'WorktreeReviewPane.tsx'), 'utf8');
      assert.ok(wrp.includes('wb-untrusted-signer-alert') && wrp.includes('aria-describedby='));
    });

    await check('37.8.2-2: 500-message synthetic Workbench UI benchmark passes p95 < 50 ms with zero PII', () => {
      const res = runWorkbenchUiBenchmark({ warmup: 20, samples: 100, budgetMs: 50 });
      assert.equal(res.threadMessageCount, 500);
      assert.equal(res.allPassed, true, `Benchmark failed: ${JSON.stringify(res.rows)}`);
      assert.equal(res.rows.length, 3);
      for (const row of res.rows) {
        assert.equal(row.samples, 100);
        assert.ok(row.p95Ms < 50, `${row.action} p95=${row.p95Ms}ms >= 50ms`);
      }
    });

    await check('37.8.2-3: double-activation submit guard preserves single effect and focus restoration markers', () => {
      const lm = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'views', 'LaborMarket.tsx'), 'utf8');
      const cp = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'components', 'CommandPalette.tsx'), 'utf8');
      assert.ok(lm.includes('disabled={saving'), 'LaborMarket disables submit while saving');
      assert.ok(cp.includes('openerRef.current.focus()'), 'CommandPalette restores focus to opener');
      assert.ok(cp.includes("e.key === 'Escape'"), 'CommandPalette handles Escape dismissal');
    });

    await check('37.8.2-4: persistent emergency stop/revoke controls remain independent of modal state', () => {
      const app = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'App.tsx'), 'utf8');
      const iso = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'isolation', 'IsolationControl.tsx'), 'utf8');
      assert.ok(app.includes('EmergencyControlBar'), 'App mounts persistent EmergencyControlBar');
      assert.ok(iso.includes("capture: true"), 'global takeover shortcut registered in capture phase');
      assert.ok(iso.includes('role="alert"'), 'emergency bar errors rendered in role="alert"');
    });
  } finally {
    for (const p of panels) await p.stop();
    await cdp.close();
    await new Promise<void>((r) => noca.server.close(() => r()));
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
