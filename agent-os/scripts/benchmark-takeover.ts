// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Reproducible Named Reference-Host Take Over Latency Benchmark (`npm run benchmark-takeover`).
 *
 * Measures local input -> suspension latency and last-permitted-dispatch delta across
 * Computer, Browser, and Terminal controllers with explicit OS / CPU / Node reference-host
 * metadata.
 */

import { cpus, platform, arch, release, totalmem } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { UnifiedTargetControllerManager } from '@agent-os/browser-tools';

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

async function benchController(controller: 'computer' | 'browser' | 'terminal', iterations: number): Promise<{
  controller: string;
  iterations: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}> {
  const root = mkdtempSync(join(tmpdir(), `aos-bench-to-${controller}-`));
  const manager = new UnifiedTargetControllerManager({
    stateDir: join(root, 'state'),
    getTrustedSignerKeys: () => [],
    computerDriver: {
      kind: 'simulated',
      run: async ({ signal }) => {
        await new Promise((r) => setTimeout(r, 15));
        return signal.aborted ? { ok: false, aborted: true, summary: 'aborted' } : { ok: true, summary: 'ok' };
      },
    },
    browserDriver: {
      kind: 'simulated',
      run: async ({ signal }) => {
        await new Promise((r) => setTimeout(r, 15));
        return signal.aborted ? { ok: false, aborted: true, summary: 'aborted' } : { ok: true, summary: 'ok' };
      },
    },
    terminalExecutor: async ({ signal }) => {
      await new Promise((r) => setTimeout(r, 15));
      return signal.aborted
        ? { exitCode: null, signal: 'SIGKILL', exitStatus: 'aborted', timedOut: false, stdout: '', stderr: '' }
        : { exitCode: 0, signal: null, exitStatus: 'exited', timedOut: false, stdout: 'ok', stderr: '' };
    },
  });

  const samples: number[] = [];
  try {
    for (let i = 0; i < iterations; i++) {
      const started = manager.startSession({
        controllers: [controller],
        mode: 'native',
        targetBackend: 'local-os-sandbox',
        appAllowlist: controller === 'computer' ? ['Notepad'] : [],
        allowedOrigins: controller === 'browser' ? ['https://example.com'] : [],
        ...(controller === 'terminal' ? { terminalRoot: root } : {}),
      });
      const inFlight = manager
        .dispatchAction(started.session.sessionId, {
          controller,
          grantId: started.grantId,
          ...(controller === 'computer' ? { action: 'inspect', target: 'Notepad' } : {}),
          ...(controller === 'browser' ? { action: 'navigate', url: 'https://example.com' } : {}),
          ...(controller === 'terminal' ? { action: 'exec', command: process.execPath, args: ['-e', 'console.log(1)'], cwd: root } : {}),
        } as Parameters<typeof manager.dispatchAction>[1])
        .catch(() => undefined);
      await new Promise((r) => setTimeout(r, 2));
      const t0 = performance.now();
      manager.takeOver(started.session.sessionId, { inputSource: i % 2 === 0 ? 'keyboard' : 'pointer' });
      const elapsed = performance.now() - t0;
      samples.push(elapsed);
      await inFlight;
    }
  } finally {
    manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }

  return {
    controller,
    iterations,
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p99Ms: percentile(samples, 99),
    maxMs: Number(Math.max(...samples).toFixed(3)),
  };
}

async function main(): Promise<void> {
  const iterations = Number(process.env.BENCH_ITERATIONS ?? '10');
  const cpuModel = cpus()[0]?.model ?? 'unknown';
  const host = {
    os: `${platform()}/${arch()} ${release()}`,
    cpu: cpuModel,
    ramGb: Number((totalmem() / (1024 ** 3)).toFixed(1)),
    node: process.version,
  };
  const results = [
    await benchController('computer', iterations),
    await benchController('browser', iterations),
    await benchController('terminal', iterations),
  ];
  console.log(JSON.stringify({ measuredAt: new Date().toISOString(), host, results }, null, 2));
}

void main();
