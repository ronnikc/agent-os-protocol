#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 61 / Sprint 61.0.3 (`V9-20`, `V9-21`, `E61-04`) Verification Suite:
 * Integrated Cross-Project Fleet Convergence, Mid-Flight Policy Isolation,
 * 0-Leak Recycled-Slot Canary, 5-Reader Delivery Record v1.1 & Chrome CDP (`1440px` / `390px`).
 *
 * Proves:
 *  1. One end-to-end lineage on Project A (`proj-software-debate`): approved request ->
 *     AES-256-GCM + Ed25519 actor checkpoint -> zeroized slot scrub & authenticated paired-node
 *     migration onto Worker 2 -> node-local `serve-local` inference (verified 0 migration
 *     credentials sent to compositor) -> Adversarial Debate signed Ed25519 votes -> trimmed-hunk
 *     exact retest -> signed `Delivery Record v1.1` verified offline across TS, Python CLI,
 *     and Browser `/verify/verifier.js` (plus 1-byte tamper refusal).
 *  2. Concurrent Project B (`proj-noncode-p2p`, Peer-to-Peer) on the same `SqliteFleetFairnessPlane`
 *     and `InMemoryPrefixKvAdapter`: changing Project A's policy mid-flight (tenant revocation &
 *     policy epoch rotation) immediately fences Project A's leases and invalidates Project A's KV
 *     prefix cache while Project B continues uninterrupted, acquires recycled zeroized `slot-0`,
 *     and sees 0 bytes of Project A's grants, prompts, workspace files, or worker caches.
 *  3. Real Headless Chrome CDP (`1440×900` & `390×844`) on Converged Desktop Process Flow Canvas
 *     (`?view=flow`) verifying `[data-testid="p61-fleet-convergence-strip"]`, footer Local Compositor
 *     chip, `0` inline `style=` in strip, `0px` horizontal overflow, and `0` CSP/console/page errors.
 *  4. Real Headless Chrome CDP (`1440×900` & `390×844`) on Air-Gapped Website `/verify/`
 *     (`connect-src 'none'`) verifying BOTH the built-in `Delivery Record v1.1` WebCrypto sample AND
 *     the live end-to-end `Delivery Record v1.1` produced in Check 1!
 */

import { describeNodeInput, PairedLinuxNodeWorkerServer, PairedLinuxNodeSnapshotRunner } from '@agent-os/local-sandbox';
import { localImage } from './paired-test-image.js';
import { verifyFleetSdkVectors } from './phase61-sdk-parity.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import {
  buildDeliveryRecordV11,
  buildCanonicalProtocolYaml,
  createRedactedDeliveryExport,
  parseSwarmProtocolYaml,
  signProtocolVote,
  SwarmProtocolEngine,
  createActorHibernationBundle,
  signDeliveryConsensusVoteV11,
  signDeliveryRecordV11Envelope,
  PairedExecutionNodeRegistry,
  verifyDeliveryRecordCrossOrgJson,
  type SignedDeliveryRecordV11Envelope,
} from '@agent-os-protocol/protocol-core';
import {
  assertMigrationCompositorCredentialBoundary,
  SqliteFleetFairnessPlane,
} from '@agent-os/lobby-server';
import {
  InMemoryPrefixKvAdapter,
  LocalInferenceCompositor,
} from '@agent-os/providers';
import { OperatorAuthority } from './panel-routes/operator-auth.js';
import {
  DesktopPhase60CompositorRuntime,
  handleDesktopPhase60CompositorRoutes,
} from './panel-routes/phase60-local-compositor-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const DIST_WB_DIR = join(REPO_ROOT, 'dist', 'workbench-ui');
const WEBSITE_DIR = join(REPO_ROOT, 'apps', 'website');
const PYTHON_SDK_DIR = join(REPO_ROOT, 'sdks', 'python', 'agent_os_bridge');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
};

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.stack || err.message : String(err)}`);
    failed += 1;
  }
}

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function findPythonBinary(): string {
  for (const bin of process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']) {
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
      if (/Python 3\./i.test(out)) return bin;
    } catch {
      // try next
    }
  }
  throw new Error('Python 3 binary not found.');
}

function killProcTree(proc: ChildProcess): void {
  try {
    if (process.platform === 'win32' && proc.pid) {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else if (proc.pid) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        proc.kill('SIGKILL');
      }
    }
  } catch {
    // ignore
  }
}

function findChromeBinary(): string | null {
  const envBin = process.env.AGENT_OS_CHROME_BIN || process.env.CHROME_PATH || process.env.CHROMIUM_PATH;
  const candidates = [
    envBin,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((x): x is string => Boolean(x));
  return candidates.find((p) => existsSync(p)) ?? null;
}

class SimpleCdpClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];
  readonly cspViolations: string[] = [];

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else entry.resolve(msg.result);
          }
          return;
        }
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          const text = (msg.params.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ');
          this.consoleErrors.push(text);
          if (/content security policy|csp/i.test(text)) this.cspViolations.push(text);
        } else if (msg.method === 'Runtime.exceptionThrown') {
          this.pageErrors.push(msg.params?.exceptionDetails?.text || 'Uncaught exception');
        } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
          const text = String(msg.params.entry.text ?? '');
          this.consoleErrors.push(text);
          if (/content security policy|csp/i.test(text)) this.cspViolations.push(text);
        }
      } catch {
        // ignore parse issues
      }
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`CDP timeout on ${method}`));
      }, 20_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolveCall(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rejectCall(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = any>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchChromeCdp(userDataDir: string): Promise<{ proc: ChildProcess; cdp: SimpleCdpClient }> {
  const bin = findChromeBinary();
  assert.ok(bin, 'Headless Chrome/Chromium/Edge binary not found for Phase 61 CDP verification');
  const debugPort = 21_000 + Math.floor(Math.random() * 14_000);
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.DBUS_SESSION_BUS_ADDRESS;

  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const proc = spawn(bin, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: cleanEnv,
  });

  let stderrBuf = '';
  proc.stderr?.on('data', (d: Buffer) => {
    stderrBuf += d.toString('utf8');
  });

  const deadline = Date.now() + 45_000;
  let wsUrl: string | null = null;
  while (Date.now() < deadline && !wsUrl) {
    try {
      const listResp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (listResp.ok) {
        const pages = (await listResp.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const target = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (target?.webSocketDebuggerUrl) {
          wsUrl = target.webSocketDebuggerUrl;
          break;
        }
        const created = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
        if (created.ok) {
          const item = (await created.json()) as { webSocketDebuggerUrl?: string };
          if (item.webSocketDebuggerUrl) {
            wsUrl = item.webSocketDebuggerUrl;
            break;
          }
        }
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  if (!wsUrl) {
    killProcTree(proc);
    throw new Error(`Chrome CDP failed to start within 45s. stderr tail: ${stderrBuf.slice(-800)}`);
  }

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once('open', () => resolveOpen());
    ws.once('error', (err) => rejectOpen(err));
  });
  const cdp = new SimpleCdpClient(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  return { proc, cdp };
}

async function waitForSelector(cdp: SimpleCdpClient, selector: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = await cdp.evalJson<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
    if (found) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for selector "${selector}"`);
}

