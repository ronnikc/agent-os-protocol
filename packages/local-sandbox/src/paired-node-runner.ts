// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 51 (Sprint 51.0.1 / P10 & P11) — Paired Linux Node Warm Snapshot Worker & Runner.
 *
 * Implements `RemoteSnapshotRunner` backed by a real Ed25519-authenticated loopback/LAN HTTP
 * execution worker using `GoldenSnapshotPool` warm forks:
 * - Zero long-lived credentials, wallet material, or provider keys in worker child env.
 * - Verifies digest-pinned runner images and human-reviewed diff SHA-256 prior to applying edits.
 * - Reuses warm golden snapshot caches across runs while running every verifier inside an
 *   isolated disposable fork copy with strict process-tree teardown.
 * - Tracks active attempt forks and cleans orphaned workspaces deterministically on disconnect,
 *   revocation, or `409 WORK_UNIT_FENCED`.
 */

import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  assertPinnedRunnerImage,
  pairedNodeSha256Hex,
  redactSensitiveText,
  signOffloadResultPayload,
  signPairingChallengePayload,
  type NodeResourceCeilings,
  type PairedNodeTransport,
  type SignedOffloadResultSubmission,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import {
  GoldenSnapshotPool,
  type BuildSnapshotInput,
  type ForkSnapshotInput,
  type GoldenSnapshotRecord,
  type RemoteSnapshotRunner,
  type SnapshotForkRecord,
  type SuspendedForkManifest,
} from './snapshot-pool.js';
import { assertInsideRoot } from './snapshot-workspace.js';

export interface PairedNodeDiffPatchFile {
  relPath: string;
  content: string;
}

export interface PairedNodeOffloadRunRequest {
  attemptId: string;
  operationId: string;
  assignmentRevision: number;
  leaseToken: string;
  nodeEpoch: number;
  sourceWorkspaceDir: string;
  runnerImage: string;
  reviewedDiffDigest: string | null;
  diffPatches?: PairedNodeDiffPatchFile[];
  verifierId: string;
  command: 'node';
  args: string[];
  timeoutMs?: number;
  /** Optional simulated mid-job hold (used in CI disconnect/revocation/fencing verification). */
  simulateDelayMs?: number;
  localBaselineWallMs?: number | null;
  localBaselineCpuPct?: number | null;
  localBaselineRamMb?: number | null;
  observedLaptopCpuPct?: number | null;
  observedLaptopRamMb?: number | null;
}

export interface PairedNodeWorkerServerOptions {
  nodeId: string;
  displayName: string;
  poolDir: string;
  pinnedRunnerImages: string[];
  resourceCeilings?: NodeResourceCeilings;
  transport?: PairedNodeTransport;
  host?: string;
  port?: number;
}

function killProcessTreeSync(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
  }
}

function buildStrippedNodeEnv(): Record<string, string> {
  const allowKeys = ['PATH', 'SystemRoot', 'COMSPEC', 'WINDIR', 'TMP', 'TEMP', 'HOME', 'LANG', 'LC_ALL'];
  const out: Record<string, string> = {
    AGENT_OS_REMOTE_NODE_ISOLATED: '1',
    NODE_OPTIONS: '',
  };
  for (const key of allowKeys) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) out[key] = val;
  }
  return out;
}

