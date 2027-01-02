// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify,
} from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  verifyAndRestoreActorHibernationBundle,
  type ActorHibernationBundleEnvelope, type VerifyAndRestoreBundleInput, type PairedExecutionNodeRegistry,
  assertPinnedRunnerImage, assertStatePathOutsideWorkspace, pairedNodeSha256Hex as hash,
  PairedNodeError, signOffloadResultPayload, signPairingChallengePayload, validateNodeTransportEndpoint,
  type NodeResourceCeilings, type PairedExecutionNodeRecord, type PairedNodeTransport,
  type RemoteOffloadAttemptRecord, type SignedOffloadResultSubmission, type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import { GoldenSnapshotPool, LocalSnapshotPoolRunner, type RemoteSnapshotRunner } from './snapshot-pool.js';
import { runPairedContainer } from './paired-node-container.js';
import { describeNodeInput, type ReviewedNodeInput } from './reviewed-node-input.js';

interface Binding {
  attemptId: string;
  operationId: string;
  assignmentRevision: number;
  leaseToken: string;
  nodeEpoch: number;
  sourceFingerprint: string;
  reviewedDiffDigest: string;
  runnerImage: string;
}
interface Job { binding: Binding; input: ReviewedNodeInput }
interface RestoreReceipt {
  bundleId: string;
  fileManifestSha256: string;
  restoredFileCount: number;
}

interface Frame {
  restored?: RestoreReceipt;
  ticket?: string;
  warmKey?: string;
  profile?: string;
  cleaned?: boolean;
  line?: string;
  submission?: SignedOffloadResultSubmission;
}
interface Credentials { nonce: string; ticket: string; signature: string; digest: string }

export interface PairedNodeWorkerServerOptions {
  nodeId: string;
  displayName: string;
  poolDir: string;
  pinnedRunnerImages: string[];
  operatorPublicKeyPem: string;
  privateKeyPem?: string;
  resourceCeilings?: NodeResourceCeilings;
  transport?: PairedNodeTransport;
  advertisedOrigin?: string;
  /** Opt in only with an atomic, single-use claim on a locally approved
   * envelope digest. Keys, policy, minimum generation and target stay here. */
  claimActorRestore?: (envelopeSha256: string) =>
    (Omit<VerifyAndRestoreBundleInput, 'bundle' | 'destinationNodeId' | 'destinationTransport'> &
      { minCheckpointGeneration: number }) | null;
}

function proof(node: string, path: string, nonce: string, ticket: string, digest: string) {
  return Buffer.from(JSON.stringify(['agent-os-dispatch/v2', node, 'POST', path, nonce, ticket, digest]));
}

function profile(images: string[], c: NodeResourceCeilings) {
  return hash(JSON.stringify([[...images].sort(), c.maxCpuCores, c.maxRamMb, c.maxDiskMb, c.maxWallTimeMs, c.egressPolicy]));
}

function frameProof(nonce: string, seq: number, frame: Frame) {
  return Buffer.from(JSON.stringify(['agent-os-worker-frame/v2', nonce, seq, frame]));
}

export function operatorSigningKey(stateDir: string, workspaceDir: string) {
  const file = join(stateDir, 'operator-ed25519.pem');
  assertStatePathOutsideWorkspace(file, workspaceDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  }
  assertStatePathOutsideWorkspace(file, workspaceDir);
  const privateKeyPem = readFileSync(file, 'utf8');
  if (createPrivateKey(privateKeyPem).asymmetricKeyType !== 'ed25519') throw new Error('Invalid operator key');
  return { privateKeyPem, publicKeyPem: createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }).toString() };
}

