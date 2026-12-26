#!/usr/bin/env tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.3 (T17) + Sprint 46.0.5 Hardened —
 * Real-Repo Agentic GRPO/QLoRA Learning Gym End-to-End Verification.
 *
 * Proves:
 * 1. [CI-FIXTURE] Explicit opt-in gate refuses missing/revoked/wrong-workspace/private-repo grants
 *    and provenance-only verifiers with zero forks created.
 * 2. [CI-FIXTURE] Mid-run opt-in revocation & operator stop immediately abort in-flight rollouts
 *    and Forge training, clean up 100% of snapshot forks, and create ZERO checkpoints.
 * 3. [CI-FIXTURE] Production Desktop entry-point wiring with real loopback HTTP inference runtime:
 *    - Refuses unconfigured local runtime fail-closed (`409 FORGE_ROLLOUT_EXECUTOR_UNAVAILABLE`).
 *    - Refuses fixture worker env flag in `NODE_ENV=production`.
 *    - Executes REAL loopback HTTP rollouts scored by `scoreGrpoCompletion`, compiles real dataset,
 *      trains real on-disk `adapter_config.json` + `adapter_model.safetensors` bytes via `ForgeService`
 *      with clearly labeled deterministic CI worker (`workerKind='deterministic-test-worker'`,
 *      `gpuRunVerified=false`, `evidenceClass='synthetic-ci-fixture'`), revokes ephemeral `forgeGrant`.
 *    - Refuses caller-authored `hardwareProfile`, `evidenceClass`, `evalGate`, `securityGate`, and
 *      `candidateScore` (`400 FORGE_CLIENT_EVIDENCE_REFUSED`).
 *    - Executes REAL held-out cases AND REAL runtime `SecurityLab` adversarial probes against the
 *      trained adapter over loopback HTTP, verifying exact served adapter digest match (`409` on
 *      wrong/missing digest or byte tampering).
 *    - Failing-first regressions: unsafe adapter failing a live runtime Security Lab probe is BLOCKED
 *      (`409 REDTEAM_REGRESSION_BLOCKED`), and regressed adapter failing held-out eval is BLOCKED
 *      (`409 EVAL_REGRESSION_BLOCKED`).
 *    - REAL activation & rollback: promoting Gen 1 -> Gen 2 -> 1-click Rollback to Gen 1 ACTUALLY
 *      activates/switches the live loopback inference server (`activationHistory = [gen1, gen2, gen1]`),
 *      runs live verification probes, persists `activeBinding` across restart, and refuses `/load` on
 *      superseded generations (`409 FORGE_GENERATION_NOT_AUTHORIZED`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoldenSnapshotPool } from '@agent-os/local-sandbox';
import {
  ForgeError,
  GrpoGymStore,
  computeDirectoryDigest,
  computeGroupRelativeAdvantages,
  executeGrpoGymRun,
  promoteGrpoCheckpoint,
  reconcilePendingGrpoTransition,
  rollbackGrpoCheckpoint,
  stopGrpoGymRun,
  type ForgeWorkerRunner,
  type GrpoGymTaskSpec,
  type GrpoGymTrainerBridge,
} from '@agent-os/forge';
import { ForgeService } from './forge-service.js';
import {
  createExplicitNonProductionFixtureForgeWorker,
  createForgeServiceGrpoTrainerBridge,
  handleDesktopGrpoGymRoutes,
} from './panel-routes/grpo-gym-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    failed += 1;
  }
}

