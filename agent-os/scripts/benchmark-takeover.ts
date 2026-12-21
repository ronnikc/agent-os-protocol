// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Controller Take Over latency benchmark (`npm run benchmark-takeover`).
 *
 * Every measurement first proves the controller is BUSY, then times the Take Over:
 *  - only valid actions are used (`browser.navigate`, `terminal.exec node slow.js` inside the
 *    workspace, `computer.inspect_tree` on an allowlisted app); a dispatch the policy rejects would
 *    leave the controller idle, so it fails the run;
 *  - the timer starts only after a DRIVER-ENTRY signal observed through the existing seams (the
 *    loopback CDP browser received `Page.navigate`; the terminal child wrote its marker file; the
 *    fake docker CLI received `run`; the injected simulated driver was called);
 *  - every dispatch outcome is checked: an unexpected failure fails the run (nothing is swallowed);
 *  - interruption must be observed: the in-flight action settles with `HUMAN_TAKEOVER_ACTIVE` and an
 *    interrupted outcome, and the driver saw its abort signal.
 *
 * Three things are recorded separately for each controller:
 *  1. LOCAL SUSPENSION — Take Over request → local suspension acknowledged (HTTP 200, or the
 *     in-process `takeOver()` return).
 *  2. LAST PERMITTED DISPATCH — while Take Over is requested, a racer keeps dispatching; this is the
 *     send time of the last dispatch the controller still ADMITTED, relative to the Take Over request
 *     (negative = sent before it). Every dispatch sent after the suspension ack must be refused.
 *  3. REMOTE ACKNOWLEDGEMENT — Take Over request → the remote target confirmed the suspension. Local
 *     backends have none (`not_applicable`, asserted); the remote row uses the real Docker backend
 *     driver against a fake docker CLI (no daemon), so it is a simulated remote.
 *
 * Driver classes are labelled in the output: `simulated` (injected in-process driver), `fake CDP
 * browser` (real CDP session driver, loopback fake browser — not Chromium), `real process` (a real
 * child process, sandboxed when the host has bwrap/Seatbelt), `fake docker CLI`.
 *
 * Options: `--iterations N` (default 200, or BENCH_ITERATIONS), `--budget-ms N` (default 100),
 * `--report-only` (or BENCH_REPORT_ONLY=1), `--skip-http`, `--skip-remote`, `--json`,
 * `--no-race` (Panel rows without the racing dispatcher: isolates Take Over from dispatch load), and
 * `--validate`: a quick validity run (default 3 iterations, report only) that fails when any
 * measurement times an idle controller. `verify-phase37-controller-capabilities` runs it in CI.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, tmpdir, totalmem, version as osVersion } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  HUMAN_TAKEOVER_ACTIVE_CODE,
  TargetControllerError,
  UnifiedTargetControllerManager,
  createDockerBackendFromEnv,
  createNativeOsComputerDriver,
  type BrowserDriver,
  type ComputerDriver,
  type DispatchControllerActionInput,
  type TargetControllerKind,
  type TerminalExecutorFn,
} from '@agent-os/browser-tools';
import { bootControllerPanel, startFakeCdpBrowser, type ControllerPanel, type FakeCdpBrowser, type PanelResponse } from './controller-test-harness.js';