// Only a loopback listener. Put TLS on a private ingress or use a private port-forward.
// The operator public key is provisioned on the worker independently of any HTTP request.
export class PairedLinuxNodeWorkerServer {
  readonly nodeId: string;
  readonly displayName: string;
  readonly publicKeyPem: string;
  private readonly privateKeyPem: string;
  readonly pinnedRunnerImages: string[];
  readonly resourceCeilings: NodeResourceCeilings;
  readonly pool: GoldenSnapshotPool;
  private readonly snapshots: RemoteSnapshotRunner;
  private endpoint = '';
  private server?: Server;
  private active?: AbortController;
  private activeId?: string;
  private warm?: { key: string; snapshotId: string; files: ReviewedNodeInput['files'] };
  private readonly tickets = new Map<string, number>();
  private readonly finished = new Set<string>();

  constructor(private readonly opts: PairedNodeWorkerServerOptions) {
    this.nodeId = opts.nodeId;
    this.displayName = opts.displayName;
    this.pinnedRunnerImages = opts.pinnedRunnerImages.map(assertPinnedRunnerImage);
    this.resourceCeilings = structuredClone(opts.resourceCeilings ?? {
      maxCpuCores: 2, maxRamMb: 1024, maxDiskMb: 1024, maxWallTimeMs: 120_000, egressPolicy: 'none',
    });
    const operatorKey = createPublicKey(opts.operatorPublicKeyPem);
    if (operatorKey.asymmetricKeyType !== 'ed25519' || !opts.operatorPublicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----')) {
      throw new Error('An Ed25519 operator public key is required');
    }
    const privateKey = opts.privateKeyPem ? createPrivateKey(opts.privateKeyPem) : generateKeyPairSync('ed25519').privateKey;
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Invalid worker key');
    this.privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    this.publicKeyPem = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
    const guard = join(opts.poolDir, 'private-pool');
    assertStatePathOutsideWorkspace(guard);
    mkdirSync(opts.poolDir, { recursive: true, mode: 0o700 });
    assertStatePathOutsideWorkspace(guard);
    this.pool = new GoldenSnapshotPool({ poolDir: opts.poolDir, maxActiveForks: 1 });
    this.snapshots = new LocalSnapshotPoolRunner(this.pool);
    this.pool.reconcileOrphanedForks();
  }

  signChallenge(challenge: { challengeId: string; nonce: string; transport: PairedNodeTransport }) {
    const endpoint = validateNodeTransportEndpoint(challenge.transport, this.endpoint);
    return signPairingChallengePayload(this.privateKeyPem, {
      challengeId: challenge.challengeId, nonce: challenge.nonce, transport: challenge.transport,
      endpoint, nodeId: this.nodeId, publicKeyPem: this.publicKeyPem,
      pinnedRunnerImages: this.pinnedRunnerImages, resourceCeilings: this.resourceCeilings,
    });
  }

