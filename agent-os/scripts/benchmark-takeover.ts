// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Controller Take Over latency benchmark (`npm run benchmark-takeover`).
 *
 * Two separately labelled measurements:
 *
 *  A. END-TO-END THROUGH THE REAL PANEL HTTP API (the release-evidence number). Boots the real
 *     Panel server, pairs the operator if session start needs the factor, starts a controller session,
 *     launches a genuinely slow in-flight action and, once it is confirmed running, POSTs Take Over:
 *       - browser: a real CDP driver against a loopback CDP WebSocket browser whose navigation never
 *         commits (measures until the browser receives `Page.stopLoading`);
 *       - terminal: a real child process (`node slow.js`) in the workspace (measures until its
 *         process group was killed and the in-flight HTTP request settled).
 *     Timed from the moment the Take Over request is sent to
 *       (a) suspension acknowledged — the Take Over HTTP response (dispatch is already suspended:
 *           a new dispatch sent after it is refused, verified every iteration), and
 *       (b) the in-flight action aborted — the in-flight HTTP request settling with
 *           `HUMAN_TAKEOVER_ACTIVE` (late result discarded), plus for browser the target seeing
 *           `Page.stopLoading`.
 *     The computer controller is measured only when this host has a native OS bridge; otherwise the
 *     row reports the honest `501 COMPUTER_DRIVER_UNAVAILABLE` probe reason.
 *
 *  B. IN-PROCESS STATE FLIP (diagnostic only): `manager.takeOver()` called directly with simulated
 *     15 ms drivers. This is NOT an end-to-end number.
 *
 * Budget gate: p95 of every measured metric must be < the budget (default 100 ms) or the process
 * exits 1. Options: `--iterations N` (default 200, or BENCH_ITERATIONS), `--budget-ms N`,
 * `--report-only` (or BENCH_REPORT_ONLY=1: print, never fail), `--skip-http`, `--json`.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, tmpdir, totalmem, version as osVersion } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { UnifiedTargetControllerManager, createNativeOsComputerDriver } from '@agent-os/browser-tools';
import { bootControllerPanel, startFakeCdpBrowser, type ControllerPanel, type FakeCdpBrowser } from './controller-test-harness.js';