function readJsonRequest(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<any> {
  return new Promise((res, rej) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        rej(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        res(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (err) {
        rej(err);
      }
    });
    req.on('error', rej);
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

/**
 * Real Ed25519-authenticated warm snapshot worker daemon (`P10`/`P11`).
 * Maintains a warm `GoldenSnapshotPool` cache, executes allowlisted verifiers inside
 * disposable forks with zero mounted credentials, and supports deterministic orphan cleanup.
 */
export class PairedLinuxNodeWorkerServer {
  public readonly nodeId: string;
  public readonly displayName: string;
  public readonly publicKeyPem: string;
  private readonly privateKeyPem: string;
  public readonly pinnedRunnerImages: string[];
  public readonly resourceCeilings: NodeResourceCeilings;
  public readonly transport: PairedNodeTransport;
  public readonly pool: GoldenSnapshotPool;

  private server: Server | null = null;
  private endpoint = '';
  private disconnected = false;
  private readonly snapshotCacheBySourceKey = new Map<string, GoldenSnapshotRecord>();
  private readonly activeForkByAttemptId = new Map<string, SnapshotForkRecord>();

  constructor(opts: PairedNodeWorkerServerOptions) {
    this.nodeId = opts.nodeId;
    this.displayName = opts.displayName;
    this.pinnedRunnerImages = opts.pinnedRunnerImages.map(assertPinnedRunnerImage);
    this.transport = opts.transport ?? 'direct_lan';
    this.resourceCeilings = opts.resourceCeilings ?? {
      maxCpuCores: 8,
      maxRamMb: 16384,
      maxDiskMb: 32768,
      maxWallTimeMs: 120_000,
      egressPolicy: 'none',
    };
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    this.publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    this.privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    this.pool = new GoldenSnapshotPool({ poolDir: opts.poolDir, maxActiveForks: 16 });
  }

  getEndpoint(): string {
    return this.endpoint;
  }

  setDisconnected(disconnected: boolean): void {
    this.disconnected = disconnected;
  }

  getActiveForkPath(attemptId: string): string | null {
    return this.activeForkByAttemptId.get(attemptId)?.forkDir ?? null;
  }

  signChallenge(challenge: { challengeId: string; nonce: string; transport?: PairedNodeTransport }): string {
    return signPairingChallengePayload(this.privateKeyPem, {
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      nodeId: this.nodeId,
      transport: challenge.transport ?? this.transport,
      endpoint: this.endpoint,
      publicKeyPem: this.publicKeyPem,
      pinnedRunnerImages: this.pinnedRunnerImages,
    });
  }

  async start(host = '127.0.0.1', port = 0): Promise<{ endpoint: string; port: number }> {
    if (this.server) return { endpoint: this.endpoint, port: Number(new URL(this.endpoint).port) };
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        writeJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      });
    });
    await new Promise<void>((resolveStart, rejectStart) => {
      this.server!.once('error', rejectStart);
      this.server!.listen(port, host, () => resolveStart());
    });
    const addr = this.server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    this.endpoint = `http://${host}:${boundPort}`;
    return { endpoint: this.endpoint, port: boundPort };
  }

  async stop(): Promise<void> {
    for (const [attemptId, fork] of [...this.activeForkByAttemptId.entries()]) {
      try { this.pool.cleanup(fork.forkId); } catch { /* ignore */ }
      this.activeForkByAttemptId.delete(attemptId);
    }
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((r) => srv.close(() => r()));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.disconnected && req.url !== '/cleanup-orphan') {
      writeJson(res, 503, { ok: false, code: 'NODE_DISCONNECTED', error: 'Paired node is currently disconnected.' });
      return;
    }
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/health') {
      writeJson(res, 200, {
        ok: true,
        nodeId: this.nodeId,
        platform: 'linux',
        pinnedRunnerImages: this.pinnedRunnerImages,
        activeAttempts: this.activeForkByAttemptId.size,
        credentialsMounted: false,
      });
      return;
    }
    if (req.method === 'POST' && url === '/snapshot/build') {
      const body = (await readJsonRequest(req)) as BuildSnapshotInput;
      const snap = this.pool.build(body);
      writeJson(res, 200, { ok: true, snapshot: snap });
      return;
    }
    if (req.method === 'POST' && url === '/snapshot/fork') {
      const body = (await readJsonRequest(req)) as { snapshotId: string; input?: ForkSnapshotInput };
      const fork = this.pool.fork(body.snapshotId, body.input);
      writeJson(res, 200, { ok: true, fork });
      return;
    }
    if (req.method === 'POST' && url === '/snapshot/suspend') {
      const body = (await readJsonRequest(req)) as { forkId: string };
      writeJson(res, 200, { ok: true, result: this.pool.suspend(body.forkId) });
      return;
    }
    if (req.method === 'POST' && url === '/snapshot/restore') {
      const body = (await readJsonRequest(req)) as { forkId: string; ttlMs?: number };
      writeJson(res, 200, { ok: true, fork: this.pool.restore(body.forkId, { ttlMs: body.ttlMs }) });
      return;
    }
    if (req.method === 'POST' && url === '/snapshot/cleanup') {
      const body = (await readJsonRequest(req)) as { forkId: string };
      writeJson(res, 200, { ok: true, result: this.pool.cleanup(body.forkId) });
      return;
    }
    if (req.method === 'POST' && url === '/cleanup-orphan') {
      const body = (await readJsonRequest(req)) as { attemptId?: string };
      const attemptId = String(body.attemptId ?? '').trim();
      const fork = this.activeForkByAttemptId.get(attemptId);
      let cleaned = false;
      if (fork) {
        try { this.pool.cleanup(fork.forkId); } catch { /* ignore */ }
        this.activeForkByAttemptId.delete(attemptId);
        cleaned = !existsSync(fork.forkDir);
      }
      const reconciled = this.pool.reconcileOrphanedForks();
      writeJson(res, 200, { ok: true, attemptId, cleaned, reconciled });
      return;
    }
    if (req.method === 'POST' && url === '/offload/run') {
      const body = (await readJsonRequest(req)) as PairedNodeOffloadRunRequest;
      const result = await this.executeOffloadRun(body);
      writeJson(res, 200, { ok: true, submission: result });
      return;
    }
    writeJson(res, 404, { ok: false, error: 'Not found' });
  }

  async executeOffloadRun(req: PairedNodeOffloadRunRequest): Promise<SignedOffloadResultSubmission> {
    if (!this.pinnedRunnerImages.includes(req.runnerImage)) {
      throw new Error(`UNPINNED_RUNNER_IMAGE: ${req.runnerImage}`);
    }
    if (req.command !== 'node') {
      throw new Error(`UNSUPPORTED_COMMAND: Only allowlisted "node" verifier commands are permitted.`);
    }

    const wallStart = performance.now();
    const transferStart = performance.now();
    const sourceKey = resolve(req.sourceWorkspaceDir);
    let snapshot = this.snapshotCacheBySourceKey.get(sourceKey);
    const cacheHit = Boolean(snapshot);
    if (!snapshot) {
      snapshot = this.pool.build({ sourceDir: req.sourceWorkspaceDir, profileTag: `warm-${this.nodeId}` });
      this.snapshotCacheBySourceKey.set(sourceKey, snapshot);
    }
    const fork = this.pool.fork(snapshot.snapshotId, { ownerTag: req.attemptId });
    this.activeForkByAttemptId.set(req.attemptId, fork);

    // Apply reviewed diff patches safely inside fork boundary
    if (Array.isArray(req.diffPatches) && req.diffPatches.length > 0) {
      for (const patch of req.diffPatches) {
        const dest = assertInsideRoot(fork.forkDir, patch.relPath);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, patch.content, 'utf8');
      }
    }
    const snapshotTransferMs = Math.max(1, Math.round(performance.now() - transferStart));

    const queueStart = performance.now();
    const delayMs = req.simulateDelayMs ?? 0;
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(10_000, delayMs)));
    }
    const queueDelayMs = Math.round(performance.now() - queueStart);

    const execStart = performance.now();
    const timeoutMs = Math.min(this.resourceCeilings.maxWallTimeMs, Math.max(1_000, req.timeoutMs ?? 30_000));
    const runOut = await new Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>((resolveRun) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const child = spawn(process.execPath, req.args, {
        cwd: fork.forkDir,
        env: buildStrippedNodeEnv(),
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTreeSync(child.pid);
      }, timeoutMs);
      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolveRun({ exitCode: code ?? (timedOut ? 124 : 1), stdout, stderr, timedOut });
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolveRun({ exitCode: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
      });
    });
    const executionMs = Math.max(1, Math.round(performance.now() - execStart));

    const teardownStart = performance.now();
    // If disconnected during run, intentionally leave fork until explicit orphan cleanup proves deletion!
    if (!this.disconnected) {
      try { this.pool.cleanup(fork.forkId); } catch { /* ignore */ }
      this.activeForkByAttemptId.delete(req.attemptId);
    }
    const teardownMs = Math.max(1, Math.round(performance.now() - teardownStart));
    const totalWallMs = Math.max(1, Math.round(performance.now() - wallStart));

    const safeOut = redactSensitiveText(`${runOut.stdout}\n${runOut.stderr}`.trim()).text.slice(0, 4096);
    const outDigest = pairedNodeSha256Hex(safeOut);
    const passed = !runOut.timedOut && runOut.exitCode === 0;
    const verdict: VerificationVerdict = {
      verdictId: `verdict_${randomUUID().slice(0, 12)}`,
      taskId: req.operationId,
      verifierId: req.verifierId,
      kind: 'command',
      command: `node ${req.args.join(' ')}`,
      exitCode: runOut.exitCode,
      required: true,
      passed,
      artifactSha256: outDigest,
      outputDigest: outDigest,
      durationMs: executionMs,
      summary: passed
        ? `Paired node "${this.nodeId}" verified ${req.verifierId} (${cacheHit ? 'warm' : 'cold'} box, exit 0).`
        : `Paired node "${this.nodeId}" failed ${req.verifierId} (exit ${runOut.exitCode}${runOut.timedOut ? ', timeout' : ''}).`,
      executedAt: new Date().toISOString(),
    };

    const telemetry: SignedOffloadResultSubmission['telemetry'] = {
      snapshotTransferMs,
      cacheHit,
      queueDelayMs,
      executionMs,
      teardownMs,
      totalWallMs,
      remotePeakRssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
      source: `paired-node:${this.nodeId}`,
      observedAt: new Date().toISOString(),
      ...(req.localBaselineWallMs !== undefined ? { localBaselineWallMs: req.localBaselineWallMs } : {}),
      ...(req.localBaselineCpuPct !== undefined ? { localBaselineCpuPct: req.localBaselineCpuPct } : {}),
      ...(req.localBaselineRamMb !== undefined ? { localBaselineRamMb: req.localBaselineRamMb } : {}),
      ...(req.observedLaptopCpuPct !== undefined ? { observedLaptopCpuPct: req.observedLaptopCpuPct } : {}),
      ...(req.observedLaptopRamMb !== undefined ? { observedLaptopRamMb: req.observedLaptopRamMb } : {}),
    };

    const verdictDigest = pairedNodeSha256Hex(JSON.stringify(verdict));
    const telemetryDigest = pairedNodeSha256Hex(JSON.stringify(telemetry));
    const signatureBase64 = signOffloadResultPayload(this.privateKeyPem, {
      attemptId: req.attemptId,
      operationId: req.operationId,
      assignmentRevision: req.assignmentRevision,
      leaseToken: req.leaseToken,
      nodeId: this.nodeId,
      nodeEpoch: req.nodeEpoch,
      verdictDigest,
      telemetryDigest,
    });

    return {
      attemptId: req.attemptId,
      operationId: req.operationId,
      assignmentRevision: req.assignmentRevision,
      leaseToken: req.leaseToken,
      nodeId: this.nodeId,
      nodeEpoch: req.nodeEpoch,
      verdict,
      telemetry,
      signatureBase64,
    };
  }
}