  async start(host = '127.0.0.1', port = 0) {
    if (host !== '127.0.0.1' || this.server) throw new Error('Use a single loopback worker and private TLS ingress');
    const advertised = this.opts.advertisedOrigin
      ? validateNodeTransportEndpoint(this.opts.transport ?? 'direct_lan', this.opts.advertisedOrigin) : undefined;
    const server = this.server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(403);
        res.end();
      });
    });
    server.maxConnections = 16;
    await new Promise<void>((ok, fail) => server.once('error', fail).listen(port, host, ok));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing worker address');
    this.endpoint = advertised ?? `http://127.0.0.1:${address.port}`;
    return { endpoint: this.endpoint };
  }

  async stop() {
    this.active?.abort();
    this.tickets.clear();
    const server = this.server;
    if (server) await new Promise<void>(ok => { server.close(() => ok()); server.closeAllConnections(); });
    this.server = undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const start = performance.now();
    // Worktree operations can outlast the HTTP keep-alive window. Do not leave
    // sockets pooled across independent authenticated worker transactions.
    res.setHeader('Connection', 'close');
    const path = req.url ?? '';
    const restoring = path === '/actor/restore' && this.opts.claimActorRestore !== undefined;
    if (req.method !== 'POST' || (!restoring && !['/health', '/offload/run', '/cleanup-status', '/cancel'].includes(path))) throw new Error();
    const header = (name: string) => String(req.headers['x-aos-' + name] ?? '');
    const nonce = header('nonce'), ticket = header('ticket'), digest = header('digest');
    if (!/^[a-f0-9-]{36}$/.test(nonce) || !verify(null, proof(this.nodeId, path, nonce, ticket, digest),
        this.opts.operatorPublicKeyPem, Buffer.from(header('signature'), 'base64'))) throw new Error();
    const now = Date.now();
    for (const [id, expires] of this.tickets) if (expires <= now) this.tickets.delete(id);
    if (path !== '/health' && !this.tickets.delete(ticket)) throw new Error();
    let size = 0;
    const parts: Buffer[] = [];
    for await (const part of req) {
      size += part.length;
      if (size > (restoring || path === '/offload/run' ? 13 * 1024 * 1024 : 256)) throw new Error();
      parts.push(part);
    }
    const bytes = Buffer.concat(parts);
    if (hash(bytes) !== digest) throw new Error();
    let seq = 0;
    const emit = (frame: Frame) => {
      if (res.destroyed) return;
      const signature = sign(null, frameProof(nonce, seq++, frame), this.privateKeyPem).toString('base64');
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
      res.write(JSON.stringify({ frame, signature }) + '\n');
    };
    if (path === '/health') {
      if (this.tickets.size >= 128) throw new Error();
      const next = randomUUID();
      this.tickets.set(next, Date.now() + 30_000);
      emit({ ticket: next, warmKey: this.warm?.key, profile: profile(this.pinnedRunnerImages, this.resourceCeilings) });
    } else if (restoring) {
      if (this.active) throw new Error();
      const grant = this.opts.claimActorRestore?.(digest);
      if (!grant || existsSync(grant.targetWorkspaceDir)) throw new Error();
      const bundle: ActorHibernationBundleEnvelope = JSON.parse(bytes.toString('utf8'));
      if (bundle.localOnly !== false) throw new Error();
      const result = verifyAndRestoreActorHibernationBundle({
        ...grant, bundle, destinationNodeId: this.nodeId, destinationTransport: this.opts.transport ?? 'direct_lan',
      });
      emit({ restored: { bundleId: result.bundleId, fileManifestSha256: result.fileManifestSha256,
        restoredFileCount: result.restoredFileCount } });
    } else if (path === '/cleanup-status' || path === '/cancel') {
      const id = bytes.toString();
      if (path === '/cancel' && this.activeId === id) {
        this.active?.abort();
        for (let i = 0; i < 100 && this.activeId === id; i++) await new Promise(ok => setTimeout(ok, 50));
      }
      emit({ cleaned: this.finished.has(id) });
    } else {
      if (this.active) { res.writeHead(409); res.end(); return; }
      const controller = this.active = new AbortController();
      res.once('close', () => { if (!res.writableEnded) controller.abort(); });
      try {
        const received = Math.round(performance.now());
        const transferMs = received - Math.round(start);
        const job = JSON.parse(bytes.toString()) as Job;
        const { binding: b, input } = job;
        if (Array.isArray(input.files) && !input.files.length && this.warm && b.sourceFingerprint === this.warm.key) {
          input.files = this.warm.files;
        }
        const description = describeNodeInput(input);
        if (!this.pinnedRunnerImages.includes(input.runnerImage) || b.runnerImage !== input.runnerImage
            || b.sourceFingerprint !== description.sourceFingerprint || b.reviewedDiffDigest !== description.reviewedDiffDigest
            || !/^offload_[a-f0-9-]{12,36}$/.test(b.attemptId) || this.finished.has(b.attemptId)) throw new Error();
        this.activeId = b.attemptId;
        const submission = await this.execute(job, transferMs, received, controller.signal, line => emit({ line }));
        emit({ submission });
      } finally { this.active = undefined; this.activeId = undefined; }
    }
    res.end();
  }

  private async execute({ binding, input }: Job, snapshotTransferMs: number, received: number, signal: AbortSignal, emit: (line: string) => void) {
    const key = binding.sourceFingerprint;
    const cacheHit = this.warm?.key === key;
    if (!cacheHit) {
      this.warm = undefined;
      for (const old of this.pool.listSnapshots()) this.pool.deleteSnapshot(old.snapshotId);
      const dir = mkdtempSync(join(this.opts.poolDir, 'receive-'));
      try {
        for (const { relPath, content } of input.files) {
          const path = join(dir, relPath);
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
        }
        const snap = await this.snapshots.buildRemoteSnapshot({ sourceDir: dir, profileTag: key, allowDirtyWorktree: true });
        if (snap.fileCount !== input.files.length || !snap.secretScanPassed) throw new Error('Incomplete snapshot');
        this.warm = { key, snapshotId: snap.snapshotId, files: input.files };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    const fork = await this.snapshots.forkRemoteSnapshot(this.warm!.snapshotId, {
      ownerTag: binding.attemptId, ttlMs: this.resourceCeilings.maxWallTimeMs + 30_000,
    });
    let run: Awaited<ReturnType<typeof runPairedContainer>>;
    let cleanedAt: number;
    try {
      chmodSync(fork.forkDir, 0o755);
      const overlay = new Map(input.patches.map(f => [f.relPath, f.content]));
      for (const { relPath, content } of input.files) {
        const path = join(fork.forkDir, relPath);
        for (let d = dirname(path); d !== fork.forkDir; d = dirname(d)) chmodSync(d, 0o755);
        if (hash(readFileSync(path)) !== hash(content)) throw new Error('Fork integrity check failed');
        if (overlay.has(relPath)) writeFileSync(path, overlay.get(relPath)!);
        chmodSync(path, 0o444);
      }
      run = await runPairedContainer(input.runnerImage, fork.forkDir, input.entry, this.resourceCeilings, signal, emit);
    } finally {
      await this.snapshots.cleanupRemoteFork(fork.forkId);
      if (existsSync(fork.forkDir)) throw new Error('Fork cleanup unconfirmed');
      this.finished.add(binding.attemptId);
      if (this.finished.size > 4096) this.finished.delete(this.finished.values().next().value!);
      cleanedAt = Math.round(performance.now());
    }
    const at = new Date().toISOString();
    const verdict: VerificationVerdict = {
      verdictId: 'verdict_' + randomUUID(), taskId: binding.operationId, verifierId: input.entry, kind: 'command',
      command: 'node ./' + input.entry, required: true, passed: run.exitCode === 0, exitCode: run.exitCode,
      artifactSha256: binding.reviewedDiffDigest, outputDigest: hash(run.log), durationMs: run.executionMs, executedAt: at,
      summary: `Paired verifier exited ${run.exitCode}.`,
    };
    const telemetry = {
      snapshotTransferMs, cacheHit, queueDelayMs: run.started - received, executionMs: run.executionMs,
      teardownMs: cleanedAt - run.started - run.executionMs,
      totalWallMs: snapshotTransferMs + cleanedAt - received,
      remotePeakRssMb: run.peakMb, source: 'paired-node:' + this.nodeId, observedAt: at,
    };
    const fields = { ...binding, nodeId: this.nodeId };
    const signatureBase64 = signOffloadResultPayload(this.privateKeyPem, {
      ...fields, verdictDigest: hash(JSON.stringify(verdict)), telemetryDigest: hash(JSON.stringify(telemetry)),
    });
    return { ...fields, verdict, telemetry, signatureBase64 };
  }
}

// No public API accepting a host source directory, executable, environment or fork path.
// RemoteSnapshotRunner operations stay behind the worker's single reviewed transaction.
export class PairedLinuxNodeSnapshotRunner {
  private readonly endpoint: string;
  private warmKey?: string;
  constructor(private readonly node: PairedExecutionNodeRecord, private readonly operatorPrivateKeyPem: string) {
    if (node.status === 'revoked') throw new PairedNodeError('NODE_REVOKED', 'Pairing revoked.', 403);
    this.endpoint = validateNodeTransportEndpoint(node.transport, node.endpoint);
  }

  private async exchange(path: string, text: string, ticket: string, signal: AbortSignal, receive: (frame: Frame) => void) {
    const nonce = randomUUID();
    const digest = hash(text);
    const signature = sign(null, proof(this.node.nodeId, path, nonce, ticket, digest), this.operatorPrivateKeyPem).toString('base64');
    const fields: Credentials = { nonce, ticket, digest, signature };
    const headers = Object.fromEntries(Object.entries(fields).map(([k, v]) => ['x-aos-' + k, v]));
    const response = await fetch(this.endpoint + path, {
      method: 'POST', body: text, headers, redirect: 'error', credentials: 'omit', signal,
    });
    if (!response.ok || !response.body) throw new Error(`Worker refused request (${response.status})`);
    let pending = '', seq = 0, total = 0;
    const decoder = new TextDecoder('utf8', { fatal: true });
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 512 * 1024) throw new Error('Worker response limit exceeded');
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop()!;
        for (const line of lines) {
          const { frame, signature: sig } = JSON.parse(line) as { frame: Frame; signature: string };
          if (!verify(null, frameProof(nonce, seq++, frame), this.node.publicKeyPem, Buffer.from(sig, 'base64'))) {
            throw new Error('Invalid worker proof');
          }
          receive(frame);
        }
      }
      if (pending || !seq || decoder.decode()) throw new Error('Incomplete worker response');
    } finally { await reader.cancel().catch(() => {}); }
  }

  async heartbeat(signal = AbortSignal.timeout(5000)) {
    let ticket = '';
    const check = () => this.exchange('/health', '{}', '', signal, frame => {
      if (frame.profile !== profile(this.node.pinnedRunnerImages, this.node.resourceCeilings)) {
        throw new Error('Worker profile changed. Pair again before dispatch.');
      }
      ticket = frame.ticket ?? '';
      this.warmKey = frame.warmKey;
    });
    try {
      await check();
    } catch (error) {
      const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
      // A proxy can still recycle an idle upstream connection. Retry only the
      // liveness probe with a fresh nonce and the original deadline. Never replay a job.
      if (signal.aborted || ticket || !['ECONNRESET', 'UND_ERR_SOCKET'].includes(cause?.code ?? '')) throw error;
      await check();
    }
    if (!ticket) throw new Error('No signed ticket');
    return ticket;
  }

  // Re-read the owner policy and live node epoch immediately before sending.
  // Only the sealed envelope is transferred. Never pass the worker ticket to inference.
  async restoreActor(registry: PairedExecutionNodeRegistry, bundle: ActorHibernationBundleEnvelope,
      ticket: string, signal = AbortSignal.timeout(30_000)): Promise<RestoreReceipt> {
    const policy = registry.getProjectOffloadPolicy(bundle.projectId);
    const node = registry.getNode(this.node.nodeId);
    const eligibility = bundle.destinationEligibility;
    if (bundle.localOnly !== false || !policy?.remoteOffloadApproved || policy.localOnly ||
        !node || node.status === 'revoked' || node.heartbeatFreshness !== 'reported' ||
        node.nodeEpoch !== this.node.nodeEpoch || node.endpoint !== this.endpoint ||
        policy.approvedNodeId !== node.nodeId || policy.approvedEpoch !== node.nodeEpoch ||
        policy.approvedKey !== node.keyFingerprintSha256 || node.keyFingerprintSha256 !== this.node.keyFingerprintSha256 ||
        !eligibility.allowedNodeIds?.includes(node.nodeId) || !eligibility.allowedTransports.includes(node.transport) ||
        eligibility.requiredPolicyDigest !== bundle.policyDigest) {
      throw new Error('Actor migration requires a current paired node and explicit project approval');
    }
    const text = JSON.stringify(bundle);
    if (Buffer.byteLength(text) > 13 * 1024 * 1024) throw new Error('Actor checkpoint exceeds transport limit');
    let receipt: RestoreReceipt | undefined;
    await this.exchange('/actor/restore', text, ticket, signal, frame => {
      if (receipt || !frame.restored) throw new Error('Unexpected restore response');
      receipt = frame.restored;
    });
    if (!receipt || receipt.bundleId !== bundle.bundleId || receipt.fileManifestSha256 !== bundle.fileManifestSha256) {
      throw new Error('Restore receipt mismatch');
    }
    return receipt;
  }

  async confirmedCleanup(attemptId: string, cancel = false) {
    const ticket = await this.heartbeat();
    let clean = false;
    await this.exchange(cancel ? '/cancel' : '/cleanup-status', attemptId, ticket, AbortSignal.timeout(8000), f => { clean = f.cleaned === true; });
    return clean;
  }

  async executeOffload(attempt: RemoteOffloadAttemptRecord, input: ReviewedNodeInput, ticket: string,
      assertCurrent: () => void, onLine: (line: string) => void, signal: AbortSignal) {
    const d = describeNodeInput(input);
    const { attemptId, operationId, assignmentRevision, leaseToken, nodeEpoch } = attempt;
    if (attempt.nodeId !== this.node.nodeId || nodeEpoch !== this.node.nodeEpoch || attempt.status !== 'dispatched'
        || d.sourceFingerprint !== attempt.sourceFingerprint || d.reviewedDiffDigest !== attempt.reviewedDiffDigest
        || d.verifierId !== attempt.verifierId || d.runnerImage !== attempt.runnerImage || !ticket) {
      throw new PairedNodeError('UNREVIEWED_OR_SECRET_DIFF_BLOCKED', 'Review or assignment changed.', 403, { outboundBytes: 0 });
    }
    const binding = { attemptId, operationId, assignmentRevision, leaseToken, nodeEpoch,
      sourceFingerprint: d.sourceFingerprint, reviewedDiffDigest: d.reviewedDiffDigest, runnerImage: d.runnerImage };
    const bytes = JSON.stringify({ binding, input: this.warmKey === d.sourceFingerprint ? { ...input, files: [] } : input });
    let submission: SignedOffloadResultSubmission | undefined;
    const output = createHash('sha256');
    const cpu = process.cpuUsage();
    const rss = process.memoryUsage().rss;
    let peak = rss;
    const start = performance.now();
    assertCurrent();
    await this.exchange('/offload/run', bytes, ticket, AbortSignal.any([
      signal, AbortSignal.timeout(this.node.resourceCeilings.maxWallTimeMs + 45_000),
    ]), frame => {
      peak = Math.max(peak, process.memoryUsage().rss);
      if (frame.line !== undefined) {
        output.update(frame.line + '\n');
        onLine(frame.line);
      }
      if (frame.submission) submission = frame.submission;
    });
    signal.throwIfAborted();
    if (!submission || submission.attemptId !== attemptId || submission.nodeId !== this.node.nodeId) throw new Error('Missing result or wrong assignment');
    const wallMs = Math.round(performance.now() - start);
    if (output.digest('hex') !== submission.verdict.outputDigest) throw new Error('Streamed output does not match the signed verdict');
    // Both clocks are monotonic, but their origins differ. Subtract a duration,
    // never absolute timestamps. An ACK can arrive after container startup.
    const t = submission.telemetry;
    const transferMs = wallMs - (t.totalWallMs - t.snapshotTransferMs);
    const used = process.cpuUsage(cpu);
    return { submission, transferMs, wallMs, bytes: Buffer.byteLength(bytes),
      observedLaptopCpuPct: wallMs ? (used.user + used.system) / (10 * wallMs) : undefined,
      observedLaptopRamMb: (peak - rss) / 1048576 };
  }
}