interface Stats {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

interface Row {
  section: 'http' | 'in-process';
  controller: string;
  metric: string;
  stats: Stats | null;
  note?: string;
  gated: boolean;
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

function stats(samples: number[]): Stats {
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

// ---------------------------------------------------------------------------
// A. Real Panel HTTP
// ---------------------------------------------------------------------------

const ORIGIN = 'https://bench.example';

async function startSession(panel: ControllerPanel, body: Record<string, unknown>): Promise<{ sessionId: string; grantId: string }> {
  const r = await panel.request('POST', '/api/controllers/session/start', body);
  if (r.status !== 201) throw new Error(`session start failed: ${r.status} ${r.text.slice(0, 300)}`);
  return { sessionId: (r.json.session as { sessionId: string }).sessionId, grantId: r.json.grantId as string };
}

async function benchHttpController(
  panel: ControllerPanel,
  controller: 'browser' | 'terminal',
  iterations: number,
  ctx: { cdp: FakeCdpBrowser; wsDir: string },
): Promise<{ ack: number[]; settle: number[]; target: number[] }> {
  const ack: number[] = [];
  const settle: number[] = [];
  const target: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const s = await startSession(
      panel,
      controller === 'browser'
        ? { controllers: ['browser'], mode: 'native', targetBackend: 'local-os-sandbox', allowedOrigins: [ORIGIN] }
        : { controllers: ['terminal'], mode: 'native', targetBackend: 'local-os-sandbox' },
    );
    const actionPath = `/api/controllers/session/${s.sessionId}/action`;
    let running: () => boolean;
    let stopSeenAt = 0;
    let off: (() => void) | null = null;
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
      running = () => navSeen;
      inflightBody = { controller: 'browser', action: 'navigate', url: `${ORIGIN}/slow`, grantId: s.grantId };
    } else {
      const marker = `marker-${i}.txt`;
      rmSync(join(ctx.wsDir, marker), { force: true });
      running = () => existsSync(join(ctx.wsDir, marker));
      inflightBody = { controller: 'terminal', action: 'exec', command: 'node', args: ['slow.js', marker], timeoutMs: 60_000, grantId: s.grantId };
    }
    let settledAt = 0;
    let settledCode = '';
    const inflight = panel.raw('POST', actionPath, inflightBody).then((r) => {
      settledAt = performance.now();
      settledCode = String(r.json.code ?? r.status);
    });
    if (!(await waitUntil(running, 15_000))) throw new Error(`${controller} in-flight action never started (iteration ${i})`);
    await sleep(2);
    const t0 = performance.now();
    const tk = await panel.raw('POST', `/api/controllers/session/${s.sessionId}/takeover`, { inputSource: i % 2 === 0 ? 'keyboard' : 'pointer' });
    const tAck = performance.now();
    if (tk.status !== 200) throw new Error(`takeover failed: ${tk.status} ${tk.text.slice(0, 300)}`);
    // Suspension is in force at ack: a dispatch sent now must be refused.
    const after = await panel.raw('POST', actionPath, { ...inflightBody, ...(controller === 'terminal' ? { args: ['slow.js', `late-${i}.txt`] } : {}) });
    if (after.status !== 409 && after.status !== 403) throw new Error(`dispatch after takeover was not refused: ${after.status} ${after.text.slice(0, 200)}`);
    await inflight;
    if (settledCode !== 'HUMAN_TAKEOVER_ACTIVE') throw new Error(`in-flight action settled with ${settledCode}, expected HUMAN_TAKEOVER_ACTIVE`);
    if (controller === 'browser') {
      await waitUntil(() => stopSeenAt > 0, 2_000);
      off?.();
      if (!stopSeenAt) throw new Error('browser target never received Page.stopLoading');
      target.push(stopSeenAt - t0);
    }
    ack.push(tAck - t0);
    settle.push(settledAt - t0);
    await panel.raw('POST', `/api/controllers/session/${s.sessionId}/kill`, { inputSource: 'api' });
  }
  return { ack, settle, target };
}

async function runHttp(iterations: number, rows: Row[]): Promise<void> {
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
    await benchHttpController(panel, 'browser', 3, { cdp, wsDir });
    await benchHttpController(panel, 'terminal', 3, { cdp, wsDir });
    console.error(`[benchmark-takeover] Panel on :${panel.port}, operator factor: ${panel.operatorFactor()}`);

    const probe = await createNativeOsComputerDriver({ probeOnCreate: false }).probe();
    const comp = await panel.request('POST', '/api/controllers/session/start', { controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['benchmark-app'] });
    rows.push({
      section: 'http',
      controller: 'computer',
      metric: 'Take Over → suspension ack / in-flight abort',
      stats: null,
      gated: false,
      note:
        comp.status === 501
          ? `not measurable on this host: ${String(comp.json.code)} (${probe.reason})`
          : `native OS bridge available (${probe.reason}); no safe slow in-flight OS action to time automatically — not measured`,
    });
    if (comp.status === 201) await panel.raw('POST', `/api/controllers/session/${(comp.json.session as { sessionId: string }).sessionId}/kill`, {});

    for (const controller of ['browser', 'terminal'] as const) {
      const r = await benchHttpController(panel, controller, iterations, { cdp, wsDir });
      rows.push({ section: 'http', controller, metric: '(a) Take Over request → suspension acknowledged (HTTP 200)', stats: stats(r.ack), gated: true });
      rows.push({ section: 'http', controller, metric: '(b) Take Over request → in-flight action aborted & settled (HTTP 409 HUMAN_TAKEOVER_ACTIVE)', stats: stats(r.settle), gated: true });
      if (controller === 'browser') rows.push({ section: 'http', controller, metric: '(b′) Take Over request → CDP target receives Page.stopLoading', stats: stats(r.target), gated: true });
    }
  } finally {
    if (panel) await panel.stop();
    await cdp.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// B. In-process state flip (simulated 15 ms drivers)
// ---------------------------------------------------------------------------

async function runInProcess(iterations: number, rows: Row[]): Promise<void> {
  for (const controller of ['computer', 'browser', 'terminal'] as const) {
    const root = mkdtempSync(join(tmpdir(), `aos-bench-to-${controller}-`));
    const slow = async (signal: AbortSignal) => {
      await new Promise((r) => setTimeout(r, 15));
      return signal.aborted;
    };
    const manager = new UnifiedTargetControllerManager({
      stateDir: join(root, 'state'),
      getTrustedSignerKeys: () => [],
      computerDriver: { kind: 'simulated', run: async ({ signal }) => ((await slow(signal)) ? { ok: false, aborted: true, summary: 'aborted' } : { ok: true, summary: 'ok' }) },
      browserDriver: { kind: 'simulated', run: async ({ signal }) => ((await slow(signal)) ? { ok: false, aborted: true, summary: 'aborted' } : { ok: true, summary: 'ok' }) },
      terminalExecutor: async ({ signal }) =>
        (await slow(signal))
          ? { exitCode: null, signal: 'SIGKILL', exitStatus: 'aborted', timedOut: false, stdout: '', stderr: '' }
          : { exitCode: 0, signal: null, exitStatus: 'exited', timedOut: false, stdout: 'ok', stderr: '' },
    });
    const samples: number[] = [];
    try {
      for (let i = 0; i < iterations; i += 1) {
        const started = manager.startSession({
          controllers: [controller],
          mode: 'native',
          targetBackend: 'local-os-sandbox',
          ...(controller === 'computer' ? { appAllowlist: ['Notepad'] } : {}),
          ...(controller === 'browser' ? { allowedOrigins: [ORIGIN] } : {}),
          ...(controller === 'terminal' ? { terminalRoot: root } : {}),
        });
        const inFlight = manager
          .dispatchAction(started.session.sessionId, {
            controller,
            grantId: started.grantId,
            ...(controller === 'computer' ? { action: 'inspect_tree', target: 'Notepad' } : {}),
            ...(controller === 'browser' ? { action: 'navigate', url: `${ORIGIN}/` } : {}),
            ...(controller === 'terminal' ? { action: 'exec', command: 'node', args: ['--version'] } : {}),
          } as Parameters<typeof manager.dispatchAction>[1])
          .catch(() => undefined);
        await sleep(2);
        const t0 = performance.now();
        manager.takeOver(started.session.sessionId, { inputSource: i % 2 === 0 ? 'keyboard' : 'pointer' });
        samples.push(performance.now() - t0);
        await inFlight;
      }
    } finally {
      manager.dispose();
      rmSync(root, { recursive: true, force: true });
    }
    rows.push({ section: 'in-process', controller, metric: 'takeOver() state flip (simulated 15 ms driver, no HTTP)', stats: stats(samples), gated: true });
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const iterations = Number(arg('--iterations') ?? process.env.BENCH_ITERATIONS ?? '200');
  const budgetMs = Number(arg('--budget-ms') ?? process.env.BENCH_BUDGET_MS ?? '100');
  const reportOnly = flag('--report-only') || process.env.BENCH_REPORT_ONLY === '1';
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error('--iterations must be a positive integer');
  const cpu = cpus();
  const host = {
    os: `${platform()}/${arch()} ${release()}`,
    osVersion: osVersion(),
    cpu: cpu[0]?.model?.trim() ?? 'unknown',
    cores: cpu.length,
    ramGb: Number((totalmem() / 1024 ** 3).toFixed(1)),
    node: process.version,
  };
  const rows: Row[] = [];
  if (!flag('--skip-http')) await runHttp(iterations, rows);
  await runInProcess(iterations, rows);

  const failures = rows.filter((r) => r.gated && r.stats && !(r.stats.p95 < budgetMs));
  const measuredAt = new Date().toISOString();
  if (flag('--json')) {
    console.log(JSON.stringify({ measuredAt, host, iterations, budgetMs, rows, budgetPassed: failures.length === 0 }, null, 2));
  } else {
    console.log(`\nController Take Over latency — ${measuredAt}`);
    console.log(`Host: ${host.os} (${host.osVersion}) · ${host.cpu} × ${host.cores} · ${host.ramGb} GB RAM · Node.js ${host.node}`);
    console.log(`Iterations per row: ${iterations} · budget: p95 < ${budgetMs} ms${reportOnly ? ' (report only)' : ''}\n`);
    console.log('| Section | Controller | Metric | n | p50 ms | p95 ms | p99 ms | max ms | Budget |');
    console.log('|---|---|---|---:|---:|---:|---:|---:|---|');
    for (const r of rows) {
      const s = r.stats;
      const label = r.section === 'http' ? 'Real Panel HTTP' : 'In-process state flip';
      if (!s) {
        console.log(`| ${label} | ${r.controller} | ${r.metric} | — | — | — | — | — | ${r.note ?? ''} |`);
        continue;
      }
      const verdict = !r.gated ? '—' : s.p95 < budgetMs ? `pass (< ${budgetMs})` : `FAIL (≥ ${budgetMs})`;
      console.log(`| ${label} | ${r.controller} | ${r.metric} | ${s.n} | ${s.p50} | ${s.p95} | ${s.p99} | ${s.max} | ${verdict} |`);
    }
    console.log('');
  }
  if (failures.length) {
    console.error(`[benchmark-takeover] budget exceeded: ${failures.map((f) => `${f.section}/${f.controller} ${f.metric.slice(0, 40)} p95=${f.stats!.p95}`).join('; ')}`);
    if (!reportOnly) process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(`[benchmark-takeover] failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(2);
});