export interface Stats {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

export type BenchSection = 'http' | 'remote' | 'in-process';

export interface BenchRow {
  section: BenchSection;
  controller: string;
  /** Which driver produced the number: simulated vs real is always explicit. */
  driverClass: string;
  metric: 'local-suspension' | 'last-permitted-dispatch' | 'in-flight-abort' | 'cdp-stop-loading' | 'remote-ack' | 'not-measured';
  label: string;
  stats: Stats | null;
  note?: string;
  gated: boolean;
}

/** Proof that every iteration timed a busy controller and really interrupted it. */
export interface Validity {
  section: BenchSection;
  controller: string;
  iterations: number;
  /** Iterations whose timer started only after the driver-entry signal. */
  driverEntries: number;
  /** Iterations whose in-flight action settled as interrupted (HUMAN_TAKEOVER_ACTIVE + interrupted outcome). */
  interruptions: number;
  /** Dispatches sent after the suspension ack, all refused. */
  refusedAfterAck: number;
  /** Racing dispatches admitted before suspension (all interrupted) / refused. */
  racedAdmitted: number;
  racedRefused: number;
  /** Remote acknowledgements confirmed (remote rows) or `not_applicable` asserted (local rows). */
  remoteAckChecked: number;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);

/** Nearest-rank percentile. */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function stats(samples: number[], signedOffset = false): Stats {
  if (!samples.every(x => Number.isFinite(x) && (signedOffset || x >= 0))) throw new Error('Invalid Take Over timing sample');
  const s = [...samples].sort((a, b) => a - b);
  const r = (v: number) => Number(v.toFixed(3));
  return {
    n: s.length,
    p50: r(percentile(s, 50)),
    p95: r(percentile(s, 95)),
    p99: r(percentile(s, 99)),
    max: r(s[s.length - 1] ?? Number.NaN),
    mean: r(s.reduce((a, b) => a + b, 0) / Math.max(1, s.length)),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    if (pred()) return true;
    await sleep(1);
  }
  return pred();
}

/** Settle a promise into a tagged result WITHOUT discarding the error: the caller must check it. */
function settleOf<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

function describeErr(e: unknown): string {
  if (e instanceof TargetControllerError) return `${e.code}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

/** The in-flight action must have been interrupted by Take Over (late result discarded), nothing else. */
function assertInterrupted(r: { ok: true; value: unknown } | { ok: false; error: unknown }, what: string): void {
  if (r.ok) throw new Error(`${what}: the in-flight action COMPLETED instead of being interrupted — the benchmark did not time a busy controller.`);
  const e = r.error;
  if (!(e instanceof TargetControllerError) || e.code !== HUMAN_TAKEOVER_ACTIVE_CODE || typeof e.extra.outcome !== 'string') {
    throw new Error(`${what}: unexpected dispatch failure (${describeErr(e)}); expected ${HUMAN_TAKEOVER_ACTIVE_CODE} with an interrupted outcome.`);
  }
  if (e.extra.outcome !== 'aborted' && e.extra.outcome !== 'killed') {
    throw new Error(`${what}: the action was not aborted by Take Over (driver outcome ${String(e.extra.outcome)}).`);
  }
}

function newValidity(section: BenchSection, controller: string): Validity {
  return { section, controller, iterations: 0, driverEntries: 0, interruptions: 0, refusedAfterAck: 0, racedAdmitted: 0, racedRefused: 0, remoteAckChecked: 0 };
}

// ---------------------------------------------------------------------------
// A. Real Panel HTTP
// ---------------------------------------------------------------------------

const ORIGIN = 'https://bench.example';

async function startSession(panel: ControllerPanel, body: Record<string, unknown>): Promise<{ sessionId: string; grantId: string }> {
  const r = await panel.request('POST', '/api/controllers/session/start', body);
  if (r.status !== 201) throw new Error(`session start failed: ${r.status} ${r.text.slice(0, 300)}`);
  return { sessionId: (r.json.session as { sessionId: string }).sessionId, grantId: r.json.grantId as string };
}

/** A racing dispatch response: admitted (then interrupted) or refused by the suspension. Anything else fails the run. */
function classifyRace(res: PanelResponse, controller: string): 'admitted' | 'refused' {
  if (res.status === 409 && res.json.code === HUMAN_TAKEOVER_ACTIVE_CODE) {
    if (typeof res.json.outcome === 'string') {
      if (res.json.outcome !== 'aborted' && res.json.outcome !== 'killed') throw new Error(`${controller}: an admitted racing dispatch was not aborted (${String(res.json.outcome)}).`);
      return 'admitted';
    }
    return 'refused';
  }
  throw new Error(`${controller}: unexpected racing dispatch result ${res.status} ${String(res.json.code ?? '')} ${res.text.slice(0, 200)}`);
}

async function benchHttpController(
  panel: ControllerPanel,
  controller: 'browser' | 'terminal',
  iterations: number,
  ctx: { cdp: FakeCdpBrowser; wsDir: string; race: boolean },
  validity: Validity,
): Promise<{ suspension: number[]; lastPermitted: number[]; abort: number[]; stopLoading: number[] }> {
  const out = { suspension: [] as number[], lastPermitted: [] as number[], abort: [] as number[], stopLoading: [] as number[] };
  for (let i = 0; i < iterations; i += 1) {
    const s = await startSession(
      panel,
      controller === 'browser'
        ? { controllers: ['browser'], mode: 'native', targetBackend: 'local-os-sandbox', allowedOrigins: [ORIGIN] }
        : { controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox' },
    );
    const actionPath = `/api/controllers/session/${s.sessionId}/action`;
    let entered: () => boolean;
    let stopSeenAt = 0;
    let off: (() => void) | null = null;
    let raceBody: (k: number) => Record<string, unknown>;
    let inflightBody: Record<string, unknown>;
    if (controller === 'browser') {
      // Open the session target first so the measured action is a pure in-flight navigation.
      const warm = await panel.raw('POST', actionPath, { controller: 'browser', action: 'navigate', url: `${ORIGIN}/`, grantId: s.grantId });
      if ((warm.json.result as { outcome?: string } | undefined)?.outcome !== 'ok') throw new Error(`browser warm-up failed: ${warm.text.slice(0, 300)}`);
      let navSeen = false;
      off = ctx.cdp.onCommand((e) => {
        if (e.method === 'Page.navigate' && e.params.url === `${ORIGIN}/slow`) navSeen = true;
        if (e.method === 'Page.stopLoading' && navSeen && !stopSeenAt) stopSeenAt = e.t;
      });
      entered = () => navSeen;
      inflightBody = { controller: 'browser', action: 'navigate', url: `${ORIGIN}/slow`, grantId: s.grantId };
      raceBody = () => ({ controller: 'browser', action: 'navigate', url: `${ORIGIN}/slow`, grantId: s.grantId });
    } else {
      const marker = `marker-${i}.txt`;
      rmSync(join(ctx.wsDir, marker), { force: true });
      entered = () => existsSync(join(ctx.wsDir, marker));
      inflightBody = { controller: 'terminal', action: 'exec', command: 'node', args: ['slow.js', marker], timeoutMs: 60_000, grantId: s.grantId };
      raceBody = (k) => ({ controller: 'terminal', action: 'exec', command: 'node', args: ['slow.js', `race-${i}-${k}.txt`], timeoutMs: 60_000, grantId: s.grantId });
    }
    const inflightSentAt = performance.now();
    let settledAt = 0;
    const inflight = panel.raw('POST', actionPath, inflightBody).then((r) => {
      settledAt = performance.now();
      return r;
    });
    // Driver-entry signal BEFORE the timer: the action really reached the driver / process.
    if (!(await waitUntil(entered, 15_000))) {
      const r = await inflight;
      throw new Error(`${controller} in-flight action never reached the driver (iteration ${i}): ${r.status} ${r.text.slice(0, 300)}`);
    }
    validity.driverEntries += 1;

    // Racer: keeps dispatching while Take Over is requested.
    const races: Array<{ sentAt: number; p: Promise<PanelResponse> }> = [];
    let racing = true;
    let k = 0;
    const racer = (async () => {
      while (racing && ctx.race) {
        races.push({ sentAt: performance.now(), p: panel.raw('POST', actionPath, raceBody(k++)) });
        await sleep(controller === 'terminal' ? 2 : 1);
      }
    })();
    await sleep(3);
    const t0 = performance.now();
    const tk = await panel.raw('POST', `/api/controllers/session/${s.sessionId}/takeover`, { inputSource: i % 2 === 0 ? 'keyboard' : 'pointer' });
    const tAck = performance.now();
    racing = false;
    await racer;
    if (tk.status !== 200) throw new Error(`takeover failed: ${tk.status} ${tk.text.slice(0, 300)}`);
    if (tk.json.remoteAcknowledged !== 'not_applicable') throw new Error(`local backend reported remote ack ${String(tk.json.remoteAcknowledged)} (must be not_applicable)`);
    validity.remoteAckChecked += 1;
    // Suspension is in force at the ack: every dispatch sent now must be refused.
    for (let j = 0; j < 3; j += 1) races.push({ sentAt: performance.now(), p: panel.raw('POST', actionPath, raceBody(k++)) });

    const inflightRes = await inflight;
    if (inflightRes.status !== 409 || inflightRes.json.code !== HUMAN_TAKEOVER_ACTIVE_CODE || inflightRes.json.outcome !== 'aborted') {
      throw new Error(`${controller} in-flight action settled with ${inflightRes.status} ${String(inflightRes.json.code)} / ${String(inflightRes.json.outcome)}; expected 409 HUMAN_TAKEOVER_ACTIVE (aborted)`);
    }
    validity.interruptions += 1;
    let lastAdmitted = inflightSentAt;
    for (const r of races) {
      const res = await r.p;
      const kind = classifyRace(res, controller);
      if (r.sentAt >= tAck) {
        if (kind !== 'refused') throw new Error(`${controller}: a dispatch sent ${(r.sentAt - tAck).toFixed(3)} ms AFTER the suspension ack was admitted`);
        validity.refusedAfterAck += 1;
      }
      if (kind === 'admitted') {
        validity.racedAdmitted += 1;
        lastAdmitted = Math.max(lastAdmitted, r.sentAt);
      } else validity.racedRefused += 1;
    }
    if (controller === 'browser') {
      await waitUntil(() => stopSeenAt > 0, 2_000);
      off?.();
      if (!stopSeenAt) throw new Error('browser target never received Page.stopLoading');
      out.stopLoading.push(stopSeenAt - t0);
    }
    validity.iterations += 1;
    out.suspension.push(tAck - t0);
    out.lastPermitted.push(lastAdmitted - t0);
    out.abort.push(settledAt - t0);
    const killed = await panel.raw('POST', `/api/controllers/session/${s.sessionId}/kill`, {});
    if (killed.status !== 200) throw new Error(`kill failed: ${killed.status} ${killed.text.slice(0, 200)}`);
    // Keep the workspace constant across iterations (the sandbox scans it on every exec).
    if (controller === 'terminal') {
      for (const name of readdirSync(ctx.wsDir)) if (name.startsWith('marker-') || name.startsWith('race-')) rmSync(join(ctx.wsDir, name), { force: true });
    }
  }
  return out;
}

async function runHttp(iterations: number, rows: BenchRow[], validities: Validity[], race: boolean): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'aos-bench-http-'));
  const wsDir = join(root, 'workspace');
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(
    join(wsDir, 'slow.js'),
    "require('fs').writeFileSync(require('path').join(process.cwd(), process.argv[2]), '1');\nsetTimeout(() => {}, 60000);\n",
  );
  const cdp = await startFakeCdpBrowser({ pages: { [`${ORIGIN}/`]: { elements: [] }, [`${ORIGIN}/slow`]: { hang: true } } });
  let panel: ControllerPanel | null = null;
  try {
    panel = await bootControllerPanel({
      env: {
        AGENT_OS_USER_DATA_DIR: join(root, 'user-data'),
        AGENT_OS_ACTIVE_WORKSPACE_DIR: wsDir,
        AGENT_OS_BROWSER_CDP_URL: cdp.httpUrl,
        AGENT_OS_COMPUTER_DRIVER: 'native-os',
        // Terminal rows run inside the OS sandbox where one is available (bwrap/Seatbelt) and fall
        // back to the host only on runners without one, so the latency row exists on every CI host.
        AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL: '1',
      },
    });
    // Warm-up (also pairs the operator when session start needs the factor).
    const warm = [newValidity('http', 'browser'), newValidity('http', 'terminal')];
    await benchHttpController(panel, 'browser', 2, { cdp, wsDir, race }, warm[0]!);
    await benchHttpController(panel, 'terminal', 2, { cdp, wsDir, race }, warm[1]!);
    console.error(`[benchmark-takeover] Panel on :${panel.port}, operator factor: ${panel.operatorFactor()}`);
    const status = await panel.request('GET', '/api/isolation/proxy/status');
    const sandbox = (status.json.terminalSandbox as { driver?: string } | undefined)?.driver ?? 'unknown';
    const terminalClass = sandbox === 'unsandboxed-host' ? 'real process (host, unsandboxed opt-in)' : `real process (${sandbox} sandbox)`;
    const browserClass = 'real CDP driver → loopback fake CDP browser (not Chromium)';

    const probe = await createNativeOsComputerDriver({ probeOnCreate: false }).probe();
    const comp = await panel.request('POST', '/api/controllers/session/start', { controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['benchmark-app'] });
    rows.push({
      section: 'http',
      controller: 'computer',
      driverClass: comp.status === 501 ? 'unavailable' : 'native OS bridge',
      metric: 'not-measured',
      label: 'Take Over latency',
      stats: null,
      gated: false,
      note:
        comp.status === 501
          ? `not measurable on this host: ${String(comp.json.code)} (${probe.reason})`
          : `native OS bridge available (${probe.reason}); no safe slow in-flight OS action to time automatically — not measured`,
    });
    if (comp.status === 201) await panel.raw('POST', `/api/controllers/session/${(comp.json.session as { sessionId: string }).sessionId}/kill`, {});

    for (const controller of ['browser', 'terminal'] as const) {
      const v = newValidity('http', controller);
      const r = await benchHttpController(panel, controller, iterations, { cdp, wsDir, race }, v);
      validities.push(v);
      const driverClass = controller === 'browser' ? browserClass : terminalClass;
      rows.push({ section: 'http', controller, driverClass, metric: 'local-suspension', label: `Take Over request → local suspension acknowledged (HTTP 200)${race ? '' : ' — no concurrent dispatch load (--no-race)'}`, stats: stats(r.suspension), gated: true });
      rows.push({
        section: 'http',
        controller,
        driverClass,
        metric: 'last-permitted-dispatch',
        label: race
          ? 'Take Over request → send time of the last dispatch still admitted (racing dispatcher; ≤ ack)'
          : 'Take Over request → send time of the in-flight dispatch (--no-race: no racing dispatcher)',
        stats: stats(r.lastPermitted, true),
        gated: false,
      });
      rows.push({ section: 'http', controller, driverClass, metric: 'in-flight-abort', label: 'Take Over request → in-flight action aborted & settled (409 HUMAN_TAKEOVER_ACTIVE)', stats: stats(r.abort), gated: true });
      if (controller === 'browser') rows.push({ section: 'http', controller, driverClass, metric: 'cdp-stop-loading', label: 'Take Over request → CDP target receives Page.stopLoading', stats: stats(r.stopLoading), gated: true });
      rows.push({ section: 'http', controller, driverClass, metric: 'remote-ack', label: 'Remote acknowledgement', stats: null, gated: false, note: 'not_applicable (local backend; asserted every iteration)' });
    }
  } finally {
    if (panel) await panel.stop();
    await cdp.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

// ---------------------------------------------------------------------------
// B. Remote acknowledgement: real Docker backend driver, fake docker CLI (no daemon)
// ---------------------------------------------------------------------------

const FAKE_DOCKER_CLI = String.raw`
const fs = require('fs');
const path = require('path');
const dir = __dirname;
const stateFile = path.join(dir, 'state.json');
const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '_');
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };
const writeState = (s) => { const tmp = stateFile + '.' + process.pid; fs.writeFileSync(tmp, JSON.stringify(s)); fs.renameSync(tmp, stateFile); };
const argv = process.argv.slice(2);
const sub = argv[0];
if (sub === 'run') {
  const name = argv[argv.indexOf('--name') + 1];
  const label = argv[argv.indexOf('--label') + 1];
  const s = readState(); s[name] = label; writeState(s);
  // Driver-entry signal: the "remote" received the container start.
  fs.writeFileSync(path.join(dir, 'entered-' + safe(label)), String(Date.now()));
  const killed = path.join(dir, 'killed-' + safe(name));
  setInterval(() => { if (fs.existsSync(killed)) { const st = readState(); delete st[name]; writeState(st); process.exit(137); } }, 5);
} else if (sub === 'kill' || sub === 'rm') {
  const name = argv[argv.length - 1];
  fs.writeFileSync(path.join(dir, 'killed-' + safe(name)), '1');
  if (sub === 'rm') { const s = readState(); delete s[name]; writeState(s); }
  process.exit(0);
} else if (sub === 'ps') {
  const want = argv[argv.indexOf('--filter') + 1].replace(/^label=/, '');
  const s = readState();
  process.stdout.write(Object.keys(s).filter((k) => s[k] === want).join('\n'));
  process.exit(0);
} else {
  process.exit(2);
}
`;

async function runRemote(iterations: number, rows: BenchRow[], validities: Validity[]): Promise<void> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aos-bench-remote-')));
  const wsDir = join(root, 'workspace');
  const cliDir = join(root, 'fake-docker');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });
  writeFileSync(join(wsDir, 'slow.js'), 'setTimeout(() => {}, 60000);\n');
  const cli = join(cliDir, 'docker.cjs');
  writeFileSync(cli, FAKE_DOCKER_CLI);
  const backend = createDockerBackendFromEnv(
    { AGENT_OS_CONTROLLER_DOCKER_ENABLED: '1', AGENT_OS_CONTROLLER_DOCKER_IMAGE: `ghcr.io/agent-os/bench@sha256:${'a'.repeat(64)}` },
    { dockerCommand: [process.execPath, cli], hostIds: { uid: 1000, gid: 1000 } },
  );
  if (!backend) throw new Error('Docker backend could not be created for the remote acknowledgement row');
  const manager = new UnifiedTargetControllerManager({
    stateDir: join(root, 'state'),
    getTrustedSignerKeys: () => [],
    getWorkspaceRoot: () => wsDir,
    backends: { docker: backend },
  });
  const v = newValidity('remote', 'terminal');
  const suspension: number[] = [];
  const remoteAck: number[] = [];
  const abort: number[] = [];
  try {
    for (let i = 0; i < iterations; i += 1) {
      const { session, grantId } = manager.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'docker', terminalRoot: wsDir });
      const sid = session.sessionId;
      const enteredFile = join(cliDir, `entered-${`agent-os.controller-session=${sid}`.replace(/[^A-Za-z0-9_-]/g, '_')}`);
      const inflight = settleOf(manager.dispatchAction(sid, { controller: 'terminal', action: 'exec', command: 'node', args: ['slow.js'], timeoutMs: 60_000, grantId }));
      let inflightSettledAt = 0;
      void inflight.then(() => {
        inflightSettledAt = performance.now();
      });
      if (!(await waitUntil(() => existsSync(enteredFile), 15_000))) {
        const r = await inflight;
        throw new Error(`docker run never reached the (fake) remote (iteration ${i}): ${r.ok ? 'completed' : describeErr(r.error)}`);
      }
      v.driverEntries += 1;
      const t0 = performance.now();
      const to = manager.takeOver(sid, { inputSource: 'keyboard' });
      const t1 = performance.now();
      if (to.abortedInFlightCount !== 1) throw new Error(`takeOver aborted ${to.abortedInFlightCount} in-flight actions, expected 1`);
      if (to.remoteAcknowledged !== 'pending') throw new Error(`remote ack started as ${to.remoteAcknowledged}, expected pending`);
      if (!(await waitUntil(() => manager.getSession(sid).remoteAcknowledged !== 'pending', 10_000))) throw new Error('remote acknowledgement never arrived');
      const tRemote = performance.now();
      const ack = manager.getSession(sid).remoteAcknowledged;
      if (ack !== 'acknowledged') throw new Error(`remote acknowledgement was ${ack}, expected acknowledged`);
      v.remoteAckChecked += 1;
      const after = settleOf(manager.dispatchAction(sid, { controller: 'terminal', action: 'exec', command: 'node', args: ['slow.js'], grantId }));
      const afterRes = await after;
      if (afterRes.ok || !(afterRes.error instanceof TargetControllerError) || afterRes.error.code !== HUMAN_TAKEOVER_ACTIVE_CODE) {
        throw new Error(`a dispatch after suspension was not refused: ${afterRes.ok ? 'completed' : describeErr(afterRes.error)}`);
      }
      v.refusedAfterAck += 1;
      assertInterrupted(await inflight, 'docker exec');
      v.interruptions += 1;
      v.iterations += 1;
      suspension.push(t1 - t0);
      remoteAck.push(tRemote - t0);
      abort.push(inflightSettledAt - t0);
      await manager.kill(sid);
    }
  } finally {
    manager.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  validities.push(v);
  const driverClass = 'in-process manager · real Docker backend driver · fake docker CLI (simulated remote, no daemon)';
  rows.push({ section: 'remote', controller: 'terminal (docker)', driverClass, metric: 'local-suspension', label: 'takeOver() → local suspension', stats: stats(suspension), gated: true });
  rows.push({ section: 'remote', controller: 'terminal (docker)', driverClass, metric: 'in-flight-abort', label: 'takeOver() → in-flight exec interrupted & settled (container stopped)', stats: stats(abort), gated: false });
  rows.push({ section: 'remote', controller: 'terminal (docker)', driverClass, metric: 'remote-ack', label: 'takeOver() → remote acknowledged (containers confirmed stopped)', stats: stats(remoteAck), gated: false });
}

// ---------------------------------------------------------------------------
// C. In-process state flip with SIMULATED drivers (diagnostic)
// ---------------------------------------------------------------------------

export interface InProcessOptions {
  controller: TargetControllerKind;
  iterations: number;
  /** Override the measured action (the verify suite passes an invalid one to prove an idle controller is caught). */
  action?: Omit<DispatchControllerActionInput, 'grantId'>;
  /** How many extra dispatches race the Take Over (default 2). */
  racers?: number;
}

export interface InProcessResult {
  suspension: number[];
  lastPermitted: number[];
  validity: Validity;
}

const IN_PROCESS_ACTIONS: Record<TargetControllerKind, Omit<DispatchControllerActionInput, 'grantId'>> = {
  computer: { controller: 'computer', action: 'inspect_tree', target: 'Notepad' },
  browser: { controller: 'browser', action: 'navigate', url: `${ORIGIN}/` },
  terminal: { controller: 'terminal', action: 'exec', command: 'git', args: ['--version'] },
};

/**
 * Take Over against an injected simulated driver that stays in flight until aborted. Throws when the
 * controller was idle (the driver was never entered), when the interruption was not observed, or on
 * any unexpected dispatch outcome.
 */
export async function measureInProcessTakeover(opts: InProcessOptions): Promise<InProcessResult> {
  const { controller } = opts;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `aos-bench-to-${controller}-`)));
  const entries: number[] = [];
  const aborts: number[] = [];
  /** Simulated driver body: records entry, stays busy until its abort signal fires (or 10 s). */
  const busy = (signal: AbortSignal): Promise<boolean> =>
    new Promise((resolveBusy) => {
      entries.push(performance.now());
      if (signal.aborted) {
        aborts.push(performance.now());
        resolveBusy(true);
        return;
      }
      const timer = setTimeout(() => resolveBusy(false), 10_000);
      signal.addEventListener(
        'abort',
        () => {
          aborts.push(performance.now());
          clearTimeout(timer);
          resolveBusy(true);
        },
        { once: true },
      );
    });
  const computerDriver: ComputerDriver = { kind: 'simulated', run: async ({ signal }) => ((await busy(signal)) ? { ok: false, aborted: true, summary: 'aborted' } : { ok: true, summary: 'ok' }) };
  const browserDriver: BrowserDriver = { kind: 'simulated', run: async ({ signal }) => ((await busy(signal)) ? { ok: false, aborted: true, summary: 'aborted' } : { ok: true, summary: 'ok' }) };
  const terminalExecutor: TerminalExecutorFn = async ({ signal }) =>
    (await busy(signal))
      ? { exitCode: null, signal: 'SIGKILL', exitStatus: 'aborted', timedOut: false, stdout: '', stderr: '' }
      : { exitCode: 0, signal: null, exitStatus: 'exited', timedOut: false, stdout: 'ok', stderr: '' };
  const manager = new UnifiedTargetControllerManager({
    stateDir: join(root, 'state'),
    getTrustedSignerKeys: () => [],
    computerDriver,
    browserDriver,
    terminalExecutor,
  });
  const action = opts.action ?? IN_PROCESS_ACTIONS[controller];
  const racers = opts.racers ?? 2;
  const v = newValidity('in-process', controller);
  const suspension: number[] = [];
  const lastPermitted: number[] = [];
  try {
    for (let i = 0; i < opts.iterations; i += 1) {
      const started = manager.startSession({
        controllers: [controller],
        mode: 'native',
        targetBackend: 'local-os-sandbox',
        ...(controller === 'computer' ? { appAllowlist: ['Notepad'] } : {}),
        ...(controller === 'browser' ? { allowedOrigins: [ORIGIN] } : {}),
        ...(controller === 'terminal' ? { terminalRoot: root } : {}),
      });
      const sid = started.session.sessionId;
      const before = entries.length;
      const abortsBefore = aborts.length;
      const dispatch = () => settleOf(manager.dispatchAction(sid, { ...action, grantId: started.grantId } as DispatchControllerActionInput));
      const inFlight = [dispatch()];
      // Driver-entry signal before anything is timed: an invalid / refused action never reaches the driver.
      if (!(await waitUntil(() => entries.length > before, 2_000))) {
        const r = await inFlight[0]!;
        throw new Error(
          `${controller}: the driver was never entered — the controller is idle (${r.ok ? 'dispatch completed without the driver' : describeErr(r.error)}); refusing to time it.`,
        );
      }
      v.driverEntries += 1;
      for (let k = 0; k < racers; k += 1) inFlight.push(dispatch());
      if (!(await waitUntil(() => entries.length >= before + 1 + racers, 2_000))) throw new Error(`${controller}: racing dispatches never reached the driver`);
      const t0 = performance.now();
      const to = manager.takeOver(sid, { inputSource: i % 2 === 0 ? 'keyboard' : 'pointer' });
      const t1 = performance.now();
      if (to.abortedInFlightCount !== 1 + racers) throw new Error(`${controller}: takeOver aborted ${to.abortedInFlightCount} in-flight actions, expected ${1 + racers}`);
      if (to.remoteAcknowledged !== 'not_applicable') throw new Error(`${controller}: local backend reported remote ack ${to.remoteAcknowledged}`);
      v.remoteAckChecked += 1;
      // After suspension: refused, and the driver is never entered again.
      const entriesAtSuspension = entries.length;
      const late = await dispatch();
      if (late.ok || !(late.error instanceof TargetControllerError) || late.error.code !== HUMAN_TAKEOVER_ACTIVE_CODE) {
        throw new Error(`${controller}: a dispatch after suspension was not refused (${late.ok ? 'completed' : describeErr(late.error)})`);
      }
      if (entries.length !== entriesAtSuspension) throw new Error(`${controller}: a dispatch reached the driver after suspension`);
      v.refusedAfterAck += 1;
      for (const [k, p] of inFlight.entries()) assertInterrupted(await p, `${controller} in-flight #${k}`);
      v.interruptions += 1;
      v.racedAdmitted += racers;
      if (aborts.length - abortsBefore !== 1 + racers) throw new Error(`${controller}: the driver observed ${aborts.length - abortsBefore} aborts, expected ${1 + racers}`);
      v.iterations += 1;
      suspension.push(t1 - t0);
      lastPermitted.push(Math.max(...entries.slice(before)) - t0);
    }
  } finally {
    manager.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  return { suspension, lastPermitted, validity: v };
}