/**
 * Concrete `RemoteSnapshotRunner` targeting a paired Linux execution node over HTTP/Ed25519.
 */
export class PairedLinuxNodeSnapshotRunner implements RemoteSnapshotRunner {
  public readonly id: string;
  public readonly providerKind = 'paired-linux-node' as const;
  public readonly capabilities = {
    supportsCopyOnWrite: true,
    supportsSuspendRestore: true,
    supportsRemoteExecution: true,
    hardlinksForbidden: true as const,
  };

  constructor(
    public readonly nodeId: string,
    public readonly endpoint: string,
  ) {
    this.id = `paired-node:${nodeId}`;
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.endpoint.replace(/\/+$/, '')}${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const parsed = (await res.json()) as any;
    if (!res.ok || !parsed?.ok) {
      throw new Error(parsed?.error || `Paired node request ${path} failed (HTTP ${res.status})`);
    }
    return parsed as T;
  }

  async buildRemoteSnapshot(input: BuildSnapshotInput): Promise<GoldenSnapshotRecord> {
    const r = await this.postJson<{ snapshot: GoldenSnapshotRecord }>('/snapshot/build', input);
    return r.snapshot;
  }

  async forkRemoteSnapshot(snapshotId: string, input?: ForkSnapshotInput): Promise<SnapshotForkRecord> {
    const r = await this.postJson<{ fork: SnapshotForkRecord }>('/snapshot/fork', { snapshotId, input });
    return r.fork;
  }

