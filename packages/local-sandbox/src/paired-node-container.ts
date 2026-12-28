// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, chmodSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { describeNodeInput, type ReviewedNodeInput } from './reviewed-node-input.js';
import { performance } from 'node:perf_hooks';
import {
  assertPinnedRunnerImage, redactSensitiveText, scanObjectForRemoteSecrets, type NodeResourceCeilings,
} from '@agent-os-protocol/protocol-core';

const dockerPath = '/usr/bin/docker';
const dockerEnv = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent' };
function docker(args: string[]) {
  return execFileSync(dockerPath, args, { env: dockerEnv, timeout: 10_000, killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4096, encoding: 'utf8' }).trim();
}

// Registry references use a distribution digest. Air-gapped local images use their
// immutable Docker config ID in an explicit reserved namespace. Never resolve a tag.
export function containerArgs(image: string, fork: string, entry: string, limits: NodeResourceCeilings) {
  const pinned = assertPinnedRunnerImage(image);
  const ref = pinned.startsWith('local/agent-os-runner@') ? pinned.split('@')[1]! : pinned;
  if (/[,\r\n"]/.test(fork) || !fork.startsWith('/') || !/^[a-zA-Z0-9_@][a-zA-Z0-9_@.+/-]*\.[cm]?js$/.test(entry)
      || entry.includes('..') || ![limits.maxRamMb, limits.maxDiskMb, limits.maxWallTimeMs,
        limits.maxCpuCores].every(x => Number.isSafeInteger(x) && x > 0)
      || limits.maxDiskMb < 256 || limits.maxRamMb < 256 || !['none', 'loopback_only'].includes(limits.egressPolicy)) {
    throw new Error('Invalid container configuration');
  }
  return ['create', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--user=65534:65534', '--pids-limit=128',
    '--cpus=' + limits.maxCpuCores, '--memory=' + limits.maxRamMb + 'm', '--memory-swap=' + limits.maxRamMb + 'm',
    '--log-driver=none', '--shm-size=16m', '--ulimit=nofile=1024:1024', '--ulimit=core=0',
    '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,mode=1777,size=' + Math.min(1024, limits.maxDiskMb - 128) + 'm',
    '--mount', 'type=bind,source=' + fork + ',target=/workspace,readonly,bind-recursive=disabled',
    '--workdir=/workspace', '--env=HOME=/tmp', '--env=AGENT_OS_REMOTE_NODE_ISOLATED=1',
    '--entrypoint=node', ref, './' + entry];
}

export async function runPairedContainer(image: string, fork: string, entry: string, limits: NodeResourceCeilings,
    signal: AbortSignal, emit: (text: string) => void) {
  if (process.platform !== 'linux' || !existsSync(dockerPath)) throw new Error('Linux Docker is required');
  const args = containerArgs(image, fork, entry, limits);
  signal.throwIfAborted();
  const volumes = docker(['image', 'inspect', '--format', '{{json .Config.Volumes}}', args.at(-2)!]);
  if (volumes !== 'null' && volumes !== '{}') throw new Error('Implicit image volumes are forbidden');
  const name = 'aos-paired-' + randomUUID();
  const started = performance.now();
  let exitCode = 125;
  let log = '';
  let pending = '';
  let bytes = 0;
  const send = (raw: string) => {
    const scrubbed = redactSensitiveText(raw.replace(/[\u0000-\u001f\u007f]/g, ' ')).text;
    const line = scanObjectForRemoteSecrets(scrubbed) ? '[redacted]' : scrubbed.slice(0, 1024);
    log += line + '\n';
    emit(line);
  };
  let cpuUs: number | null = null;
  let peakBytes: number | null = null;
  let created = false;
  let executionMs = 0;
  try {
    const id = docker(['create', '--name', name, ...args.slice(1)]);
    created = true;
    signal.throwIfAborted();
    const status = await new Promise<number>((resolve, reject) => {
      const cli = spawn(dockerPath, ['start', '--attach', name], {
        env: dockerEnv, stdio: ['ignore', 'pipe', 'pipe'],
      });
      // Linux cgroup v2 samples are optional. Do not substitute worker process RSS.
      const monitor = setInterval(() => {
        if (!/^[a-f0-9]{64}$/.test(id)) return;
        for (const rel of ['system.slice/docker-' + id + '.scope', 'docker/' + id]) {
          try {
            const base = join('/sys/fs/cgroup', rel);
            const usage = Number(/^usage_usec (\d+)/m.exec(readFileSync(join(base, 'cpu.stat'), 'utf8'))?.[1]);
            const peak = Number(readFileSync(join(base, 'memory.peak'), 'utf8'));
            if (Number.isFinite(usage) && peak > 0 && Number.isFinite(peak)) {
              cpuUs = usage;
              peakBytes = peak;
              break;
            }
          } catch { /* No accessible cgroup sample */ }
        }
      }, 50);
      let failed = false;
      const abort = () => { failed = true; cli.kill('SIGKILL'); };
      const timer = setTimeout(abort, Math.max(1, limits.maxWallTimeMs - (performance.now() - started)));
      signal.addEventListener('abort', abort, { once: true });
      for (const output of [cli.stdout, cli.stderr]) {
        output.setEncoding('utf8');
        output.on('data', (chunk: string) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > 32_768) { abort(); return; }
          pending += chunk;
          const lines = pending.split('\n');
          pending = lines.pop()!;
          for (const line of lines) if (line) send(line);
        });
      }
      cli.once('error', reject);
      cli.once('close', code => {
        clearInterval(monitor);
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(failed ? 124 : code ?? 125);
      });
    });
    if (pending) send(pending);
    if (status === 124) exitCode = 124;
    else {
      const state = docker(['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', name]);
      const match = /^exited (\d+)$/.exec(state);
      if (!match || Number(match[1]) !== status) throw new Error('Unconfirmed container exit');
      exitCode = status;
    }
    executionMs = Math.round(performance.now() - started);
  } finally {
    if (created) docker(['rm', '--force', '--volumes', name]);
  }
  signal.throwIfAborted();
  const memory = peakBytes as number | null;
  const cpu = cpuUs as number | null;
  return { exitCode, log, executionMs,
    peakMb: memory === null ? null : memory / 1048576,
    cpuPct: cpu === null || !executionMs ? null : cpu / (10 * executionMs), teardownMs: Math.max(0, Math.round(performance.now() - started) - executionMs) };
}

// Explicit, local-only measurement of the identical immutable input under identical limits.
export async function measurePairedBaseline(input: ReviewedNodeInput, limits: NodeResourceCeilings, signal: AbortSignal) {
  const { reviewedDiffDigest } = describeNodeInput(input);
  const dir = mkdtempSync(join(tmpdir(), 'aos-baseline-'));
  const fork = join(dir, 'workspace');
  const start = performance.now();
  try {
    const overlay = new Map(input.patches.map(f => [f.relPath, f.content]));
    for (const f of input.files) {
      const path = join(fork, f.relPath);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, overlay.get(f.relPath) ?? f.content, { flag: 'wx', mode: 0o444 });
      for (let d = dirname(path); d !== dir; d = dirname(d)) chmodSync(d, 0o755);
    }
    const run = await runPairedContainer(input.runnerImage, fork, input.entry, limits, signal, () => {});
    if (run.exitCode !== 0) throw new Error('Baseline verifier failed');
    return { reviewedDiffDigest, localBaselineWallMs: Math.round(performance.now() - start),
      localBaselineCpuPct: run.cpuPct ?? undefined, localBaselineRamMb: run.peakMb ?? undefined };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