async function runInProcess(iterations: number, rows: BenchRow[], validities: Validity[]): Promise<void> {
  for (const controller of ['computer', 'browser', 'terminal'] as const) {
    const r = await measureInProcessTakeover({ controller, iterations });
    validities.push(r.validity);
    const driverClass = 'simulated driver (in-process, in flight until aborted)';
    rows.push({ section: 'in-process', controller, driverClass, metric: 'local-suspension', label: 'takeOver() → local suspension (state flip, no HTTP)', stats: stats(r.suspension), gated: true });
    rows.push({ section: 'in-process', controller, driverClass, metric: 'last-permitted-dispatch', label: 'takeOver() → driver entry of the last admitted dispatch (≤ 0)', stats: stats(r.lastPermitted, true), gated: false });
  }
}

// ---------------------------------------------------------------------------

/** Validity gate shared by `--validate` and the verify suite: every measured iteration was real. */
export function validityProblems(validities: readonly Validity[]): string[] {
  const problems: string[] = [];
  for (const v of validities) {
    const id = `${v.section}/${v.controller}`;
    if (v.iterations < 1) problems.push(`${id}: no iterations`);
    if (v.driverEntries !== v.iterations) problems.push(`${id}: ${v.driverEntries}/${v.iterations} iterations reached the driver`);
    if (v.interruptions !== v.iterations) problems.push(`${id}: ${v.interruptions}/${v.iterations} in-flight actions were interrupted`);
    if (v.refusedAfterAck < v.iterations) problems.push(`${id}: only ${v.refusedAfterAck} post-ack dispatches were checked`);
    if (v.remoteAckChecked !== v.iterations) problems.push(`${id}: remote acknowledgement checked ${v.remoteAckChecked}/${v.iterations}`);
  }
  return problems;
}

