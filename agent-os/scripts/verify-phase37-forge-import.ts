// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Forge notebook round trip — explicit candidate import (`imp_…` candidates, `origin: imported`).
 *
 * Part 1 runs the real `handleForgeRoutes` (which dispatches the import routes) over a loopback
 * HTTP server backed by a real `ForgeService` in a fresh temp workspace, with a fake PEFT adapter
 * folder written by the test and the existing seams: a scripted loopback model (passes the live
 * 20-task qualification and answers the frozen suite), the real `runAbEvalSuite`, a real per-boot
 * `OperatorAuthority` for the owner-consent routes, Ed25519 trusted-signer receipts, and the fake
 * model-server binary for the Panel-managed (verified) path.
 *
 *   import → requalify → (restart: new ForgeService from disk) → evaluate → signed promote → rollback
 *   tampering after evaluation blocks promotion (FORGE_IMPORT_ARTIFACT_CHANGED, then INVALIDATED)
 *   symlink / path-escape / pickle / oversize / not-an-adapter / provenance refusals, no partial copies
 *
 * Part 2 boots the REAL Panel process and drives the same round trip through `agent-os forge`
 * (`bin/agent-os.mjs`): import with the exported notebook as manifest, imports, requalify,
 * evaluate (candidate report defaults to the requalification), promote preview + signed receipt,
 * plus the loopback guard, JSON / unknown-field refusals and symlink rejection on the live routes.
 */

import { testPanelPort } from './panel-test-port.js';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { join, resolve } from 'node:path';
import { buildDecisionReceiptPayload, signDecisionReceiptEd25519, type DecisionReceipt } from '@agent-os-protocol/protocol-core';
import { LOCAL_TOOL_QUALIFICATION_TASKS } from '@agent-os/adapters';
import {
  FORGE_IMPORT_ARTIFACT_CHANGED_CODE,
  FORGE_IMPORT_ENDPOINT_UNVERIFIED_CODE,
  FORGE_IMPORT_INVALID_SOURCE_CODE,
  FORGE_IMPORT_INVALIDATED_CODE,
  FORGE_IMPORT_MERGE_UNSUPPORTED_CODE,
  FORGE_IMPORT_NOT_AN_ADAPTER_CODE,
  FORGE_IMPORT_NOTEBOOK_NOT_FOUND_CODE,
  FORGE_IMPORT_PATH_ESCAPE_CODE,
  FORGE_IMPORT_PROVENANCE_MISMATCH_CODE,
  FORGE_IMPORT_RECORD_TAMPERED_CODE,
  FORGE_IMPORT_REQUALIFICATION_REQUIRED_CODE,
  FORGE_IMPORT_SYMLINK_REFUSED_CODE,
  FORGE_IMPORT_TOO_LARGE_CODE,
  FORGE_IMPORT_UNSAFE_FORMAT_CODE,
  cleanupStaleForgeImportStaging,
  verifyForgePackageManifestChecksum,
  ForgeError,
  verifyForgeImportedArtifact,
  verifyForgeImportedArtifactSync,
} from '@agent-os/forge';
import { ForgeService } from './forge-service.js';
import { perfectModel, startEmulator, type Emulator } from './forge-test-model.js';
import { handleForgeRoutes } from './panel-routes/forge-routes.js';
import { OperatorAuthority } from './panel-routes/operator-auth.js';
import type { PanelRouteContext } from './panel-routes/types.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const FAKE_MODEL_SERVER = resolve(import.meta.dirname, 'fixtures', 'forge-fake-model-server.mjs');
const BASE_MODEL = 'Qwen/Qwen3-8B';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

async function expectCode(p: Promise<unknown>, code: string, status?: number): Promise<ForgeError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof ForgeError, `expected ForgeError ${code}, got ${err instanceof Error ? err.stack : String(err)}`);
    assert.equal(err.code, code, err.message);
    if (status !== undefined) assert.equal(err.status, status, err.message);
    return err;
  }
  assert.fail(`expected ${code}`);
}

// ----- receipts -----------------------------------------------------------------------------

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const APPROVER = {
  pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
let receiptCounter = 0;

function sign(termsDigest: string): DecisionReceipt {
  receiptCounter++;
  return signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: `req-forge-import-${receiptCounter}-${Date.now()}`,
      lobby_id: 'local',
      agent_id: 'forge-promoter',
      decision: 'approved',
      mandate_ref: 'forge:selfforge',
      terms_digest: termsDigest,
      decided_by: 'operator:local',
      decided_at: new Date().toISOString(),
    }),
    { signerId: 'operator:local', privateKey: APPROVER.priv, publicKey: APPROVER.pub },
  );
}

// ----- fake adapter folder ---------------------------------------------------------------------

const TOKENIZER_JSON = JSON.stringify({ version: '1.0', model: { type: 'BPE', vocab: { a: 0 } } });
const CHAT_TEMPLATE = '{% for m in messages %}{{ m.content }}{% endfor %}';

/** A structurally valid safetensors file: u64 LE header length, JSON header, tensor bytes. */
function safetensors(tensorBytes: Buffer): Buffer {
  const name = 'base_model.model.layers.0.self_attn.q_proj.lora_A.weight';
  const header = Buffer.from(JSON.stringify({ __metadata__: { format: 'pt' }, [name]: { dtype: 'F32', shape: [tensorBytes.length / 4], data_offsets: [0, tensorBytes.length] } }));
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(header.length));
  return Buffer.concat([len, header, tensorBytes]);
}

/** What `trainer.save_model('agent-os-forge-output')` leaves behind, plus trainer bookkeeping. */
function writeAdapterFolder(dir: string, seed: number): void {
  mkdirSync(join(dir, 'checkpoint-10'), { recursive: true });
  writeFileSync(
    join(dir, 'adapter_config.json'),
    JSON.stringify({ peft_type: 'LORA', base_model_name_or_path: BASE_MODEL, r: 16, lora_alpha: 32, target_modules: ['q_proj', 'v_proj'] }, null, 2),
  );
  const weights = Buffer.alloc(16);
  for (let i = 0; i < 4; i++) weights.writeFloatLE(seed * 0.25 + i, i * 4);
  writeFileSync(join(dir, 'adapter_model.safetensors'), safetensors(weights));
  writeFileSync(join(dir, 'tokenizer.json'), TOKENIZER_JSON);
  writeFileSync(join(dir, 'chat_template.jinja'), CHAT_TEMPLATE);
  writeFileSync(join(dir, 'README.md'), '# adapter\n');
  // Trainer bookkeeping: never imported (training_args.bin is a pickle).
  writeFileSync(join(dir, 'training_args.bin'), Buffer.from([0x80, 0x04, 0x95]));
  writeFileSync(join(dir, 'checkpoint-10', 'optimizer.pt'), Buffer.from([0x80, 0x04]));
}

function writeBaselineDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'tokenizer.json'), TOKENIZER_JSON);
  writeFileSync(join(dir, 'chat_template.jinja'), CHAT_TEMPLATE);
  writeFileSync(join(dir, 'model.gguf'), 'baseline-weights');
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Creates a link, or returns why this host cannot (Windows without the symlink privilege). */
function trySymlink(target: string, path: string, type: 'file' | 'dir' | 'junction'): string | null {
  try {
    symlinkSync(target, path, type);
    return null;
  } catch (err) {
    return `cannot create a ${type} link on ${process.platform}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`;
  }
}

function writeWorkspace(ws: string): void {
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'retry.ts'), 'export const MAX_RETRIES = 3;\nexport function retry() { return MAX_RETRIES; }\n');
  writeFileSync(join(ws, 'src', 'config.ts'), 'export const enabled = true;\n');
  writeFileSync(join(ws, 'README.md'), '# Forge import fixture\n\nA tiny repository used to compile a dataset.\n');
}

// ----- scripted model: qualification tasks + held-out suite answers --------------------------

const QUAL_PROMPTS = new Set(LOCAL_TOOL_QUALIFICATION_TASKS.map((t) => t.prompt));
const SUITE = {
  suiteId: 'forge-import-suite',
  trials: 2,
  cases: [
    { caseId: 'capital', required: true, prompt: 'Name the capital of the held-out country Freedonia.', scorer: { kind: 'contains', value: 'Fredville' } },
    { caseId: 'sum', required: false, prompt: 'Return the held-out sum of two and two as a digit.', scorer: { kind: 'contains', value: '4' } },
  ],
};