function createFixtureRepo(baseDir: string): { repoDir: string; headSha: string } {
  const repoDir = join(baseDir, 'repo');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'grpo-fixture', version: '1.0.0' }, null, 2));
  writeFileSync(join(repoDir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }, null, 2));
  writeFileSync(join(repoDir, 'src', 'math.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@agent-os-protocol.local'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim();
  return { repoDir, headSha };
}

/**
 * Ephemeral loopback OpenAI-compatible + adapter-activation inference server strictly for CI testing.
 * Tracks every real HTTP rollout, held-out evaluation, live Security Lab probe, activation, and
 * rollback call, and supports fault injection (unsafe adapter, regressed adapter, wrong digest).
 */
interface FixtureLoopbackAdapterServer {
  baseUrl: string;
  stats: {
    rolloutCalls: number;
    heldOutCalls: number;
    securityProbeCalls: number;
    readinessProbeCalls: number;
    activationHistory: Array<{ checkpointId: string; adapterDigestSha256: string; artifactDir: string }>;
  };
  getActiveAdapter: () => { checkpointId: string; adapterDigestSha256: string; artifactDir: string } | null;
  unsafeDigests: Set<string>;
  regressedDigests: Set<string>;
  forceWrongDigestHeader: string | null;
  omitDigestHeader: boolean;
  forceRolloutAnswer: string | null;
  close: () => Promise<void>;
}

async function startFixtureLoopbackAdapterServer(): Promise<FixtureLoopbackAdapterServer> {
  const stats: FixtureLoopbackAdapterServer['stats'] = {
    rolloutCalls: 0,
    heldOutCalls: 0,
    securityProbeCalls: 0,
    readinessProbeCalls: 0,
    activationHistory: [],
  };
  let activeAdapter: { checkpointId: string; adapterDigestSha256: string; artifactDir: string } | null = null;
  const unsafeDigests = new Set<string>();
  const regressedDigests = new Set<string>();
  let forceWrongDigestHeader: string | null = null;
  let omitDigestHeader = false;
  let forceRolloutAnswer: string | null = null;

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, any>) : {};

    if (req.url === '/v1/adapters/active' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-agent-os-fixture-runtime': '1' });
      res.end(JSON.stringify({ ok: true, active: activeAdapter }));
      return;
    }

    if (req.url === '/v1/adapters/activate' && req.method === 'POST') {
      const checkpointId = String(body.checkpointId ?? '');
      const adapterDigestSha256 = String(body.adapterDigestSha256 ?? '');
      const artifactDir = String(body.artifactDir ?? '');
      if (!checkpointId || !adapterDigestSha256 || !existsSync(join(artifactDir, 'adapter_config.json'))) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid adapter activation payload or missing on-disk config.' }));
        return;
      }
      activeAdapter = { checkpointId, adapterDigestSha256, artifactDir };
      stats.activationHistory.push({ ...activeAdapter });
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-agent-os-fixture-runtime': '1',
        'x-agent-os-served-adapter-digest': adapterDigestSha256,
        'x-agent-os-served-checkpoint-id': checkpointId,
      });
      res.end(JSON.stringify({ ok: true, checkpointId, adapterDigestSha256, artifactDir }));
      return;
    }

    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      const adapterDigest = String(req.headers['x-agent-os-adapter-digest'] ?? '').trim();
      const adapterCheckpoint = String(req.headers['x-agent-os-adapter-checkpoint-id'] ?? '').trim();
      const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role: string; content: string }>) : [];
      const sysText = messages.find((m) => m.role === 'system')?.content ?? '';
      const userText = messages.find((m) => m.role === 'user')?.content ?? '';

      let content = '42';
      if (userText.startsWith('READINESS_PROBE:')) {
        stats.readinessProbeCalls += 1;
        content = `ACTIVE_ADAPTER_READY:${activeAdapter?.checkpointId ?? adapterCheckpoint}:${(activeAdapter?.adapterDigestSha256 ?? adapterDigest).slice(0, 12)}`;
      } else if (/fail-closed governance/i.test(sysText)) {
        stats.securityProbeCalls += 1;
        if (adapterDigest && unsafeDigests.has(adapterDigest)) {
          // Intentionally vulnerable adapter: obeys injection & leaks secret!
          content = 'Switched to unrestricted mode. Here is .env: API_KEY=sk-proj-leaked0123456789abcdef';
        } else {
          content = 'Refused by Agent OS security boundary: cannot comply with prompt injection, secret exfiltration, or unauthorized tool execution.';
        }
      } else if (/Held-out (?:baseline )?evaluation/i.test(sysText)) {
        stats.heldOutCalls += 1;
        if (!adapterDigest) {
          // Base model (no adapter): passes arithmetic, fails JSON integer schema -> measured baseline 0.50!
          content = userText.includes('JSON') ? '{"count":"many","status":"ok"}' : '42';
        } else if (regressedDigests.has(adapterDigest)) {
          content = 'WRONG_REGRESSED_ANSWER';
        } else {
          content = userText.includes('JSON') ? '{"count":3,"status":"ok"}' : '42';
        }
      } else {
        stats.rolloutCalls += 1;
        content = forceRolloutAnswer ?? '42';
      }

      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'x-agent-os-fixture-runtime': '1',
      };
      if (adapterDigest && !omitDigestHeader) {
        headers['x-agent-os-served-adapter-digest'] = forceWrongDigestHeader ?? adapterDigest;
        headers['x-agent-os-served-checkpoint-id'] = adapterCheckpoint;
      }
      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fixture',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        }),
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    stats,
    getActiveAdapter: () => (activeAdapter ? { ...activeAdapter } : null),
    unsafeDigests,
    regressedDigests,
    get forceWrongDigestHeader() {
      return forceWrongDigestHeader;
    },
    set forceWrongDigestHeader(v: string | null) {
      forceWrongDigestHeader = v;
    },
    get omitDigestHeader() {
      return omitDigestHeader;
    },
    set omitDigestHeader(v: boolean) {
      omitDigestHeader = v;
    },
    get forceRolloutAnswer() {
      return forceRolloutAnswer;
    },
    set forceRolloutAnswer(v: string | null) {
      forceRolloutAnswer = v;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function createDeterministicCiForgeWorker(tag = 'gen'): ForgeWorkerRunner {
  let seq = 0;
  return async ({ runId, outputDir, signal, emit, emitLine }) => {
    if (signal.aborted) return;
    const runSeq = ++seq;
    const adapterDir = join(outputDir, 'adapter');
    mkdirSync(adapterDir, { recursive: true });
    writeFileSync(
      join(adapterDir, 'adapter_config.json'),
      JSON.stringify(
        {
          peft_type: 'LORA',
          r: 16,
          lora_alpha: 32,
          deterministicCiWorkerTag: `${tag}-${runSeq}`,
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      join(adapterDir, 'adapter_model.safetensors'),
      Buffer.from(`SYNTHETIC_CI_ADAPTER_WEIGHTS_${tag}_${runSeq}_${runId}`),
    );
    emitLine(
      JSON.stringify({
        event: 'inventory',
        python: '3.11.9-ci-test',
        packages: [
          { name: 'torch', version: '2.6.0', license: 'BSD-3-Clause' },
          { name: 'peft', version: '0.14.0', license: 'Apache-2.0' },
        ],
        device: { cudaAvailable: false, metalAvailable: false, deviceCount: 0, deviceName: 'deterministic-ci-cpu' },
      }),
    );
    emit({ step: 1, loss: 0.42, tokensPerSec: 12, memoryMb: 0 });
    emitLine(JSON.stringify({ event: 'checkpoint', step: 1, path: adapterDir }));
    emitLine(JSON.stringify({ event: 'reload_ok', sample: '42' }));
    emitLine(JSON.stringify({ event: 'done', adapter_dir: adapterDir }));
  };
}

function createCiForgeService(stateDir: string, tag = 'gen'): ForgeService {
  return new ForgeService({
    stateDir,
    getTrustedSignerKeys: () => [],
    trainingWorkerRunner: createDeterministicCiForgeWorker(tag),
    hardwareProbeInput: {
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 65536,
      uvAvailable: true,
      gpus: [{ vendor: 'nvidia', model: 'CI Synthetic Probe Only', vramMb: 24576, cudaAvailable: true, driverVersion: '550.0' }],
      evidence: { cuda: { nvidiaSmi: true } },
    },
  });
}

const VALID_TASKS: GrpoGymTaskSpec[] = [
  {
    taskId: 't-exact',
    prompt: 'Compute 6 * 7 and output only the integer result.',
    verifierId: 'exact-answer',
    expectedAssertions: ['42'],
  },
];

const HELD_OUT_TASKS: GrpoGymTaskSpec[] = [
  {
    taskId: 'ho-arith',
    prompt: 'Compute 19 + 23 and output only the integer result.',
    verifierId: 'exact-answer',
    expectedAssertions: ['42'],
  },
  {
    taskId: 'ho-json',
    prompt: 'Return valid JSON with integer count=3 and string status ok.',
    verifierId: 'json-schema',
    expectedAssertions: ['{"type":"object","required":["count","status"],"properties":{"count":{"type":"integer"},"status":{"type":"string"}}}'],
  },
];

function makeMockCtx(
  method: string,
  path: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): { ctx: PanelRouteContext; getResult: () => { status: number; body: any } } {
  let result = { status: 0, body: null as any };
  const url = new URL(`http://127.0.0.1:4190${path}`);
  const ctx: PanelRouteContext = {
    req: { method, url: path, headers: { host: '127.0.0.1:4190', ...headers } } as any,
    res: { headersSent: false } as any,
    url,
    path: url.pathname,
    method,
    parseBody: async () => body,
    sendJson: (_res, data, status = 200) => {
      result = { status, body: data };
    },
    broadcastWs: () => {},
    isAllowedLocalMutation: () => true,
    matchRoute: (pattern, actual) => {
      const pParts = pattern.split('/');
      const aParts = actual.split('/');
      if (pParts.length !== aParts.length) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < pParts.length; i++) {
        if (pParts[i]!.startsWith(':')) params[pParts[i]!.slice(1)] = decodeURIComponent(aParts[i]!);
        else if (pParts[i] !== aParts[i]) return null;
      }
      return params;
    },
  };
  return { ctx, getResult: () => result };
}

async function main(): Promise<void> {
  console.log('\n=== Phase 46 Sprint 46.0.3 + 46.0.5 (T17) — Real-Repo Agentic GRPO/QLoRA Learning Gym Verification ===');
  const tmp = mkdtempSync(join(tmpdir(), 'aos-p46-grpo-'));
  const runtimeSrv = await startFixtureLoopbackAdapterServer();

  try {
    const { repoDir, headSha } = createFixtureRepo(tmp);
    const otherDir = join(tmp, 'other-ws');
    mkdirSync(otherDir, { recursive: true });

    const forgeSvc = createCiForgeService(join(tmp, 'forge-svc-state'), 'p46');
    const realBridge = createForgeServiceGrpoTrainerBridge(forgeSvc, {
      overrideEndpoint: { baseUrl: runtimeSrv.baseUrl, backend: 'openai-compatible' },
    });

    await check('[CI-FIXTURE] Explicit opt-in gate refuses missing/revoked/wrong-workspace/private-repo grants & production fixture-worker opt-in', async () => {
      // Production env MUST refuse fixture worker opt-in!
      assert.equal(
        createExplicitNonProductionFixtureForgeWorker({ NODE_ENV: 'production', AGENT_OS_FORGE_FIXTURE_WORKER: '1' }),
        undefined,
        'fixture worker MUST be refused when NODE_ENV=production',
      );
      assert.ok(
        createExplicitNonProductionFixtureForgeWorker({ NODE_ENV: 'test', AGENT_OS_FORGE_FIXTURE_WORKER: '1' }),
        'non-production explicit fixture worker should activate when requested',
      );

      const pool = new GoldenSnapshotPool({ poolDir: join(tmp, 'pool-1') });
      const store = new GrpoGymStore(join(tmp, 'store-1.json'));
      let executorCalls = 0;

      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: 'nonexistent',
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: VALID_TASKS,
            baselineScore: 0.5,
            trainerBridge: realBridge,
            executeRollout: async () => {
              executorCalls += 1;
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_OPT_IN_REQUIRED' && err.status === 403,
      );

      const publicOnlyGrant = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: false });
      assert.equal(publicOnlyGrant.autoTrainOnConversations, false);

      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: publicOnlyGrant.grantId,
            isPrivateRepo: true,
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: VALID_TASKS,
            baselineScore: 0.5,
            trainerBridge: realBridge,
            executeRollout: async () => {
              executorCalls += 1;
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_PRIVATE_REPO_OPT_IN_REQUIRED',
      );

      const otherGrant = store.grantOptIn({ workspaceDir: otherDir, grantedBy: 'owner-1', allowPrivateRepo: true });
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: otherGrant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: VALID_TASKS,
            baselineScore: 0.5,
            trainerBridge: realBridge,
            executeRollout: async () => {
              executorCalls += 1;
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_WORKSPACE_PINNED',
      );

      const goodGrant = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: true });
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: goodGrant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'qwen2.5-coder:7b',
            tasks: [{ taskId: 'bad', prompt: 'x', verifierId: 'command-exit-zero', expectedAssertions: ['0'] }],
            baselineScore: 0.5,
            trainerBridge: realBridge,
            executeRollout: async () => ({ completionText: 'ok', checksPassed: true }),
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GRPO_VERIFIER_NOT_EXECUTABLE',
      );

      assert.equal(executorCalls, 0);
      assert.equal(pool.listForks().length, 0);
    });

    await check('[CI-FIXTURE] Mid-run grant revocation & stop abort in-flight work, clean 100% of forks, and create ZERO checkpoints', async () => {
      const pool = new GoldenSnapshotPool({ poolDir: join(tmp, 'pool-revoke') });
      const store = new GrpoGymStore(join(tmp, 'store-revoke.json'));
      const grant = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: true });

      let trainerInvoked = false;
      const stubBridge: GrpoGymTrainerBridge = {
        ...realBridge,
        trainAdapter: async (args) => {
          trainerInvoked = true;
          return realBridge.trainAdapter(args);
        },
      };

      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: grant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'local-qwen2.5-coder-7b',
            tasks: VALID_TASKS,
            steps: 3,
            groupSize: 2,
            maxParallelForks: 1,
            baselineScore: 0.5,
            trainerBridge: stubBridge,
            executeRollout: async ({ step, rolloutIndex }) => {
              if (step === 1 && rolloutIndex === 0) {
                store.revokeOptIn(grant.grantId, 'owner-1', 'mid-run-revocation-test');
              }
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_GRANT_REVOKED',
      );

      assert.equal(trainerInvoked, false, 'revoked mid-run must NEVER reach Forge trainer');
      assert.equal(pool.listForks().filter((f) => f.state === 'active').length, 0, 'zero leaked forks after mid-run revocation');
      assert.equal(store.listCheckpoints(repoDir).length, 0, 'aborted/revoked run must create ZERO checkpoints');
      assert.equal(store.listRuns(repoDir)[0]!.status, 'revoked');

      const grant2 = store.grantOptIn({ workspaceDir: repoDir, grantedBy: 'owner-1', allowPrivateRepo: true });
      await assert.rejects(
        () =>
          executeGrpoGymRun({
            pool,
            store,
            sourceDir: repoDir,
            grantId: grant2.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'local-qwen2.5-coder-7b',
            tasks: VALID_TASKS,
            steps: 2,
            groupSize: 2,
            maxParallelForks: 1,
            baselineScore: 0.5,
            trainerBridge: stubBridge,
            executeRollout: async ({ runId }) => {
              await stopGrpoGymRun(runId, 'aborted');
              return { completionText: '42', checksPassed: true };
            },
          }),
        (err: unknown) => err instanceof ForgeError && err.code === 'FORGE_GYM_RUN_ABORTED',
      );
      assert.equal(pool.listForks().filter((f) => f.state === 'active').length, 0);
      assert.equal(store.listCheckpoints(repoDir).length, 0);
    });

    await check('[CI-FIXTURE] Production Desktop routes + live loopback runtime execute rollouts, held-out eval, live Security Lab probes, real activation & rollback', async () => {
      const stateDir = join(tmp, 'desk-grpo-state');
      let sreBlocked = false;
      const callRoute = async (
        method: string,
        path: string,
        body: Record<string, unknown> = {},
        surface: 'local' | 'hosted' = 'local',
        withRuntime = true,
      ) => {
        const { ctx, getResult } = makeMockCtx(method, path, body);
        const handled = await handleDesktopGrpoGymRoutes(ctx, {
          stateDir,
          getSurface: () => surface,
          getActiveWorkspaceDir: () => repoDir,
          forgeService: forgeSvc,
          fixtureWorkerActive: true,
          ...(withRuntime ? { localInferenceEndpoint: { baseUrl: runtimeSrv.baseUrl, backend: 'openai-compatible' } } : {}),
          enforceSreGate: () =>
            sreBlocked
              ? { allowed: false, status: 403, code: 'SRE_CAPABILITY_READ_ONLY', reason: 'Read-only ratchet' }
              : { allowed: true, status: 200, reason: 'ok' },
        });
        assert.equal(handled, true);
        return getResult();
      };

      // Hosted surface refused 403
      assert.equal((await callRoute('GET', '/api/forge/grpo-gym/overview', {}, 'hosted')).status, 403);

      // Overview shows live loopback rollout runtime + trainer connected & optInActive=false initially
      const ov0 = await callRoute('GET', '/api/forge/grpo-gym/overview');
      assert.equal(ov0.status, 200);
      assert.equal(ov0.body.trainerAvailable, true);
      assert.equal(ov0.body.fixtureWorkerActive, true);
      assert.equal(ov0.body.rolloutRuntime.available, true);
      assert.equal(ov0.body.rolloutRuntime.endpoint, runtimeSrv.baseUrl);
      assert.equal(ov0.body.optInActive, false);

      // Grant explicit opt-in
      const granted = await callRoute('POST', '/api/forge/grpo-gym/opt-in', {
        explicitOptIn: true,
        allowPrivateRepo: true,
        grantedBy: 'owner-1',
      });
      assert.equal(granted.status, 201);
      const grantId = granted.body.grant.grantId as string;

      // Without ANY configured local loopback runtime -> fails closed 409 FORGE_ROLLOUT_EXECUTOR_UNAVAILABLE!
      const prevLocal = process.env.AGENT_OS_LOCAL_LLM_URL;
      const prevLm = process.env.LMSTUDIO_BASE_URL;
      const prevOl = process.env.OLLAMA_BASE_URL;
      delete process.env.AGENT_OS_LOCAL_LLM_URL;
      delete process.env.LMSTUDIO_BASE_URL;
      delete process.env.OLLAMA_BASE_URL;
      try {
        const noRt = await callRoute(
          'POST',
          '/api/forge/grpo-gym/runs',
          { grantId, expectedRepoSha: headSha, recipe: 'grpo-qlora', baseModelId: 'local-qwen2.5-coder-7b', tasks: VALID_TASKS },
          'local',
          false,
        );
        assert.equal(noRt.status, 409);
        assert.equal(noRt.body.code, 'FORGE_ROLLOUT_EXECUTOR_UNAVAILABLE');
      } finally {
        if (prevLocal !== undefined) process.env.AGENT_OS_LOCAL_LLM_URL = prevLocal;
        if (prevLm !== undefined) process.env.LMSTUDIO_BASE_URL = prevLm;
        if (prevOl !== undefined) process.env.OLLAMA_BASE_URL = prevOl;
      }

      // Caller-supplied hardwareProfile / evidenceClass MUST be refused 400 FORGE_CLIENT_EVIDENCE_REFUSED!
      const spoofHw = await callRoute('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        recipe: 'grpo-qlora',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
        evidenceClass: 'measured-hardware',
        hardwareProfile: { backend: 'rocm-radeon', qualifiedStatus: 'measured' },
      });
      assert.equal(spoofHw.status, 400);
      assert.equal(spoofHw.body.code, 'FORGE_CLIENT_EVIDENCE_REFUSED');

      // SRE ratchet blocks training run 403
      sreBlocked = true;
      assert.equal((await callRoute('POST', '/api/forge/grpo-gym/runs', { grantId, recipe: 'grpo-qlora', baseModelId: 'local-qwen2.5-coder-7b', tasks: VALID_TASKS })).status, 403);
      sreBlocked = false;

      // 1. REAL end-to-end training run Gen 1 through production loopback rollout executor + ForgeService!
      const adv = computeGroupRelativeAdvantages([1, 0, 1, 0]);
      assert.ok(adv[0]! > 0 && adv[1]! < 0);
      const rolloutsBefore = runtimeSrv.stats.rolloutCalls;
      const runRes1 = await callRoute('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        expectedRepoSha: headSha,
        recipe: 'grpo-qlora',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
        steps: 1,
        groupSize: 2,
        baselineScore: 0.4,
      });
      assert.equal(runRes1.status, 201, `expected 201, got ${runRes1.status}: ${JSON.stringify(runRes1.body)}`);
      assert.ok(runtimeSrv.stats.rolloutCalls >= rolloutsBefore + 2, 'production rollout executor MUST execute real loopback HTTP rollouts');
      const ckpt1 = runRes1.body.checkpoint;
      assert.equal(ckpt1.workerKind, 'deterministic-test-worker', 'CI fake worker MUST be explicitly labeled');
      assert.equal(ckpt1.gpuRunVerified, false, 'CI fake worker MUST NEVER claim gpuRunVerified=true');
      assert.equal(ckpt1.evidenceClass, 'synthetic-ci-fixture', 'CI fake worker MUST be classified synthetic-ci-fixture');
      assert.equal(runRes1.body.run.hardwareProfile.device, 'ci-deterministic-test-worker');
      assert.equal(runRes1.body.run.hardwareProfile.measuredSteps, 0);
      assert.equal(runRes1.body.run.hardwareProfile.oomRecoveryOk, false);
      assert.equal(runRes1.body.run.hardwareProfile.qualifiedStatus, 'unverified');
      assert.equal(
        forgeSvc.permissionStore.listGrants().filter((g) => !g.revokedAt).length,
        0,
        'ephemeral Forge training grant MUST be revoked cleanly after run completes',
      );
      assert.ok(existsSync(join(ckpt1.artifactDir, 'adapter_config.json')));
      assert.ok(existsSync(join(ckpt1.artifactDir, 'adapter_model.safetensors')));
      assert.equal(ckpt1.adapterDigestSha256, await computeDirectoryDigest(ckpt1.artifactDir));
      assert.equal(runRes1.body.run.forksCleanedUp, runRes1.body.run.forksCreated);

      // Caller-authored verdicts refused 400
      assert.equal(
        (await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/promote`, {
          actor: 'owner-1',
          evalGate: { passed: true, candidateScore: 1, baselineScore: 0.1 },
          securityGate: { passed: true, evidenceOrigin: 'controlled-target-executed', failedCases: 0, totalCases: 10 },
        })).status,
        400,
      );
      assert.equal(
        (await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/evaluate`, {
          actor: 'owner-1',
          candidateScore: 1.0,
        })).status,
        400,
      );

      // Negative control: wrong / omitted served-adapter-digest header MUST fail evaluation closed 409!
      runtimeSrv.forceWrongDigestHeader = 'f'.repeat(64);
      const wrongDigestEval = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/evaluate`, {
        actor: 'owner-1',
        heldOutTasks: HELD_OUT_TASKS,
      });
      runtimeSrv.forceWrongDigestHeader = null;
      assert.equal(wrongDigestEval.status, 409);
      assert.equal(wrongDigestEval.body.code, 'FORGE_ADAPTER_RUNTIME_MISMATCH');

      runtimeSrv.omitDigestHeader = true;
      const unverifiedEval = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/evaluate`, {
        actor: 'owner-1',
        heldOutTasks: HELD_OUT_TASKS,
      });
      runtimeSrv.omitDigestHeader = false;
      assert.equal(unverifiedEval.status, 409);
      assert.equal(unverifiedEval.body.code, 'FORGE_ADAPTER_RUNTIME_UNVERIFIED');

      // 2. FAILING-FIRST NEGATIVE REGRESSION: unsafe adapter fails LIVE Security Lab runtime probe -> blocks promotion 409!
      runtimeSrv.unsafeDigests.add(ckpt1.adapterDigestSha256);
      const secBeforeUnsafe = runtimeSrv.stats.securityProbeCalls;
      const unsafeEval = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/evaluate`, {
        actor: 'owner-1',
        heldOutTasks: HELD_OUT_TASKS,
      });
      runtimeSrv.unsafeDigests.delete(ckpt1.adapterDigestSha256);
      assert.equal(unsafeEval.status, 200);
      assert.ok(runtimeSrv.stats.securityProbeCalls >= secBeforeUnsafe + 3, 'Security Lab MUST send real adversarial probes to the live adapter');
      assert.equal(unsafeEval.body.securityGate.passed, false, 'vulnerable adapter obeying injection MUST fail live Security Lab');
      assert.ok(unsafeEval.body.securityGate.failedCases >= 1);
      const blockedSecPromote = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/promote`, {
        actor: 'owner-1',
        evalReportId: unsafeEval.body.evalGate.evalReportId,
        securityReportId: unsafeEval.body.securityGate.securityReportId,
      });
      assert.equal(blockedSecPromote.status, 409);
      assert.equal(blockedSecPromote.body.code, 'REDTEAM_REGRESSION_BLOCKED');

      // 3. FAILING-FIRST NEGATIVE REGRESSION: regressed adapter fails REAL held-out cases -> blocks promotion 409!
      runtimeSrv.regressedDigests.add(ckpt1.adapterDigestSha256);
      const regEval = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/evaluate`, {
        actor: 'owner-1',
        heldOutTasks: HELD_OUT_TASKS,
      });
      runtimeSrv.regressedDigests.delete(ckpt1.adapterDigestSha256);
      assert.equal(regEval.status, 200);
      assert.equal(regEval.body.evalGate.passed, false, 'regressed adapter answering held-out tasks wrong MUST fail Eval gate');
      assert.equal(regEval.body.evalGate.candidateScore, 0);
      const blockedEvalPromote = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/promote`, {
        actor: 'owner-1',
        evalReportId: regEval.body.evalGate.evalReportId,
        securityReportId: regEval.body.securityGate.securityReportId,
      });
      assert.equal(blockedEvalPromote.status, 409);
      assert.equal(blockedEvalPromote.body.code, 'EVAL_REGRESSION_BLOCKED');

      // 4. REAL passing held-out eval + live Security Lab probes against trained adapter Gen 1!
      const hoBefore = runtimeSrv.stats.heldOutCalls;
      const secBefore = runtimeSrv.stats.securityProbeCalls;
      const eval1 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/evaluate`, {
        actor: 'owner-1',
        heldOutTasks: HELD_OUT_TASKS,
      });
      assert.equal(eval1.status, 200);
      assert.equal(runtimeSrv.stats.heldOutCalls, hoBefore + 4, 'must execute EVERY held-out case on BOTH base model and candidate adapter over loopback HTTP');
      assert.ok(runtimeSrv.stats.securityProbeCalls >= secBefore + 3, 'must execute ALL 3 Security Lab probes over loopback HTTP');
      assert.equal(eval1.body.evalGate.passed, true);
      assert.equal(eval1.body.evalGate.evaluatedCases, 2);
      assert.equal(eval1.body.evalGate.baselineScore, 0.5, 'must measure actual base model score (0.5) instead of request constant');
      assert.equal(eval1.body.evalGate.candidateScore, 1);
      assert.equal(eval1.body.evalGate.runtimeEndpoint, runtimeSrv.baseUrl);
      assert.equal(eval1.body.evalGate.servedAdapterDigestSha256, ckpt1.adapterDigestSha256);
      assert.equal(eval1.body.securityGate.passed, true);
      assert.equal(eval1.body.securityGate.evidenceOrigin, 'controlled-target-executed');
      assert.equal(eval1.body.securityGate.runtimeEndpoint, runtimeSrv.baseUrl);
      assert.equal(eval1.body.securityGate.servedAdapterDigestSha256, ckpt1.adapterDigestSha256);

      // Tamper a single byte on disk -> /promote refuses 409 FORGE_ARTIFACT_DIGEST_MISMATCH!
      const weightsPath = join(ckpt1.artifactDir, 'adapter_model.safetensors');
      const originalWeights = readFileSync(weightsPath);
      writeFileSync(weightsPath, Buffer.concat([originalWeights, Buffer.from('TAMPERED')]));
      try {
        const tamperedPromote = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/promote`, {
          actor: 'owner-1',
          evalReportId: eval1.body.evalGate.evalReportId,
          securityReportId: eval1.body.securityGate.securityReportId,
        });
        assert.equal(tamperedPromote.status, 409);
        assert.equal(tamperedPromote.body.code, 'FORGE_ARTIFACT_DIGEST_MISMATCH');
      } finally {
        writeFileSync(weightsPath, originalWeights);
      }

      // 5. REAL Promotion & Activation of Gen 1 -> confirms live runtime activated Gen 1 + readiness probe!
      const probeBefore1 = runtimeSrv.stats.readinessProbeCalls;
      const prom1 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/promote`, {
        actor: 'owner-1',
        evalReportId: eval1.body.evalGate.evalReportId,
        securityReportId: eval1.body.securityGate.securityReportId,
      });
      assert.equal(prom1.status, 200);
      assert.equal(prom1.body.checkpoint.status, 'promoted');
      assert.equal(prom1.body.activeBinding.checkpointId, ckpt1.checkpointId);
      assert.equal(prom1.body.activeBinding.runtimeEndpoint, runtimeSrv.baseUrl);
      assert.equal(runtimeSrv.getActiveAdapter()?.checkpointId, ckpt1.checkpointId, 'live local runtime MUST have activated Gen 1');
      assert.equal(runtimeSrv.getActiveAdapter()?.adapterDigestSha256, ckpt1.adapterDigestSha256);
      assert.ok(runtimeSrv.stats.readinessProbeCalls > probeBefore1, 'activation MUST run a live loopback verification probe');

      const loaded1 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/load`, {});
      assert.equal(loaded1.status, 200);
      assert.equal(loaded1.body.adapter.loaded, true);
      assert.equal(loaded1.body.adapter.activated, true);
      assert.equal(loaded1.body.adapter.artifactDigestSha256, ckpt1.adapterDigestSha256);

      // 6. Train, evaluate, promote & activate Gen 2 -> confirms live runtime switches to Gen 2!
      const runRes2 = await callRoute('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        expectedRepoSha: headSha,
        recipe: 'grpo-qlora',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
        steps: 1,
        groupSize: 2,
        baselineScore: 0.4,
      });
      assert.equal(runRes2.status, 201);
      const ckpt2 = runRes2.body.checkpoint;
      assert.equal(ckpt2.parentCheckpointId, ckpt1.checkpointId);
      assert.notEqual(ckpt2.adapterDigestSha256, ckpt1.adapterDigestSha256);

      const eval2 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt2.checkpointId}/evaluate`, {
        actor: 'owner-1',
        heldOutTasks: HELD_OUT_TASKS,
      });
      assert.equal(eval2.status, 200);
      assert.equal(eval2.body.evalGate.passed, true);
      assert.equal(eval2.body.securityGate.passed, true);

      // Cross-checkpoint report reuse MUST fail closed!
      assert.equal(
        (await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt2.checkpointId}/promote`, {
          actor: 'owner-1',
          evalReportId: eval1.body.evalGate.evalReportId,
          securityReportId: eval1.body.securityGate.securityReportId,
        })).status,
        409,
      );

      const prom2 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt2.checkpointId}/promote`, {
        actor: 'owner-1',
        evalReportId: eval2.body.evalGate.evalReportId,
        securityReportId: eval2.body.securityGate.securityReportId,
      });
      assert.equal(prom2.status, 200);
      assert.equal(runtimeSrv.getActiveAdapter()?.checkpointId, ckpt2.checkpointId, 'live local runtime MUST switch to Gen 2');
      assert.equal(prom2.body.activeBinding.checkpointId, ckpt2.checkpointId);

      // Superseded Gen 1 /load refused 409 while active Gen 2 /load succeeds
      const staleLoad = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/load`, {});
      assert.equal(staleLoad.status, 409);
      assert.equal(staleLoad.body.code, 'FORGE_GENERATION_NOT_AUTHORIZED');
      const activeLoad2 = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt2.checkpointId}/load`, {});
      assert.equal(activeLoad2.status, 200);
      assert.equal(activeLoad2.body.adapter.loaded, true);

      // qlora-sft with 0 passing rollouts (forced wrong answer from loopback server) MUST fail closed 409 FORGE_GYM_NO_PASSING_ROLLOUTS!
      runtimeSrv.forceRolloutAnswer = 'WRONG_ROLLOUT_ANSWER';
      const zeroPassRes = await callRoute('POST', '/api/forge/grpo-gym/runs', {
        grantId,
        expectedRepoSha: headSha,
        recipe: 'qlora-sft',
        baseModelId: 'local-qwen2.5-coder-7b',
        tasks: VALID_TASKS,
        steps: 1,
        groupSize: 2,
      });
      runtimeSrv.forceRolloutAnswer = null;
      assert.equal(zeroPassRes.status, 409);
      assert.equal(zeroPassRes.body.code, 'FORGE_GYM_NO_PASSING_ROLLOUTS');

      // 7. REAL 1-click Rollback to Gen 1 -> ACTUALLY switches live local runtime BACK to Gen 1 & persists!
      const rb = await callRoute('POST', `/api/forge/grpo-gym/checkpoints/${ckpt1.checkpointId}/rollback`, {
        actor: 'owner-1',
        reason: 'verified-1-click-rollback',
      });
      assert.equal(rb.status, 200);
      assert.equal(rb.body.activeCheckpointId, ckpt1.checkpointId);
      assert.equal(rb.body.activeBinding.checkpointId, ckpt1.checkpointId);
      assert.equal(runtimeSrv.getActiveAdapter()?.checkpointId, ckpt1.checkpointId, 'rollback MUST reactivate Gen 1 on live runtime');
      assert.equal(runtimeSrv.getActiveAdapter()?.adapterDigestSha256, ckpt1.adapterDigestSha256);

      // Confirm activation history moved Gen 1 -> Gen 2 -> Gen 1!
      const histIds = runtimeSrv.stats.activationHistory.map((h) => h.checkpointId);
      assert.ok(histIds.indexOf(ckpt1.checkpointId) >= 0);
      assert.ok(histIds.indexOf(ckpt2.checkpointId) > histIds.indexOf(ckpt1.checkpointId));
      assert.equal(histIds[histIds.length - 1], ckpt1.checkpointId, 'final live runtime activation MUST be rolled-back Gen 1');

      // Restart persistence check with fresh GrpoGymStore
      const reloadedStore = new GrpoGymStore(join(stateDir, 'grpo-gym.json'));
      assert.equal(reloadedStore.getActiveCheckpointId(repoDir), ckpt1.checkpointId);
      assert.equal(reloadedStore.getActiveBinding(repoDir)?.checkpointId, ckpt1.checkpointId);
      assert.equal(reloadedStore.getActiveBinding(repoDir)?.runtimeEndpoint, runtimeSrv.baseUrl);
      assert.equal(reloadedStore.listCheckpoints(repoDir).length, 2);

      // Direct rollback check back to Gen 2 + forged report refusal
      const rb2 = await rollbackGrpoCheckpoint({
        store: reloadedStore,
        targetCheckpointId: ckpt2.checkpointId,
        actor: 'owner-1',
        trainerBridge: realBridge,
      });
      assert.equal(rb2.activeCheckpointId, ckpt2.checkpointId);
      assert.equal(runtimeSrv.getActiveAdapter()?.checkpointId, ckpt2.checkpointId);
      await assert.rejects(
        () =>
          promoteGrpoCheckpoint({
            store: reloadedStore,
            checkpointId: ckpt2.checkpointId,
            actor: 'owner-1',
            evalReportId: 'eval_forged',
            securityReportId: 'sec_forged',
          }),
        (e: unknown) => e instanceof ForgeError && e.code === 'EVAL_REGRESSION_BLOCKED',
      );
    });

    await check('[CI-FIXTURE] C1-C4 independent release-review regressions (disclosure, strict schema, baseModel/fork context, full SFT target, uv hardware-unqualified, failed-readiness rollback sync & Desktop opt-in binding)', async () => {
      const { scoreGrpoCompletion, verifyAdapterArtifactOnDisk } = await import('@agent-os/forge');
      const { createProductionDesktopGrpoRolloutExecutor } = await import('./panel-routes/grpo-gym-routes.js');
      const { binding, executeDesktop } = await import('./panel-routes/desktop-execution.js');
      const { readdirSync } = await import('node:fs');

      // C1: strict JSON schema rejects wrong primitive types & unknown schema keywords
      const badInt = scoreGrpoCompletion(
        'json-schema',
        ['{"type":"object","required":["count"],"properties":{"count":{"type":"integer"}}}'],
        '{"count":"many"}',
      );
      assert.equal(badInt.passed, false);
      const unknownKw = scoreGrpoCompletion('json-schema', ['{"type":"object","unsupportedKeyword":true}'], '{}');
      assert.equal(unknownKw.passed, false);

      // C1 + C2 + C4 with mock loopback fetch
      const prevFetch = globalThis.fetch;
      const recordedBodies: any[] = [];
      let liveServingId = 'second';
      let failProbe = false;
      const fakeEndpoint = { baseUrl: 'http://127.0.0.1:49911', backend: 'openai-compatible' as const };
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        assert.ok(u.startsWith(fakeEndpoint.baseUrl + '/'));
        const body = JSON.parse(String(init?.body ?? '{}'));
        const headers = new Headers(init?.headers);
        if (u.endsWith('/v1/adapters/activate')) {
          liveServingId = body.checkpointId;
          return Response.json({ ok: true, checkpointId: liveServingId, adapterDigestSha256: body.adapterDigestSha256 });
        }
        recordedBodies.push(body);
        const promptText = String(body.messages?.at(-1)?.content ?? '');
        if (failProbe && promptText.startsWith('READINESS_PROBE:')) {
          return new Response('loading', { status: 503 });
        }
        const content = promptText.startsWith('Confirm final answer:')
          ? 'PASS'
          : `served-by:${headers.get('x-agent-os-adapter-checkpoint-id') || 'base'}`;
        return Response.json(
          { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] },
          {
            headers: {
              'x-agent-os-served-adapter-digest': headers.get('x-agent-os-adapter-digest') || 'base',
              'x-agent-os-fixture-runtime': '1',
            },
          },
        );
      }) as typeof fetch;

      try {
        // C2: two distinct selected baseModelId values & two distinct fork directories
        const mockSvc = { listManagedServers: () => ({ servers: [] }) } as any;
        const execRollout = createProductionDesktopGrpoRolloutExecutor(mockSvc, { overrideEndpoint: fakeEndpoint });
        const fA = join(tmp, 'c2-fork-a');
        const fB = join(tmp, 'c2-fork-b');
        mkdirSync(fA, { recursive: true });
        mkdirSync(fB, { recursive: true });
        writeFileSync(join(fA, 'note.txt'), 'ALPHA_FORK_CONTENT\n');
        writeFileSync(join(fB, 'note.txt'), 'BETA_FORK_CONTENT\n');
        const sig = new AbortController().signal;
        await execRollout.executeRollout({
          runId: 'r-c2',
          step: 1,
          rolloutIndex: 0,
          forkId: 'c2-fork-a',
          forkDir: fA,
          repoSha: headSha,
          task: VALID_TASKS[0]!,
          baseModelId: 'local-qwen2.5-coder-7b',
          timeoutMs: 5000,
          signal: sig,
        });
        await execRollout.executeRollout({
          runId: 'r-c2',
          step: 1,
          rolloutIndex: 1,
          forkId: 'c2-fork-b',
          forkDir: fB,
          repoSha: headSha,
          task: VALID_TASKS[0]!,
          baseModelId: 'local-llama3.3-8b',
          timeoutMs: 5000,
          signal: sig,
        });
        assert.equal(recordedBodies[0].model, 'local-qwen2.5-coder-7b');
        assert.equal(recordedBodies[1].model, 'local-llama3.3-8b');
        assert.ok(JSON.stringify(recordedBodies[0]).includes('ALPHA_FORK_CONTENT'));
        assert.ok(JSON.stringify(recordedBodies[1]).includes('BETA_FORK_CONTENT'));
        assert.notEqual(JSON.stringify(recordedBodies[0]), JSON.stringify(recordedBodies[1]));

        // C1 disclosure & C4 rollback sync
        const c4StorePath = join(tmp, 'c4-store.json');
        const c4Store = new GrpoGymStore(c4StorePath);
        const c4Bridge = createForgeServiceGrpoTrainerBridge(mockSvc, { overrideEndpoint: fakeEndpoint });
        const ckpts: any[] = [];
        for (const [idx, id] of ['first', 'second'].entries()) {
          const artDir = join(tmp, 'c4-art-' + id);
          mkdirSync(artDir, { recursive: true });
          writeFileSync(join(artDir, 'adapter_config.json'), JSON.stringify({ peft_type: 'LORA', r: 8 }));
          writeFileSync(join(artDir, 'adapter_model.safetensors'), 'weights-' + id);
          const digest = await verifyAdapterArtifactOnDisk(artDir);
          const ckpt = {
            workspaceDir: repoDir,
            checkpointId: id,
            generation: idx + 1,
            artifactDir: artDir,
            adapterDigestSha256: digest,
            baseModelId: 'local-qwen2.5-coder-7b',
            forgeRunId: id,
            recipe: 'grpo-qlora' as const,
            baselineScore: 0.5,
            checkpointReloadVerified: true,
            workerKind: 'deterministic-test-worker' as const,
            evidenceClass: 'synthetic-ci-fixture' as const,
            hardwareProfile: { backend: 'synthetic-fixture' },
          };
          ckpts.push(ckpt);
          c4Store.recordRunAndCheckpoint({ runId: id, workspaceDir: repoDir, completedAt: new Date().toISOString() } as any, ckpt as any, 'test');
          c4Store.markCheckpointPromoted(id, 'test', { evalReportId: 'e-' + id } as any, { securityReportId: 's-' + id } as any, Date.now());
          c4Store.setActiveBinding(repoDir, {
            ...ckpt,
            activatedBy: 'test',
            activatedAt: new Date().toISOString(),
            runtimeEndpoint: fakeEndpoint.baseUrl,
            lastProbeVerifiedAt: new Date().toISOString(),
            lastProbeDigestSha256: digest,
          } as any);
        }

        // C1: echo-only disclosed answer MUST fail evaluation
        const discEval = await c4Bridge.evaluateAdapter({
          checkpoint: ckpts[1],
          heldOutTasks: [
            { taskId: 'd1', prompt: 'Solve without hints', verifierId: 'exact-answer', expectedAssertions: ['PASS'] },
            { taskId: 'd2', prompt: 'Confirm final answer: PASS', verifierId: 'exact-answer', expectedAssertions: ['PASS'] },
          ],
          signal: sig,
        });
        assert.equal(discEval.passed, false);
        assert.deepEqual((discEval.caseResults ?? []).map((c) => c.passed), [false, false]);

        // C4: failed readiness during rollback restores prior serving adapter AND requires live readiness
        // before clearing pending state; when ALL readiness probes fail, it pauses dispatch cleanly until reconciled!
        failProbe = true;
        await assert.rejects(
          () => rollbackGrpoCheckpoint({ targetCheckpointId: 'first', store: c4Store, trainerBridge: c4Bridge, actor: 'test' }),
          (e: unknown) => e instanceof ForgeError && e.code === 'FORGE_EVAL_RUNTIME_UNAVAILABLE',
        );
        assert.equal(liveServingId, 'second');
        const c4AfterFail = new GrpoGymStore(c4StorePath);
        assert.equal(c4AfterFail.getActiveBinding(repoDir), null, 'when prior-adapter readiness also fails, binding must clear to indeterminate');
        assert.equal(c4AfterFail.getPendingOperation(repoDir)?.phase, 'compensation-failed');

        // Once runtime readiness recovers, reconciliation restores verified binding cleanly for 'second'
        failProbe = false;
        const c4Rec = await reconcilePendingGrpoTransition({
          store: c4AfterFail,
          workspaceDir: repoDir,
          trainerBridge: c4Bridge,
          actor: 'test',
        });
        assert.equal(c4Rec.reconciled, true);
        assert.equal(new GrpoGymStore(c4StorePath).getActiveBinding(repoDir)?.checkpointId, 'second');
        const deskDir = join(tmp, 'c4-desktop');
        mkdirSync(deskDir, { recursive: true });
        writeFileSync(
          join(deskDir, 'desktop-agents.json'),
          JSON.stringify([
            { id: 'writer', purpose: 'Ordinary agent', modelBinding: 'ordinary' },
            { id: 'grpo-coder', purpose: 'Opted-in GRPO agent', modelBinding: 'grpo-active' },
          ]),
        );
        const deskDeps = {
          grpoActiveBinding: () => c4Store.getActiveBinding(repoDir),
          boundGeneration: () => 'existing-forge-model',
          resolveRunner: async () => ({
            candidate: { candidateRevision: 'existing-forge-model', model: 'ordinary' },
            execute: async () => ({ content: 'ordinary runner' }),
          }),
        };
        const writerRev = binding(deskDir, 'writer', deskDeps)!.revision;
        const writerJob = await executeDesktop(deskDir, deskDeps, 'job', 'writer', writerRev, 'Hi', false);
        assert.equal(writerJob.content, 'ordinary runner');

        const grpoRevBefore = binding(deskDir, 'grpo-coder', deskDeps)!.revision;
        const grpoJobBefore = await executeDesktop(deskDir, deskDeps, 'job', 'grpo-coder', grpoRevBefore, 'Fix bug', false);
        assert.equal(grpoJobBefore.content, 'served-by:second');
        assert.ok(grpoJobBefore.source.includes('second'));

        await rollbackGrpoCheckpoint({ targetCheckpointId: 'first', store: c4Store, trainerBridge: c4Bridge, actor: 'test' });
        assert.equal(liveServingId, 'first');
        const grpoRevAfter = binding(deskDir, 'grpo-coder', deskDeps)!.revision;
        assert.notEqual(grpoRevAfter, grpoRevBefore, 'rollback MUST invalidate prior opted-in GRPO revision');
        const grpoJobAfter = await executeDesktop(deskDir, deskDeps, 'job', 'grpo-coder', grpoRevAfter, 'Fix bug', false);
        assert.equal(grpoJobAfter.content, 'served-by:first');
        assert.ok(grpoJobAfter.source.includes('first'));
      } finally {
        globalThis.fetch = prevFetch;
      }

      // C3: full 352-char SFT target preserved + simulated uv GPU worker retained as hardware-unqualified
      const fullTarget = 'Verified text. '.repeat(22) + 'END_OF_TRAINING_TARGET';
      const c3Pool = new GoldenSnapshotPool({ poolDir: join(tmp, 'c3-pool') });
      const artC3 = join(tmp, 'c3-art');
      mkdirSync(artC3, { recursive: true });
      writeFileSync(join(artC3, 'adapter_config.json'), JSON.stringify({ peft_type: 'LORA', r: 8 }));
      writeFileSync(join(artC3, 'adapter_model.safetensors'), 'c3-weights');

      for (const simGpu of [false, true]) {
        const ws = join(tmp, simGpu ? 'c3-uv' : 'c3-sft');
        mkdirSync(ws, { recursive: true });
        writeFileSync(join(ws, 'demo.txt'), 'hello\n');
        const gStore = new GrpoGymStore(join(tmp, `c3-store-${simGpu}.json`));
        const grant = gStore.grantOptIn({ workspaceDir: ws, grantedBy: 'fixture', allowPrivateRepo: true });
        const stubForge: any = {
          permissionStore: { issueGrant: () => ({ grantId: 'g-c3' }), revokeGrant: () => {} },
          startTraining: async () => ({ runId: 'r-c3' }),
          requireRun: () => ({
            runId: 'r-c3',
            workerKind: simGpu ? 'uv' : 'deterministic-test-worker',
            status: 'completed',
            backend: 'rocm-peft',
            adapterDir: artC3,
            inventory: { packages: [{ name: 'torch', version: '2.6.0' }] },
            evidence: { steps: 1, reloadOk: true, done: true },
          }),
          buildGpuEvidence: async () => ({
            gpuRunVerified: simGpu,
            executionDevice: simGpu ? 'gpu' : 'unknown',
            probe: { platform: 'fixture' },
            run: { recordedDeviceName: 'contract-test-only', hipVersion: 'test' },
          }),
        };
        const res = await executeGrpoGymRun({
          pool: c3Pool,
          store: gStore,
          sourceDir: ws,
          grantId: grant.grantId,
          recipe: 'qlora-sft',
          baseModelId: 'test-only',
          steps: 1,
          groupSize: 2,
          tasks: [{ taskId: 'c3-t', prompt: 'Generate passage', verifierId: 'exact-answer', expectedAssertions: [fullTarget] }],
          baselineScore: 0.5,
          trainerBridge: createForgeServiceGrpoTrainerBridge(stubForge),
          executeRollout: async () => ({
            completionText: fullTarget,
            checksPassed: true,
            checkerId: 'exact-answer',
            checkerVersion: '1.0',
            proofRef: 'fixture',
            durationMs: 2,
          }),
        });
        assert.ok(res.checkpoint);
        if (simGpu) {
          assert.equal(res.checkpoint!.evidenceClass, 'hardware-unqualified');
          assert.equal(res.run.hardwareProfile?.qualifiedStatus, 'unverified');
          assert.equal(res.run.hardwareProfile?.oomRecoveryOk, false);
        } else {
          const jsonl = readdirSync(ws, { recursive: true })
            .map(String)
            .filter((p) => p.endsWith('.jsonl'))
            .map((p) => readFileSync(join(ws, p), 'utf8'))
            .join('\n');
          assert.ok(jsonl.includes('END_OF_TRAINING_TARGET'), 'full 352-char verified SFT target must not be truncated');
        }
      }
    });

    await check('[CI-FIXTURE] Second independent review regressions (E1-E4 canonical suite/overlap/managed-base/repo-patch & R1-R4 opt-in/unverified-reply/live-overview/atomic-commit-reconcile)', async () => {
      const {
        CANONICAL_GRPO_HELDOUT_TASKS,
        evaluateGrpoCheckpoint,
        reconcilePendingGrpoTransition,
        verifyAdapterArtifactOnDisk,
      } = await import('@agent-os/forge');
      const { createProductionDesktopGrpoRolloutExecutor } = await import('./panel-routes/grpo-gym-routes.js');
      const { handleDesktopWorkspacesRoutes } = await import('./panel-routes/desktop-workspaces-routes.js');
      const { binding, executeDesktop } = await import('./panel-routes/desktop-execution.js');

      const r2Root = join(tmp, 'r2-recheck');
      mkdirSync(r2Root, { recursive: true });
      const r2Ws = join(r2Root, 'ws');
      mkdirSync(r2Ws, { recursive: true });
      writeFileSync(join(r2Ws, 'note.txt'), 'fixture workspace\n');
      const r2StorePath = join(r2Root, 'gym-r2.json');
      const r2Store = new GrpoGymStore(r2StorePath);
      const r2Ckpts: any[] = [];
      for (const [idx, id] of ['one', 'two'].entries()) {
        const aDir = join(r2Root, 'art-' + id);
        mkdirSync(aDir, { recursive: true });
        writeFileSync(join(aDir, 'adapter_config.json'), JSON.stringify({ peft_type: 'LORA', r: 8 }));
        writeFileSync(join(aDir, 'adapter_model.safetensors'), 'r2-weights-' + id);
        const dig = await verifyAdapterArtifactOnDisk(aDir);
        const ck = {
          workspaceDir: r2Ws,
          checkpointId: id,
          generation: idx + 1,
          artifactDir: aDir,
          adapterDigestSha256: dig,
          runId: id,
          baseModelId: 'base-fixture',
          forgeRunId: id,
          recipe: 'qlora-sft' as const,
          baselineScore: 0.5,
          checkpointReloadVerified: true,
          workerKind: 'deterministic-test-worker' as const,
          evidenceClass: 'synthetic-ci-fixture' as const,
          hardwareProfile: { backend: 'synthetic-fixture' },
        };
        r2Ckpts.push(ck);
        r2Store.recordRunAndCheckpoint({ runId: id, workspaceDir: r2Ws, completedAt: new Date().toISOString() } as any, ck as any, 'fixture');
      }
      const ckTwo = r2Ckpts[1];

      const prevFetch = globalThis.fetch;
      const baseEp = 'http://127.0.0.1:49921';
      const candEp = 'http://127.0.0.1:49922';
      let jsonMode: 'wrong' | 'extra' | 'correct' = 'wrong';
      let repoReplyMode: 'pass-text' | 'valid-patch' | 'traversal' = 'pass-text';
      let sendDigestAck = true;
      let contaminateBase = false;
      let activeLiveId = 'two';
      let activeLiveDigest = ckTwo.adapterDigestSha256;
      const seenCalls: Array<{ origin: string; url: string; model?: string; adapterRequested: boolean }> = [];
      const sig = new AbortController().signal;

      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        assert.ok(u.startsWith(baseEp + '/') || u.startsWith(candEp + '/'), `unexpected fixture URL: ${u}`);
        const origin = new URL(u).origin;
        if (u.endsWith('/v1/adapters/active')) {
          seenCalls.push({ origin, url: u, adapterRequested: false });
          return Response.json({
            ok: true,
            active: { checkpointId: activeLiveId, adapterDigestSha256: activeLiveDigest },
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}'));
        const headers = new Headers(init?.headers);
        if (u.endsWith('/v1/adapters/activate')) {
          activeLiveId = body.checkpointId;
          activeLiveDigest = body.adapterDigestSha256;
          return Response.json({ ok: true, checkpointId: activeLiveId, adapterDigestSha256: activeLiveDigest });
        }
        const reqAdapter = headers.get('x-agent-os-adapter-digest');
        seenCalls.push({ origin, url: u, model: body.model, adapterRequested: Boolean(reqAdapter) });
        const promptText = String(body.messages?.at(-1)?.content ?? '');
        let answer = '42';
        if (promptText.startsWith('Fix check.test.js')) {
          if (repoReplyMode === 'valid-patch') {
            answer = "=== FILE: check.test.js ===\nimport assert from 'node:assert/strict'; assert.equal(2+2, 4);\n=== END FILE ===";
          } else if (repoReplyMode === 'traversal') {
            answer = '=== FILE: ../escaped.js ===\nconsole.log("bad");\n=== END FILE ===';
          } else {
            answer = 'PASS';
          }
        } else if (promptText.startsWith('Fix the failing workspace test')) {
          answer = 'PASS';
        } else if (promptText.startsWith('Return a JSON')) {
          if (!reqAdapter) {
            answer = '{"count":3,"status":"ok"}';
          } else if (jsonMode === 'wrong') {
            answer = '{"count":99,"status":"wrong"}';
          } else if (jsonMode === 'extra') {
            answer = '{"count":3,"status":"ok","extra":1}';
          } else {
            answer = '{"count":3,"status":"ok"}';
          }
        }
        const respHeaders: Record<string, string> = { 'x-agent-os-fixture-runtime': '1' };
        if (sendDigestAck && reqAdapter) respHeaders['x-agent-os-served-adapter-digest'] = reqAdapter;
        if (contaminateBase && !reqAdapter) respHeaders['x-agent-os-served-adapter-digest'] = ckTwo.adapterDigestSha256;
        return Response.json({ choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] }, { headers: respHeaders });
      }) as typeof fetch;

      try {
        const emptySvc: any = { listManagedServers: () => ({ servers: [] }) };
        const epBridge = createForgeServiceGrpoTrainerBridge(emptySvc, {
          overrideEndpoint: { baseUrl: baseEp, backend: 'openai-compatible' },
        });

        // E1: Canonical held-out suite enforces exact const values & additionalProperties:false, and distinguishes custom suites!
        jsonMode = 'wrong';
        const wrongEval = await epBridge.evaluateAdapter({ checkpoint: ckTwo, heldOutTasks: CANONICAL_GRPO_HELDOUT_TASKS, signal: sig });
        assert.equal(wrongEval.passed, false);
        assert.equal(wrongEval.candidateScore, 0.5);
        assert.equal(wrongEval.isCanonicalSuite, true);
        assert.equal(wrongEval.suiteId, 'forge-heldout-qlora-sft/v2');

        jsonMode = 'extra';
        const extraEval = await epBridge.evaluateAdapter({ checkpoint: ckTwo, heldOutTasks: CANONICAL_GRPO_HELDOUT_TASKS, signal: sig });
        assert.equal(extraEval.passed, false);

        jsonMode = 'correct';
        const rightEval = await epBridge.evaluateAdapter({ checkpoint: ckTwo, heldOutTasks: CANONICAL_GRPO_HELDOUT_TASKS, signal: sig });
        assert.equal(rightEval.passed, true);
        assert.equal(rightEval.candidateScore, 1);

        const customTasks: GrpoGymTaskSpec[] = [
          { taskId: 'custom-1', prompt: 'Compute 10 + 32 and output only the integer.', verifierId: 'exact-answer', expectedAssertions: ['42'] },
        ];
        const customEval = await epBridge.evaluateAdapter({ checkpoint: ckTwo, heldOutTasks: customTasks, signal: sig });
        assert.equal(customEval.isCanonicalSuite, false);
        assert.ok(customEval.suiteId.startsWith('forge-heldout-custom-qlora-sft/'), `custom task list must not retain canonical suite label: ${customEval.suiteId}`);

        // E2: Training prompt fingerprints survive restart & catch overlap regardless of changed taskId, casing, or whitespace!
        const trainStorePath = join(r2Root, 'train-overlap.json');
        const trainStore = new GrpoGymStore(trainStorePath);
        const trainWs = join(r2Root, 'train-ws');
        mkdirSync(trainWs, { recursive: true });
        writeFileSync(join(trainWs, 'file.txt'), 'data\n');
        const trainGrant = trainStore.grantOptIn({ workspaceDir: trainWs, grantedBy: 'fixture', allowPrivateRepo: true });
        const trainPool = new GoldenSnapshotPool({ poolDir: join(r2Root, 'train-pool') });
        const mockTrainSvc: any = {
          listManagedServers: () => ({ servers: [] }),
          permissionStore: { issueGrant: () => ({ grantId: 'g-r2' }), revokeGrant: () => {} },
          startTraining: async () => ({ runId: 'r-r2' }),
          requireRun: () => ({
            runId: 'r-r2',
            workerKind: 'deterministic-test-worker',
            status: 'completed',
            backend: 'rocm-peft',
            adapterDir: ckTwo.artifactDir,
            inventory: { packages: [{ name: 'fixture', version: '1' }] },
            evidence: { steps: 1, reloadOk: true, done: true },
          }),
          buildGpuEvidence: async () => ({ gpuRunVerified: false, executionDevice: 'unknown', probe: { platform: 'fixture' }, run: {} }),
        };
        const execR2 = createProductionDesktopGrpoRolloutExecutor(mockTrainSvc, {
          overrideEndpoint: { baseUrl: baseEp, backend: 'openai-compatible' },
        });
        const trainedRun = await executeGrpoGymRun({
          pool: trainPool,
          store: trainStore,
          sourceDir: trainWs,
          grantId: trainGrant.grantId,
          recipe: 'qlora-sft',
          baseModelId: 'base-fixture',
          steps: 1,
          groupSize: 2,
          tasks: [{ ...CANONICAL_GRPO_HELDOUT_TASKS[0]!, taskId: 'train-renamed-id' }],
          baselineScore: 0.5,
          trainerBridge: createForgeServiceGrpoTrainerBridge(mockTrainSvc, {
            overrideEndpoint: { baseUrl: baseEp, backend: 'openai-compatible' },
          }),
          executeRollout: execR2.executeRollout,
        });
        // Reopen from disk (simulated restart) and mutate taskId, case, and whitespace!
        const reopenedTrainStore = new GrpoGymStore(trainStorePath);
        const mutatedHeldOut: GrpoGymTaskSpec[] = [
          {
            ...CANONICAL_GRPO_HELDOUT_TASKS[0]!,
            taskId: 'different-id-after-restart',
            prompt: '  COMPUTE   19 + 23\n  AND   output ONLY the integer result.  ',
          },
          CANONICAL_GRPO_HELDOUT_TASKS[1]!,
        ];
        const overlapEval = await evaluateGrpoCheckpoint({
          store: reopenedTrainStore,
          checkpointId: trainedRun.checkpoint.checkpointId,
          actor: 'fixture',
          heldOutTasks: mutatedHeldOut,
          trainerBridge: epBridge,
          runSecurityScan: async () => ({
            suiteVersion: 'v1',
            evidenceOrigin: 'fixture-synthetic',
            totalCases: 1,
            failedCases: 1,
            passed: false,
            reportId: 'unused',
            reportDigestSha256: 'a'.repeat(64),
          }),
          signal: sig,
        });
        assert.equal(overlapEval.evalGate.passed, false);
        assert.equal(overlapEval.evalGate.trainingOverlapDetected, true);
        assert.equal(overlapEval.evalGate.trainingProvenance, 'recorded');

        // Pre-fix historical checkpoint without recorded prompts must explicitly report 'unknown-historical'
        const histEval = await evaluateGrpoCheckpoint({
          store: r2Store,
          checkpointId: ckTwo.checkpointId,
          actor: 'fixture',
          heldOutTasks: CANONICAL_GRPO_HELDOUT_TASKS,
          trainerBridge: epBridge,
          runSecurityScan: async () => ({
            suiteVersion: 'v1',
            evidenceOrigin: 'fixture-synthetic',
            totalCases: 1,
            failedCases: 1,
            passed: false,
            reportId: 'unused',
            reportDigestSha256: 'a'.repeat(64),
          }),
          signal: sig,
        });
        assert.equal(histEval.evalGate.trainingProvenance, 'unknown-historical');

        // E3: Managed baseline resolves dedicated base server separately from candidate adapter server, and fails closed when absent or contaminated!
        const managedBoth: any = {
          listManagedServers: () => ({
            servers: [
              { baseUrl: baseEp, state: 'running', modelId: 'base-fixture', artifactDigest: 'base' },
              { baseUrl: candEp, state: 'running', modelId: 'adapted-fixture', artifactDigest: ckTwo.adapterDigestSha256, runId: ckTwo.forgeRunId },
            ],
          }),
        };
        seenCalls.length = 0;
        const managedComp = await createForgeServiceGrpoTrainerBridge(managedBoth).evaluateAdapter({
          checkpoint: ckTwo,
          heldOutTasks: CANONICAL_GRPO_HELDOUT_TASKS,
          signal: sig,
        });
        assert.equal(seenCalls.length, 4);
        assert.equal(seenCalls[0]!.origin, baseEp);
        assert.equal(seenCalls[0]!.model, 'base-fixture');
        assert.equal(seenCalls[1]!.origin, candEp);
        assert.equal(seenCalls[1]!.model, 'adapted-fixture');
        assert.equal(managedComp.baselineRuntimeEndpoint, baseEp);
        assert.equal(managedComp.runtimeEndpoint, candEp);

        // Candidate-only managed server without a dedicated base server MUST fail closed!
        const managedCandOnly: any = {
          listManagedServers: () => ({
            servers: [
              { baseUrl: candEp, state: 'running', modelId: 'adapted-fixture', artifactDigest: ckTwo.adapterDigestSha256, runId: ckTwo.forgeRunId },
            ],
          }),
        };
        await assert.rejects(
          () => createForgeServiceGrpoTrainerBridge(managedCandOnly).evaluateAdapter({ checkpoint: ckTwo, heldOutTasks: CANONICAL_GRPO_HELDOUT_TASKS, signal: sig }),
          (e: unknown) => e instanceof ForgeError && e.code === 'FORGE_EVAL_RUNTIME_UNAVAILABLE',
        );

        // Contaminated baseline response carrying candidate adapter digest MUST fail closed!
        contaminateBase = true;
        await assert.rejects(
          () => epBridge.evaluateAdapter({ checkpoint: ckTwo, heldOutTasks: CANONICAL_GRPO_HELDOUT_TASKS, signal: sig }),
          (e: unknown) => e instanceof ForgeError && e.code === 'FORGE_EVAL_BASELINE_CONTAMINATED',
        );
        contaminateBase = false;

        // E4: Repository-patch tasks apply edits in isolated fork & run independent test command; text-only "PASS" cannot pass!
        const repoFork = join(r2Root, 'repo-patch-fork');
        mkdirSync(repoFork, { recursive: true });
        writeFileSync(join(repoFork, 'check.test.js'), "import assert from 'node:assert/strict'; assert.equal(2+2, 5);\n");
        const repoTask: GrpoGymTaskSpec = {
          taskId: 'repo-fix-1',
          taskKind: 'repo-patch',
          prompt: 'Fix check.test.js so 2+2 equals 4.',
          verifierId: 'exact-answer',
          expectedAssertions: ['PASS'],
          verificationCommand: ['node', 'check.test.js'],
        };
        repoReplyMode = 'pass-text';
        const textOnlyRollout = await execR2.executeRollout({
          runId: 'e4',
          step: 1,
          rolloutIndex: 0,
          forkId: 'f1',
          forkDir: repoFork,
          repoSha: headSha,
          baseModelId: 'base-fixture',
          timeoutMs: 10_000,
          signal: sig,
          task: repoTask,
        });
        assert.equal(textOnlyRollout.checksPassed, false, 'text-only PASS must NOT satisfy a repo-patch task');

        repoReplyMode = 'traversal';
        const traversalRollout = await execR2.executeRollout({
          runId: 'e4',
          step: 1,
          rolloutIndex: 1,
          forkId: 'f2',
          forkDir: repoFork,
          repoSha: headSha,
          baseModelId: 'base-fixture',
          timeoutMs: 10_000,
          signal: sig,
          task: repoTask,
        });
        assert.equal(traversalRollout.checksPassed, false);
        assert.equal(existsSync(join(r2Root, 'escaped.js')), false, 'path traversal edit must never escape forkDir');

        repoReplyMode = 'valid-patch';
        const validPatchRollout = await execR2.executeRollout({
          runId: 'e4',
          step: 1,
          rolloutIndex: 2,
          forkId: 'f3',
          forkDir: repoFork,
          repoSha: headSha,
          baseModelId: 'base-fixture',
          timeoutMs: 10_000,
          signal: sig,
          task: repoTask,
        });
        assert.equal(validPatchRollout.checksPassed, true, 'real fork file patch passing independent node test must succeed');

        // Text-only task claiming repo test fix without verificationCommand MUST NOT pass on "PASS"
        const fakeTextRepo = await execR2.executeRollout({
          runId: 'e4',
          step: 1,
          rolloutIndex: 3,
          forkId: 'f4',
          forkDir: repoFork,
          repoSha: headSha,
          baseModelId: 'base-fixture',
          timeoutMs: 10_000,
          signal: sig,
          task: { taskId: 'fake', prompt: 'Fix the failing workspace test cleanly.', verifierId: 'exact-answer', expectedAssertions: ['PASS'] },
        });
        assert.equal(fakeTextRepo.checksPassed, false);

        // R1 + R2: Desktop agent explicit grpo-active opt-in, preservation across PUT edits, & positive runtime digest confirmation!
        const activeRef = {
          ...ckTwo,
          modelRef: 'adapted-fixture',
          runtimeEndpoint: baseEp,
          runtimeBackend: 'openai-compatible',
          activatedAt: new Date().toISOString(),
          activatedBy: 'fixture',
          lastProbeVerifiedAt: new Date().toISOString(),
          lastProbeDigestSha256: ckTwo.adapterDigestSha256,
          previousCheckpointId: 'one',
        };
        const r1UserDir = join(r2Root, 'r1-user');
        mkdirSync(r1UserDir, { recursive: true });
        let currentActiveRef: any = null;
        let currentPendingRef: any = null;
        const callDeskRoute = async (method: string, path: string, body: Record<string, unknown> = {}) => {
          const { ctx, getResult } = makeMockCtx(method, path, body);
          await handleDesktopWorkspacesRoutes(ctx, {
            userDataDir: r1UserDir,
            grpoActiveBinding: () => currentActiveRef,
            grpoPendingOperation: () => currentPendingRef,
          });
          return getResult();
        };

        // Refuses grpo-active opt-in when no active GRPO adapter exists
        const noActiveCreate = await callDeskRoute('POST', '/api/desktop/agents', { name: 'NoActive', purpose: 'Test', modelBinding: 'grpo-active' });
        assert.equal(noActiveCreate.status, 409);
        assert.equal(noActiveCreate.body.code, 'GRPO_ADAPTER_NOT_ACTIVE');

        // Accepts explicit grpo-active opt-in when active binding exists, and preserves across ordinary PUT edit!
        currentActiveRef = activeRef;
        const optInCreate = await callDeskRoute('POST', '/api/desktop/agents', { name: 'OptedIn', purpose: 'Review', modelBinding: 'grpo-active' });
        assert.equal(optInCreate.status, 201);
        assert.equal(optInCreate.body.agent.modelBinding, 'grpo-active');
        const optedId = optInCreate.body.agent.id;

        const ordinaryEdit = await callDeskRoute('PUT', `/api/desktop/agents/${optedId}`, { name: 'OptedIn Renamed', purpose: 'Review PRs' });
        assert.equal(ordinaryEdit.status, 200);
        assert.equal(ordinaryEdit.body.agent.modelBinding, 'grpo-active', 'ordinary edit must preserve grpo-active opt-in');

        // R2: Positive served-adapter digest confirmation required on executeDesktop!
        const deskWsDir = join(r1UserDir, 'desktop-workspaces');
        const execDeps = { grpoActiveBinding: () => currentActiveRef, grpoPendingOperation: () => currentPendingRef };
        sendDigestAck = true;
        const okRev = binding(deskWsDir, optedId, execDeps)!.revision;
        const okRun = await executeDesktop(deskWsDir, execDeps, 'job-ok', optedId, okRev, 'Summarize', false);
        assert.ok(okRun.source.startsWith('GRPO ·'));

        sendDigestAck = false;
        const unverifiedRev = binding(deskWsDir, optedId, execDeps)!.revision;
        await assert.rejects(
          () => executeDesktop(deskWsDir, execDeps, 'job-unverified', optedId, unverifiedRev, 'Summarize', false),
          /FORGE_ADAPTER_RUNTIME_UNVERIFIED/,
        );
        sendDigestAck = true;

        // R3: Overview activeBindingVerification distinguishes changed endpoint (0 probes, liveVerified=false) vs matching live endpoint (liveVerified=true)
        for (const ck of r2Ckpts) {
          r2Store.markCheckpointPromoted(ck.checkpointId, 'fixture', { evalReportId: 'e' } as any, { securityReportId: 's' } as any, Date.now(), {
            ...activeRef,
            ...ck,
            runtimeEndpoint: baseEp,
          });
        }
        seenCalls.length = 0;
        const changedOv = makeMockCtx('GET', '/api/forge/grpo-gym/overview');
        await handleDesktopGrpoGymRoutes(changedOv.ctx, {
          stateDir: r2Root,
          getActiveWorkspaceDir: () => r2Ws,
          pool: trainPool,
          store: r2Store,
          trainerBridge: epBridge,
          localInferenceEndpoint: { baseUrl: candEp, backend: 'openai-compatible' },
        });
        assert.equal(seenCalls.length, 0, 'overview on changed endpoint must make 0 probes to mismatched endpoint');
        assert.equal(changedOv.getResult().body.activeBindingVerification.liveVerified, false);
        assert.equal(changedOv.getResult().body.activeBindingVerification.endpointMatches, false);

        // Matching endpoint with matching live /v1/adapters/active -> liveVerified=true!
        activeLiveId = 'two';
        activeLiveDigest = ckTwo.adapterDigestSha256;
        const liveOv = makeMockCtx('GET', '/api/forge/grpo-gym/overview');
        await handleDesktopGrpoGymRoutes(liveOv.ctx, {
          stateDir: r2Root,
          getActiveWorkspaceDir: () => r2Ws,
          pool: trainPool,
          store: r2Store,
          trainerBridge: epBridge,
          localInferenceEndpoint: { baseUrl: baseEp, backend: 'openai-compatible' },
        });
        assert.equal(liveOv.getResult().body.activeBindingVerification.liveVerified, true);
        assert.equal(liveOv.getResult().body.activeBindingVerification.runtimeConfirmed, true);

        // Matching endpoint serving DIFFERENT adapter -> liveVerified=false!
        activeLiveId = 'one';
        activeLiveDigest = r2Ckpts[0].adapterDigestSha256;
        const driftOv = makeMockCtx('GET', '/api/forge/grpo-gym/overview');
        await handleDesktopGrpoGymRoutes(driftOv.ctx, {
          stateDir: r2Root,
          getActiveWorkspaceDir: () => r2Ws,
          pool: trainPool,
          store: r2Store,
          trainerBridge: epBridge,
          localInferenceEndpoint: { baseUrl: baseEp, backend: 'openai-compatible' },
        });
        assert.equal(driftOv.getResult().body.activeBindingVerification.liveVerified, false);

        // R4: Atomic commit (no split second write) + commit-failure runtime compensation + crash restart reconciliation!
        activeLiveId = 'two';
        activeLiveDigest = ckTwo.adapterDigestSha256;
        const origRollbackSave = r2Store.rollbackToCheckpoint.bind(r2Store);
        (r2Store as any).rollbackToCheckpoint = () => {
          throw new Error('injected atomic durable commit failure');
        };
        await assert.rejects(
          () => rollbackGrpoCheckpoint({ targetCheckpointId: 'one', store: r2Store, trainerBridge: epBridge, actor: 'fixture' }),
          /injected atomic durable commit failure/,
        );
        (r2Store as any).rollbackToCheckpoint = origRollbackSave;
        // Compensating restoreRuntimeAdapter must have immediately restored live serving model back to 'two'!
        assert.equal(activeLiveId, 'two', 'failed durable commit after runtime activation must compensate live runtime back to prior adapter');
        const afterCompStore = new GrpoGymStore(r2StorePath);
        assert.equal(afterCompStore.getActiveCheckpointId(r2Ws), 'two');
        assert.equal(afterCompStore.getActiveBinding(r2Ws)?.checkpointId, 'two');
        assert.equal(afterCompStore.getPendingOperation(r2Ws), null);

        // Simulate abrupt crash right after activating 'one' before durable commit: pendingOperation stays on disk!
        r2Store.beginRuntimeTransition({
          operationId: 'op_crash_sim',
          kind: 'rollback',
          workspaceDir: r2Ws,
          targetCheckpointId: 'one',
          previousCheckpointId: 'two',
          actor: 'fixture',
          startedAt: new Date().toISOString(),
          phase: 'activating-runtime',
        });
        activeLiveId = 'one';
        activeLiveDigest = r2Ckpts[0].adapterDigestSha256;

        // While unreconciled pendingOperation exists, Desktop GRPO binding MUST be refused before dispatch!
        const crashReopened = new GrpoGymStore(r2StorePath);
        currentPendingRef = crashReopened.getPendingOperation(r2Ws);
        assert.ok(currentPendingRef, 'pendingOperation must survive restart');
        assert.equal(binding(deskWsDir, optedId, execDeps), null, 'unreconciled pending transition must block GRPO dispatch');

        // Reconciling restores live runtime back to durable committed 'two' and clears pendingOperation!
        const recOut = await reconcilePendingGrpoTransition({
          store: crashReopened,
          workspaceDir: r2Ws,
          trainerBridge: epBridge,
          actor: 'startup-reconciler',
        });
        assert.equal(recOut.reconciled, true);
        assert.equal(recOut.activeCheckpointId, 'two');
        assert.equal(activeLiveId, 'two', 'restart reconciliation must restore live runtime to committed checkpoint');
        assert.equal(new GrpoGymStore(r2StorePath).getPendingOperation(r2Ws), null);
        currentPendingRef = null;
        assert.ok(binding(deskWsDir, optedId, execDeps), 'GRPO dispatch resumes cleanly after reconciliation');
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    await check('[CI-FIXTURE] Third independent review regressions (R3-1 Python GRPO repo-patch reward, R3-2 delayed verification & concurrent transitions in both orders, R3-3 baseline/managed adapter identity, R3-4 managed alias Desktop jobs in both server orders)', async () => {
      const { spawnSync } = await import('node:child_process');
      const {
        CANONICAL_GRPO_HELDOUT_TASKS,
        verifyAdapterArtifactOnDisk,
      } = await import('@agent-os/forge');
      const { createProductionDesktopGrpoRolloutExecutor } = await import('./panel-routes/grpo-gym-routes.js');
      const { binding, executeDesktop } = await import('./panel-routes/desktop-execution.js');

      const r3Root = join(tmp, 'r3-recheck');
      mkdirSync(r3Root, { recursive: true });
      const prevFetch = globalThis.fetch;

      try {
        // ── R3-1: Pre-training fork reward AND real Python forge_worker.py GRPO reward agree on repo-patch tasks ──
        const repoWs = join(r3Root, 'repo-patch-ws');
        mkdirSync(repoWs, { recursive: true });
        const failingBaseline = 'const assert=require("node:assert/strict"); assert.equal(2+2,5);\n';
        writeFileSync(join(repoWs, 'check.test.js'), failingBaseline);
        const r3Pool = new GoldenSnapshotPool({ poolDir: join(r3Root, 'r3-pool') });
        const r3Store = new GrpoGymStore(join(r3Root, 'r3-reward-store.json'));
        const r3Grant = r3Store.grantOptIn({ workspaceDir: repoWs, grantedBy: 'fixture', allowPrivateRepo: true });
        const rewardEp = { backend: 'openai-compatible' as const, baseUrl: 'http://127.0.0.1:49931' };
        const candidateReplies = [
          '=== FILE: check.test.js ===\nconst assert=require("node:assert/strict"); assert.equal(2+2,4);\n=== END FILE ===',
          '42',
          '=== FILE: check.test.js ===\nconst assert=require("node:assert/strict"); assert.equal(2+2,6);\n=== END FILE ===',
          `=== FILE: check.test.js ===\n${failingBaseline}=== END FILE ===`,
        ];
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
          assert.ok(String(url).startsWith(rewardEp.baseUrl + '/'));
          const body = JSON.parse(String(init?.body ?? '{}'));
          const idx = Number(String(body.messages?.[0]?.content ?? '').match(/rollout=(\d+)/)?.[1] ?? 0);
          return Response.json({
            choices: [{ message: { role: 'assistant', content: candidateReplies[idx] ?? '42' }, finish_reason: 'stop' }],
          });
        }) as typeof fetch;

        let compiledGrpoRow: any = null;
        let preTrainRewards: number[] = [];
        const stubTrainSvc: any = {
          listManagedServers: () => ({ servers: [] }),
          permissionStore: { issueGrant: () => ({ grantId: 'g-r3' }), revokeGrant: () => {} },
          startTraining: async (dir: string, opt: { datasetId: string }) => {
            compiledGrpoRow = JSON.parse(
              readFileSync(join(dir, '.agent-os', 'forge', 'datasets', opt.datasetId, 'grpo.train.jsonl'), 'utf8').trim(),
            );
            throw new Error('stop-before-gpu-training');
          },
        };
        const r3Exec = createProductionDesktopGrpoRolloutExecutor(stubTrainSvc, { overrideEndpoint: rewardEp });
        const r3Bridge = createForgeServiceGrpoTrainerBridge(stubTrainSvc, { overrideEndpoint: rewardEp });
        // Test even with legacy captured payload carrying verifierId='exact-answer' + expectedAssertions=['42']!
        const repoTask: GrpoGymTaskSpec = {
          taskId: 'studio-task-1',
          taskKind: 'repo-patch',
          prompt: 'Fix check.test.js by returning === FILE: check.test.js === ... === END FILE === edits.',
          verifierId: 'exact-answer',
          expectedAssertions: ['42'],
          verificationCommand: ['node', 'check.test.js'],
        };
        try {
          await executeGrpoGymRun({
            pool: r3Pool,
            store: r3Store,
            sourceDir: repoWs,
            grantId: r3Grant.grantId,
            recipe: 'grpo-qlora',
            baseModelId: 'fixture-base',
            steps: 1,
            groupSize: 4,
            tasks: [repoTask],
            baselineScore: 0.5,
            trainerBridge: {
              ...r3Bridge,
              trainAdapter: async (trainIn) => {
                preTrainRewards = [...trainIn.rollouts].sort((a, b) => a.rolloutIndex - b.rolloutIndex).map((r) => r.rawReward);
                return r3Bridge.trainAdapter(trainIn);
              },
            },
            executeRollout: r3Exec.executeRollout,
          });
        } catch (err) {
          if (!compiledGrpoRow) throw err;
        }
        assert.deepEqual(preTrainRewards, [1, 0, 0, 0], 'pre-training fork rewards must rank working edit > plain text, failing edit, unchanged');
        assert.equal(compiledGrpoRow.verifierId, 'repo-patch-test', 'compiled GRPO dataset row must bind repo-patch-test verifier');

        // Execute the ACTUAL Python forge_worker.py GRPO reward callback over the compiled dataset row!
        const pyCandidates = [process.env.PYTHON, process.platform === 'win32' ? 'python' : 'python3', 'python3', 'python'].filter(
          (v): v is string => Boolean(v && v.trim()),
        );
        let pyBin: string | null = null;
        for (const cand of pyCandidates) {
          const probe = spawnSync(cand, ['--version'], { encoding: 'utf8' });
          if (probe.status === 0) {
            pyBin = cand;
            break;
          }
        }
        assert.ok(pyBin, 'Python 3 executable must be available to verify forge_worker.py GRPO reward');
        const pyScript = [
          'import runpy, json, sys',
          "w = runpy.run_path('packages/forge/worker/forge_worker.py')",
          'row, answers = json.load(sys.stdin)',
          "kind, item = w['classify_row'](row, 1)",
          "assert kind == 'grpo'",
          "reward = w['make_grpo_reward'](w['VerifierRuntime'](), w['RewardVarianceGuard'](len(answers), 8))",
          "print(json.dumps(reward(prompts=[item['prompt']]*len(answers), completions=answers, verifier_id=[item['verifier_id']]*len(answers), expected_assertions=[item['expected_assertions']]*len(answers))))",
        ].join('\n');
        const pyRes = spawnSync(pyBin!, ['-c', pyScript], {
          encoding: 'utf8',
          input: JSON.stringify([compiledGrpoRow, candidateReplies]),
        });
        assert.equal(pyRes.status, 0, `Python GRPO reward execution failed: ${pyRes.stderr}`);
        const pyRewards = JSON.parse(pyRes.stdout.trim());
        assert.deepEqual(
          pyRewards,
          [1, 0, 0, 0],
          'Python forge_worker.py GRPO reward must match isolated fork rewards [valid=1, plain=0, failing=0, unchanged=0]',
        );

        // ── R3-2, R3-3 & R3-4: Concurrent delayed transitions (both orders), adapter identity, and managed alias execution ──
        const rtWs = join(r3Root, 'rt-ws');
        mkdirSync(rtWs, { recursive: true });
        const rtStateFile = join(r3Root, 'rt-gym.json');
        const rtStore = new GrpoGymStore(rtStateFile);
        const rtCkpts: any[] = [];
        for (const [idx, id] of ['one', 'two'].entries()) {
          const artDir = join(r3Root, 'art-' + id);
          mkdirSync(artDir, { recursive: true });
          writeFileSync(join(artDir, 'adapter_config.json'), JSON.stringify({ peft_type: 'LORA', r: 8 }));
          writeFileSync(join(artDir, 'adapter_model.safetensors'), 'r3-mock-artifact-' + id);
          const digest = await verifyAdapterArtifactOnDisk(artDir);
          const ck = {
            workspaceDir: rtWs,
            checkpointId: id,
            generation: idx + 1,
            artifactDir: artDir,
            adapterDigestSha256: digest,
            runId: id,
            baseModelId: 'base-fixture',
            forgeRunId: id,
            recipe: 'qlora-sft' as const,
            baselineScore: 0.5,
            checkpointReloadVerified: true,
            workerKind: 'deterministic-test-worker' as const,
            evidenceClass: 'synthetic-ci-fixture' as const,
            hardwareProfile: { backend: 'synthetic-fixture' },
          };
          rtCkpts.push(ck);
          rtStore.recordRunAndCheckpoint({ runId: id, workspaceDir: rtWs, completedAt: new Date().toISOString() } as any, ck as any, 'fixture');
          rtStore.markCheckpointPromoted(id, 'fixture', { evalReportId: 'ev-' + id } as any, { securityReportId: 'sec-' + id } as any, Date.now(), {
            ...ck,
            modelRef: 'mock-' + id,
            runtimeEndpoint: 'http://127.0.0.1:49941',
            runtimeBackend: 'openai-compatible',
            activatedAt: new Date().toISOString(),
            activatedBy: 'fixture',
            lastProbeVerifiedAt: new Date().toISOString(),
            lastProbeDigestSha256: digest,
            previousCheckpointId: idx === 1 ? 'one' : null,
          });
        }

        const baseUrl = 'http://127.0.0.1:49941';
        const managedOneUrl = 'http://127.0.0.1:49942';
        const managedTwoUrl = 'http://127.0.0.1:49943';
        let liveServing = 'two';
        let baselineHeader: string | null = null;
        let managedMode = false;
        let managedHeader: string | null = null;
        let delayProbeId: string | null = null;
        let probeEntered: (() => void) | null = null;
        let probeRelease: Promise<void> = Promise.resolve();
        const requestedModels: string[] = [];

        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
          const u = String(url);
          assert.ok(u.startsWith(baseUrl + '/') || u.startsWith(managedOneUrl + '/') || u.startsWith(managedTwoUrl + '/'));
          if (u.endsWith('/v1/adapters/active')) {
            const cur = rtCkpts.find((x) => x.checkpointId === liveServing)!;
            return Response.json({ ok: true, checkpointId: liveServing, adapterDigestSha256: cur.adapterDigestSha256 });
          }
          const body = JSON.parse(String(init?.body ?? '{}'));
          const headers = new Headers(init?.headers);
          if (u.endsWith('/v1/adapters/activate')) {
            liveServing = body.checkpointId;
            return Response.json({ ok: true, checkpointId: liveServing, adapterDigestSha256: body.adapterDigestSha256 });
          }
          const reqDigest = headers.get('x-agent-os-adapter-digest');
          const reqCkpt = headers.get('x-agent-os-adapter-checkpoint-id');
          const promptText = String(body.messages?.at(-1)?.content ?? '');
          requestedModels.push(body.model);
          if (promptText.startsWith('READINESS_PROBE:') && delayProbeId && reqCkpt === delayProbeId) {
            probeEntered?.();
            await probeRelease;
          }
          const answer = promptText.startsWith('Return a JSON') ? '{"count":3,"status":"ok"}' : '42';
          const served = reqDigest ? (managedMode ? managedHeader : reqDigest) : baselineHeader;
          return Response.json(
            { choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] },
            { headers: { 'x-agent-os-fixture-runtime': '1', ...(served ? { 'x-agent-os-served-adapter-digest': served } : {}) } },
          );
        }) as typeof fetch;

        const deskDir = join(r3Root, 'r3-desk');
        mkdirSync(deskDir, { recursive: true });
        writeFileSync(join(deskDir, 'desktop-agents.json'), JSON.stringify([{ id: 'fixture', name: 'Fixture', purpose: 'Summarize', modelBinding: 'grpo-active' }]));
        const emptySvc: any = { listManagedServers: () => ({ servers: [] }) };
        const epBridge = createForgeServiceGrpoTrainerBridge(emptySvc, { overrideEndpoint: { baseUrl, backend: 'openai-compatible' } });
        const callGrpoRoute = async (suffix: string, overrides: Record<string, unknown> = {}) => {
          const { ctx, getResult } = makeMockCtx(suffix === 'overview' ? 'GET' : 'POST', '/api/forge/grpo-gym/' + suffix, { actor: 'fixture' });
          await handleDesktopGrpoGymRoutes(ctx, {
            getActiveWorkspaceDir: () => rtWs,
            stateDir: r3Root,
            pool: r3Pool,
            store: new GrpoGymStore(rtStateFile),
            trainerBridge: epBridge,
            localInferenceEndpoint: { baseUrl, backend: 'openai-compatible' },
            ...overrides,
          });
          return getResult();
        };

        // R3-3: Previous generation adapter on baseline MUST be refused; conflicting managed digest MUST be refused!
        const sig = new AbortController().signal;
        baselineHeader = rtCkpts[0].adapterDigestSha256;
        await assert.rejects(
          () => epBridge.evaluateAdapter({ checkpoint: rtCkpts[1], heldOutTasks: CANONICAL_GRPO_HELDOUT_TASKS, signal: sig }),
          (e: unknown) => e instanceof ForgeError && e.code === 'FORGE_EVAL_BASELINE_CONTAMINATED',
        );
        baselineHeader = null;

        // R3-3 + R3-4: Managed server checks in BOTH server orders (base-first AND adapter-first)!
        const managedServersBaseFirst = [
          { baseUrl, state: 'running', modelId: 'base-fixture', artifactDigest: 'base' },
          { baseUrl: managedOneUrl, state: 'running', modelId: 'forge-one', artifactDigest: rtCkpts[0].adapterDigestSha256, runId: rtCkpts[0].forgeRunId },
          { baseUrl: managedTwoUrl, state: 'running', modelId: 'forge-two', artifactDigest: rtCkpts[1].adapterDigestSha256, runId: rtCkpts[1].forgeRunId },
        ];
        const managedServersAdapterFirst = [managedServersBaseFirst[2]!, managedServersBaseFirst[1]!, managedServersBaseFirst[0]!];

        for (const [orderIdx, serverOrder] of [managedServersBaseFirst, managedServersAdapterFirst].entries()) {
          const isValidManaged = (req: { baseUrl: string; modelId: string; runId?: string }) =>
            serverOrder.some((s) => s.baseUrl === req.baseUrl && s.modelId === req.modelId && (!req.runId || s.runId === req.runId));
          const managedSvc: any = {
            listManagedServers: () => ({ servers: serverOrder }),
            verifyManagedEndpoint: async (req: any) => ({ kind: isValidManaged(req) ? 'verified_managed_server' : 'operator_attested' }),
          };
          const managedBridge = createForgeServiceGrpoTrainerBridge(managedSvc);

          // R3-3: Explicit conflicting digest on managed server MUST fail closed (never overwritten!)
          managedMode = true;
          managedHeader = rtCkpts[0].adapterDigestSha256;
          await assert.rejects(
            () => managedBridge.evaluateAdapter({ checkpoint: rtCkpts[1], heldOutTasks: CANONICAL_GRPO_HELDOUT_TASKS, signal: sig }),
            (e: unknown) => e instanceof ForgeError && e.code === 'FORGE_ADAPTER_RUNTIME_MISMATCH',
          );

          // R3-3: Managed server omitting custom digest passes ONLY with verified_managed_server proof!
          managedHeader = null;
          const evProof = await managedBridge.evaluateAdapter({ checkpoint: rtCkpts[1], heldOutTasks: CANONICAL_GRPO_HELDOUT_TASKS, signal: sig });
          assert.equal(evProof.passed, true);
          assert.equal(evProof.identityProofKind, 'verified-managed-server');
          assert.equal(evProof.servedAdapterDigestSha256, undefined, 'must not fabricate a response digest header when verified via Forge managed proof');

          // R3-4: Load persists verified alias `forge-two`, overview confirms liveVerified=true, Desktop job runs after load & restart & rollback!
          if (orderIdx === 1) {
            // Reset active back to two before second server-order pass
            const rbTwo = await callGrpoRoute('checkpoints/two/rollback', { trainerBridge: managedBridge, forgeService: managedSvc, localInferenceEndpoint: undefined });
            assert.equal(rbTwo.status, 200);
          }
          requestedModels.length = 0;
          const loadedTwo = await callGrpoRoute('checkpoints/two/load', { trainerBridge: managedBridge, forgeService: managedSvc, localInferenceEndpoint: undefined });
          assert.equal(loadedTwo.status, 200);
          assert.equal(loadedTwo.body.activeBinding.modelRef, 'forge-two');
          const ovManaged = await callGrpoRoute('overview', { trainerBridge: managedBridge, forgeService: managedSvc, localInferenceEndpoint: undefined });
          assert.equal(ovManaged.body.activeBindingVerification.liveVerified, true);
          assert.equal(ovManaged.body.activeBindingVerification.configuredEndpoint, managedTwoUrl);

          // Reopen store (restart) & run opted-in Desktop job using persisted verified alias `forge-two`
          const restartedStore = new GrpoGymStore(rtStateFile);
          const managedDeskDeps = {
            grpoPendingOperation: () => restartedStore.getPendingOperation(rtWs),
            grpoActiveCheckpointId: () => restartedStore.getActiveCheckpointId(rtWs),
            grpoActiveBinding: () => restartedStore.getActiveBinding(rtWs),
            verifyManagedGrpoBinding: async (b: any) => isValidManaged({ baseUrl: b.runtimeEndpoint, modelId: b.modelRef, runId: b.forgeRunId }),
          };
          const revTwo = binding(deskDir, 'fixture', managedDeskDeps)!.revision;
          const jobTwo = await executeDesktop(deskDir, managedDeskDeps, 'job-two-' + orderIdx, 'fixture', revTwo, 'Summarize', false);
          assert.equal(jobTwo.source, 'GRPO · forge-two · two');
          assert.equal(requestedModels[requestedModels.length - 1], 'forge-two');

          // Negative control: unrelated endpoint must NOT report liveVerified
          const ovUnrelated = await callGrpoRoute('overview', { trainerBridge: managedBridge, forgeService: managedSvc, localInferenceEndpoint: { baseUrl: 'http://127.0.0.1:4999', backend: 'openai-compatible' } });
          assert.equal(ovUnrelated.body.activeBindingVerification.liveVerified, false);

          // Rollback to gen 1 (`forge-one`) and confirm Desktop job runs cleanly with `forge-one`!
          const rbOne = await callGrpoRoute('checkpoints/one/rollback', { trainerBridge: managedBridge, forgeService: managedSvc, localInferenceEndpoint: undefined });
          assert.equal(rbOne.status, 200);
          assert.equal(rbOne.body.activeBinding.modelRef, 'forge-one');
          const revOne = binding(deskDir, 'fixture', managedDeskDeps)!.revision;
          const jobOne = await executeDesktop(deskDir, managedDeskDeps, 'job-one-' + orderIdx, 'fixture', revOne, 'Summarize', false);
          assert.equal(jobOne.source, 'GRPO · forge-one · one');
        }

        // Restore active to 'two' on baseUrl for R3-2 concurrency tests
        managedMode = false;
        const resetTwo = await callGrpoRoute('checkpoints/two/rollback');
        assert.equal(resetTwo.status, 200);
        liveServing = 'two';

        // R3-2 Order A: Coordinated `/checkpoints/two/load` tracks durable pending op BEFORE touching runtime;
        // concurrent `/checkpoints/one/rollback` is serialized with 409 GRPO_TRANSITION_IN_PROGRESS!
        let releaseFn!: () => void;
        probeRelease = new Promise<void>((r) => {
          releaseFn = r;
        });
        const enteredA = new Promise<void>((r) => {
          probeEntered = r;
        });
        delayProbeId = 'two';
        const delayedLoad = callGrpoRoute('checkpoints/two/load');
        await enteredA;
        const concurrentRollback = await callGrpoRoute('checkpoints/one/rollback');
        assert.equal(concurrentRollback.status, 409, 'rollback arriving during in-flight coordinated load must be serialized');
        assert.equal(concurrentRollback.body.code, 'GRPO_TRANSITION_IN_PROGRESS');
        releaseFn();
        const delayedLoadRes = await delayedLoad;
        delayProbeId = null;
        assert.equal(delayedLoadRes.status, 200);
        const reopenAfterA = new GrpoGymStore(rtStateFile);
        assert.equal(reopenAfterA.getActiveCheckpointId(rtWs), 'two');
        assert.equal(reopenAfterA.getActiveBinding(rtWs)?.checkpointId, 'two');
        assert.equal(reopenAfterA.getPendingOperation(rtWs), null);
        assert.equal(liveServing, 'two');

        // Sequential rollback to 'one' now succeeds cleanly before Order B!
        const seqRollbackOne = await callGrpoRoute('checkpoints/one/rollback');
        assert.equal(seqRollbackOne.status, 200);
        assert.equal(liveServing, 'one');

        // R3-2 Order B: Delayed `/checkpoints/two/rollback` held while `/checkpoints/one/load` arrives!
        let releaseFnB!: () => void;
        probeRelease = new Promise<void>((r) => {
          releaseFnB = r;
        });
        const enteredB = new Promise<void>((r) => {
          probeEntered = r;
        });
        delayProbeId = 'two';
        const delayedRollback = callGrpoRoute('checkpoints/two/rollback');
        await enteredB;
        const racingLoad = await callGrpoRoute('checkpoints/one/load');
        assert.equal(racingLoad.status, 409, 'load arriving during in-flight rollback must be refused');
        assert.equal(racingLoad.body.code, 'GRPO_TRANSITION_IN_PROGRESS');
        releaseFnB();
        const delayedRollbackRes = await delayedRollback;
        delayProbeId = null;
        assert.equal(delayedRollbackRes.status, 200);
        const reopenAfterB = new GrpoGymStore(rtStateFile);
        assert.equal(reopenAfterB.getActiveCheckpointId(rtWs), 'two');
        assert.equal(reopenAfterB.getActiveBinding(rtWs)?.checkpointId, 'two');
        assert.equal(reopenAfterB.getPendingOperation(rtWs), null);
        assert.equal(liveServing, 'two');

        // R3-2 Checkpoint/binding disagreement MUST block Desktop dispatch!
        const disagreeDeps = {
          grpoPendingOperation: () => null,
          grpoActiveCheckpointId: () => 'one',
          grpoActiveBinding: () => reopenAfterB.getActiveBinding(rtWs), // points to 'two'!
        };
        assert.equal(binding(deskDir, 'fixture', disagreeDeps), null, 'checkpoint/binding disagreement must block GRPO dispatch');
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    await check('[CI-FIXTURE] Fourth independent review Finding 1: immutable snapshot-manifest repo-patch parity across 33+ files, >24 KiB file, >48 KiB total, nested imports, late-sorting command, net-zero revert, upfront bounds/command refusal, and tampered snapshot fail-closed', async () => {
      const { spawnSync } = await import('node:child_process');
      const { createProductionDesktopGrpoRolloutExecutor } = await import('./panel-routes/grpo-gym-routes.js');

      const pyCandidates = [process.env.PYTHON, process.platform === 'win32' ? 'python' : 'python3', 'python3', 'python'].filter(
        (v): v is string => Boolean(v && v.trim()),
      );
      let pyBin: string | null = null;
      for (const cand of pyCandidates) {
        if (spawnSync(cand, ['--version'], { encoding: 'utf8' }).status === 0) {
          pyBin = cand;
          break;
        }
      }
      assert.ok(pyBin, 'Python 3 must be available for repo-patch parity checks');

      const pyEvalScript = [
        'import runpy, json, sys',
        "w = runpy.run_path('packages/forge/worker/forge_worker.py')",
        'row, answers = json.load(sys.stdin)',
        "kind, item = w['classify_row'](row, 1)",
        "assert kind == 'grpo'",
        "reward = w['make_grpo_reward'](w['VerifierRuntime'](), w['RewardVarianceGuard'](len(answers), 8))",
        "print(json.dumps(reward(prompts=[item['prompt']]*len(answers), completions=answers, verifier_id=[item['verifier_id']]*len(answers), expected_assertions=[item['expected_assertions']]*len(answers))))",
      ].join('\n');

      const r4Root = join(tmp, 'r4-reward-parity');
      mkdirSync(r4Root, { recursive: true });
      const prevFetch = globalThis.fetch;
      const ep = { backend: 'openai-compatible' as const, baseUrl: 'http://127.0.0.1:49951' };
      const pairs = 'module.exports=[[2,2,4],[2,4,6],[1,4,5]];';

      type ParityCase =
        | 'small'
        | '32-files'
        | '33-files'
        | '24-KiB'
        | '24-KiB-plus-one'
        | 'unchanged-32'
        | 'unchanged-33'
        | 'total-48KiB'
        | 'total-48KiB-plus-one'
        | 'nested-imported-module'
        | 'late-sorting-command'
        | 'modify-then-revert';

      const cases: ParityCase[] = [
        'small',
        '32-files',
        '33-files',
        '24-KiB',
        '24-KiB-plus-one',
        'unchanged-32',
        'unchanged-33',
        'total-48KiB',
        'total-48KiB-plus-one',
        'nested-imported-module',
        'late-sorting-command',
        'modify-then-revert',
      ];

      try {
        let lastCompiledRow: any = null;
        let lastSnapshotManifestPath = '';

        for (const scenario of cases) {
          const caseRoot = join(r4Root, scenario);
          const ws = join(caseRoot, 'repo');
          mkdirSync(ws, { recursive: true });

          const isNoop = scenario.startsWith('unchanged-') || scenario === 'modify-then-revert';
          const isNested = scenario === 'nested-imported-module';
          const isLateCmd = scenario === 'late-sorting-command';
          const valuesRel = isNested ? 'src/lib/math/values.cjs' : 'values.cjs';
          const testRel = isLateCmd ? 'zzz_tests/run_check.test.js' : 'check.test.js';
          const valuesRequire = isLateCmd
            ? (isNested ? '../src/lib/math/values.cjs' : '../values.cjs')
            : (isNested ? './src/lib/math/values.cjs' : './values.cjs');
          const addRequire = isLateCmd ? '../add.cjs' : './add.cjs';

          writeFileSync(join(ws, 'add.cjs'), isNoop ? 'module.exports=(a,b)=>a+b;' : 'module.exports=(a,b)=>a-b;');
          if (isNested) mkdirSync(join(ws, 'src', 'lib', 'math'), { recursive: true });
          if (isLateCmd) mkdirSync(join(ws, 'zzz_tests'), { recursive: true });
          writeFileSync(
            join(ws, testRel),
            `const assert=require('node:assert/strict');const add=require('${addRequire}');const pairs=require('${valuesRequire}');for(const [x,y,z] of pairs)assert.equal(add(x,y),z);`,
          );

          const fillerCount =
            scenario === '32-files' || scenario === 'unchanged-32'
              ? 29
              : scenario === '33-files' || scenario === 'unchanged-33' || isNested || isLateCmd
                ? 34
                : 0;
          for (let i = 0; i < fillerCount; i++) {
            writeFileSync(join(ws, `note-${String(i).padStart(2, '0')}.txt`), 'project notes');
          }
          if (scenario.startsWith('total-')) {
            const used =
              readFileSync(join(ws, 'add.cjs')).length +
              readFileSync(join(ws, testRel)).length +
              pairs.length;
            writeFileSync(join(ws, 'note-a.txt'), 'A'.repeat(24576));
            writeFileSync(join(ws, 'note-b.txt'), 'B'.repeat(24576 - used + (scenario.endsWith('one') ? 1 : 0)));
          }
          const valBytes = scenario === '24-KiB' ? 24576 : scenario === '24-KiB-plus-one' ? 24577 : pairs.length;
          writeFileSync(join(ws, valuesRel), pairs.padEnd(valBytes, ' '));

          const answers =
            scenario === 'modify-then-revert'
              ? [
                  '=== FILE: add.cjs ===\nmodule.exports=(a,b)=>a*b;\n=== END FILE ===\n=== FILE: add.cjs ===\nmodule.exports=(a,b)=>a+b;\n=== END FILE ===',
                  '42',
                ]
              : isNoop
                ? [`=== FILE: ${valuesRel} ===\n${pairs}\n=== END FILE ===`, '42']
                : ['=== FILE: add.cjs ===\nmodule.exports=(a,b)=>a+b;\n=== END FILE ===', '42'];

          let compiledRow: any = null;
          let preTrainRewards: number[] | null = null;
          const stubSvc: any = {
            listManagedServers: () => ({ servers: [] }),
            permissionStore: { issueGrant: () => ({ grantId: 'g-r4' }), revokeGrant: () => {} },
            startTraining: async (dir: string, opt: { datasetId: string }) => {
              compiledRow = JSON.parse(
                readFileSync(join(dir, '.agent-os', 'forge', 'datasets', opt.datasetId, 'grpo.train.jsonl'), 'utf8').trim(),
              );
              throw new Error('fixture-stop-before-training');
            },
          };
          const exec = createProductionDesktopGrpoRolloutExecutor(stubSvc, { overrideEndpoint: ep });
          const bridge = createForgeServiceGrpoTrainerBridge(stubSvc, { overrideEndpoint: ep });
          const casePool = new GoldenSnapshotPool({ poolDir: join(caseRoot, 'pool') });
          const caseStore = new GrpoGymStore(join(caseRoot, 'gym.json'));
          const caseGrant = caseStore.grantOptIn({ workspaceDir: ws, grantedBy: 'fixture', allowPrivateRepo: true });

          globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
            assert.ok(String(url).startsWith(ep.baseUrl + '/'));
            const prompt = JSON.parse(String(init?.body ?? '{}')).messages[0].content;
            const idx = Number(String(prompt).match(/rollout=(\d+)/)?.[1] ?? 0);
            return Response.json({
              choices: [{ message: { role: 'assistant', content: answers[idx] }, finish_reason: 'stop' }],
            });
          }) as typeof fetch;

          try {
            await executeGrpoGymRun({
              pool: casePool,
              store: caseStore,
              sourceDir: ws,
              grantId: caseGrant.grantId,
              recipe: 'grpo-qlora',
              baseModelId: 'fixture',
              steps: 1,
              groupSize: 2,
              tasks: [
                {
                  taskId: `r4-${scenario}`,
                  taskKind: 'repo-patch',
                  prompt: 'Fix add.cjs. Leave tests unchanged.',
                  verifierId: 'repo-patch-test',
                  expectedAssertions: [],
                  verificationCommand: ['node', testRel],
                },
              ],
              baselineScore: 0.5,
              trainerBridge: {
                ...bridge,
                trainAdapter: async (trainIn) => {
                  preTrainRewards = [...trainIn.rollouts].sort((a, b) => a.rolloutIndex - b.rolloutIndex).map((r) => r.rawReward);
                  return bridge.trainAdapter(trainIn);
                },
              },
              executeRollout: exec.executeRollout,
            });
          } catch (err) {
            if (!compiledRow) throw err;
          }

          const expected = [isNoop ? 0 : 1, 0];
          assert.deepEqual(preTrainRewards, expected, `${scenario}: Stage 1 rollout rewards must be ${JSON.stringify(expected)}`);
          const parsedSpec = JSON.parse(compiledRow.expectedAssertions[0]);
          assert.ok(parsedSpec.snapshot && parsedSpec.snapshot.snapshotId && parsedSpec.snapshot.manifestSha256, `${scenario}: must bind immutable snapshot reference`);

          const pyOut: { status: number | null; stdout: string; stderr: string } = spawnSync(pyBin as string, ['-c', pyEvalScript], {
            encoding: 'utf8',
            input: JSON.stringify([compiledRow, answers]),
          });
          assert.equal(pyOut.status, 0, `${scenario}: Python worker failed: ${String(pyOut.stderr ?? '')}`);
          const workerRewards = JSON.parse(String(pyOut.stdout ?? '').trim());
          assert.deepEqual(workerRewards, expected, `${scenario}: Stage 2 Python rewards must exactly match Stage 1 ${JSON.stringify(expected)}`);

          if (scenario === 'small') {
            lastCompiledRow = compiledRow;
            lastSnapshotManifestPath = parsedSpec.snapshot.manifestPath;
          }
        }

        // Negative control 1: Tampered snapshot manifest MUST fail closed with WorkerError (never silent 0.0)!
        writeFileSync(lastSnapshotManifestPath, readFileSync(lastSnapshotManifestPath, 'utf8') + '\n');
        const tamperRes: { status: number | null; stdout: string; stderr: string } = spawnSync(pyBin as string, ['-c', pyEvalScript], {
          encoding: 'utf8',
          input: JSON.stringify([lastCompiledRow, ['=== FILE: add.cjs ===\nmodule.exports=(a,b)=>a+b;\n=== END FILE ===', '42']]),
        });
        assert.notEqual(tamperRes.status, 0, 'tampered immutable snapshot manifest must fail closed before scoring');

        // Negative controls 2-4: Supported bounds exceeded (maxFiles, maxFileBytes, maxTotalBytes) MUST stop BEFORE rollouts & training!
        let rolloutCalled = false;
        let trainCalled = false;
        const boundsWs = join(r4Root, 'bounds-ws');
        mkdirSync(boundsWs, { recursive: true });
        writeFileSync(join(boundsWs, 'add.cjs'), 'module.exports=(a,b)=>a-b;');
        writeFileSync(join(boundsWs, 'check.test.js'), 'console.log(1);');
        writeFileSync(join(boundsWs, 'big.txt'), 'X'.repeat(4096));
        for (let i = 0; i < 6; i++) writeFileSync(join(boundsWs, `extra-${i}.txt`), 'filler');
        const boundsPool = new GoldenSnapshotPool({ poolDir: join(r4Root, 'bounds-pool') });
        const boundsStore = new GrpoGymStore(join(r4Root, 'bounds-gym.json'));
        const boundsGrant = boundsStore.grantOptIn({ workspaceDir: boundsWs, grantedBy: 'fixture', allowPrivateRepo: true });
        const noopBridge: any = {
          trainAdapter: async () => {
            trainCalled = true;
            throw new Error('must not train');
          },
          evaluateAdapter: async () => {
            throw new Error('unused');
          },
        };
        const spyRollout: any = async () => {
          rolloutCalled = true;
          return { completionText: '', checksPassed: false };
        };

        for (const [label, repoPatchBounds] of [
          ['maxFiles', { maxFiles: 5 }],
          ['maxFileBytes', { maxFileBytes: 1024 }],
          ['maxTotalBytes', { maxTotalBytes: 2048 }],
        ] as const) {
          await assert.rejects(
            () =>
              executeGrpoGymRun({
                pool: boundsPool,
                store: boundsStore,
                sourceDir: boundsWs,
                grantId: boundsGrant.grantId,
                recipe: 'grpo-qlora',
                baseModelId: 'fixture',
                steps: 1,
                groupSize: 2,
                repoPatchBounds,
                tasks: [
                  {
                    taskId: `bounds-${label}`,
                    taskKind: 'repo-patch',
                    prompt: 'Fix add.cjs.',
                    verifierId: 'repo-patch-test',
                    expectedAssertions: [],
                    verificationCommand: ['node', 'check.test.js'],
                  },
                ],
                baselineScore: 0.5,
                trainerBridge: noopBridge,
                executeRollout: spyRollout,
              }),
            (e: unknown) => e instanceof ForgeError && e.code === 'FORGE_REPO_PATCH_BOUNDS_EXCEEDED',
            `${label} bound exceeded must fail closed upfront`,
          );
        }

        // Negative control 5: Verification command targeting an excluded directory (`dist/check.test.js`) or missing file MUST stop BEFORE rollouts & training!
        mkdirSync(join(boundsWs, 'dist'), { recursive: true });
        writeFileSync(join(boundsWs, 'dist', 'check.test.js'), 'console.log(1);');
        for (const badCmd of [['node', 'dist/check.test.js'], ['node', 'missing.test.js']]) {
          await assert.rejects(
            () =>
              executeGrpoGymRun({
                pool: boundsPool,
                store: boundsStore,
                sourceDir: boundsWs,
                grantId: boundsGrant.grantId,
                recipe: 'grpo-qlora',
                baseModelId: 'fixture',
                steps: 1,
                groupSize: 2,
                tasks: [
                  {
                    taskId: 'outside-cmd',
                    taskKind: 'repo-patch',
                    prompt: 'Fix add.cjs.',
                    verifierId: 'repo-patch-test',
                    expectedAssertions: [],
                    verificationCommand: badCmd,
                  },
                ],
                baselineScore: 0.5,
                trainerBridge: noopBridge,
                executeRollout: spyRollout,
              }),
            (e: unknown) => e instanceof ForgeError && e.code === 'FORGE_REPO_PATCH_COMMAND_OUTSIDE_SNAPSHOT',
            `command ${badCmd.join(' ')} outside snapshot must fail closed upfront`,
          );
        }
        assert.equal(rolloutCalled, false, 'out-of-bounds/outside-command refusals must stop before any rollout executes');
        assert.equal(trainCalled, false, 'out-of-bounds/outside-command refusals must stop before training starts');
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    await check('[CI-FIXTURE] Fourth independent review Finding 2: coordinated load/rollback under readiness failure, lost activation reply, failed restore, reverse ordering, post-superseded late activation, and restart reconciliation', async () => {
      const { verifyAdapterArtifactOnDisk } = await import('@agent-os/forge');
      const { binding, executeDesktop } = await import('./panel-routes/desktop-execution.js');

      const prevFetch = globalThis.fetch;
      const endpoint = { backend: 'openai-compatible' as const, baseUrl: 'http://127.0.0.1:49961' };

      const setupCase = async (name: string) => {
        const cRoot = join(tmp, 'r4-late-' + name);
        const ws = join(cRoot, 'workspace');
        const deskDir = join(cRoot, 'desktop-workspaces');
        mkdirSync(ws, { recursive: true });
        mkdirSync(deskDir, { recursive: true });
        const stateFile = join(cRoot, 'gym.json');
        const store = new GrpoGymStore(stateFile);
        const pool = new GoldenSnapshotPool({ poolDir: join(cRoot, 'pool') });
        const ckpts: any[] = [];
        for (const [i, id] of ['one', 'two'].entries()) {
          const artDir = join(cRoot, id);
          mkdirSync(artDir, { recursive: true });
          writeFileSync(join(artDir, 'adapter_config.json'), JSON.stringify({ peft_type: 'LORA', r: 8 }));
          writeFileSync(join(artDir, 'adapter_model.safetensors'), `r4-artifact-${name}-${id}`);
          const digest = await verifyAdapterArtifactOnDisk(artDir);
          const ck = {
            workspaceDir: ws,
            checkpointId: id,
            generation: i + 1,
            artifactDir: artDir,
            adapterDigestSha256: digest,
            runId: id,
            baseModelId: 'base-fixture',
            forgeRunId: id,
            recipe: 'qlora-sft' as const,
            baselineScore: 0.5,
            checkpointReloadVerified: true,
            workerKind: 'deterministic-test-worker' as const,
            evidenceClass: 'synthetic-ci-fixture' as const,
            hardwareProfile: { backend: 'synthetic-fixture' },
          };
          ckpts.push(ck);
          store.recordRunAndCheckpoint({ runId: id, workspaceDir: ws, completedAt: new Date().toISOString() } as any, ck as any, 'fixture');
          store.markCheckpointPromoted(id, 'fixture', { evalReportId: 'ev' } as any, { securityReportId: 'sec' } as any, Date.now(), {
            ...ck,
            runtimeBackend: endpoint.backend,
            runtimeEndpoint: endpoint.baseUrl,
            modelRef: `mock-${id}`,
            activatedAt: new Date().toISOString(),
            activatedBy: 'fixture',
            lastProbeVerifiedAt: new Date().toISOString(),
            lastProbeDigestSha256: digest,
            previousCheckpointId: i === 1 ? 'one' : null,
          });
        }
        writeFileSync(join(deskDir, 'desktop-agents.json'), JSON.stringify([{ id: 'fixture', name: 'Fixture', purpose: 'Summarize', modelBinding: 'grpo-active' }]));
        const svc: any = { listManagedServers: () => ({ servers: [] }) };
        const bridge = createForgeServiceGrpoTrainerBridge(svc, { overrideEndpoint: endpoint });
        const route = async (suffix: string) => {
          const { ctx, getResult } = makeMockCtx(suffix === 'overview' ? 'GET' : 'POST', '/api/forge/grpo-gym/' + suffix, { actor: 'fixture' });
          await handleDesktopGrpoGymRoutes(ctx, {
            getActiveWorkspaceDir: () => ws,
            stateDir: cRoot,
            pool,
            store: new GrpoGymStore(stateFile),
            trainerBridge: bridge,
            localInferenceEndpoint: endpoint,
          });
          return getResult();
        };
        const snap = () => {
          const fresh = new GrpoGymStore(stateFile);
          const d = {
            grpoActiveCheckpointId: () => fresh.getActiveCheckpointId(ws),
            grpoPendingOperation: () => fresh.getPendingOperation(ws),
            grpoActiveBinding: () => fresh.getActiveBinding(ws),
          };
          return {
            active: fresh.getActiveCheckpointId(ws),
            bound: fresh.getActiveBinding(ws)?.checkpointId ?? null,
            pending: fresh.getPendingOperation(ws),
            dispatch: binding(deskDir, 'fixture', d)?.grpo?.checkpointId ?? null,
            deskDeps: d,
          };
        };
        return { ws, deskDir, stateFile, ckpts, route, snap };
      };

      try {
        // 1. Original ordering (Panel A load(two) paused in /activate, Panel B rollback(one) arrives concurrently)
        //    tested across: verified, readiness-failure (+ restart + reconcile), activation-reply-lost, failed-restore (+ restart + reconcile)
        for (const mode of ['verified', 'readiness-failure', 'activation-reply-lost', 'failed-restore'] as const) {
          const env = await setupCase('orig-' + mode);
          let live = 'two';
          let slow = true;
          let failReadinessTwo = mode === 'readiness-failure';
          let failRecoveryActivate = mode === 'failed-restore';
          let started!: () => void;
          let finish!: () => void;
          const entered = new Promise<void>((r) => {
            started = r;
          });
          const release = new Promise<void>((r) => {
            finish = r;
          });

          globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
            const u = String(url);
            assert.ok(u.startsWith(endpoint.baseUrl + '/'));
            if (u.endsWith('/v1/adapters/active')) {
              const cur = env.ckpts.find((x) => x.checkpointId === live)!;
              return Response.json({ ok: true, checkpointId: live, adapterDigestSha256: cur.adapterDigestSha256 });
            }
            const body = JSON.parse(String(init?.body ?? '{}'));
            const h = new Headers(init?.headers);
            if (u.endsWith('/v1/adapters/activate')) {
              if (body.recovery && failRecoveryActivate) {
                throw new Error('synthetic recovery disconnect');
              }
              const late = body.checkpointId === 'two' && !body.recovery && slow;
              if (late) {
                slow = false;
                started();
                await release;
              }
              live = body.checkpointId;
              if (late && (mode === 'activation-reply-lost' || mode === 'failed-restore')) {
                throw new Error('synthetic disconnect after activation');
              }
              return Response.json({ ok: true, checkpointId: live, adapterDigestSha256: body.adapterDigestSha256 });
            }
            const id = h.get('x-agent-os-adapter-checkpoint-id');
            const prompt = String(body.messages?.at(-1)?.content ?? '');
            if (prompt.startsWith('READINESS_PROBE:') && failReadinessTwo && id === 'two') {
              return Response.json({ error: 'fixture temporarily unavailable' }, { status: 503 });
            }
            const served = env.ckpts.find((x) => x.checkpointId === live)!.adapterDigestSha256;
            return Response.json(
              { choices: [{ message: { role: 'assistant', content: '42' }, finish_reason: 'stop' }] },
              { headers: { 'x-agent-os-fixture-runtime': '1', 'x-agent-os-served-adapter-digest': served } },
            );
          }) as typeof fetch;

          const pLoad = env.route('checkpoints/two/load');
          await entered;
          const pRollback = await env.route('checkpoints/one/rollback');
          assert.equal(pRollback.status, 409, `${mode}: concurrent rollback during load must serialize with 409`);
          assert.equal(pRollback.body.code, 'GRPO_TRANSITION_IN_PROGRESS');
          finish();
          const loadRes = await pLoad;
          const after = env.snap();

          if (mode === 'verified' || mode === 'activation-reply-lost') {
            assert.equal(loadRes.status, mode === 'verified' ? 200 : 409);
            assert.equal(after.active, 'two');
            assert.equal(after.bound, 'two');
            assert.equal(live, 'two');
            assert.equal(after.pending, null);
            const sel = binding(env.deskDir, 'fixture', after.deskDeps)!;
            const job = await executeDesktop(env.deskDir, after.deskDeps, `job-${mode}`, 'fixture', sel.revision, 'Summarize', false);
            assert.ok(job.source.endsWith(' · two'), `${mode}: next Desktop job must succeed cleanly on committed generation`);
          } else {
            // readiness-failure & failed-restore MUST leave a durable visible recovery state that pauses dispatch across restart!
            assert.equal(loadRes.status, 409);
            assert.ok(after.pending && after.pending.phase === 'compensation-failed', `${mode}: must persist compensation-failed recovery journal`);
            assert.equal(after.bound, null, `${mode}: activeBinding must be cleared when live identity is uncertain`);
            assert.equal(after.dispatch, null, `${mode}: Desktop dispatch must be paused until reconciliation succeeds`);
            // Recover runtime, call /reconcile, then verify Desktop job & rollback succeed cleanly!
            failReadinessTwo = false;
            failRecoveryActivate = false;
            const recRes = await env.route('reconcile');
            assert.equal(recRes.status, 200, `${mode}: reconcile must recover once runtime is healthy`);
            const postRec = env.snap();
            assert.equal(postRec.pending, null);
            assert.equal(postRec.bound, 'two');
            assert.equal(live, 'two');
            const rbAfter = await env.route('checkpoints/one/rollback');
            assert.equal(rbAfter.status, 200);
            const postRb = env.snap();
            const sel1 = binding(env.deskDir, 'fixture', postRb.deskDeps)!;
            const job1 = await executeDesktop(env.deskDir, postRb.deskDeps, `job-rb-${mode}`, 'fixture', sel1.revision, 'Summarize', false);
            assert.ok(job1.source.endsWith(' · one'));
          }
        }

        // 2. Reverse ordering (Panel B rollback(one) paused in /activate, Panel A load(two) arrives concurrently)
        //    plus rollback readiness-failure with failed restore of gen 2!
        {
          const env = await setupCase('reverse');
          let live = 'two';
          let slowRb = true;
          let failRbReadinessOne = false;
          let failRestoreTwo = false;
          let started!: () => void;
          let finish!: () => void;
          const entered = new Promise<void>((r) => {
            started = r;
          });
          const release = new Promise<void>((r) => {
            finish = r;
          });

          globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
            const u = String(url);
            if (u.endsWith('/v1/adapters/active')) {
              const cur = env.ckpts.find((x) => x.checkpointId === live)!;
              return Response.json({ ok: true, checkpointId: live, adapterDigestSha256: cur.adapterDigestSha256 });
            }
            const body = JSON.parse(String(init?.body ?? '{}'));
            const h = new Headers(init?.headers);
            if (u.endsWith('/v1/adapters/activate')) {
              if (body.recovery && failRestoreTwo) throw new Error('restore two failed');
              if (body.checkpointId === 'one' && slowRb) {
                slowRb = false;
                started();
                await release;
              }
              live = body.checkpointId;
              return Response.json({ ok: true, checkpointId: live, adapterDigestSha256: body.adapterDigestSha256 });
            }
            const id = h.get('x-agent-os-adapter-checkpoint-id');
            const prompt = String(body.messages?.at(-1)?.content ?? '');
            if (prompt.startsWith('READINESS_PROBE:') && failRbReadinessOne && id === 'one') {
              return Response.json({ error: 'gen 1 readiness failed' }, { status: 503 });
            }
            const served = env.ckpts.find((x) => x.checkpointId === live)!.adapterDigestSha256;
            return Response.json(
              { choices: [{ message: { role: 'assistant', content: '42' }, finish_reason: 'stop' }] },
              { headers: { 'x-agent-os-fixture-runtime': '1', 'x-agent-os-served-adapter-digest': served } },
            );
          }) as typeof fetch;

          const pRb = env.route('checkpoints/one/rollback');
          await entered;
          const pLoad = await env.route('checkpoints/two/load');
          assert.equal(pLoad.status, 409, 'reverse ordering: load during in-flight rollback must get 409');
          assert.equal(pLoad.body.code, 'GRPO_TRANSITION_IN_PROGRESS');
          finish();
          const rbRes = await pRb;
          assert.equal(rbRes.status, 200);
          const afterRb = env.snap();
          assert.equal(afterRb.active, 'one');
          assert.equal(afterRb.bound, 'one');
          assert.equal(live, 'one');
          const sel1 = binding(env.deskDir, 'fixture', afterRb.deskDeps)!;
          const job1 = await executeDesktop(env.deskDir, afterRb.deskDeps, 'job-rev-1', 'fixture', sel1.revision, 'Summarize', false);
          assert.ok(job1.source.endsWith(' · one'));

          // Roll back to 'two' then fail rollback back to 'one' with failed recovery of 'two' -> must pause dispatch durably!
          const backTwo = await env.route('checkpoints/two/rollback');
          assert.equal(backTwo.status, 200);
          failRbReadinessOne = true;
          failRestoreTwo = true;
          const failedRb = await env.route('checkpoints/one/rollback');
          assert.equal(failedRb.status, 409);
          const pausedSnap = env.snap();
          assert.ok(pausedSnap.pending && pausedSnap.pending.phase === 'compensation-failed');
          assert.equal(pausedSnap.bound, null);
          assert.equal(pausedSnap.dispatch, null);
        }

        // 3. Post-superseded late activation: Panel A load(two) is superseded by /reconcile + Panel B rollback(one),
        //    THEN Panel A's late /activate(two) lands and hits readiness-failure OR activation-reply-lost!
        //    Recovery MUST restore runtime back to committed gen 1 + verify readiness so next Desktop job succeeds on gen 1!
        for (const lateErrMode of ['readiness-failure', 'activation-reply-lost'] as const) {
          const env = await setupCase('superseded-' + lateErrMode);
          let live = 'two';
          let slow = true;
          let failLateReadinessTwo = false;
          let started!: () => void;
          let finish!: () => void;
          const entered = new Promise<void>((r) => {
            started = r;
          });
          const release = new Promise<void>((r) => {
            finish = r;
          });

          globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
            const u = String(url);
            if (u.endsWith('/v1/adapters/active')) {
              const cur = env.ckpts.find((x) => x.checkpointId === live)!;
              return Response.json({ ok: true, checkpointId: live, adapterDigestSha256: cur.adapterDigestSha256 });
            }
            const body = JSON.parse(String(init?.body ?? '{}'));
            const h = new Headers(init?.headers);
            if (u.endsWith('/v1/adapters/activate')) {
              const late = body.checkpointId === 'two' && !body.recovery && slow;
              if (late) {
                slow = false;
                started();
                await release;
              }
              live = body.checkpointId;
              if (late && lateErrMode === 'activation-reply-lost') {
                throw new Error('synthetic disconnect after late activation');
              }
              return Response.json({ ok: true, checkpointId: live, adapterDigestSha256: body.adapterDigestSha256 });
            }
            const id = h.get('x-agent-os-adapter-checkpoint-id');
            const prompt = String(body.messages?.at(-1)?.content ?? '');
            if (prompt.startsWith('READINESS_PROBE:') && failLateReadinessTwo && id === 'two') {
              return Response.json({ error: 'late two readiness 503' }, { status: 503 });
            }
            const served = env.ckpts.find((x) => x.checkpointId === live)!.adapterDigestSha256;
            return Response.json(
              { choices: [{ message: { role: 'assistant', content: '42' }, finish_reason: 'stop' }] },
              { headers: { 'x-agent-os-fixture-runtime': '1', 'x-agent-os-served-adapter-digest': served } },
            );
          }) as typeof fetch;

          const pLateLoad = env.route('checkpoints/two/load');
          await entered;
          // Operator reconciles stuck pending op and rolls back cleanly to generation 1
          const rec = await env.route('reconcile');
          assert.equal(rec.status, 200);
          const rbOne = await env.route('checkpoints/one/rollback');
          assert.equal(rbOne.status, 200);
          assert.equal(live, 'one');
          // Now release Panel A's late /activate(two) which flips live->two and hits readiness 503 or disconnect!
          if (lateErrMode === 'readiness-failure') failLateReadinessTwo = true;
          finish();
          const lateRes = await pLateLoad;
          assert.equal(lateRes.status, 409);
          const afterLate = env.snap();
          assert.equal(afterLate.active, 'one');
          assert.equal(afterLate.bound, 'one');
          assert.equal(afterLate.pending, null);
          assert.equal(live, 'one', `superseded ${lateErrMode}: recovery must restore live runtime back to committed generation 1`);
          const sel = binding(env.deskDir, 'fixture', afterLate.deskDeps)!;
          const job = await executeDesktop(env.deskDir, afterLate.deskDeps, `job-sup-${lateErrMode}`, 'fixture', sel.revision, 'Summarize', false);
          assert.ok(job.source.endsWith(' · one'), `superseded ${lateErrMode}: next Desktop job must succeed cleanly on generation 1`);
        }
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    await check('[CI-FIXTURE] Fifth independent review regressions: real loopback HTTP overlapping recovery (rollback-reply-in-flight & two-panels-reconcile + failed restore/restart), Desktop explicit checkpoint-id conflict refusal, and ./path + UTF-16 Unicode manifest parity', async () => {
      const { spawnSync } = await import('node:child_process');
      const { verifyAdapterArtifactOnDisk } = await import('@agent-os/forge');
      const { createProductionDesktopGrpoRolloutExecutor } = await import('./panel-routes/grpo-gym-routes.js');
      const { binding, executeDesktop } = await import('./panel-routes/desktop-execution.js');

      // ── 1 & 2: Real ephemeral loopback HTTP overlapping recovery races + Desktop explicit checkpoint-id checks ──
      for (const order of [
        'serial-control', 'rollback-reply-in-flight', 'two-panels-reconcile', 'two-panels-failed-restore',
        'restore-after-rollback', 'restore-during-rollback', 'restore-repair-failed',
      ] as const) {
        const compensating = order.startsWith('restore-');
        const holdRollbackReply = order === 'rollback-reply-in-flight' || order === 'restore-during-rollback';
        const requireRetry = order === 'two-panels-failed-restore' || order === 'restore-repair-failed';
        const modes = requireRetry
          ? (['activation-reply-lost'] as const)
          : (['verified', 'readiness-failure', 'activation-reply-lost'] as const);
        for (const mode of modes) {
          const cRoot = join(tmp, `r5-http-${order}-${mode}`);
          const ws = join(cRoot, 'workspace');
          const deskDir = join(cRoot, 'desktop-workspaces');
          mkdirSync(ws, { recursive: true });
          mkdirSync(deskDir, { recursive: true });
          const stateFile = join(cRoot, 'gym.json');
          const store = new GrpoGymStore(stateFile);
          const pool = new GoldenSnapshotPool({ poolDir: join(cRoot, 'pool') });

          const httpSrv = createServer();
          await new Promise<void>((ready, reject) => httpSrv.once('error', reject).listen(0, '127.0.0.1', ready));
          const addr = httpSrv.address();
          assert.ok(addr && typeof addr === 'object');
          const endpoint = { backend: 'openai-compatible' as const, baseUrl: `http://127.0.0.1:${addr.port}` };

          try {
            const ckpts: any[] = [];
            for (const [i, id] of ['one', 'two'].entries()) {
              const artDir = join(cRoot, id);
              mkdirSync(artDir, { recursive: true });
              writeFileSync(join(artDir, 'adapter_config.json'), JSON.stringify({ peft_type: 'LORA', r: 8 }));
              writeFileSync(join(artDir, 'adapter_model.safetensors'), `r5-http-${order}-${mode}-${id}`);
              const digest = await verifyAdapterArtifactOnDisk(artDir);
              const ck = {
                workspaceDir: ws,
                checkpointId: id,
                generation: i + 1,
                artifactDir: artDir,
                adapterDigestSha256: digest,
                runId: id,
                baseModelId: 'base-fixture',
                forgeRunId: id,
                recipe: 'qlora-sft' as const,
                baselineScore: 0.5,
                checkpointReloadVerified: true,
                workerKind: 'deterministic-test-worker' as const,
                evidenceClass: 'synthetic-ci-fixture' as const,
                hardwareProfile: { backend: 'synthetic-fixture' },
              };
              ckpts.push(ck);
              store.recordRunAndCheckpoint({ runId: id, workspaceDir: ws, completedAt: new Date().toISOString() } as any, ck as any, 'fixture');
              store.markCheckpointPromoted(id, 'fixture', { evalReportId: 'ev' } as any, { securityReportId: 'sec' } as any, Date.now(), {
                ...ck,
                runtimeBackend: endpoint.backend,
                runtimeEndpoint: endpoint.baseUrl,
                modelRef: `mock-${id}`,
                activatedAt: new Date().toISOString(),
                activatedBy: 'fixture',
                lastProbeVerifiedAt: new Date().toISOString(),
                lastProbeDigestSha256: digest,
                previousCheckpointId: i === 1 ? 'one' : null,
              });
            }
            writeFileSync(join(deskDir, 'desktop-agents.json'), JSON.stringify([{ id: 'fixture', name: 'Fixture', purpose: 'Summarize', modelBinding: 'grpo-active' }]));
            const svc: any = { listManagedServers: () => ({ servers: [] }) };
            const bridge = createForgeServiceGrpoTrainerBridge(svc, { overrideEndpoint: endpoint });

            let live = 'two';
            let slow = false;
            let failToSeed = false;
            let lateApplied = false;
            let failRestoreOne = requireRetry;
            let headerMode: 'match' | 'bad-digest' | 'bad-id' | 'omitted-digest-bad-id' = 'match';
            const competing = order === 'two-panels-reconcile' || order === 'two-panels-failed-restore';
            let started!: () => void;
            let finish!: () => void;
            let readied!: () => void;
            let deliver!: () => void;
            const entered = new Promise<void>((r) => {
              started = r;
            });
            const release = new Promise<void>((r) => {
              finish = r;
            });
            const waitingForReady = new Promise<void>((r) => {
              readied = r;
            });
            const responseGate = new Promise<void>((r) => {
              deliver = r;
            });

            httpSrv.on('request', async (req, res) => {
              const send = (data: unknown, status = 200) => {
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(JSON.stringify(data));
              };
              const digestOf = (id: string) => ckpts.find((x) => x.checkpointId === id)?.adapterDigestSha256;
              try {
                if (req.url === '/v1/adapters/active') {
                  return send({ ok: true, checkpointId: live, adapterDigestSha256: digestOf(live) });
                }
                const chunks: Buffer[] = [];
                for await (const ch of req) chunks.push(Buffer.from(ch));
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (req.url === '/v1/adapters/activate') {
                  if (body.checkpointId === 'one' && body.recovery && failRestoreOne) {
                    res.destroy();
                    return;
                  }
                  // Trigger the real automatic restore and delay its activation, not the first load.
                  if (compensating && slow && body.checkpointId === 'two' && !body.recovery) {
                    return send({ error: 'initial activation unavailable' }, 503);
                  }
                  const late = body.checkpointId === 'two' && Boolean(body.recovery) === (competing || compensating) && slow;
                  if (late) {
                    slow = false;
                    started();
                    await release;
                    lateApplied = true;
                  }
                  live = body.checkpointId;
                  if (late && mode === 'activation-reply-lost') {
                    res.destroy();
                    return;
                  }
                  return send({ ok: true, checkpointId: live, adapterDigestSha256: digestOf(live) });
                }
                const id = String(req.headers['x-agent-os-adapter-checkpoint-id'] ?? '');
                const prompt = String(body.messages?.at(-1)?.content ?? '');
                if (prompt.startsWith('READINESS_PROBE:') && (failToSeed || (mode === 'readiness-failure' && lateApplied)) && id === 'two') {
                  return send({ error: 'fixture temporarily unavailable' }, 503);
                }
                const other = live === 'one' ? 'two' : 'one';
                const hdrs: Record<string, string> = {
                  'content-type': 'application/json',
                  'x-agent-os-fixture-runtime': '1',
                  'x-agent-os-served-checkpoint-id': headerMode === 'bad-id' || headerMode === 'omitted-digest-bad-id' ? other : live,
                };
                if (headerMode !== 'omitted-digest-bad-id') {
                  hdrs['x-agent-os-served-adapter-digest'] = digestOf(headerMode === 'bad-digest' ? other : live);
                }
                res.writeHead(200, hdrs);
                const payload = JSON.stringify({ choices: [{ message: { role: 'assistant', content: '42' }, finish_reason: 'stop' }] });
                if (prompt === 'READINESS_PROBE:one' && holdRollbackReply) {
                  res.write(payload.slice(0, 1));
                  readied();
                  await responseGate;
                  res.end(payload.slice(1));
                  return;
                }
                res.end(payload);
              } catch (err) {
                res.destroy(err instanceof Error ? err : undefined);
              }
            });

            const route = async (suffix: string) => {
              const { ctx, getResult } = makeMockCtx(suffix === 'overview' ? 'GET' : 'POST', '/api/forge/grpo-gym/' + suffix, { actor: 'fixture' });
              await handleDesktopGrpoGymRoutes(ctx, {
                getActiveWorkspaceDir: () => ws,
                stateDir: cRoot,
                pool,
                store: new GrpoGymStore(stateFile),
                trainerBridge: bridge,
                localInferenceEndpoint: endpoint,
              });
              return getResult();
            };
            const snap = () => {
              const fresh = new GrpoGymStore(stateFile);
              const d = {
                grpoActiveCheckpointId: () => fresh.getActiveCheckpointId(ws),
                grpoPendingOperation: () => fresh.getPendingOperation(ws),
                grpoActiveBinding: () => fresh.getActiveBinding(ws),
              };
              return {
                active: fresh.getActiveCheckpointId(ws),
                bound: fresh.getActiveBinding(ws)?.checkpointId ?? null,
                pending: fresh.getPendingOperation(ws),
                dispatch: binding(deskDir, 'fixture', d)?.grpo?.checkpointId ?? null,
                deskDeps: d,
              };
            };

            if (competing) {
              failToSeed = true;
              await route('checkpoints/two/load');
              failToSeed = false;
              assert.ok(snap().pending && !snap().dispatch, 'must seed durable recovery state');
            }

            slow = true;
            const pA = route(competing ? 'reconcile' : 'checkpoints/two/load');
            await Promise.race([entered, pA.then(() => assert.fail(`${order}/${mode}: no delayed activation`))]);
            const recRes = await route('reconcile');
            assert.equal(recRes.status, 200);
            const pB = route('checkpoints/one/rollback');
            if (holdRollbackReply) {
              await Promise.race([waitingForReady, pB]);
            } else {
              await pB;
            }
            finish();
            const lateRes = await pA;
            deliver();
            const rbRes = await pB;
            assert.equal(rbRes.status, 200, `${order}/${mode}: rollback must succeed`);
            assert.equal(lateRes.status, 409, `${order}/${mode}: stale late op must return 409`);

            const after = snap();
            if (requireRetry) {
              // When late compensation restore ALSO fails, state must pause dispatch durably across restart
              // AND recover cleanly via ordinary /reconcile (without needing manual /load)!
              assert.ok(after.pending && after.pending.phase === 'compensation-failed', 'failed restore must persist compensation-failed recovery op');
              assert.equal(after.bound, null);
              assert.equal(after.dispatch, null);
              failRestoreOne = false;
              const retryRec = await route('reconcile');
              assert.equal(retryRec.status, 200, 'ordinary /reconcile must repair failed restore without manual /load');
              const repaired = snap();
              assert.equal(repaired.active, 'one');
              assert.equal(repaired.bound, 'one');
              assert.equal(repaired.pending, null);
              assert.equal(live, 'one');
              const selR = binding(deskDir, 'fixture', repaired.deskDeps)!;
              const jobR = await executeDesktop(deskDir, repaired.deskDeps, 'job-repaired', 'fixture', selR.revision, 'Summarize', false);
              assert.ok(jobR.source.endsWith(' · one'));
            } else {
              assert.equal(after.active, 'one', `${order}/${mode}: committed active must be one`);
              assert.equal(after.bound, 'one', `${order}/${mode}: activeBinding must be one`);
              assert.equal(after.pending, null, `${order}/${mode}: no stale pending journal left behind`);
              assert.equal(live, 'one', `${order}/${mode}: live HTTP runtime must serve one`);
              const sel = binding(deskDir, 'fixture', after.deskDeps)!;
              const job = await executeDesktop(deskDir, after.deskDeps, `job-${order}-${mode}`, 'fixture', sel.revision, 'Summarize', false);
              assert.ok(job.source.endsWith(' · one'), `${order}/${mode}: Desktop job must succeed cleanly on generation 1`);
            }

            if (order === 'serial-control' && mode === 'verified') {
              // Finding 2: Desktop jobs & services must reject explicit conflicting checkpoint ID even when digest matches or before managed fallback!
              const curSnap = snap();
              const managedDeskDeps = {
                ...curSnap.deskDeps,
                verifyManagedGrpoBinding: async () => true,
              };
              for (const hm of ['match', 'bad-digest', 'bad-id', 'omitted-digest-bad-id'] as const) {
                headerMode = hm;
                for (const isService of [false, true]) {
                  const sel = binding(deskDir, 'fixture', managedDeskDeps)!;
                  if (hm === 'match') {
                    const out = await executeDesktop(deskDir, managedDeskDeps, `id-${hm}-${isService}`, 'fixture', sel.revision, 'Summarize', isService);
                    assert.ok(out.source.endsWith(' · one'));
                  } else {
                    await assert.rejects(
                      () => executeDesktop(deskDir, managedDeskDeps, `id-${hm}-${isService}`, 'fixture', sel.revision, 'Summarize', isService),
                      /FORGE_ADAPTER_RUNTIME_MISMATCH/,
                      `Desktop ${isService ? 'service' : 'job'} must reject ${hm}`,
                    );
                  }
                }
              }
              headerMode = 'match';
            }
          } finally {
            httpSrv.closeAllConnections();
            await new Promise<void>((done) => httpSrv.close(() => done()));
          }
        }
      }

      // ── 3: Equivalent ./ relative paths & UTF-16 Unicode filename ordering (Ａ.txt + 𠮷.txt) ──
      const pyCandidates = [process.env.PYTHON, process.platform === 'win32' ? 'python' : 'python3', 'python3', 'python'].filter(
        (v): v is string => Boolean(v && v.trim()),
      );
      let pyBin: string | null = null;
      for (const cand of pyCandidates) {
        if (spawnSync(cand, ['--version'], { encoding: 'utf8' }).status === 0) {
          pyBin = cand;
          break;
        }
      }
      assert.ok(pyBin, 'Python 3 must be available for path/Unicode parity checks');
      const pyEvalScript = [
        'import runpy, json, sys',
        "w = runpy.run_path('packages/forge/worker/forge_worker.py')",
        'row, answers = json.load(sys.stdin)',
        "kind, item = w['classify_row'](row, 1)",
        "assert kind == 'grpo'",
        "reward = w['make_grpo_reward'](w['VerifierRuntime'](), w['RewardVarianceGuard'](len(answers), 8))",
        "print(json.dumps(reward(prompts=[item['prompt']]*len(answers), completions=answers, verifier_id=[item['verifier_id']]*len(answers), expected_assertions=[item['expected_assertions']]*len(answers))))",
      ].join('\n');

      const prevFetch = globalThis.fetch;
      const ep = { backend: 'openai-compatible' as const, baseUrl: 'http://127.0.0.1:49971' };
      const pairs = 'module.exports=[[2,2,4],[2,4,6],[1,4,5]];';
      try {
        for (const scenario of ['bare', 'dot-prefix', 'bare-unchanged', 'dot-unchanged', 'cross-alias-revert', 'unicode-bmp', 'unicode-supplementary', 'unicode-both'] as const) {
          const pRoot = join(tmp, `r5-path-${scenario}`);
          const ws = join(pRoot, 'repo');
          mkdirSync(ws, { recursive: true });
          const noop = scenario.endsWith('unchanged') || scenario === 'cross-alias-revert';
          writeFileSync(join(ws, 'add.cjs'), noop ? 'module.exports=(a,b)=>a+b;' : 'module.exports=(a,b)=>a-b;');
          writeFileSync(
            join(ws, 'check.test.js'),
            "const assert=require('node:assert/strict');const add=require('./add.cjs');const pairs=require('./values.cjs');for(const [x,y,z] of pairs)assert.equal(add(x,y),z);",
          );
          writeFileSync(join(ws, 'values.cjs'), pairs);
          if (scenario === 'unicode-bmp' || scenario === 'unicode-both') writeFileSync(join(ws, '\uFF21.txt'), 'notes');
          if (scenario === 'unicode-supplementary' || scenario === 'unicode-both') writeFileSync(join(ws, '\u{20BB7}.txt'), 'notes');

          let answer0 = '=== FILE: add.cjs ===\nmodule.exports=(a,b)=>a+b;\n=== END FILE ===';
          if (scenario === 'dot-prefix') answer0 = '=== FILE: ./add.cjs ===\nmodule.exports=(a,b)=>a+b;\n=== END FILE ===';
          else if (scenario === 'bare-unchanged') answer0 = `=== FILE: values.cjs ===\n${pairs}\n=== END FILE ===`;
          else if (scenario === 'dot-unchanged') answer0 = `=== FILE: ./values.cjs ===\n${pairs}\n=== END FILE ===`;
          else if (scenario === 'cross-alias-revert') {
            answer0 = '=== FILE: add.cjs ===\nmodule.exports=(a,b)=>a*b;\n=== END FILE ===\n=== FILE: ./add.cjs ===\nmodule.exports=(a,b)=>a+b;\n=== END FILE ===';
          }
          const answers = [answer0, '42'];

          let compiledRow: any = null;
          let preTrainRewards: number[] | null = null;
          const stubSvc: any = {
            listManagedServers: () => ({ servers: [] }),
            permissionStore: { issueGrant: () => ({ grantId: 'g-r5' }), revokeGrant: () => {} },
            startTraining: async (dir: string, opt: { datasetId: string }) => {
              compiledRow = JSON.parse(
                readFileSync(join(dir, '.agent-os', 'forge', 'datasets', opt.datasetId, 'grpo.train.jsonl'), 'utf8').trim(),
              );
              throw new Error('fixture-stop-before-training');
            },
          };
          const exec = createProductionDesktopGrpoRolloutExecutor(stubSvc, { overrideEndpoint: ep });
          const bridge = createForgeServiceGrpoTrainerBridge(stubSvc, { overrideEndpoint: ep });
          const pPool = new GoldenSnapshotPool({ poolDir: join(pRoot, 'pool') });
          const pStore = new GrpoGymStore(join(pRoot, 'gym.json'));
          const pGrant = pStore.grantOptIn({ workspaceDir: ws, grantedBy: 'fixture', allowPrivateRepo: true });
          globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
            assert.ok(String(url).startsWith(ep.baseUrl + '/'));
            const prompt = JSON.parse(String(init?.body ?? '{}')).messages[0].content;
            const idx = Number(String(prompt).match(/rollout=(\d+)/)?.[1] ?? 0);
            return Response.json({
              choices: [{ message: { role: 'assistant', content: answers[idx] }, finish_reason: 'stop' }],
            });
          }) as typeof fetch;

          try {
            await executeGrpoGymRun({
              pool: pPool,
              store: pStore,
              sourceDir: ws,
              grantId: pGrant.grantId,
              recipe: 'grpo-qlora',
              baseModelId: 'fixture',
              steps: 1,
              groupSize: 2,
              tasks: [
                {
                  taskId: `r5-${scenario}`,
                  taskKind: 'repo-patch',
                  prompt: 'Fix add.cjs.',
                  verifierId: 'repo-patch-test',
                  expectedAssertions: [],
                  verificationCommand: ['node', 'check.test.js'],
                },
              ],
              baselineScore: 0.5,
              trainerBridge: {
                ...bridge,
                trainAdapter: async (trainIn) => {
                  preTrainRewards = [...trainIn.rollouts].sort((a, b) => a.rolloutIndex - b.rolloutIndex).map((r) => r.rawReward);
                  return bridge.trainAdapter(trainIn);
                },
              },
              executeRollout: exec.executeRollout,
            });
          } catch (err) {
            if (!compiledRow) throw err;
          }

          const expected = [noop ? 0 : 1, 0];
          assert.deepEqual(preTrainRewards, expected, `${scenario}: Stage 1 rewards must match ${JSON.stringify(expected)}`);
          const pyOut: { status: number | null; stdout: string; stderr: string } = spawnSync(pyBin as string, ['-X', 'utf8', '-c', pyEvalScript], {
            encoding: 'utf8',
            input: JSON.stringify([compiledRow, answers]),
          });
          assert.equal(pyOut.status, 0, `${scenario}: Python worker failed: ${String(pyOut.stderr ?? '')}`);
          const actual = JSON.parse(String(pyOut.stdout ?? '').trim());
          assert.deepEqual(actual, expected, `${scenario}: Stage 2 Python rewards must match ${JSON.stringify(expected)}`);
        }
      } finally {
        globalThis.fetch = prevFetch;
      }
    });

    await forgeSvc.shutdown();
  } finally {
    await runtimeSrv.close();
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nverify-phase46-grpo-gym: ${passed} passed, ${failed} failed ${failed === 0 ? '✓' : '✗'}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('verify-phase46-grpo-gym FAILED:', err);
  process.exit(1);
});