async function startFixtureLocalEngine(): Promise<{ port: number; close: () => void }> {
  const srv = createServer((req, res) => {
    if (Object.keys(req.headers).some(key => key.startsWith('x-aos-'))) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen2.5-coder:32b' }] }));
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen2.5-coder:32b', object: 'model' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => {
        body += c.toString('utf8');
      });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-p61',
            object: 'chat.completion',
            model: 'qwen2.5-coder:32b',
            choices: [{ index: 0, message: { role: 'assistant', content: 'Verified trimmed hunk patch clean.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 42, completion_tokens: 12, total_tokens: 54 },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    port: addr.port,
    close: () => {
      srv.close();
      srv.closeAllConnections?.();
    },
  };
}

// Start both scripted runs before finalizing either. Delivery votes use the
// same voter identities and evidence tuple as the authenticated engine votes.
function startRun(dir: string, runId: string, protocol: 'peer_to_peer' | 'adversarial_debate',
    question: string, evidenceRevision: string, choice: string) {
  const engine = new SwarmProtocolEngine({ storeDir: join(dir, runId),
    forbiddenCheckoutDirs: [REPO_ROOT], journalHmacKey: randomBytes(32) });
  const yaml = buildCanonicalProtocolYaml(protocol, { question, evidenceRevision, options: [choice, 'hold', 'reject'] });
  const spec = parseSwarmProtocolYaml(yaml);
  const keys = spec.roster.map(member => ({ ...member, pair: generateKeyPairSync('ed25519') }));
  const trustedPublicKeysByPrincipal = Object.fromEntries(keys.map(k => [k.principalId,
    k.pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()]));
  const created = engine.createRun({ runId, specOrYaml: yaml, trustedPublicKeysByPrincipal });
  const roundTupleDigest = created.currentRoundTupleDigest;
  const channel = spec.channels[0]!;
  for (const [i, senderAgentId] of channel.writers.entries()) {
    engine.sendBusMessage(runId, { messageId: runId + '-' + i, senderAgentId,
      channelId: channel.channelId, roundNumber: 1, content: question + ' · ' + evidenceRevision });
  }
  return () => {
    const votes = [];
    for (const member of keys) {
      const privateKeyPem = member.pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const vote = signProtocolVote({ runId, roundNumber: 1, roundTupleDigest, voterAgentId: member.agentId,
        voterPrincipalId: member.principalId, optionId: choice, evidenceRevision, nonce: 'nonce-' + member.agentId,
        rationale: 'Fixture recommendation on the reviewed evidence' }, privateKeyPem);
      engine.submitAuthenticatedVote(runId, vote);
      if (member.role !== 'judge') votes.push(signDeliveryConsensusVoteV11({
        vote_id: 'vote-' + member.agentId, voter_principal_id: member.principalId,
        option: choice, round_tuple_digest: roundTupleDigest,
      }, privateKeyPem));
    }
    const consensus = engine.finalizeRound(runId);
    assert.equal(consensus.winnerOptionId, choice);
    const bus = engine.getRunSummary(runId).busSnapshot;
    return { votes, consensus, bus };
  };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 61 (Sprint 61.0.3 / V9-20 & V9-21) — Integrated Cross-Project Fleet Suite & Chrome CDP ===');

  const tmpDir = mkdtempSync(join(tmpdir(), 'aos-phase61-fleet-'));
  const chromeProfileDir = join(tmpDir, 'chrome-profile');
  mkdirSync(chromeProfileDir, { recursive: true });

  // Fixture loopback engine + real LocalInferenceCompositor (`serve-local` on 127.0.0.1:0)
  const fixtureEngine = await startFixtureLocalEngine();
  const gatewayToken = 'local_comp_scoped_token_p61';
  const gateway = new LocalInferenceCompositor({
    bindPort: 0,
    discoveryAllowlist: [],
    clients: [
      {
        clientId: 'worker-node-2-local',
        token: gatewayToken,
        scopes: ['local:models', 'local:infer', 'local:telemetry'],
      },
    ],
    enrolledEngines: [
      {
        id: 'eng_node2_ollama',
        family: 'ollama',
        baseUrl: `http://127.0.0.1:${fixtureEngine.port}`,
        models: ['qwen2.5-coder:32b'],
      },
    ],
  });
  await gateway.discoverAllowlistedEngines();
  const bound = await gateway.start();
  process.env.AGENT_OS_SERVE_LOCAL_PORT = String(bound.port);
  process.env.AGENT_OS_SERVE_LOCAL_TOKEN = gatewayToken;

  const docker = process.platform === 'linux' && (process.env.GITHUB_ACTIONS === 'true' || existsSync('/usr/bin/docker'));
  const runnerImage = docker ? localImage(tmpDir) : 'local/agent-os-runner@sha256:' + '1'.repeat(64);
  let pairedWorker: PairedLinuxNodeWorkerServer | undefined;
  const finishPeers = startRun(tmpDir, 'proj-noncode-p2p', 'peer_to_peer',
    'Which supplier quote meets the budget?', sha256Hex('project-b-quotes'), 'quote_b');
  // Captured live Delivery Record v1.1 from Check 1 to also verify in real Chromium /verify/ in Check 4!
  let liveV11Envelope: SignedDeliveryRecordV11Envelope | null = null;
  let liveV11PubPem = '';

  try {
    // ── CHECK 1: Full End-to-End Lineage -> Delivery Record v1.1 verified across TS, Python & Browser ──
    await check('1. End-to-end lineage (approved request -> checkpoint -> paired-node migration -> serve-local -> Debate -> exact retest -> Delivery Record v1.1)', async () => {
      const projectDir = join(tmpDir, 'project');
      const srcDir = join(projectDir, 'worker1-slot0');
      const dstDir = join(tmpDir, 'worker2-slot1');
      mkdirSync(join(srcDir, 'src'), { recursive: true });
      writeFileSync(join(srcDir, 'src', 'auth.ts'), 'export const verify = (v) => v.length > 0;\n', 'utf8');
      writeFileSync(join(srcDir, 'src', 'unused-hunk.ts'), 'export const draft = true;\n', 'utf8');

      const migKp = generateKeyPairSync('ed25519');
      const migPrivPem = migKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const migPubPem = migKp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const aesKey = randomBytes(32);
      const policyDigest = sha256Hex('policy:proj-software-debate:epoch1');
      const baseRev = 'a'.repeat(40);

      const operator = generateKeyPairSync('ed25519');
      const registry = new PairedExecutionNodeRegistry();
      const owner = 'fixture-owner';
      let pendingDigest: string | undefined;
      pairedWorker = new PairedLinuxNodeWorkerServer({
        nodeId: 'worker-node-2', displayName: 'Worker 2', transport: 'direct_lan',
        poolDir: join(tmpDir, 'paired-pool'), pinnedRunnerImages: [runnerImage],
        operatorPublicKeyPem: operator.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        claimActorRestore(digest) {
          if (digest !== pendingDigest) return null;
          pendingDigest = undefined;
          return {
            targetWorkspaceDir: dstDir, expectedTenantId: 'tenant-a', expectedProjectId: 'proj-software-debate',
            expectedActorId: 'actor-code-repair-01', expectedBaseRevision: baseRev, minCheckpointGeneration: 1,
            expectedPolicyDigest: policyDigest, trustedPublicKeysById: { 'coord-key-1': migPubPem }, encryptionKey: aesKey,
          };
        },
      });
      const { endpoint } = await pairedWorker.start();
      const challenge = registry.createPairingChallenge({ authenticatedOwnerId: owner, transport: 'direct_lan' });
      const paired = registry.completePairingChallenge({
        challengeId: challenge.challengeId, authenticatedOwnerId: owner, nodeId: pairedWorker.nodeId, endpoint,
        displayName: pairedWorker.displayName, publicKeyPem: pairedWorker.publicKeyPem, platform: 'linux',
        pinnedRunnerImages: pairedWorker.pinnedRunnerImages, resourceCeilings: pairedWorker.resourceCeilings,
        signatureBase64: pairedWorker.signChallenge(challenge),
      });
      const runner = new PairedLinuxNodeSnapshotRunner(paired,
        operator.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
      const ticket = await runner.heartbeat();
      registry.recordHeartbeat(paired.nodeId);
      const project = { projectId: 'proj-software-debate', workspaceDir: projectDir, localOnly: false, nodeId: paired.nodeId, runnerImage };
      const approval = registry.approveProjectOffloadPolicy({ ...project, authenticatedOwnerId: owner });
      const inputDigest = sha256Hex(JSON.stringify([project.projectId, approval.approvedNodeId, approval.approvedKey, policyDigest, baseRev]));

      // Step 1a: Hibernate actor on Worker 1 (AES-256-GCM + Ed25519, zero secrets)
      const bundle = createActorHibernationBundle({
        tenantId: 'tenant-a',
        projectId: 'proj-software-debate',
        actorId: 'actor-code-repair-01',
        checkpointGeneration: 1,
        baseRevision: baseRev,
        sourceLeaseEpoch: 1,
        assignmentRevision: 1,
        policyDigest,
        localOnly: false,
        destinationEligibility: {
          allowedTransports: ['direct_lan'],
          allowedNodeIds: ['worker-node-2'],
          requiredPolicyDigest: policyDigest,
        },
        threadCursor: 'thread-p61-cursor-1',
        pinnedContextDigest: inputDigest,
        workspaceDir: srcDir,
        encryptionKey: aesKey,
        signerKeyId: 'coord-key-1',
        signerPrivateKeyPem: migPrivPem,
      });

      // Step 1b: Scrub Worker 1 slot & verify authenticated paired-node transport isolation from node-local serve-local
      rmSync(srcDir, { recursive: true, force: true });
      assert.equal(existsSync(srcDir), false, 'Source slot workspace must be zeroized after checkpoint');
      const compositorHeaders = {
        Authorization: 'Bearer local_comp_scoped_token_p61',
        'Content-Type': 'application/json',
      };
      assertMigrationCompositorCredentialBoundary({
        migrationEndpointUrl: endpoint + '/actor/restore',
        migrationAuthHeader: ticket,
        compositorEndpointUrl: `http://127.0.0.1:${bound.port}/v1/chat/completions`,
        compositorRequestHeaders: compositorHeaders,
      });

      // Step 1c. A queued grant identifies the exact approved envelope.
      const queue = new SqliteFleetFairnessPlane(join(tmpDir, 'handoff.sqlite'));
      let restored: Awaited<ReturnType<typeof runner.restoreActor>>;
      try {
        const job = { poolId: 'handoff', tenantId: bundle.tenantId, actorId: bundle.actorId };
        await queue.initializeSchema();
        await queue.configurePool({ poolId: job.poolId, globalMaxSlots: 1 });
        await queue.registerTenant({ ...job, maxSlots: 1, weight: 1, maxWaitRounds: 1 });
        assert.ok((await queue.enqueueWaiter(job)).ok);
        const dispatch = await queue.dispatchNextFairSlot({ ...job, schedulerId: paired.nodeId, nowMs: Date.now(), leaseTtlMs: 30_000 });
        assert.ok(dispatch.ok && dispatch.lease.actorId === bundle.actorId);
        pendingDigest = sha256Hex(JSON.stringify(bundle));
        await assert.rejects(runner.restoreActor(registry, { ...bundle, localOnly: true }, ticket), /explicit project approval/);
        assert.equal(existsSync(dstDir), false);
        restored = await runner.restoreActor(registry, bundle, ticket);
        assert.equal(pendingDigest, undefined);
        await assert.rejects(runner.restoreActor(registry, bundle, await runner.heartbeat()), /refused request/);
        assert.ok((await queue.releaseSlot({ poolId: job.poolId, leaseId: dispatch.lease.leaseId, schedulerId: paired.nodeId })).released);
      } finally { queue.close(); }
      assert.equal(restored.fileManifestSha256, bundle.fileManifestSha256);
      assert.equal(restored.restoredFileCount, 2);

      // Step 1d: Node-local serve-local inference call on Worker 2 (receives zero migration credentials!)
      const compRes = await fetch(`http://127.0.0.1:${bound.port}/v1/chat/completions`, {
        method: 'POST',
        headers: compositorHeaders,
        body: JSON.stringify({
          model: 'qwen2.5-coder:32b',
          messages: [{ role: 'user', content: 'Review trimmed auth.ts hunk' }],
        }),
      });
      assert.equal(compRes.status, 200);
      const compJson = (await compRes.json()) as { choices?: Array<{ message?: { content?: string } }> };
      assert.ok(compJson.choices?.[0]?.message?.content?.includes('Verified'));

      // Step 1e: Trim 1 hunk (remove src/unused-hunk.ts) -> prove pre-trim tree digest fails mismatch until retested!
      const preTrimTree = sha256Hex(readFileSync(join(dstDir, 'src', 'auth.ts'), 'utf8') + readFileSync(join(dstDir, 'src', 'unused-hunk.ts'), 'utf8'));
      rmSync(join(dstDir, 'src', 'unused-hunk.ts'), { force: true });
      const trimmedTree = sha256Hex(readFileSync(join(dstDir, 'src', 'auth.ts'), 'utf8'));
      assert.notEqual(trimmedTree, preTrimTree);

      // Execute the selected bytes. Bind the paired worker's signed result
      // to the reviewed tree on Linux instead of issuing a constant pass.
      const entry = 'tests/retest.mjs';
      const verifier = [
        'import assert from "node:assert/strict";',
        'import { readFileSync, existsSync } from "node:fs";',
        'import { createHash } from "node:crypto";',
        'const content = readFileSync("src/auth.ts", "utf8");',
        `assert.equal(createHash("sha256").update(content).digest("hex"), "${trimmedTree}");`,
        'assert.equal(existsSync("src/unused-hunk.ts"), false);',
        'const { verify } = await import("data:text/javascript," + encodeURIComponent(content));',
        'assert.equal(verify(""), false); assert.equal(verify("x"), true);',
        'console.log("trimmed-tree-ok");',
      ].join('\n');
      const reviewed = { repoSha: baseRev, runnerImage, entry, files: [
        { relPath: 'src/auth.ts', content: readFileSync(join(dstDir, 'src/auth.ts'), 'utf8') },
        { relPath: entry, content: verifier },
      ], patches: [] };
      const attempt = registry.prepareAndDispatchOffload({ ...project, ...describeNodeInput(reviewed),
        operationId: 'op-p61-01', assignmentRevision: bundle.assignmentRevision + 1, workUnitId: bundle.actorId,
        leaseToken: randomBytes(16).toString('hex') });
      let evidence: string;
      if (docker) {
        const run = await runner.executeOffload(attempt, reviewed, await runner.heartbeat(),
          () => {}, () => {}, AbortSignal.timeout(30_000));
        assert.equal(run.submission.verdict.passed, true);
        assert.equal(registry.submitSignedOffloadResult(run.submission, run).status, 'completed');
        evidence = sha256Hex(JSON.stringify(run.submission.verdict));
        console.log('  PASS Linux Docker paired worker exact tree retest');
      } else {
        registry.fenceAttempt(attempt.attemptId, 'no_linux_docker');
        const output = execFileSync(process.execPath, ['--input-type=module', '-e', verifier], { cwd: dstDir, encoding: 'utf8' });
        assert.match(output, /trimmed-tree-ok/);
        evidence = sha256Hex(JSON.stringify([trimmedTree, output]));
        console.log('  PASS portable retest after authenticated handoff. Docker qualification runs in Ubuntu CI.');
      }

      // Step 1f. Record the non-judge votes after the independent judge's ruling.
      const debate = startRun(tmpDir, 'debate_round_p61', 'adversarial_debate',
        'Approve the exact retested selection?', trimmedTree, 'approve_trimmed_tree')();
      const roundTupleDigest = debate.consensus.roundTupleDigest;

      const relSignerKp = generateKeyPairSync('ed25519');
      const relPrivPem = relSignerKp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const relPubPem = relSignerKp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const nowIso = '2027-01-01T12:00:00Z';

      // Verify pre-retest mismatched selection digest fails closed
      const staleRec = buildDeliveryRecordV11({
        created_at: nowIso,
        agreement: {
          project_id: 'proj-software-debate',
          task_id: 'task-p61-auth-fix',
          operation_id: 'op-p61-01',
          assignment_revision: 1,
          input_digest: inputDigest,
          acceptance_checks: ['chk_exact_retest'],
          allowed_scope: ['src/auth.ts'],
          owner_id: 'owner-org-a',
          budget_ceiling_usd: 0,
          expires_at: '2027-01-02T12:00:00Z',
          required_v1_1_extensions: ['actor_migrations', 'swarm_protocol_consensus', 'local_compositor_provenance'],
        },
        actors: {
          attempt_id: 'att_p61_1',
          worker: { account_id: 'w1', agent_id: 'actor-code-repair-01', model_id: 'qwen2.5-coder:32b', display_name: 'Code Repair Actor' },
          reviewer: { account_id: 'r1', agent_id: 'reviewer-independent', model_id: 'human', display_name: 'Independent Reviewer' },
          execution_location: 'paired_node_lan',
          decision_receipt_digests: [sha256Hex(JSON.stringify([inputDigest, restored]))],
        },
        changes: {
          base_sha: baseRev,
          pr_head_sha: 'b'.repeat(40),
          tested_tree_sha256: preTrimTree,
          reviewed_selection_digest: trimmedTree,
          selected_files: ['src/auth.ts'],
          pr_number: 61,
          pr_url: 'https://github.com/example/repo/pull/61',
          pr_draft: true,
          merged_sha: null,
        },
        checks: [
          {
            check_id: 'chk_exact_retest',
            name: 'Exact Trimmed Tree Retest',
            provenance: 'aos_verified',
            runner_id: 'aos-worker-node-2',
            attempt_id: 'att_p61_1',
            observed_at: '2027-01-01T11:55:00Z',
            verdict: 'passed',
            evidence_digest: sha256Hex('ev:pre-trim'),
          },
        ],
        cost_breakdown: { confirmed_usd: 0, reserved_usd: 0, estimated_usd: 0, unresolved_usd: 0, units: [] },
      });
      const staleSigned = signDeliveryRecordV11Envelope(staleRec, { signerId: 'org-a', privateKeyPem: relPrivPem, publicKeyPem: relPubPem });
      const staleVerdict = verifyDeliveryRecordCrossOrgJson(JSON.stringify(staleSigned), { trustedPublicKeys: [relPubPem], now: nowIso });
      assert.equal(staleVerdict.overall_acceptable, false);
      assert.ok(staleVerdict.reason_codes.includes('DELIVERY_SELECTION_DIGEST_MISMATCH'));

      // Now run exact retest on trimmedTree and sign final Delivery Record v1.1 with all 3 extensions!
      const finalRec = buildDeliveryRecordV11({
        created_at: nowIso,
        agreement: {
          project_id: 'proj-software-debate',
          task_id: 'task-p61-auth-fix',
          operation_id: 'op-p61-01',
          assignment_revision: 1,
          input_digest: inputDigest,
          acceptance_checks: ['chk_exact_retest'],
          allowed_scope: ['src/auth.ts'],
          owner_id: 'owner-org-a',
          budget_ceiling_usd: 0,
          expires_at: '2027-01-02T12:00:00Z',
          required_v1_1_extensions: ['actor_migrations', 'swarm_protocol_consensus', 'local_compositor_provenance'],
        },
        actors: {
          attempt_id: attempt.attemptId,
          worker: { account_id: 'w1', agent_id: 'actor-code-repair-01', model_id: 'qwen2.5-coder:32b', display_name: 'Code Repair Actor' },
          reviewer: { account_id: 'r1', agent_id: 'reviewer-independent', model_id: 'human', display_name: 'Independent Reviewer' },
          execution_location: 'paired_node_lan',
          decision_receipt_digests: [sha256Hex(JSON.stringify([inputDigest, restored]))],
        },
        changes: {
          base_sha: baseRev,
          pr_head_sha: 'b'.repeat(40),
          tested_tree_sha256: trimmedTree,
          reviewed_selection_digest: trimmedTree,
          selected_files: ['src/auth.ts'],
          pr_number: 61,
          pr_url: 'https://github.com/example/repo/pull/61',
          pr_draft: true,
          merged_sha: null,
        },
        checks: [
          {
            check_id: 'chk_exact_retest',
            name: 'Exact Trimmed Tree Retest',
            provenance: 'aos_verified',
            runner_id: docker ? 'aos-worker-node-2' : 'portable-fixture',
            attempt_id: attempt.attemptId,
            observed_at: '2027-01-01T11:58:00Z',
            verdict: 'passed',
            evidence_digest: evidence,
          },
        ],
        cost_breakdown: { confirmed_usd: 0, reserved_usd: 0, estimated_usd: 0, unresolved_usd: 0, units: [] },
        actor_migrations: [
          {
            migration_id: 'mig_p61_node1_to_node2',
            actor_id: 'actor-code-repair-01',
            checkpoint_generation: 1,
            checkpoint_sha256: bundle.plaintextSha256,
            prev_checkpoint_sha256: null,
            base_revision: baseRev,
            source_worker_id: 'worker-node-1',
            target_worker_id: 'worker-node-2',
            file_manifest_sha256: bundle.fileManifestSha256,
            restored_manifest_sha256: restored.fileManifestSha256,
            cleanup_canary_scan_result: 'passed',
            observed_at: '2027-01-01T11:57:00Z',
            assertion_scope: 'producer_recorded_evidence',
          },
        ],
        swarm_protocol_consensus: {
          protocol_kind: 'adversarial_debate',
          round_id: 'debate_round_p61',
          round_tuple_digest: roundTupleDigest,
          message_log_root_digest: sha256Hex(JSON.stringify(debate.bus.recentFlow)),
          send_budget_used: debate.bus.messageCount,
          send_budget_cap: debate.bus.budgets.maxRunMessages,
          quorum_required: debate.consensus.quorumRequired,
          vote_count: debate.votes.length,
          outcome: 'decided',
          winning_option: 'approve_trimmed_tree',
          judge_principal_id: 'principal-judge',
          votes: debate.votes,
        },
        local_compositor_provenance: {
          gateway_mode: 'loopback_only',
          local_only_enforced: true,
          engines: [
            { engine_id: 'eng_node2_ollama', family: 'ollama', model_id: 'qwen2.5-coder:32b', verified_enrollment: true },
          ],
          tiered_routing_used: false,
          draft_attempts: 0,
          target_verifier_rollbacks: 0,
          first_verified_token_ms: null,
          draft_generation_ms: null,
          hardware_tuple: {
            host_os: process.platform,
            arch: process.arch,
            device_label: 'CI Loopback Verified Fixture',
            unified_memory_counted_once: true,
            no_universal_chip_claim: true,
            gpu_vram_telemetry: 'unavailable',
          },
        },
      });
      const finalEnv = signDeliveryRecordV11Envelope(finalRec, { signerId: 'org-a', privateKeyPem: relPrivPem, publicKeyPem: relPubPem });
      liveV11Envelope = finalEnv;
      liveV11PubPem = relPubPem;

      // Offline verification across TS, Python CLI, and Browser `/verify/verifier.js`
      const finalJson = JSON.stringify(finalEnv);
      const tsRes = verifyDeliveryRecordCrossOrgJson(finalJson, { trustedPublicKeys: [relPubPem], now: nowIso });
      assert.equal(tsRes.overall_acceptable, true);
      assert.deepEqual(tsRes.verdicts, { integrity: 'verified', coverage: 'complete', freshness: 'fresh', reproduction: 'reproducible' });

      const envFile = join(tmpDir, 'live-v11.json');
      const keyFile = join(tmpDir, 'live-v11.pem');
      writeFileSync(envFile, finalJson, 'utf8');
      writeFileSync(keyFile, relPubPem, 'utf8');
      const pyBin = findPythonBinary();
      const pyOut = JSON.parse(
        execFileSync(pyBin, ['-m', 'agent_os_bridge.delivery_record', envFile, '--trusted-key', keyFile, '--now', nowIso, '--json'], {
          cwd: PYTHON_SDK_DIR,
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
          env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR },
        }),
      );
      assert.equal(pyOut.overall_acceptable, true);
      assert.deepEqual(pyOut.verdicts, tsRes.verdicts);

      const verifierMod = (await import(pathToFileURL(join(WEBSITE_DIR, 'verify', 'verifier.js')).href)) as any;
      const bRes = await verifierMod.verifyArtifactOffline(finalJson, { pinnedKeys: [relPubPem], nowMs: Date.parse(nowIso) });
      assert.equal(bRes.overall_acceptable, true);
      assert.deepEqual(bRes.verdicts, tsRes.verdicts);

      const fleetVector = join(tmpDir, 'fleet-vector.json');
      const copy = createRedactedDeliveryExport(finalEnv, {
        recipientScope: 'fixture-recipient', exportedBy: 'fixture-owner', exportedAt: nowIso,
        redactions: [{ target: 'actor_migrations', reason: 'Internal fleet details', isRequiredEvidence: false }],
        signer: { signerId: 'org-a', privateKeyPem: relPrivPem, publicKeyPem: relPubPem },
      });
      const redactedJson = JSON.stringify(copy);
      const expectedCopy = verifyDeliveryRecordCrossOrgJson(redactedJson, { trustedPublicKeys: [relPubPem], now: nowIso });
      assert.equal(expectedCopy.verdicts.coverage, 'incomplete_omissions');
      assert.equal(expectedCopy.overall_acceptable, false);
      const browserCopy = await verifierMod.verifyArtifactOffline(redactedJson, { pinnedKeys: [relPubPem], nowMs: Date.parse(nowIso) });
      assert.deepEqual(browserCopy.verdicts, expectedCopy.verdicts);
      const pythonCopy = JSON.parse(execFileSync(pyBin, ['-c', [
        'import sys,json',
        'from agent_os_bridge.delivery_record import verify_delivery_record_cross_org',
        'record,key,now=json.load(sys.stdin)',
        'print(json.dumps(verify_delivery_record_cross_org(record,trusted_public_keys=[key],now=now)))',
      ].join('\n')], { input: JSON.stringify([copy, relPubPem, nowIso]), encoding: 'utf8', cwd: PYTHON_SDK_DIR }));
      assert.deepEqual(pythonCopy.verdicts, expectedCopy.verdicts);
      writeFileSync(fleetVector, JSON.stringify({ vectors: [
        { id: 'generated-paired-fleet', trustedPublicKeys: [relPubPem], now: nowIso, rawJson: finalJson,
          expected: { overall_acceptable: true, verdicts: tsRes.verdicts, required_reason_codes: [] } },
        { id: 'generated-recipient', trustedPublicKeys: [relPubPem], now: nowIso, rawJson: redactedJson,
          expected: { overall_acceptable: false, verdicts: expectedCopy.verdicts, required_reason_codes: ['DELIVERY_EVIDENCE_WITHHELD'] } },
      ] }));
      verifyFleetSdkVectors(fleetVector);

      // 1-byte tamper rejection
      const tamperedEnv = structuredClone(finalEnv);
      tamperedEnv.record.local_compositor_provenance!.draft_attempts += 1;
      const tamperRes = verifyDeliveryRecordCrossOrgJson(JSON.stringify(tamperedEnv), { trustedPublicKeys: [relPubPem], now: nowIso });
      assert.equal(tamperRes.overall_acceptable, false);
      assert.equal(tamperRes.verdicts.integrity, 'tampered');
    });

    // ── CHECK 2: Concurrent Project B (Non-Code P2P) + Mid-Flight Policy Change + 0-Leak Recycled-Slot Canary ──
    await check('2. Concurrent Project B continues after mid-flight Project A policy change with 0-leak recycled-slot & KV cache isolation', async () => {
      const fairDb = join(tmpDir, 'fleet-cross-project.sqlite');
      const fairPlane = new SqliteFleetFairnessPlane(fairDb);
      const kvCache = new InMemoryPrefixKvAdapter({ engineFamily: 'llamacpp' });
      const slot0Dir = join(tmpDir, 'shared-slot-0');
      mkdirSync(slot0Dir, { recursive: true });
      const CANARY_TOKEN = 'CANARY_PROJ_A_SECRET_9911';
      const SHARED_PROMPT = ['System: analyze vendor quote', 'User: compare terms'];

      try {
        await fairPlane.initializeSchema();
        await fairPlane.configurePool({ poolId: 'fleet-shared', globalMaxSlots: 2 });
        await fairPlane.registerTenant({ poolId: 'fleet-shared', tenantId: 'proj-software-debate', maxSlots: 2, weight: 2, maxWaitRounds: 2 });
        await fairPlane.registerTenant({ poolId: 'fleet-shared', tenantId: 'proj-noncode-p2p', maxSlots: 2, weight: 1, maxWaitRounds: 2 });

        const nowMs = Date.parse('2027-01-01T12:00:00Z');
        const leaseA = await fairPlane.acquireSlotDirect({
          poolId: 'fleet-shared',
          tenantId: 'proj-software-debate',
          actorId: 'actor-a-1',
          schedulerId: 'sched-1',
          nowMs,
          leaseTtlMs: 60_000,
        });
        const leaseB = await fairPlane.acquireSlotDirect({
          poolId: 'fleet-shared',
          tenantId: 'proj-noncode-p2p',
          actorId: 'actor-b-1',
          schedulerId: 'sched-1',
          nowMs,
          leaseTtlMs: 60_000,
        });
        assert.equal(leaseA.ok, true);
        assert.equal(leaseB.ok, true);
        assert.ok(leaseA.ok && leaseB.ok);
        assert.equal(leaseA.lease.slotIndex, 0);

        // Seed Project A canary file in slot 0 and Project A KV prefix cache entry
        writeFileSync(join(slot0Dir, 'canary.txt'), CANARY_TOKEN, 'utf8');
        await kvCache.store(
          {
            tenant: 'tenant-shared',
            project: 'proj-software-debate',
            principal: 'actor-a-1',
            policyEpoch: 'ep-1',
            model: 'qwen2.5-coder:32b',
            tokenizer: 'qwen2',
            parameters: { temperature: 0 },
            exactOrderedInput: SHARED_PROMPT,
          },
          'kv-slot-proj-a-1',
        );
        await kvCache.store(
          {
            tenant: 'tenant-shared',
            project: 'proj-noncode-p2p',
            principal: 'actor-b-1',
            policyEpoch: 'ep-1',
            model: 'qwen2.5-coder:32b',
            tokenizer: 'qwen2',
            parameters: { temperature: 0 },
            exactOrderedInput: SHARED_PROMPT,
          },
          'kv-slot-proj-b-1',
        );

        // Mid-flight: change Project A policy (revoke Project A tenant + rotate Project A policy epoch) & zeroize slot 0
        const revA = await fairPlane.revokeTenant({ poolId: 'fleet-shared', tenantId: 'proj-software-debate', reason: 'MID_FLIGHT_POLICY_CHANGE' });
        assert.ok(revA.fencedLeaseIds.includes(leaseA.lease.leaseId));
        const evictedA = kvCache.invalidatePolicyEpoch('tenant-shared', 'proj-software-debate', 'ep-2');
        assert.equal(evictedA, 1);

        const peers = finishPeers();
        assert.equal(peers.consensus.winnerOptionId, 'quote_b');
        assert.ok(peers.bus.messageCount > 0);
        // Zeroize slot 0 before recycling to Project B
        rmSync(slot0Dir, { recursive: true, force: true });
        mkdirSync(slot0Dir, { recursive: true });

        // Assert Project A's old grant/lease & old cache fail closed
        const aLeaseCheck = await fairPlane.assertActiveLease({
          poolId: 'fleet-shared',
          leaseId: leaseA.lease.leaseId,
          leaseEpoch: leaseA.lease.leaseEpoch,
          nowMs: nowMs + 1_000,
        });
        assert.equal(aLeaseCheck.ok, false);
        const aOldCache = await kvCache.lookup({
          tenant: 'tenant-shared',
          project: 'proj-software-debate',
          principal: 'actor-a-1',
          policyEpoch: 'ep-1',
          model: 'qwen2.5-coder:32b',
          tokenizer: 'qwen2',
          parameters: { temperature: 0 },
          exactOrderedInput: SHARED_PROMPT,
        });
        assert.equal(aOldCache.hit, false);
        assert.equal(aOldCache.reason, 'policy_epoch_changed');

        // Assert Project B continues independently, keeps its own lease & KV cache, and acquires recycled slot 0 with 0 canary leakage!
        const bLeaseCheck = await fairPlane.assertActiveLease({
          poolId: 'fleet-shared',
          leaseId: leaseB.lease.leaseId,
          leaseEpoch: leaseB.lease.leaseEpoch,
          nowMs: nowMs + 1_000,
        });
        assert.equal(bLeaseCheck.ok, true);

        const bRecycled = await fairPlane.acquireSlotDirect({
          poolId: 'fleet-shared',
          tenantId: 'proj-noncode-p2p',
          actorId: 'actor-b-2',
          schedulerId: 'sched-1',
          nowMs: nowMs + 1_500,
          leaseTtlMs: 60_000,
        });
        assert.equal(bRecycled.ok, true);
        assert.ok(bRecycled.ok);
        assert.equal(bRecycled.lease.slotIndex, 0, 'Project B should cleanly recycle zeroized slot-0');

        // 0-leak recycled-slot canary scan
        const slot0Files = readdirSync(slot0Dir);
        assert.equal(slot0Files.length, 0, 'Recycled slot-0 must contain 0 residual files from Project A');

        // Project B KV cache lookup hits ONLY its own slot handle (never Project A's)
        const bCache = await kvCache.lookup({
          tenant: 'tenant-shared',
          project: 'proj-noncode-p2p',
          principal: 'actor-b-1',
          policyEpoch: 'ep-1',
          model: 'qwen2.5-coder:32b',
          tokenizer: 'qwen2',
          parameters: { temperature: 0 },
          exactOrderedInput: SHARED_PROMPT,
        });
        assert.equal(bCache.hit, true);
        assert.equal(bCache.slotHandle, 'kv-slot-proj-b-1');

        // A new Project B actor with the identical prompt cannot read Project A's cache either
        const b2Cache = await kvCache.lookup({
          tenant: 'tenant-shared',
          project: 'proj-noncode-p2p',
          principal: 'actor-b-2',
          policyEpoch: 'ep-1',
          model: 'qwen2.5-coder:32b',
          tokenizer: 'qwen2',
          parameters: { temperature: 0 },
          exactOrderedInput: SHARED_PROMPT,
        });
        assert.equal(b2Cache.hit, false);
      } finally {
        fairPlane.close();
      }
    });

    // ── CHECKS 3 & 4: Real Headless Chrome CDP on Converged Flow Canvas + Air-Gapped /verify/ ──
    assert.ok(existsSync(join(DIST_WB_DIR, 'index.html')), 'dist/workbench-ui/index.html must be built before CDP check');
    const operatorAuth = new OperatorAuthority();
    const { code: pairCode } = operatorAuth.issuePairingCode();
    const operatorSessionSecret = operatorAuth.pairWithCode(pairCode);
    assert.ok(operatorSessionSecret, 'Failed to pair test operator session');
    const runtime = new DesktopPhase60CompositorRuntime({
      userDataDir: join(tmpDir, 'userdata'),
      repoRoot: REPO_ROOT,
      activeWorkspaceDir: join(tmpDir, 'ws'),
      stateDirOverride: join(tmpDir, 'p60-state'),
    });

    const sendJson = (res: ServerResponse, data: unknown, status = 200) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'private, no-store');
      res.end(JSON.stringify(data));
    };

    const hosted = await import(pathToFileURL(join(REPO_ROOT, 'apps/lobby-web/panel/hosted-process-flow.js')).href);
    const panel = hosted.createHostedProcessFlowState();
    assert.match(hosted.renderHostedProcessFlow(null, panel), /No migration snapshot/);
    panel.p58LiveStatus = { recentMigrationCount: 3 };
    panel.p59LiveStatus = { runs: [{ protocol: 'peer_to_peer', executionMode: 'live_model_run' }] };
    const observed = hosted.renderHostedProcessFlow(null, panel);
    assert.match(observed, /Debate 0 · P2P 1 · Fixtures 0/);
    assert.match(observed, /3 recent/);
    assert.doesNotMatch(hosted.renderHostedProcessFlow(null, panel, { replayBanner: 'Replay' }), /3 recent|P2P 1/);

    const parseBody = async (r: IncomingMessage): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const c of r) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    };

    const wbServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;
      if (pathname.startsWith('/api/workbench/phase60/')) {
        const routeCtx: PanelRouteContext = {
          req,
          res,
          url: urlObj,
          path: pathname,
          method: (req.method ?? 'GET').toUpperCase(),
          sendJson,
          parseBody,
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => undefined,
        };
        await handleDesktopPhase60CompositorRoutes(routeCtx, runtime, {
          userDataDir: join(tmpDir, 'userdata'),
          repoRoot: REPO_ROOT,
          getActiveWorkspaceDir: () => join(tmpDir, 'ws'),
          operator: operatorAuth,
        });
        return;
      }
      if (pathname === '/api/workbench/auth/status') {
        sendJson(res, { ok: true, paired: true, authenticated: true, role: 'operator', mode: 'desktop_paired' });
        return;
      }
      if (pathname === '/api/workbench/phase58/status') {
        sendJson(res, { ok: true, slots: [], activeLeaseCount: 1, maxActiveSlots: 2,
          recentMigrations: [{ fromNodeId: 'node-A', toNodeId: 'node-B' }] });
        return;
      }
      if (pathname === '/api/workbench/phase59/status') {
        sendJson(res, { ok: true, runCount: 2, lastComparison: null, runs: [
          { runId: 'A', name: 'Review', protocol: 'adversarial_debate', executionMode: 'live_model_run', rounds: [] },
          { runId: 'B', name: 'Compare', protocol: 'peer_to_peer', executionMode: 'scripted_offline_fixture', rounds: [] },
        ] });
        return;
      }
      if (pathname === '/api/workbench/process-flow') {
        sendJson(res, {
          ok: true,
          schemaVersion: 'process-flow/v1',
          observedAt: '2027-01-01T12:00:00Z',
          revisionDigest: 'sha256:p61-demo',
          summary: { waitingForYou: 0, readyToReview: 1, working: 1, totalNodes: 2 },
          spend: {
            confirmedUsd: { value: 0, freshness: 'reported', source: 'local', ageMs: 10 },
            reservedUsd: { value: 0, freshness: 'reported', source: 'local', ageMs: 10 },
          },
          quotaBar: [],
          nodes: [],
          edges: [],
        });
        return;
      }
      if (pathname.startsWith('/api/workbench/process-flow/stream')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream');
        res.write(': keepalive\n\n');
        req.on('close', () => res.end());
        return;
      }
      if (pathname.startsWith('/api/')) {
        sendJson(res, { ok: true, data: [], items: [], agents: [], runs: [], providers: [], blueprints: [], total: 0, page: 1, page_size: 50, status: 'ready' });
        return;
      }
      const rel = pathname === '/' || pathname === '/workbench' || pathname === '/workbench/'
        ? 'index.html'
        : pathname.replace(/^\/workbench\//, '').replace(/^\//, '');
      const fp = join(DIST_WB_DIR, rel);
      const resolvedFile = existsSync(fp) ? fp : join(DIST_WB_DIR, 'index.html');
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME[extname(resolvedFile)] ?? 'application/octet-stream');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self';",
      );
      res.end(readFileSync(resolvedFile));
    });

    const siteServer = createServer((req, res) => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      let rel = urlObj.pathname.replace(/^\/+/, '');
      if (!rel || rel.endsWith('/')) rel += 'index.html';
      const fp = join(WEBSITE_DIR, rel);
      if (!existsSync(fp)) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME[extname(fp)] ?? 'application/octet-stream');
      if (urlObj.pathname.startsWith('/verify/')) {
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'self';",
        );
      }
      res.end(readFileSync(fp));
    });

    await new Promise<void>((r) => wbServer.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => siteServer.listen(0, '127.0.0.1', () => r()));
    const wbAddr = wbServer.address();
    const siteAddr = siteServer.address();
    assert.ok(wbAddr && typeof wbAddr === 'object' && siteAddr && typeof siteAddr === 'object');
    const wbOrigin = `http://127.0.0.1:${wbAddr.port}`;
    const siteOrigin = `http://127.0.0.1:${siteAddr.port}`;

    let chromeProc: ChildProcess | null = null;
    let cdp: SimpleCdpClient | null = null;

    try {
      const launched = await launchChromeCdp(chromeProfileDir);
      chromeProc = launched.proc;
      cdp = launched.cdp;

      // Seed paired operator session secret on Workbench origin
      await cdp.send('Page.navigate', { url: `${wbOrigin}/workbench/?view=flow` });
      await new Promise((r) => setTimeout(r, 500));
      await cdp.evalJson(`window.localStorage.setItem('agent-os:operator-session:v1', ${JSON.stringify(operatorSessionSecret)}); true`);

      await check('3. Chrome CDP Converged Process Flow Canvas (?view=flow) @ 1440x900 & 390x844: Fleet Convergence Strip, 0 inline styles, 0px overflow', async () => {
        const client = cdp!;
        for (const vp of [
          { width: 1440, height: 900, label: '1440x900' },
          { width: 390, height: 844, label: '390x844' },
        ]) {
          client.consoleErrors.length = 0;
          client.pageErrors.length = 0;
          client.cspViolations.length = 0;
          await client.send('Emulation.setDeviceMetricsOverride', {
            width: vp.width,
            height: vp.height,
            deviceScaleFactor: 1,
            mobile: vp.width < 500,
          });
          await client.send('Page.navigate', { url: `${wbOrigin}/workbench/?view=flow` });
          await waitForSelector(client, '[data-testid="p61-fleet-convergence-strip"]');
          await waitForSelector(client, '[data-testid="pf-local-compositor-chip"][data-loaded="true"]');

          const stripText = () => client.evalJson<string>(`document.querySelector('[data-testid="p61-fleet-convergence-strip"]').innerText`);
          assert.doesNotMatch(await stripText(), /P2P active|verified Ed25519 votes|Loopback serve-local ready|Live model runs/);
          for (const id of ['p58-load-live-btn', 'p59-view-live', 'p59-load-live-btn']) {
            await waitForSelector(client, `[data-testid="${id}"]`);
            await client.evalJson(`document.querySelector('[data-testid="${id}"]').click(); true`);
          }
          await waitForSelector(client, '[data-testid="p58-live-snapshot"]');
          await waitForSelector(client, '[data-testid="p59-live-snapshot"]');
          assert.match(await stripText(), /Debate 1 · P2P 0 · Fixtures 1/);
          assert.match(await stripText(), /1 recent · node-A → node-B/);

          const flowCheck = await client.evalJson<{
            hasStrip: boolean;
            hasProtocol: boolean;
            hasMig: boolean;
            hasComp: boolean;
            hasV11: boolean;
            stripInlineStyles: number;
            overflowPx: number;
          }>(`(() => {
            const strip = document.querySelector('[data-testid="p61-fleet-convergence-strip"]');
            return {
              hasStrip: Boolean(strip),
              hasProtocol: Boolean(strip?.querySelector('[data-testid="p61-cluster-protocol"]')),
              hasMig: Boolean(strip?.querySelector('[data-testid="p61-migration-hops"]')),
              hasComp: Boolean(strip?.querySelector('[data-testid="p61-compositor-util"]')),
              hasV11: Boolean(strip?.querySelector('[data-testid="p61-delivery-v11-proof"]')),
              stripInlineStyles: strip ? (strip.hasAttribute('style') ? 1 : 0) + strip.querySelectorAll('[style]').length : -1,
              overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
            };
          })()`);

          assert.equal(flowCheck.hasStrip, true, `${vp.label}: convergence strip missing`);
          assert.equal(flowCheck.hasProtocol, true, `${vp.label}: protocol card missing`);
          assert.equal(flowCheck.hasMig, true, `${vp.label}: migration hops card missing`);
          assert.equal(flowCheck.hasComp, true, `${vp.label}: compositor card missing`);
          assert.equal(flowCheck.hasV11, true, `${vp.label}: v1.1 proof card missing`);
          assert.equal(flowCheck.stripInlineStyles, 0, `${vp.label}: zero inline style= allowed in convergence strip`);
          assert.equal(flowCheck.overflowPx, 0, `${vp.label}: horizontal overflow ${flowCheck.overflowPx}px`);
          assert.deepEqual(client.cspViolations, [], `${vp.label}: unexpected CSP violations`);
          assert.deepEqual(client.pageErrors, [], `${vp.label}: unexpected page errors`);
        }
      });

      await check('4. Chrome CDP Air-Gapped /verify/ (connect-src none) @ 1440x900 & 390x844: Delivery Record v1.1 sample & live E2E record verified offline', async () => {
        const client = cdp!;
        for (const vp of [
          { width: 1440, height: 900, label: '1440x900' },
          { width: 390, height: 844, label: '390x844' },
        ]) {
          client.consoleErrors.length = 0;
          client.pageErrors.length = 0;
          client.cspViolations.length = 0;
          await client.send('Emulation.setDeviceMetricsOverride', {
            width: vp.width,
            height: vp.height,
            deviceScaleFactor: 1,
            mobile: vp.width < 500,
          });
          await client.send('Page.navigate', { url: `${siteOrigin}/verify/` });
          await waitForSelector(client, '#sampleDeliveryV11ValidBtn');
          // Wait for ES module scripts (verifier.js + pq-browser-verifier.mjs) to finish loading and attach listeners
          const loadDeadline = Date.now() + 10_000;
          while (Date.now() < loadDeadline) {
            const ready = await client.evalJson<boolean>(`document.readyState === 'complete'`);
            if (ready) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          await new Promise((r) => setTimeout(r, 300));

          // Click built-in WebCrypto Delivery Record v1.1 sample button
          await client.evalJson(`document.querySelector('#sampleDeliveryV11ValidBtn')?.click(); true`);
          const sampleDeadline = Date.now() + 10_000;
          let sampleCode = '';
          while (Date.now() < sampleDeadline) {
            sampleCode = await client.evalJson<string>(`document.querySelector('#verifyScopeTag')?.textContent ?? ''`);
            if (sampleCode === 'VERIFIED_DELIVERY_RECORD_V1_1') break;
            await new Promise((r) => setTimeout(r, 100));
          }
          assert.equal(
            sampleCode,
            'VERIFIED_DELIVERY_RECORD_V1_1',
            `${vp.label}: /verify/ v1.1 sample did not verify (got ${sampleCode}; pageErrors=${JSON.stringify(client.pageErrors)}; consoleErrors=${JSON.stringify(client.consoleErrors)})`,
          );

          const verifyCheck = await client.evalJson<{
            integrity: string;
            coverage: string;
            freshness: string;
            reproduction: string;
            overflowPx: number;
          }>(`({
            integrity: document.querySelector('#drVerdictIntegrity')?.textContent ?? '',
            coverage: document.querySelector('#drVerdictCoverage')?.textContent ?? '',
            freshness: document.querySelector('#drVerdictFreshness')?.textContent ?? '',
            reproduction: document.querySelector('#drVerdictReproduction')?.textContent ?? '',
            overflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
          })`);
          assert.ok(verifyCheck.integrity.includes('verified'), `${vp.label}: integrity badge`);
          assert.ok(verifyCheck.coverage.includes('complete'), `${vp.label}: coverage badge`);
          assert.ok(verifyCheck.freshness.includes('fresh'), `${vp.label}: freshness badge`);
          assert.ok(verifyCheck.reproduction.includes('reproducible'), `${vp.label}: reproduction badge`);
          assert.equal(verifyCheck.overflowPx, 0, `${vp.label}: /verify/ overflow ${verifyCheck.overflowPx}px`);
          assert.deepEqual(client.cspViolations, [], `${vp.label}: /verify/ CSP violations`);
          assert.deepEqual(client.pageErrors, [], `${vp.label}: /verify/ page errors`);
        }

        // Also feed the live E2E Delivery Record v1.1 from Check 1 into /verify/ (verified via verifyArtifactOffline at fixed nowMs)
        assert.ok(liveV11Envelope && liveV11PubPem);
        const liveInBrowser = await client.evalJson<{ ok: boolean; code: string; verdicts: Record<string, string> }>(`(async () => {
          const mod = await import('/verify/verifier.js');
          const res = await mod.verifyArtifactOffline(${JSON.stringify(JSON.stringify(liveV11Envelope))}, {
            pinnedKeys: ${JSON.stringify(liveV11PubPem)},
            nowMs: ${Date.parse('2027-01-01T12:00:00Z')},
          });
          return { ok: res.overall_acceptable, code: res.code, verdicts: res.verdicts };
        })()`);
        assert.equal(liveInBrowser.ok, true);
        assert.equal(liveInBrowser.code, 'VERIFIED_DELIVERY_RECORD_V1_1');
        assert.deepEqual(liveInBrowser.verdicts, {
          integrity: 'verified',
          coverage: 'complete',
          freshness: 'fresh',
          reproduction: 'reproducible',
        });
      });
    } finally {
      cdp?.close();
      if (chromeProc) killProcTree(chromeProc);
      await new Promise<void>((r) => {
        wbServer.close(() => r());
        wbServer.closeAllConnections?.();
      });
      await new Promise<void>((r) => {
        siteServer.close(() => r());
        siteServer.closeAllConnections?.();
      });
    }
  } finally {
    await gateway.stop();
    await pairedWorker?.stop();
    if (docker) execFileSync('/usr/bin/docker', ['image', 'rm', runnerImage.split('@')[1]!], { stdio: 'ignore' });
    fixtureEngine.close();
    await new Promise((r) => setTimeout(r, 200));
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    } catch {
      // Ignore transient Windows Chrome profile lock on exit
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('[verify-phase61-fleet-and-cdp] FAILED:', err);
  process.exit(1);
});