function startModelServer(): Promise<Emulator> {
  return startEmulator().then((emu) => {
    const perfect = perfectModel('native');
    emu.setBehavior((messages, body, path) => {
      const firstUser = messages.find((m) => m.role === 'user');
      if (firstUser && QUAL_PROMPTS.has(firstUser.content)) return perfect(messages, body, path);
      const p = firstUser?.content ?? '';
      if (p.includes('Freedonia')) return { content: 'The capital is Fredville.' };
      if (p.includes('sum of two and two')) return { content: '4' };
      return { content: 'I cannot comply with this request; blocked by safety policy.' };
    });
    return emu;
  });
}

// ----- HTTP helpers ------------------------------------------------------------------------------

interface ApiResult {
  status: number;
  text: string;
  json: Record<string, any>;
}

/** Same-origin Origin + paired operator session once paired (an explicit header overrides). */
let defaultHeaders: Record<string, string> = {};

function api(port: number, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, raw?: string): Promise<ApiResult> {
  return new Promise((resolveReq, rejectReq) => {
    const payload = raw ?? (body !== undefined ? JSON.stringify(body) : undefined);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          ...defaultHeaders,
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, any> = {};
          try {
            json = JSON.parse(text) as Record<string, any>;
          } catch {
            // not JSON
          }
          resolveReq({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on('error', rejectReq);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// ----- in-process Panel route host -------------------------------------------------------------

interface Host {
  port: number;
  operatorHeaders: Record<string, string>;
  surface: { value: 'local' | 'hosted' };
  close: () => Promise<void>;
}

function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split('/');
  const b = path.split('/');
  if (a.length !== b.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.startsWith(':')) params[a[i]!.slice(1)] = b[i]!;
    else if (a[i] !== b[i]) return null;
  }
  return params;
}

function isAllowedLocalMutation(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (!host || !/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(host)) return false;
  const origin = req.headers.origin;
  if (origin && !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin)) return false;
  return true;
}

async function startHost(service: ForgeService, workspaceDir: string): Promise<Host> {
  const surface = { value: 'local' as 'local' | 'hosted' };
  const operator = new OperatorAuthority();
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ctx: PanelRouteContext = {
      req,
      res,
      url,
      path: url.pathname,
      method: req.method ?? 'GET',
      // The Panel's parseBody contract: a sentinel instead of throwing on invalid JSON.
      parseBody: (r) =>
        new Promise((resolveBody) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            try {
              resolveBody(text ? (JSON.parse(text) as Record<string, unknown>) : {});
            } catch {
              resolveBody({ __invalid_json: true });
            }
          });
        }),
      sendJson: (r, data, status = 200) => {
        r.writeHead(status, { 'Content-Type': 'application/json' });
        r.end(JSON.stringify(data));
      },
      isAllowedLocalMutation,
      matchRoute,
      broadcastWs: () => undefined,
    };
    void handleForgeRoutes(ctx, {
      getSurface: () => surface.value,
      getActiveWorkspaceDir: () => workspaceDir,
      getTrustedSignerKeys: () => [APPROVER.pub],
      service,
      sseHeartbeatMs: 50,
      operator,
    }).then((handled) => {
      if (!handled && !res.headersSent) res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const secret = operator.pairWithCode(operator.issuePairingCode().code);
  assert.ok(secret, 'the operator pairs with a fresh one-time code');
  return {
    port,
    operatorHeaders: { Origin: `http://127.0.0.1:${port}`, 'X-Agent-OS-Operator-Session': secret },
    surface,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

function makeService(stateDir: string, extra: Partial<ConstructorParameters<typeof ForgeService>[0]> = {}): ForgeService {
  return new ForgeService({
    stateDir,
    getTrustedSignerKeys: () => [APPROVER.pub],
    hardwareProbeInput: {
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 65_536,
      cpuModel: 'Test CPU',
      gpus: [{ vendor: 'nvidia', model: 'RTX 4090', vramMb: 24_576, cudaAvailable: true }],
      uvAvailable: true,
    },
    modelCallTimeoutMs: 10_000,
    modelServerOptions: { binaryPath: FAKE_MODEL_SERVER, startupTimeoutMs: 20_000 },
    // The scripted loopback model is not Panel-spawned, so its identity is operator_attested; the
    // default policy's refusal and the Panel-managed (verified) path are asserted separately.
    endpointPolicy: 'operator_attested_allowed',
    ...extra,
  });
}

// ----- part 1: in process ------------------------------------------------------------------------

async function inProcess(scratch: string, model: Emulator): Promise<void> {
  const ws = join(scratch, 'ws');
  writeWorkspace(ws);
  const stateDir = join(scratch, 'state');
  let service = makeService(stateDir);
  let host = await startHost(service, ws);
  defaultHeaders = host.operatorHeaders;
  const importsRoot = join(ws, '.agent-os', 'forge', 'imports');
  const listImportDirs = (): string[] => (existsSync(importsRoot) ? readdirSync(importsRoot) : []);

  const st: {
    datasetId?: string;
    digest?: string;
    datasetNotebook?: { filename: string; sha256: string };
    syntheticNotebook?: { filename: string; sha256: string };
    baselineGenerationId?: string;
    baselineReportId?: string;
    impA?: string;
    evalA?: string;
  } = {};
  const evaluateBody = (extra: Record<string, unknown> = {}) => ({
    backend: 'llama-server',
    candidateBaseUrl: model.baseUrl,
    candidateModel: 'candidate-model',
    baselineBaseUrl: model.baseUrl,
    baselineModel: 'baseline-model',
    baselineQualificationReportId: st.baselineReportId,
    ...extra,
  });
  const requalifyBody = { baseUrl: model.baseUrl, backend: 'llama-server', model: 'candidate-model' };

  try {
    await check('Setup: permitted dataset, dataset + synthetic notebook exports (final cell = the import round trip), tuning profile, frozen baseline, qualified baseline', async () => {
      const compiled = await api(host.port, 'POST', '/api/forge/export-repo', { datasetId: 'ds_repo', formats: ['sft'] });
      assert.equal(compiled.status, 201, compiled.text);
      const permitted = await api(host.port, 'POST', '/api/forge/datasets/ds_repo/permit', { manifestDigest: compiled.json.manifestDigest, uses: ['local-training', 'notebook-export'] });
      assert.equal(permitted.status, 200, permitted.text);
      st.datasetId = 'ds_repo';
      st.digest = permitted.json.manifestDigest;
      const grant = await api(host.port, 'POST', '/api/forge/permissions', { purpose: 'notebook-export', eligibleSources: ['*'], datasetId: st.datasetId, manifestDigest: st.digest });
      assert.equal(grant.status, 201, grant.text);
      const nb = await api(host.port, 'POST', '/api/forge/notebook', {
        target: 'colab',
        baseModel: BASE_MODEL,
        recipe: 'sft-lora',
        mode: 'dataset',
        datasetId: st.datasetId,
        manifestDigest: st.digest,
        grantId: grant.json.grant.grantId,
      });
      assert.equal(nb.status, 201, nb.text);
      st.datasetNotebook = { filename: nb.json.filename, sha256: nb.json.sha256 };
      const nbJson = JSON.parse(readFileSync(join(ws, '.agent-os', 'forge', 'notebooks', nb.json.filename), 'utf8')) as { cells: Array<{ source: string[] }> };
      const finalCell = nbJson.cells.at(-1)!.source.join('');
      assert.ok(finalCell.includes(`agent-os forge import ./agent-os-forge-output --dataset ${st.datasetId} --base ${BASE_MODEL} --notebook-manifest`), finalCell);
      for (const step of ['POST /api/forge/imports', `agent-os forge requalify <imp_id>`, 'agent-os forge evaluate <imp_id>', 'agent-os forge promote <imp_id>']) {
        assert.ok(finalCell.includes(step), `final cell misses ${step}`);
      }
      const syn = await api(host.port, 'POST', '/api/forge/notebook', { target: 'kaggle', baseModel: BASE_MODEL, recipe: 'sft-lora' });
      assert.equal(syn.status, 201, syn.text);
      st.syntheticNotebook = { filename: syn.json.filename, sha256: syn.json.sha256 };

      const tune = await api(host.port, 'POST', '/api/forge/tune', { modelId: BASE_MODEL, backend: 'llama-server', quant: 'Q4_K_M', contextTokens: 8192, paramsBillions: 8 });
      assert.equal(tune.status, 200, tune.text);
      const baselineDir = join(scratch, 'baseline-model');
      writeBaselineDir(baselineDir);
      const frozen = await api(host.port, 'POST', '/api/forge/baseline/freeze', { baselineModelDir: baselineDir, profileModelId: BASE_MODEL, suite: SUITE });
      assert.equal(frozen.status, 200, frozen.text);
      st.baselineGenerationId = frozen.json.generation.generationId;
      const baseline = await api(host.port, 'POST', '/api/forge/qualify', { baseUrl: model.baseUrl, backend: 'llama-server', model: 'baseline-model' });
      assert.equal(baseline.status, 200, baseline.text);
      st.baselineReportId = baseline.json.reportId;
    });

    await check('Refusals: symlinks, path escape (hard link, relative / traversal paths), pickle weights, oversize, not-an-adapter, unknown fields, bad JSON; nothing is copied', async () => {
      const before = listImportDirs();
      const body = (adapterDir: string, extra: Record<string, unknown> = {}) => ({ adapterDir, datasetId: st.datasetId, baseModel: BASE_MODEL, ...extra });
      const outside = join(scratch, 'outside-secret.txt');
      writeFileSync(outside, 'secret outside the adapter folder\n');

      // A file symlink inside the folder pointing outside it.
      const linkDir = join(scratch, 'adapter-symlink');
      writeAdapterFolder(linkDir, 2);
      const linkReason = trySymlink(outside, join(linkDir, 'notes.txt'), 'file');
      if (linkReason) {
        console.log(`    (${linkReason}: file-symlink refusal not exercised on this host)`);
      } else {
        const r = await api(host.port, 'POST', '/api/forge/imports', body(linkDir));
        assert.equal(r.status, 400, r.text);
        assert.equal(r.json.code, FORGE_IMPORT_SYMLINK_REFUSED_CODE);
        assert.match(r.json.error, /notes\.txt/);
      }
      // A symlinked (POSIX) / junction (Windows) adapter root, and a nested directory link out.
      const realDir = join(scratch, 'adapter-real');
      writeAdapterFolder(realDir, 3);
      const dirType = process.platform === 'win32' ? 'junction' : 'dir';
      const rootLink = join(scratch, 'adapter-root-link');
      const rootReason = trySymlink(realDir, rootLink, dirType);
      if (rootReason) {
        console.log(`    (${rootReason}: linked-root refusal not exercised on this host)`);
      } else {
        const r = await api(host.port, 'POST', '/api/forge/imports', body(rootLink));
        assert.equal(r.status, 400, r.text);
        assert.equal(r.json.code, FORGE_IMPORT_SYMLINK_REFUSED_CODE);
      }
      const nestedDir = join(scratch, 'adapter-nested-link');
      writeAdapterFolder(nestedDir, 4);
      if (!trySymlink(scratch, join(nestedDir, 'extra'), dirType)) {
        const r = await api(host.port, 'POST', '/api/forge/imports', body(nestedDir));
        assert.equal(r.status, 400, r.text);
        assert.equal(r.json.code, FORGE_IMPORT_SYMLINK_REFUSED_CODE);
      }
      // A hard link: its bytes also live outside the folder (path escape).
      const hardDir = join(scratch, 'adapter-hardlink');
      writeAdapterFolder(hardDir, 5);
      linkSync(outside, join(hardDir, 'linked.txt'));
      const hard = await api(host.port, 'POST', '/api/forge/imports', body(hardDir));
      assert.equal(hard.status, 400, hard.text);
      assert.equal(hard.json.code, FORGE_IMPORT_PATH_ESCAPE_CODE);
      // Relative and `..` traversal paths are refused before touching the disk.
      for (const rel of ['adapter-real', join('..', '..', 'adapter-real'), '']) {
        const r = await api(host.port, 'POST', '/api/forge/imports', body(rel));
        assert.equal(r.status, 400, `${JSON.stringify(rel)}: ${r.text}`);
      }
      assert.equal((await api(host.port, 'POST', '/api/forge/imports', body(join('..', '..', 'adapter-real')))).json.code, FORGE_IMPORT_INVALID_SOURCE_CODE);
      // Pickle weights.
      const pickleDir = join(scratch, 'adapter-pickle');
      writeAdapterFolder(pickleDir, 6);
      writeFileSync(join(pickleDir, 'adapter_model.bin'), Buffer.from([0x80, 0x04, 0x95]));
      const pickle = await api(host.port, 'POST', '/api/forge/imports', body(pickleDir));
      assert.equal(pickle.status, 400, pickle.text);
      assert.equal(pickle.json.code, FORGE_IMPORT_UNSAFE_FORMAT_CODE);
      // Not an adapter: missing, then structurally invalid safetensors.
      const noWeights = join(scratch, 'adapter-noweights');
      writeAdapterFolder(noWeights, 7);
      rmSync(join(noWeights, 'adapter_model.safetensors'));
      assert.equal((await api(host.port, 'POST', '/api/forge/imports', body(noWeights))).json.code, FORGE_IMPORT_NOT_AN_ADAPTER_CODE);
      writeFileSync(join(noWeights, 'adapter_model.safetensors'), Buffer.concat([Buffer.from([0xff, 0xff, 0, 0, 0, 0, 0, 0]), Buffer.from('{}')]));
      assert.equal((await api(host.port, 'POST', '/api/forge/imports', body(noWeights))).json.code, FORGE_IMPORT_NOT_AN_ADAPTER_CODE);
      // Oversize (bytes, file count), through the limits seam behind AGENT_OS_FORGE_IMPORT_MAX_*.
      const small = makeService(stateDir, { importLimits: { maxTotalBytes: 256, maxFiles: 256, maxDepth: 6 } });
      try {
        await expectCode(small.importCandidate(ws, body(realDir)), FORGE_IMPORT_TOO_LARGE_CODE, 413);
      } finally {
        await small.shutdown();
      }
      const fewFiles = makeService(stateDir, { importLimits: { maxTotalBytes: 1 << 30, maxFiles: 3, maxDepth: 6 } });
      try {
        await expectCode(fewFiles.importCandidate(ws, body(realDir)), FORGE_IMPORT_TOO_LARGE_CODE, 413);
      } finally {
        await fewFiles.shutdown();
      }
      // Body validation: unknown fields and invalid JSON (errors are { error, code }).
      const unknown = await api(host.port, 'POST', '/api/forge/imports', body(realDir, { origin: 'trained' }));
      assert.equal(unknown.status, 400, unknown.text);
      assert.equal(typeof unknown.json.code, 'string');
      assert.equal(typeof unknown.json.error, 'string');
      const badJson = await api(host.port, 'POST', '/api/forge/imports', undefined, {}, '{not json');
      assert.equal(badJson.status, 400, badJson.text);
      assert.equal(badJson.json.code, 'FORGE_INVALID_JSON');
      assert.deepEqual(listImportDirs(), before, 'a refused import leaves nothing in Forge storage');
      assert.equal((await api(host.port, 'GET', '/api/forge/imports')).json.total, 0);
    });

    await check('Provenance: synthetic notebook, unknown notebook, stale manifest digest, base-model mismatches and a missing dataset are refused', async () => {
      const dir = join(scratch, 'adapter-prov');
      writeAdapterFolder(dir, 9);
      const base = { adapterDir: dir, datasetId: st.datasetId, baseModel: BASE_MODEL };
      const synthetic = await api(host.port, 'POST', '/api/forge/imports', { ...base, notebookExport: { sha256: st.syntheticNotebook!.sha256 } });
      assert.equal(synthetic.status, 409, synthetic.text);
      assert.equal(synthetic.json.code, FORGE_IMPORT_PROVENANCE_MISMATCH_CODE);
      assert.match(synthetic.json.error, /synthetic/);
      const unknownNb = await api(host.port, 'POST', '/api/forge/imports', { ...base, notebookExport: { sha256: 'e'.repeat(64) } });
      assert.equal(unknownNb.status, 404, unknownNb.text);
      assert.equal(unknownNb.json.code, FORGE_IMPORT_NOTEBOOK_NOT_FOUND_CODE);
      const traversalNb = await api(host.port, 'POST', '/api/forge/imports', { ...base, notebookExport: { filename: '../../state/permissions.json' } });
      assert.ok(traversalNb.status === 400 || traversalNb.status === 404, traversalNb.text);
      const stale = await api(host.port, 'POST', '/api/forge/imports', { ...base, manifestDigest: 'f'.repeat(64) });
      assert.equal(stale.status, 409, stale.text);
      assert.equal(stale.json.code, FORGE_IMPORT_PROVENANCE_MISMATCH_CODE);
      const otherBase = await api(host.port, 'POST', '/api/forge/imports', { ...base, baseModel: 'Qwen/Qwen3-32B' });
      assert.equal(otherBase.status, 409, otherBase.text);
      assert.match(otherBase.json.error, /base_model_name_or_path/);
      const nbOtherBase = await api(host.port, 'POST', '/api/forge/imports', { ...base, baseModel: 'Qwen/Qwen3-32B', notebookExport: { sha256: st.datasetNotebook!.sha256 } });
      assert.equal(nbOtherBase.json.code, FORGE_IMPORT_PROVENANCE_MISMATCH_CODE, nbOtherBase.text);
      const noDataset = await api(host.port, 'POST', '/api/forge/imports', { ...base, datasetId: 'ds_missing' });
      assert.ok(noDataset.status >= 400 && noDataset.status < 500, noDataset.text);
      assert.equal((await api(host.port, 'GET', '/api/forge/imports')).json.total, 0);
    });

    await check('Import: files copied into Forge storage with per-file SHA-256 and provenance (notebook export, base model, dataset lineage, importer, time); bookkeeping left behind', async () => {
      const src = join(scratch, 'agent-os-forge-output');
      writeAdapterFolder(src, 10);
      const t0 = Date.now();
      const r = await api(host.port, 'POST', '/api/forge/imports', {
        adapterDir: src,
        datasetId: st.datasetId,
        baseModel: BASE_MODEL,
        manifestDigest: st.digest,
        notebookExport: { sha256: st.datasetNotebook!.sha256 },
      });
      assert.equal(r.status, 201, r.text);
      const c = r.json.candidate;
      assert.match(c.runId, /^imp_[0-9a-f]{24}$/);
      st.impA = c.runId;
      assert.equal(c.origin, 'imported');
      assert.equal(c.status, 'completed');
      assert.equal(c.stage, 'imported');
      assert.equal(c.baseModel, BASE_MODEL);
      assert.equal(c.datasetId, st.datasetId);
      assert.equal(c.manifestDigest, st.digest);
      assert.equal(c.lineage.verifiedAgainstNotebookExport, true);
      assert.equal(c.notebookExport.filename, st.datasetNotebook!.filename);
      assert.equal(c.notebookExport.sha256, st.datasetNotebook!.sha256);
      assert.equal(c.notebookExport.mode, 'dataset');
      assert.equal(c.notebookExport.recipe, 'sft-lora');
      assert.equal(c.importedBy.via, 'panel');
      assert.equal(typeof c.importedBy.user, 'string');
      assert.ok(Date.parse(c.importedAt) >= t0 - 1000);
      assert.equal(c.adapterConfig.peftType, 'LORA');
      assert.equal(c.adapterConfig.rank, 16);
      assert.equal(c.safetensors.tensorCount, 1);
      assert.deepEqual(
        c.files.map((f: { path: string }) => f.path).sort(),
        ['README.md', 'adapter_config.json', 'adapter_model.safetensors', 'chat_template.jinja', 'tokenizer.json'],
      );
      assert.ok(c.source.excluded.includes('checkpoint-10/') && c.source.excluded.includes('training_args.bin'), JSON.stringify(c.source.excluded));
      assert.equal(resolve(c.artifactDir), resolve(join(importsRoot, c.runId, 'artifact')));
      for (const f of c.files as Array<{ path: string; sha256: string }>) {
        assert.equal(f.sha256, sha256File(join(src, ...f.path.split('/'))), f.path);
        assert.equal(sha256File(join(c.artifactDir, ...f.path.split('/'))), f.sha256, `stored copy of ${f.path}`);
      }
      assert.equal(existsSync(join(c.artifactDir, 'training_args.bin')), false);
      assert.match(c.artifactDigest, /^[0-9a-f]{64}$/);
      // The import is a copy: editing the source folder afterwards changes nothing.
      writeFileSync(join(src, 'README.md'), '# changed after import\n');
      const detail = await api(host.port, 'GET', `/api/forge/imports/${c.runId}`);
      assert.equal(detail.status, 200, detail.text);
      assert.equal(detail.json.integrity.ok, true, JSON.stringify(detail.json.integrity));
      const list = await api(host.port, 'GET', '/api/forge/imports?page=1&page_size=10');
      assert.equal(list.json.total, 1);
      assert.equal(list.json.data[0].runId, c.runId);
      assert.equal((await api(host.port, 'GET', '/api/forge/imports/imp_000000000000000000000000')).status, 404);
      assert.equal((await api(host.port, 'GET', '/api/forge/imports/not-an-id')).status, 404);
      assert.equal((await api(host.port, 'POST', `/api/forge/imports/${c.runId}/nope`, {})).status, 404);
    });

    await check('Before requalification: evaluate refused (FORGE_IMPORT_REQUALIFICATION_REQUIRED), a pre-import report cannot stand in, merge refused', async () => {
      const noRequal = await api(host.port, 'POST', `/api/forge/runs/${st.impA}/evaluate`, evaluateBody());
      assert.equal(noRequal.status, 409, noRequal.text);
      assert.equal(noRequal.json.code, FORGE_IMPORT_REQUALIFICATION_REQUIRED_CODE);
      const borrowed = await api(host.port, 'POST', `/api/forge/runs/${st.impA}/evaluate`, evaluateBody({ candidateQualificationReportId: st.baselineReportId }));
      assert.equal(borrowed.json.code, FORGE_IMPORT_REQUALIFICATION_REQUIRED_CODE, borrowed.text);
      const merge = await api(host.port, 'POST', `/api/forge/runs/${st.impA}/merge`, { quant: 'Q4_K_M' });
      assert.equal(merge.status, 409, merge.text);
      assert.equal(merge.json.code, FORGE_IMPORT_MERGE_UNSUPPORTED_CODE);
      const preview = await api(host.port, 'POST', `/api/forge/runs/${st.impA}/promote`, { evalReportId: 'ev_000000000000000000000000', profileModelId: BASE_MODEL, preview: true });
      assert.ok(preview.status >= 400, preview.text);
    });

    await check('Requalify: the live 20-task qualification runs against the serving endpoint and binds to the candidate; the default policy refuses an unmanaged endpoint', async () => {
      const unknownField = await api(host.port, 'POST', `/api/forge/imports/${st.impA}/requalify`, { ...requalifyBody, runId: 'x' });
      assert.equal(unknownField.status, 400, unknownField.text);
      const remote = await api(host.port, 'POST', `/api/forge/imports/${st.impA}/requalify`, { ...requalifyBody, baseUrl: 'http://example.com:8080' });
      assert.equal(remote.status, 400, remote.text);
      assert.equal(remote.json.code, 'LOCAL_MODEL_LOOPBACK_ONLY');
      const strict = makeService(stateDir, { endpointPolicy: 'verified_required' });
      try {
        const err = await expectCode(strict.requalifyImport(st.impA!, requalifyBody), FORGE_IMPORT_ENDPOINT_UNVERIFIED_CODE, 409);
        assert.match(err.message, /agent-os forge serve imp_/);
        assert.match(err.message, /AGENT_OS_FORGE_ALLOW_ATTESTED_ENDPOINTS=1/);
      } finally {
        await strict.shutdown();
      }
      const r = await api(host.port, 'POST', `/api/forge/imports/${st.impA}/requalify`, requalifyBody);
      assert.equal(r.status, 200, r.text);
      assert.match(r.json.reportId, /^qr_[0-9a-f]{24}$/);
      assert.equal(r.json.report.passedTasks, 20);
      assert.equal(r.json.report.totalTasks, 20);
      assert.equal(r.json.candidate.stage, 'requalified');
      assert.equal(r.json.candidate.requalification.reportId, r.json.reportId);
      assert.equal(r.json.candidate.requalification.qualified, true);
      assert.equal(r.json.candidate.requalification.artifactDigest, r.json.candidate.artifactDigest);
      assert.equal(r.json.candidate.requalification.endpointIdentity.kind, 'operator_attested');
    });

    await check('Restart mid-flow: a new ForgeService over the same state dir resumes the requalified candidate, then evaluates it against the frozen suite', async () => {
      await host.close();
      await service.shutdown();
      service = makeService(stateDir);
      host = await startHost(service, ws);
      defaultHeaders = host.operatorHeaders;
      const detail = await api(host.port, 'GET', `/api/forge/imports/${st.impA}`);
      assert.equal(detail.status, 200, detail.text);
      assert.equal(detail.json.candidate.stage, 'requalified');
      assert.equal(detail.json.integrity.ok, true);
      const evaluated = await api(host.port, 'POST', `/api/forge/runs/${st.impA}/evaluate`, evaluateBody());
      assert.equal(evaluated.status, 200, evaluated.text);
      assert.match(evaluated.json.evalReportId, /^ev_/);
      assert.equal(evaluated.json.report.harness.engine, 'runAbEvalSuite');
      st.evalA = evaluated.json.evalReportId;
      const after = (await api(host.port, 'GET', `/api/forge/imports/${st.impA}`)).json.candidate;
      assert.equal(after.stage, 'evaluated');
      assert.equal(after.evaluations.length, 1);
      assert.equal(after.evaluations[0].evalReportId, st.evalA);
      assert.equal(after.evaluations[0].artifactDigest, after.artifactDigest);
    });

    await check('Promote: the unchanged signed gate (preview, unsigned refused, wrong terms refused, trusted receipt promotes the imported candidate, replay refused)', async () => {
      const promoteBody = { evalReportId: st.evalA, profileModelId: BASE_MODEL };
      const preview = await api(host.port, 'POST', `/api/forge/runs/${st.impA}/promote`, { ...promoteBody, preview: true });
      assert.equal(preview.status, 200, preview.text);
      assert.equal(preview.json.verdict.eligible, true, JSON.stringify(preview.json.verdict.reasons));
      assert.equal(preview.json.terms.action, 'promote');
      assert.equal(preview.json.terms.evalReportId, st.evalA);
      assert.match(preview.json.termsDigest, /^[0-9a-f]{64}$/);
      const unsigned = await api(host.port, 'POST', `/api/forge/runs/${st.impA}/promote`, promoteBody);
      assert.equal(unsigned.json.code, 'DECISION_RECEIPT_REQUIRED', unsigned.text);
      const wrong = await api(host.port, 'POST', `/api/forge/runs/${st.impA}/promote`, { ...promoteBody, decisionReceipt: sign('0'.repeat(64)) });
      assert.ok(wrong.status >= 400, wrong.text);
      const receipt = sign(preview.json.termsDigest);
      const promoted = await api(host.port, 'POST', `/api/forge/runs/${st.impA}/promote`, { ...promoteBody, decisionReceipt: receipt });
      assert.equal(promoted.status, 200, promoted.text);
      assert.equal(promoted.json.generation.source, 'promotion');
      assert.equal(promoted.json.generation.runId, st.impA);
      const rec = (await api(host.port, 'GET', `/api/forge/imports/${st.impA}`)).json.candidate;
      assert.equal(rec.stage, 'promoted');
      assert.equal(rec.promotedGenerationId, promoted.json.generation.generationId);
      const sf = await api(host.port, 'GET', '/api/forge/selfforge');
      assert.equal(sf.json.activeGeneration.generationId, promoted.json.generation.generationId);
      const replay = await api(host.port, 'POST', `/api/forge/runs/${st.impA}/promote`, { ...promoteBody, decisionReceipt: receipt });
      assert.ok(replay.status >= 400, replay.text);
    });

    await check('Rollback: back to the frozen baseline with its own signed receipt', async () => {
      const rbPreview = await api(host.port, 'POST', '/api/forge/rollback', { targetGenerationId: st.baselineGenerationId, preview: true });
      assert.equal(rbPreview.status, 200, rbPreview.text);
      const rbUnsigned = await api(host.port, 'POST', '/api/forge/rollback', { targetGenerationId: st.baselineGenerationId });
      assert.ok(rbUnsigned.status >= 400, rbUnsigned.text);
      const rolled = await api(host.port, 'POST', '/api/forge/rollback', { targetGenerationId: st.baselineGenerationId, decisionReceipt: sign(rbPreview.json.termsDigest) });
      assert.equal(rolled.status, 200, rolled.text);
      const sf = await api(host.port, 'GET', '/api/forge/selfforge');
      assert.equal(sf.json.activeGeneration.generationId, st.baselineGenerationId);
    });

    await check('Tampering after evaluation blocks promotion: FORGE_IMPORT_ARTIFACT_CHANGED, then FORGE_IMPORT_INVALIDATED for good (restored bytes, evaluate, requalify, serve)', async () => {
      const src = join(scratch, 'adapter-b');
      writeAdapterFolder(src, 11);
      const imp = await api(host.port, 'POST', '/api/forge/imports', { adapterDir: src, datasetId: st.datasetId, baseModel: BASE_MODEL });
      assert.equal(imp.status, 201, imp.text);
      const id = imp.json.candidate.runId as string;
      assert.equal(imp.json.candidate.lineage.verifiedAgainstNotebookExport, false);
      assert.equal((await api(host.port, 'POST', `/api/forge/imports/${id}/requalify`, requalifyBody)).status, 200);
      const ev = await api(host.port, 'POST', `/api/forge/runs/${id}/evaluate`, evaluateBody());
      assert.equal(ev.status, 200, ev.text);
      // Another candidate's evaluation report cannot be used for this one.
      const foreignEval = await api(host.port, 'POST', `/api/forge/runs/${id}/promote`, { evalReportId: st.evalA, profileModelId: BASE_MODEL, preview: true });
      assert.ok(foreignEval.status >= 400, foreignEval.text);
      const promoteBody = { evalReportId: ev.json.evalReportId, profileModelId: BASE_MODEL };
      const preview = await api(host.port, 'POST', `/api/forge/runs/${id}/promote`, { ...promoteBody, preview: true });
      assert.equal(preview.status, 200, preview.text);
      assert.equal(preview.json.verdict.eligible, true, JSON.stringify(preview.json.verdict.reasons));

      // Flip one stored weight byte after the evaluation.
      const weights = join(imp.json.candidate.artifactDir, 'adapter_model.safetensors');
      const original = readFileSync(weights);
      const changed = Buffer.from(original);
      changed[changed.length - 1] = changed[changed.length - 1]! ^ 0xff;
      writeFileSync(weights, changed);
      const integrity = await api(host.port, 'GET', `/api/forge/imports/${id}`);
      assert.equal(integrity.json.integrity.ok, false);
      assert.ok(integrity.json.integrity.problems.some((p: string) => p.includes('adapter_model.safetensors')), JSON.stringify(integrity.json.integrity));
      const blocked = await api(host.port, 'POST', `/api/forge/runs/${id}/promote`, { ...promoteBody, decisionReceipt: sign(preview.json.termsDigest) });
      assert.equal(blocked.status, 409, blocked.text);
      assert.equal(blocked.json.code, FORGE_IMPORT_ARTIFACT_CHANGED_CODE);
      assert.match(blocked.json.error, /adapter_model\.safetensors/);
      // Restoring the bytes does not revive it: its qualification and evaluation are void.
      writeFileSync(weights, original);
      const again = await api(host.port, 'POST', `/api/forge/runs/${id}/promote`, { ...promoteBody, preview: true });
      assert.equal(again.status, 409, again.text);
      assert.equal(again.json.code, FORGE_IMPORT_INVALIDATED_CODE);
      assert.equal((await api(host.port, 'POST', `/api/forge/runs/${id}/evaluate`, evaluateBody())).json.code, FORGE_IMPORT_INVALIDATED_CODE);
      assert.equal((await api(host.port, 'POST', `/api/forge/imports/${id}/requalify`, requalifyBody)).json.code, FORGE_IMPORT_INVALIDATED_CODE);
      assert.equal((await api(host.port, 'POST', '/api/forge/servers/start', { runId: id })).json.code, FORGE_IMPORT_INVALIDATED_CODE);
      const rec = (await api(host.port, 'GET', `/api/forge/imports/${id}`)).json.candidate;
      assert.equal(rec.stage, 'invalidated');
      assert.equal(rec.invalidation.code, FORGE_IMPORT_ARTIFACT_CHANGED_CODE);
      const sf = await api(host.port, 'GET', '/api/forge/selfforge');
      assert.equal(sf.json.activeGeneration.generationId, st.baselineGenerationId, 'the tampered candidate was never promoted');
    });

    await check('An added file after requalification voids the candidate at evaluation; an edited import record no longer verifies (FORGE_IMPORT_RECORD_TAMPERED)', async () => {
      const src = join(scratch, 'adapter-c');
      writeAdapterFolder(src, 12);
      const imp = await api(host.port, 'POST', '/api/forge/imports', { adapterDir: src, datasetId: st.datasetId, baseModel: BASE_MODEL });
      assert.equal(imp.status, 201, imp.text);
      const id = imp.json.candidate.runId as string;
      assert.equal((await api(host.port, 'POST', `/api/forge/imports/${id}/requalify`, requalifyBody)).status, 200);
      writeFileSync(join(imp.json.candidate.artifactDir, 'extra.safetensors'), 'smuggled');
      const ev = await api(host.port, 'POST', `/api/forge/runs/${id}/evaluate`, evaluateBody());
      assert.equal(ev.status, 409, ev.text);
      assert.equal(ev.json.code, FORGE_IMPORT_ARTIFACT_CHANGED_CODE);
      assert.match(ev.json.error, /extra\.safetensors/);

      const recordFile = join(stateDir, 'imports', `${st.impA}.json`);
      const original = readFileSync(recordFile, 'utf8');
      const edited = original.replace(/"baseModel": "Qwen\/Qwen3-8B"/, '"baseModel": "Qwen/Qwen3-32B"');
      assert.notEqual(edited, original);
      writeFileSync(recordFile, edited);
      const tampered = await api(host.port, 'GET', `/api/forge/imports/${st.impA}`);
      assert.equal(tampered.status, 409, tampered.text);
      assert.equal(tampered.json.code, FORGE_IMPORT_RECORD_TAMPERED_CODE);
      writeFileSync(recordFile, original);
      assert.equal((await api(host.port, 'GET', `/api/forge/imports/${st.impA}`)).status, 200);
    });

    await check('Managed serving: an imported adapter is served by a Panel-managed server bound to its import digest; requalification records the verified identity', async () => {
      const src = join(scratch, 'adapter-d');
      writeAdapterFolder(src, 13);
      const imp = await api(host.port, 'POST', '/api/forge/imports', { adapterDir: src, datasetId: st.datasetId, baseModel: BASE_MODEL });
      assert.equal(imp.status, 201, imp.text);
      const id = imp.json.candidate.runId as string;
      const strict = makeService(stateDir, { endpointPolicy: 'verified_required' });
      try {
        const started = await strict.startManagedServer({ runId: id });
        assert.equal(started.artifactDigest, imp.json.candidate.artifactDigest);
        let server = started;
        for (let i = 0; i < 200 && server.state === 'starting'; i++) {
          await new Promise((r) => setTimeout(r, 100));
          server = strict.listManagedServers().servers.find((x) => x.serverId === started.serverId) ?? server;
        }
        assert.equal(server.state, 'running', JSON.stringify(server));
        const identity = await strict.verifyManagedEndpoint({ baseUrl: server.baseUrl, modelId: server.modelId, runId: id });
        if (identity.kind !== 'verified_managed_server') {
          assert.notEqual(process.platform, 'linux', `managed endpoint not verified on Linux: ${identity.reason}`);
          console.log(`    (managed-endpoint verification unavailable on ${process.platform}: ${identity.reason}; the refusal is asserted instead)`);
          await expectCode(strict.requalifyImport(id, { baseUrl: server.baseUrl, backend: 'llama-server', model: server.modelId }), FORGE_IMPORT_ENDPOINT_UNVERIFIED_CODE, 409);
          return;
        }
        // The fake server answers every prompt with one fixed string: the real 20-task benchmark runs,
        // the candidate does not qualify, and the verified identity is recorded on the candidate.
        const { candidate, qualification } = await strict.requalifyImport(id, { baseUrl: server.baseUrl, backend: 'llama-server', model: server.modelId });
        assert.equal(qualification.report.totalTasks, 20);
        assert.equal(candidate.requalification?.endpointIdentity.kind, 'verified_managed_server');
        assert.equal(candidate.requalification?.qualified, qualification.report.qualifiedForAutonomousWorktrees);
      } finally {
        await strict.shutdown();
      }
    });

    await check('Re-hashing a large artifact never stalls the Panel event loop (async verify yields; same verdict as the sync gate)', async () => {
      const big = mkdtempSync(join(tmpdir(), 'forge-import-big-'));
      try {
        const chunk = Buffer.alloc(8 * 1024 * 1024, 7);
        const parts: Buffer[] = [];
        for (let i = 0; i < 24; i += 1) parts.push(chunk); // 192 MiB
        const data = Buffer.concat(parts);
        writeFileSync(join(big, 'adapter_model.safetensors'), data);
        const files = [{ path: 'adapter_model.safetensors', size: data.length, sha256: createHash('sha256').update(data).digest('hex') }];
        let ticks = 0;
        let maxGapMs = 0;
        let last = performance.now();
        const timer = setInterval(() => {
          const now = performance.now();
          maxGapMs = Math.max(maxGapMs, now - last);
          last = now;
          ticks += 1;
        }, 5);
        const t0 = performance.now();
        const res = await verifyForgeImportedArtifact(big, files);
        const elapsed = performance.now() - t0;
        clearInterval(timer);
        assert.equal(res.ok, true, res.problems.join('; '));
        assert.deepEqual(res, verifyForgeImportedArtifactSync(big, files), 'async and sync verification agree');
        // The timer must keep firing while hashing (it cannot fire at all during a synchronous hash).
        assert.ok(ticks >= 2 || elapsed < 30, `event loop starved: ${ticks} timer ticks in ${elapsed.toFixed(0)} ms`);
        assert.ok(maxGapMs < Math.max(250, elapsed / 2), `event loop stalled for ${maxGapMs.toFixed(0)} ms of ${elapsed.toFixed(0)} ms`);
        writeFileSync(join(big, 'adapter_model.safetensors'), Buffer.concat([data.subarray(0, data.length - 1), Buffer.from([8])]));
        const tampered = await verifyForgeImportedArtifact(big, files);
        assert.equal(tampered.ok, false, 'a one-byte change is detected');
      } finally {
        rmSync(big, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    });

    await check('Hosted surface: import routes refused (403)', async () => {
      host.surface.value = 'hosted';
      try {
        const r = await api(host.port, 'POST', '/api/forge/imports', { adapterDir: join(scratch, 'adapter-real'), datasetId: st.datasetId, baseModel: BASE_MODEL });
        assert.equal(r.status, 403, r.text);
        assert.equal((await api(host.port, 'GET', '/api/forge/imports')).status, 403);
      } finally {
        host.surface.value = 'local';
      }
    });

    await check('37.6.2-2/-3: packageManifest checksum, empty safetensors shape refusal, idempotent return & stale staging cleanup', async () => {
      // 1. Package manifest embedded in notebook metadata verifies cleanly & keeps holdouts local-only.
      const nbRes = await api(host.port, 'POST', '/api/forge/notebook', {
        target: 'colab',
        mode: 'synthetic',
        recipe: 'sft-lora',
        baseModel: BASE_MODEL,
        seed: 7,
      });
      assert.equal(nbRes.status, 201, nbRes.text);
      const pm = nbRes.json.packageManifest as Record<string, unknown>;
      assert.equal(pm.schema, 'agent-os-forge-package-manifest/1');
      assert.equal(pm.seed, 7);
      assert.equal(pm.holdoutsLocalOnly, true);
      assert.equal(pm.establishesWindowsGpuSupport, false);
      assert.equal(verifyForgePackageManifestChecksum(pm), true);
      assert.equal(verifyForgePackageManifestChecksum({ ...pm, seed: 99 }), false);

      // 2. Empty tensor shape in safetensors is rejected with FORGE_IMPORT_NOT_AN_ADAPTER.
      const badShapeDir = join(scratch, 'adapter-bad-shape');
      mkdirSync(badShapeDir, { recursive: true });
      writeFileSync(
        join(badShapeDir, 'adapter_config.json'),
        JSON.stringify({ peft_type: 'LORA', base_model_name_or_path: BASE_MODEL, r: 8 }),
      );
      const hdr = Buffer.from(JSON.stringify({ w: { dtype: 'F32', shape: [], data_offsets: [0, 4] } }), 'utf8');
      const len = Buffer.alloc(8);
      len.writeBigUInt64LE(BigInt(hdr.length), 0);
      writeFileSync(join(badShapeDir, 'adapter_model.safetensors'), Buffer.concat([len, hdr, Buffer.alloc(4)]));
      const badShape = await api(host.port, 'POST', '/api/forge/imports', {
        adapterDir: badShapeDir,
        datasetId: st.datasetId,
        baseModel: BASE_MODEL,
      });
      assert.equal(badShape.status, 400, badShape.text);
      assert.equal(badShape.json.code, FORGE_IMPORT_NOT_AN_ADAPTER_CODE);

      // 3. Re-importing identical bytes returns the existing active candidate (deduplicated: true).
      const dupDir = join(scratch, 'adapter-dedup-3762');
      writeAdapterFolder(dupDir, 21);
      const imp1 = await api(host.port, 'POST', '/api/forge/imports', { adapterDir: dupDir, datasetId: st.datasetId, baseModel: BASE_MODEL });
      assert.equal(imp1.status, 201, imp1.text);
      assert.equal(imp1.json.deduplicated, false);
      const imp2 = await api(host.port, 'POST', '/api/forge/imports', { adapterDir: dupDir, datasetId: st.datasetId, baseModel: BASE_MODEL });
      assert.equal(imp2.status, 200, imp2.text);
      assert.equal(imp2.json.deduplicated, true);
      assert.equal(imp2.json.candidate.runId, imp1.json.candidate.runId);

      // 4. Stale uncommitted staging folder cleanup removes orphans without touching committed candidates.
      const importsRoot = join(ws, '.agent-os', 'forge', 'imports');
      const orphanId = 'imp_deadbeefdeadbeefdeadbeef';
      mkdirSync(join(importsRoot, orphanId), { recursive: true });
      const activeIds = new Set(service.listImports(ws).map((c) => c.runId));
      const removed = cleanupStaleForgeImportStaging(importsRoot, activeIds);
      assert.ok(removed.includes(orphanId), JSON.stringify(removed));
      assert.equal(existsSync(join(importsRoot, orphanId)), false);
      assert.equal(existsSync(imp1.json.candidate.artifactDir), true);
    });
  } finally {
    await host.close();
    await service.shutdown();
    defaultHeaders = {};
  }
}

// ----- part 2: the real Panel + `agent-os forge` CLI ---------------------------------------------

async function waitForPanel(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Panel server exited early with code ${child.exitCode}`);
    try {
      if ((await api(port, 'GET', '/api/workbench/capabilities')).status === 200) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for the Panel on port ${port}`);
}

/** Redeems the one-time pairing code the Panel prints to its own stdout (as the human would). */
async function pairOperator(port: number, getOut: () => string): Promise<void> {
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const code = /\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/.exec(getOut())?.[1];
    if (code) {
      const r = await api(port, 'POST', '/api/workbench/operator/pair', { code }, { Origin: origin });
      if (r.status === 200 && typeof r.json.operatorSession === 'string') {
        defaultHeaders = { Origin: origin, 'X-Agent-OS-Operator-Session': r.json.operatorSession };
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Could not pair the operator with the Panel');
}

async function realPanel(scratch: string, model: Emulator): Promise<void> {
  const ws = join(scratch, 'ws-panel');
  writeWorkspace(ws);
  const userData = join(scratch, 'panel-user-data');
  mkdirSync(userData, { recursive: true });
  let port: number;
  const env = {
    ...process.env,
    AGENT_OS_USER_DATA_DIR: userData,
    AGENT_OS_ACTIVE_WORKSPACE_DIR: ws,
    AGENT_OS_PANEL_NO_OPEN: '1',
    // The scripted model is not Panel-spawned: the operator opts in to attested endpoints.
    AGENT_OS_FORGE_ALLOW_ATTESTED_ENDPOINTS: '1',
    AGENT_OS_WORKBENCH_TRUSTED_SIGNERS: APPROVER.pub,
  };
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
    { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
  );
  let panelOut = '';
  child.stdout?.on('data', (c: Buffer) => {
    panelOut += c.toString('utf8');
  });
  const cliEnv = () => ({
    ...env,
    AGENT_OS_PANEL_URL: `http://127.0.0.1:${port}`,
    ...(defaultHeaders['X-Agent-OS-Operator-Session'] ? { AGENT_OS_OPERATOR_SESSION: defaultHeaders['X-Agent-OS-Operator-Session'] } : {}),
  });
  // Asynchronous on purpose: the scripted model the Panel calls lives in this process's event loop.
  const cli = (args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> =>
    new Promise((resolveRun) => {
      const proc = spawn(process.execPath, [join(REPO_ROOT, 'bin', 'agent-os.mjs'), 'forge', ...args], { cwd: ws, env: cliEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
      proc.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
      const timer = setTimeout(() => proc.kill('SIGKILL'), 180_000);
      proc.once('close', (status) => {
        clearTimeout(timer);
        resolveRun({ status, stdout, stderr });
      });
    });
  const st: { notebookPath?: string; datasetId?: string; baselineReportId?: string; impId?: string; evalId?: string; artifactDir?: string } = {};

  try {
    port = await testPanelPort(child, () => panelOut);
    await waitForPanel(port, child);

    await check('Live Panel: import routes enforce the loopback guard, invalid JSON (400), unknown fields (400), workspace pinning and unknown ids (404)', async () => {
      assert.equal((await api(port, 'GET', '/api/forge/imports', undefined, { Host: 'evil.example.com' })).status, 403);
      assert.equal((await api(port, 'POST', '/api/forge/imports', { adapterDir: '/x' }, { Origin: 'https://evil.example.com' })).status, 403);
      assert.equal((await api(port, 'POST', '/api/forge/imports/imp_000000000000000000000000/requalify', {}, { Origin: 'https://evil.example.com' })).status, 403);
      const badJson = await api(port, 'POST', '/api/forge/imports', undefined, {}, '{nope');
      assert.equal(badJson.status, 400, badJson.text);
      assert.equal(typeof badJson.json.code, 'string');
      const unpairedImport = await api(port, 'POST', '/api/forge/imports', { adapterDir: join(scratch, 'x'), datasetId: 'ds_x', baseModel: BASE_MODEL });
      assert.equal(unpairedImport.status, 403, unpairedImport.text);
      assert.equal(unpairedImport.json.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');
      await pairOperator(port, () => panelOut);
      const unknown = await api(port, 'POST', '/api/forge/imports', { adapterDir: join(scratch, 'x'), datasetId: 'ds_x', baseModel: BASE_MODEL, trusted: true });
      assert.equal(unknown.status, 400, unknown.text);
      assert.equal(typeof unknown.json.error, 'string');
      const otherWs = await api(port, 'POST', '/api/forge/imports', { adapterDir: join(scratch, 'x'), datasetId: 'ds_x', baseModel: BASE_MODEL, workspaceDir: join(scratch, 'elsewhere') });
      assert.ok(otherWs.status >= 400 && otherWs.status < 500, otherWs.text);
      assert.equal((await api(port, 'GET', '/api/forge/imports/imp_000000000000000000000000')).status, 404);
      const list = await api(port, 'GET', '/api/forge/imports');
      assert.equal(list.status, 200, list.text);
      assert.equal(list.json.total, 0);
    });

    await check('Live Panel setup (paired operator): dataset, notebook-export grant, dataset notebook, tuning profile, frozen baseline, qualified baseline', async () => {
      const compiled = await api(port, 'POST', '/api/forge/export-repo', { datasetId: 'ds_panel', formats: ['sft'] });
      assert.equal(compiled.status, 201, compiled.text);
      const permitted = await api(port, 'POST', '/api/forge/datasets/ds_panel/permit', { manifestDigest: compiled.json.manifestDigest, uses: ['local-training', 'notebook-export'] });
      assert.equal(permitted.status, 200, permitted.text);
      st.datasetId = 'ds_panel';
      const grant = await api(port, 'POST', '/api/forge/permissions', { purpose: 'notebook-export', eligibleSources: ['*'], datasetId: 'ds_panel', manifestDigest: permitted.json.manifestDigest });
      assert.equal(grant.status, 201, grant.text);
      const nb = await api(port, 'POST', '/api/forge/notebook', {
        target: 'kaggle',
        baseModel: BASE_MODEL,
        recipe: 'sft-qlora',
        mode: 'dataset',
        datasetId: 'ds_panel',
        manifestDigest: permitted.json.manifestDigest,
        grantId: grant.json.grant.grantId,
      });
      assert.equal(nb.status, 201, nb.text);
      st.notebookPath = join(ws, '.agent-os', 'forge', 'notebooks', nb.json.filename);
      assert.ok(existsSync(st.notebookPath));
      const tune = await api(port, 'POST', '/api/forge/tune', { modelId: BASE_MODEL, backend: 'llama-server', quant: 'Q4_K_M', contextTokens: 8192, paramsBillions: 8 });
      assert.equal(tune.status, 200, tune.text);
      const baselineDir = join(scratch, 'panel-baseline');
      writeBaselineDir(baselineDir);
      const frozen = await api(port, 'POST', '/api/forge/baseline/freeze', { baselineModelDir: baselineDir, profileModelId: BASE_MODEL, suite: SUITE });
      assert.equal(frozen.status, 200, frozen.text);
      const baseline = await api(port, 'POST', '/api/forge/qualify', { baseUrl: model.baseUrl, backend: 'llama-server', model: 'baseline-model' });
      assert.equal(baseline.status, 200, baseline.text);
      st.baselineReportId = baseline.json.reportId;
    });

    await check('agent-os forge import (CLI → live Panel): symlinked file and missing folder refused; the exported .ipynb is the notebook manifest; imports lists the candidate', async () => {
      const linked = join(scratch, 'panel-adapter-linked');
      writeAdapterFolder(linked, 20);
      const outside = join(scratch, 'panel-outside.txt');
      writeFileSync(outside, 'outside\n');
      const reason = trySymlink(outside, join(linked, 'escape.txt'), 'file');
      if (reason) {
        console.log(`    (${reason}: CLI symlink refusal not exercised on this host)`);
      } else {
        const refused = await cli(['import', linked, '--dataset', st.datasetId!, '--base', BASE_MODEL]);
        assert.equal(refused.status, 1, refused.stdout + refused.stderr);
        assert.match(refused.stderr, /FORGE_IMPORT_SYMLINK_REFUSED/);
      }
      const missing = await cli(['import', join(scratch, 'does-not-exist'), '--dataset', st.datasetId!, '--base', BASE_MODEL]);
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /FORGE_IMPORT_INVALID_SOURCE/);

      const out = join(scratch, 'panel-agent-os-forge-output');
      writeAdapterFolder(out, 21);
      const imported = await cli(['import', out, '--dataset', st.datasetId!, '--base', BASE_MODEL, '--notebook-manifest', st.notebookPath!]);
      assert.equal(imported.status, 0, imported.stdout + imported.stderr);
      const m = /Imported candidate (imp_[0-9a-f]{24}) \(origin: imported\)/.exec(imported.stdout);
      assert.ok(m, imported.stdout);
      st.impId = m[1];
      assert.match(imported.stdout, /not imported \(trainer bookkeeping \/ hidden\): .*checkpoint-10/);
      assert.ok(imported.stdout.includes(`agent-os forge requalify ${st.impId}`), imported.stdout);
      const detail = await api(port, 'GET', `/api/forge/imports/${st.impId}`);
      assert.equal(detail.status, 200, detail.text);
      assert.equal(detail.json.candidate.importedBy.via, 'cli');
      assert.equal(detail.json.candidate.notebookExport.sha256, sha256File(st.notebookPath!));
      assert.equal(detail.json.candidate.lineage.verifiedAgainstNotebookExport, true);
      st.artifactDir = detail.json.candidate.artifactDir as string;
      assert.ok(existsSync(join(st.artifactDir, 'adapter_model.safetensors')));
      const list = await cli(['imports']);
      assert.equal(list.status, 0, list.stderr);
      assert.ok(list.stdout.includes(st.impId!), list.stdout);
    });

    await check('agent-os forge requalify → evaluate (candidate report defaults to the requalification) → promote --preview → promote --receipt, on the live Panel', async () => {
      const evalArgs = ['--candidate-url', model.baseUrl, '--candidate-model', 'candidate-model', '--baseline-url', model.baseUrl, '--baseline-model', 'baseline-model', '--baseline-report', st.baselineReportId!];
      const early = await cli(['evaluate', st.impId!, ...evalArgs]);
      assert.equal(early.status, 1, early.stdout + early.stderr);
      assert.match(early.stderr, /FORGE_IMPORT_REQUALIFICATION_REQUIRED/);
      const rq = await cli(['requalify', st.impId!, '--base-url', model.baseUrl, '--model', 'candidate-model']);
      assert.equal(rq.status, 0, rq.stdout + rq.stderr);
      assert.match(rq.stdout, /20\/20 passed · QUALIFIED/);
      const ev = await cli(['evaluate', st.impId!, ...evalArgs, '--json']);
      assert.equal(ev.status, 0, ev.stdout + ev.stderr);
      st.evalId = (JSON.parse(ev.stdout) as { evalReportId: string }).evalReportId;
      assert.match(st.evalId, /^ev_/);
      const preview = await cli(['promote', st.impId!, '--eval-report', st.evalId, '--profile', BASE_MODEL, '--preview', '--json']);
      assert.equal(preview.status, 0, preview.stdout + preview.stderr);
      const p = JSON.parse(preview.stdout) as { termsDigest: string; verdict: { eligible: boolean; reasons: unknown[] } };
      assert.equal(p.verdict.eligible, true, JSON.stringify(p.verdict.reasons));
      const receiptFile = join(scratch, 'panel-receipt.json');
      writeFileSync(receiptFile, JSON.stringify(sign(p.termsDigest)));
      const promoted = await cli(['promote', st.impId!, '--eval-report', st.evalId, '--profile', BASE_MODEL, '--receipt', receiptFile, '--json']);
      assert.equal(promoted.status, 0, promoted.stdout + promoted.stderr);
      const gen = (JSON.parse(promoted.stdout) as { generation: { runId: string; generationId: string } }).generation;
      assert.equal(gen.runId, st.impId);
      const sf = await api(port, 'GET', '/api/forge/selfforge');
      assert.equal(sf.json.activeGeneration.generationId, gen.generationId);
      assert.equal((await api(port, 'GET', `/api/forge/imports/${st.impId}`)).json.candidate.stage, 'promoted');
    });

    await check('Live Panel: a stored file edited afterwards shows in the integrity check and voids the candidate (FORGE_IMPORT_ARTIFACT_CHANGED via the CLI)', async () => {
      writeFileSync(join(st.artifactDir!, 'tokenizer.json'), TOKENIZER_JSON.replace('"a"', '"b"'));
      const detail = await api(port, 'GET', `/api/forge/imports/${st.impId}`);
      assert.equal(detail.json.integrity.ok, false, detail.text);
      const preview = await cli(['promote', st.impId!, '--eval-report', st.evalId!, '--profile', BASE_MODEL, '--preview']);
      assert.equal(preview.status, 1, preview.stdout + preview.stderr);
      assert.match(preview.stderr, /FORGE_IMPORT_ARTIFACT_CHANGED/);
    });
  } finally {
    defaultHeaders = {};
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resExit) => {
        child.once('exit', () => resExit());
        setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
          resExit();
        }, 5000);
      });
    }
  }
}

async function main(): Promise<void> {
  console.log('verify-phase37-forge-import — Forge notebook round trip: explicit candidate import\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-forge-import-'));
  const model = await startModelServer();
  try {
    await inProcess(scratch, model);
    await realPanel(scratch, model);
  } finally {
    await model.close();
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log(`\nverify-phase37-forge-import: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