async function main(): Promise<void> {
  const validate = flag('--validate');
  const iterations = Number(arg('--iterations') ?? process.env.BENCH_ITERATIONS ?? (validate ? '3' : '200'));
  const budgetMs = Number(arg('--budget-ms') ?? process.env.BENCH_BUDGET_MS ?? '100');
  const reportOnly = validate || flag('--report-only') || process.env.BENCH_REPORT_ONLY === '1';
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error('--iterations must be a positive integer');
  const cpu = cpus();
  const host = {
    os: `${platform()}/${arch()} ${release()}`,
    osVersion: osVersion(),
    cpu: cpu[0]?.model?.trim() ?? 'unknown',
    cores: cpu.length,
    ramGb: Number((totalmem() / 1024 ** 3).toFixed(1)),
    node: process.version,
    container: existsSync('/.dockerenv') || existsSync('/run/.containerenv') || (platform() === 'linux' && /docker|kubepods|containerd|lxc/.test(safeRead('/proc/1/cgroup'))),
    display: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) || platform() !== 'linux',
  };
  const rows: BenchRow[] = [];
  const validities: Validity[] = [];
  if (!flag('--skip-http')) await runHttp(iterations, rows, validities, !flag('--no-race'));
  if (!flag('--skip-remote')) await runRemote(iterations, rows, validities);
  await runInProcess(iterations, rows, validities);

  const problems = validityProblems(validities);
  const failures = rows.filter((r) => r.gated && r.stats && !(r.stats.p95 < budgetMs));
  const gated = rows.filter(r => r.gated);
  const budgetPassed = iterations >= 200 && gated.length > 0 && problems.length === 0 &&
    gated.every(r => r.stats?.n === iterations && r.stats.p95 < Math.min(100, budgetMs));
  const measuredAt = new Date().toISOString();
  if (flag('--json')) {
    console.log(JSON.stringify({ measuredAt, host, iterations, budgetMs, validate, rows, validities, validityProblems: problems, budgetPassed }, null, 2));
  } else {
    console.log(`\nController Take Over latency — ${measuredAt}${validate ? ' (VALIDATION RUN — not a measurement)' : ''}`);
    console.log(`Host: ${host.os} (${host.osVersion}) · ${host.cpu} × ${host.cores} · ${host.ramGb} GB RAM · Node.js ${host.node}${host.container ? ' · container' : ''}${host.display ? '' : ' · no display'}`);
    console.log(`Iterations per row: ${iterations} · budget: p95 < ${budgetMs} ms${reportOnly ? ' (report only)' : ''}\n`);
    console.log('| Section | Controller | Driver | Metric | n | p50 ms | p95 ms | p99 ms | max ms | Budget |');
    console.log('|---|---|---|---|---:|---:|---:|---:|---:|---|');
    const sectionLabel: Record<BenchSection, string> = { http: 'Real Panel HTTP', remote: 'Remote ack (simulated remote)', 'in-process': 'In-process (simulated)' };
    for (const r of rows) {
      const s = r.stats;
      if (!s) {
        console.log(`| ${sectionLabel[r.section]} | ${r.controller} | ${r.driverClass} | ${r.label} | — | — | — | — | — | ${r.note ?? ''} |`);
        continue;
      }
      const verdict = !r.gated ? 'reported' : s.p95 < budgetMs ? `pass (< ${budgetMs})` : `FAIL (≥ ${budgetMs})`;
      console.log(`| ${sectionLabel[r.section]} | ${r.controller} | ${r.driverClass} | ${r.label} | ${s.n} | ${s.p50} | ${s.p95} | ${s.p99} | ${s.max} | ${verdict} |`);
    }
    console.log('\nValidity (every iteration timed a busy controller):');
    for (const v of validities) {
      console.log(
        `  ${v.section}/${v.controller}: driver entered ${v.driverEntries}/${v.iterations}, interrupted ${v.interruptions}/${v.iterations}, ` +
          `refused after ack ${v.refusedAfterAck}, racing admitted ${v.racedAdmitted} / refused ${v.racedRefused}, remote ack checked ${v.remoteAckChecked}/${v.iterations}`,
      );
    }
    console.log('');
  }
  if (problems.length) {
    console.error(`[benchmark-takeover] INVALID workload: ${problems.join('; ')}`);
    process.exit(3);
  }
  if (failures.length) {
    console.error(`[benchmark-takeover] budget exceeded: ${failures.map((f) => `${f.section}/${f.controller} ${f.metric} p95=${f.stats!.p95}`).join('; ')}`);
    if (!reportOnly) process.exit(1);
  }
  process.exit(0);
}

function safeRead(p: string): string {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[benchmark-takeover] failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(2);
  });
}