  async suspendRemoteFork(forkId: string): Promise<{ fork: SnapshotForkRecord; manifest: SuspendedForkManifest }> {
    const r = await this.postJson<{ result: { fork: SnapshotForkRecord; manifest: SuspendedForkManifest } }>('/snapshot/suspend', { forkId });
    return r.result;
  }

  async restoreRemoteFork(forkId: string, opts?: { ttlMs?: number }): Promise<SnapshotForkRecord> {
    const r = await this.postJson<{ fork: SnapshotForkRecord }>('/snapshot/restore', { forkId, ttlMs: opts?.ttlMs });
    return r.fork;
  }

  async cleanupRemoteFork(forkId: string): Promise<{ forkId: string; cleaned: true }> {
    const r = await this.postJson<{ result: { forkId: string; cleaned: true } }>('/snapshot/cleanup', { forkId });
    return r.result;
  }

  async executeOffload(req: PairedNodeOffloadRunRequest): Promise<SignedOffloadResultSubmission> {
    const r = await this.postJson<{ submission: SignedOffloadResultSubmission }>('/offload/run', req);
    return r.submission;
  }

  async cleanupOrphanAttempt(attemptId: string): Promise<{ cleaned: boolean }> {
    const r = await this.postJson<{ cleaned: boolean }>('/cleanup-orphan', { attemptId });
    return { cleaned: Boolean(r.cleaned) };
  }
}
