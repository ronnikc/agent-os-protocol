// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.2.0 Verification Gate (`AO-37B`) — local `uv` GPU training worker & supervisor.
 *
 * Offline (no GPU, no PyTorch download): a generated fake `uv` executes scripted fake workers so
 * the real supervisor, argv builder, env scrubbing, process-group cancellation, event validation,
 * evidence rules, persistence and merge path are exercised end to end. The real Python worker is
 * compiled and its `inventory` command run without torch. When a real `uv` is on PATH, the exact
 * `uv run` flag combination and the real worker inventory are exercised through it.
 *
 * Not verifiable here (needs real hardware): a real CUDA / ROCm / MLX training step, checkpoint,
 * reload, inference, real OOM, GGUF/MLX quantization.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectHardwareProfile } from '@agent-os/providers';
import { parseFormalCompletionRewardSpec, scoreFormalInvariantCompletion } from '@agent-os/loop';
import {
  FORGE_DEPENDENCY_RESOLUTION_CUTOFF,
  FORGE_INVALID_TRAINING_INPUT_CODE,
  FORGE_MERGE_NOT_READY_CODE,
  FORGE_PINNED_DEPENDENCY_SETS,
  FORGE_REVIEWED_LICENSE_EXCEPTIONS,
  FORGE_TRAINING_BUSY_CODE,
  FORGE_UNSUPPORTED_TRAINING_METHOD_CODE,
  FORGE_GRPO_COMPLETION_VERIFIER_IDS,
  FORGE_GRPO_DEFAULT_NUM_GENERATIONS,
  FORGE_GRPO_INVALID_VERIFIER_ARGS_CODE,
  FORGE_GRPO_VERIFIER_NOT_EXECUTABLE_CODE,
  FORGE_GRPO_ZERO_SIGNAL_PATIENCE,
  FORGE_METHOD_DEFAULT_LEARNING_RATE,
  FORGE_TRAINING_METHODS,
  ForgeError,
  ForgePermissionStore,
  ForgeTrainingSupervisor,
  FORGE_GRPO_FORMAL_BRIDGE_UNAVAILABLE_CODE,
  FORGE_GRPO_FORMAL_SPEC_INVALID_CODE,
  startGrpoFormalRewardBridge,
  buildForgeWorkerEnv,
  buildUvRunArgv,
  assertGrpoRowsExecutable,
  createMoESafeTrainingPreset,
  defaultForgeWorkerScriptPath,
  getGrpoVerifierSpec,
  grpoLengths,
  grpoVerifierArgsError,
  isGrpoCompletionVerifier,
  planTrainingMemory,
  resolveGrpoVerifierPolicy,
  isOutOfMemoryText,
  isProcessAlive,
  normalizeDependencyLicense,
  parseForgeWorkerEvent,
  resolveInventoryLicense,
  validateTrainingHyperparams,
  verifyResolvedDependencyLicenses,
  type ForgeMergeJob,
  type ForgePinnedDependencySet,
  type ForgeTrainRun,
  type TrainingHyperparams,
} from '@agent-os/forge';

let passed = 0;
let failed = 0;
let skipped = 0;

async function check(name: string, fn: () => Promise<void | 'skip'> | void | 'skip'): Promise<void> {
  try {
    const res = await fn();
    if (res === 'skip') {
      skipped++;
      return;
    }
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

function skip(name: string, why: string): 'skip' {
  console.log(`  - SKIP ${name}: ${why}`);
  return 'skip';
}

const isWin = process.platform === 'win32';
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const workerPy = join(repoRoot, 'packages', 'forge', 'worker', 'forge_worker.py');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function findExecutable(names: string[]): string | null {
  const dirs = (process.env.PATH ?? '').split(isWin ? ';' : delimiter).filter(Boolean);
  for (const n of names) {
    for (const d of dirs) {
      for (const ext of isWin ? ['.exe', ''] : ['']) {
        const p = join(d, n + ext);
        if (existsSync(p)) return p;
      }
    }
  }
  return null;
}

function expectedDirDigest(dir: string): string {
  const files: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dir);
  const rels = files.map((f) => ({ f, rel: relative(dir, f).split(sep).join('/') })).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const h = createHash('sha256');
  for (const { f, rel } of rels) h.update(`${rel}\0${createHash('sha256').update(readFileSync(f)).digest('hex')}\n`);
  return h.digest('hex');
}

async function waitFor(pred: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(20);
  }
}

async function main(): Promise<void> {
  console.log('verify-phase37-forge-training — Sprint 37.2.0 local uv training worker verification\n');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-forge-training-'));
  const uvLog = join(scratch, 'fake-uv-log.jsonl');

  // ----- fake uv: emulates `uv --version` and `uv run ... python -I <script> <cmd> ...` -----
  const fakeUvJs = join(scratch, 'fake-uv.mjs');
  writeFileSync(
    fakeUvJs,
    `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
if (argv[0] === '--version') { process.stdout.write('uv 0.11.32 (fake)\\n'); process.exit(0); }
appendFileSync(${JSON.stringify(uvLog)}, JSON.stringify({ argv, env: process.env }) + '\\n');
const i = argv.findIndex((a, k) => a === 'python' && argv[k + 1] === '-I');
if (argv[0] !== 'run' || i < 0) { process.stderr.write('fake uv: unexpected argv\\n'); process.exit(2); }
const child = spawn(process.execPath, argv.slice(i + 2), { stdio: 'inherit' });
// Like uv, forward SIGTERM to the child and keep waiting for it.
process.on('SIGTERM', () => { try { child.kill('SIGTERM'); } catch {} });
child.on('exit', (code, signal) => process.exit(code ?? (signal === 'SIGKILL' ? 137 : 143)));
`,
  );
  let uvBin: string;
  let uvPrefixArgs: string[] = [];
  if (isWin) {
    uvBin = process.execPath;
    uvPrefixArgs = [fakeUvJs];
  } else {
    uvBin = join(scratch, 'bin', 'uv');
    mkdirSync(dirname(uvBin), { recursive: true });
    writeFileSync(uvBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeUvJs)} "$@"\n`);
    chmodSync(uvBin, 0o755);
  }
  const readUvLog = (): Array<{ argv: string[]; env: Record<string, string> }> =>
    existsSync(uvLog)
      ? readFileSync(uvLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { argv: string[]; env: Record<string, string> })
      : [];
  const resetUvLog = (): void => rmSync(uvLog, { force: true });

  // ----- fake workers -----
  const rocmInventory = {
    python: '3.11.15',
    packages: [
      { name: 'torch', version: '2.10.0+rocm7.1', license: 'BSD-3-Clause', license_field: 'BSD-3-Clause' },
      { name: 'peft', version: '0.17.1', license: 'Apache', license_field: 'Apache', license_classifiers: ['Apache Software License'] },
      { name: 'trl', version: '0.23.0', license: 'UNKNOWN' },
      { name: 'certifi', version: '2026.1.4', license: 'MPL-2.0', license_field: 'MPL-2.0', license_classifiers: ['Mozilla Public License 2.0 (MPL 2.0)'] },
      { name: 'python-dateutil', version: '2.9.0.post0', license: 'Dual License', license_field: 'Dual License', license_classifiers: ['Apache Software License', 'BSD License'] },
    ],
    missing: [],
    device: {
      platform: 'linux',
      machine: 'x86_64',
      torch_available: true,
      torch_version: '2.10.0+rocm7.1',
      hip_version: '7.1.25424',
      cuda_available: true,
      device_count: 1,
      device_name: 'AMD Radeon 8060S',
      total_memory_mb: 65536,
      bf16_supported: true,
      mlx_available: false,
      metal_available: false,
    },
  };
  const workerHeader = (inventoryOverride: Record<string, unknown> = {}): string => `
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
const [cmd, ...rest] = process.argv.slice(2);
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const raw = (s) => process.stdout.write(s + '\\n');
const arg = (k) => rest[rest.indexOf(k) + 1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (cmd === 'inventory') {
  emit({ event: 'inventory', ...${JSON.stringify({ ...rocmInventory, ...inventoryOverride })} });
  process.exit(0);
}
const cfg = JSON.parse(readFileSync(arg('--config'), 'utf8'));
const out = cfg.output_dir;
writeFileSync(join(out, 'env.json'), JSON.stringify(process.env));
writeFileSync(join(out, 'seen-config.json'), JSON.stringify(cfg));
const writeAdapter = () => {
  mkdirSync(join(out, 'adapter', 'sub'), { recursive: true });
  writeFileSync(join(out, 'adapter', 'adapter_model.safetensors'), 'weights-' + cfg.base_model);
  writeFileSync(join(out, 'adapter', 'adapter_config.json'), JSON.stringify({ r: cfg.lora.rank }));
  writeFileSync(join(out, 'adapter', 'sub', 'tokenizer.json'), '{}');
};
const checkpoint = (step) => {
  const p = join(out, 'checkpoints', 'checkpoint-' + step);
  mkdirSync(p, { recursive: true });
  writeFileSync(join(p, 'adapter_model.safetensors'), 'ckpt');
  emit({ event: 'checkpoint', step, path: p });
};
`;
  const workers: Record<string, string> = {
    continuation: `${workerHeader()}
if (!cfg.resume_from_checkpoint) {
  const p = join(out, 'checkpoints', 'checkpoint-1');
  mkdirSync(p, { recursive: true });
  for (const file of ['optimizer.pt','rng_state.pth','scheduler.pt','adapter_config.json','adapter_model.safetensors']) writeFileSync(join(p, file), 'fixture');
  writeFileSync(join(p, 'trainer_state.json'), JSON.stringify({global_step:1}));
  emit({event:'checkpoint', step:1, path:p});
  emit({event:'error', code:'memory_exhausted', message:'out of memory'});
  process.exit(3);
}
if (cfg.resume_step !== 1 || readFileSync(join(cfg.resume_from_checkpoint,'optimizer.pt'),'utf8') !== 'fixture') process.exit(6);
emit({event:'step',step:2,loss:1,tokens_per_sec:123,memory_mb:456});
checkpoint(2);
writeAdapter();
emit({event:'reload_ok',sample:'reloaded'});
emit({event:'done',adapter_dir:join(out,'adapter')});
`,
    happy: `${workerHeader()}
emit({ event: 'step', step: 1, loss: 2.5, learning_rate: 0.0001, tokens_per_sec: 812.5, memory_mb: 30500 });
emit({ event: 'step', step: 2, loss: 2.1, learning_rate: 0.0001, tokens_per_sec: 840, memory_mb: 30600 });
checkpoint(2);
emit({ event: 'step', step: 3, loss: 1.9, tokens_per_sec: 845, memory_mb: 30600 });
writeAdapter();
emit({ event: 'reload_ok', sample: 'def add(a, b): return a + b  # sk-ant-api03-${'x'.repeat(40)}' });
emit({ event: 'done', adapter_dir: join(out, 'adapter') });
`,
    noReload: `${workerHeader()}
emit({ event: 'step', step: 1, loss: 2.5, tokens_per_sec: 800, memory_mb: 30000 });
checkpoint(1);
writeAdapter();
emit({ event: 'done', adapter_dir: join(out, 'adapter') });
`,
    agpl: `${workerHeader({
      packages: [...rocmInventory.packages, { name: 'unsloth-studio', version: '1.0.0', license: 'AGPL-3.0', license_expression: 'AGPL-3.0' }],
    })}
emit({ event: 'step', step: 1, loss: 1, tokens_per_sec: 1, memory_mb: 1 });
`,
    noHip: `${workerHeader({ device: { ...rocmInventory.device, torch_version: '2.10.0+cpu', hip_version: undefined, cuda_available: false, device_count: 0 } })}
emit({ event: 'step', step: 1, loss: 1, tokens_per_sec: 1, memory_mb: 1 });
`,
    oomEvent: `${workerHeader()}
emit({ event: 'step', step: 1, loss: 2.5, tokens_per_sec: 800, memory_mb: 61000 });
emit({ event: 'error', code: 'memory_exhausted', message: 'torch.OutOfMemoryError: HIP out of memory. Tried to allocate 2.00 GiB' });
process.exit(3);
`,
    oomStderr: `${workerHeader()}
emit({ event: 'step', step: 1, loss: 2.5, tokens_per_sec: 800, memory_mb: 61000 });
process.stderr.write('RuntimeError: HIP out of memory. Tried to allocate 1.50 GiB (GPU 0; 64.00 GiB total capacity)\\n');
process.exit(1);
`,
    bloom: `${workerHeader()}
process.stderr.write('ValueError: bloom tokenizer files are missing (zoom/room/broom)\\n');
emit({ event: 'error', code: 'training_error', message: 'ValueError: bloom tokenizer files are missing' });
process.exit(1);
`,
    telemetry: `${workerHeader()}
raw('{"event":"step","step":1,"loss":NaN,"tokens_per_sec":1,"memory_mb":1}');
emit({ event: 'step', step: 1, loss: 1e300, tokens_per_sec: 1, memory_mb: 1 });
emit({ event: 'step', step: 1, loss: 1, tokens_per_sec: 1, memory_mb: -5 });
emit({ event: 'step', step: 1.5, loss: 1, tokens_per_sec: 1, memory_mb: 1 });
emit({ event: 'step', step: 1, loss: 1, tokens_per_sec: 1e12, memory_mb: 1 });
emit({ event: 'teleport', step: 1 });
raw('{"event":"step","pad":"' + 'x'.repeat(70 * 1024) + '"}');
for (let s = 1; s <= 2100; s++) emit({ event: 'step', step: s, loss: 3 - s / 1000, tokens_per_sec: 900, memory_mb: 30000 });
checkpoint(2100);
emit({ event: 'checkpoint', step: 2100, path: '/etc/passwd' });
writeAdapter();
emit({ event: 'reload_ok', sample: 'ok' });
emit({ event: 'done', adapter_dir: join(out, 'adapter') });
`,
    stubborn: `${workerHeader()}
process.on('SIGTERM', () => { /* ignore SIGTERM */ });
const gc = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
writeFileSync(join(out, 'grandchild.pid'), String(gc.pid));
let s = 0;
setInterval(() => { s++; emit({ event: 'step', step: s, loss: 1, tokens_per_sec: 1, memory_mb: 1 }); }, 40);
`,
    lingering: `${workerHeader()}
const gc = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: ['ignore', 'inherit', 'inherit'] });
writeFileSync(join(out, 'grandchild.pid'), String(gc.pid));
gc.unref();
emit({ event: 'step', step: 1, loss: 2.5, tokens_per_sec: 800, memory_mb: 30000 });
checkpoint(1);
writeAdapter();
emit({ event: 'reload_ok', sample: 'ok' });
emit({ event: 'done', adapter_dir: join(out, 'adapter') });
process.exit(0);
`,
    grpoNoSignal: `${workerHeader()}
emit({ event: 'step', step: 1, loss: 0, learning_rate: 0.000005, tokens_per_sec: 300, memory_mb: 31000 });
emit({ event: 'error', code: 'no_learning_signal', message: 'GRPO rewards had zero spread for 8 consecutive batches; every completion scored the same, so there is no advantage to learn from.' });
process.exit(1);
`,
    merge: `${workerHeader()}
const merged = join(out, 'merged');
mkdirSync(merged, { recursive: true });
writeFileSync(join(merged, 'model.safetensors'), 'merged-weights');
writeFileSync(join(merged, 'config.json'), '{}');
emit({ event: 'merged', path: merged });
emit({ event: 'unsupported', reason: 'GGUF quantization needs llama.cpp (convert_hf_to_gguf.py, llama-quantize not found). Set AGENT_OS_LLAMA_CPP_DIR.' });
process.exit(5);
`,
  };
  const workerPaths: Record<string, string> = {};
  for (const [name, body] of Object.entries(workers)) {
    workerPaths[name] = join(scratch, 'workers', `${name}.mjs`);
    mkdirSync(dirname(workerPaths[name]!), { recursive: true });
    writeFileSync(workerPaths[name]!, body);
  }

  // ----- shared fixtures -----
  const ws = join(scratch, 'workspace');
  mkdirSync(ws, { recursive: true });
  const datasetPath = join(ws, 'sft-train.jsonl');
  const rows = [
    { messages: [{ role: 'user', content: 'add two numbers' }, { role: 'assistant', content: 'def add(a, b): return a + b' }] },
    { messages: [{ role: 'user', content: 'negate' }, { role: 'assistant', content: 'def neg(a): return -a' }] },
  ];
  writeFileSync(datasetPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const resolveDataset = (): { trainPath: string; rowCount: number } => ({ trainPath: datasetPath, rowCount: rows.length });
  const digest = '7'.repeat(64);
  const perms = new ForgePermissionStore();
  const grant = perms.issueGrant({
    workspaceDir: ws,
    purpose: 'local-training',
    ownerPrincipal: 'owner:local',
    eligibleSources: ['*'],
    datasetId: 'ds-train',
    manifestDigest: digest,
  });
  const strixRocm = detectHardwareProfile({
    platform: 'linux',
    arch: 'x64',
    totalRamMb: 65536,
    cpuModel: 'AMD Ryzen AI MAX+ 395',
    gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true, vulkanAvailable: true, rocmAvailable: true }],
  });
  const currentPlatform = `${process.platform}-${process.arch}` as ForgePinnedDependencySet['platforms'][number];
  const testRocmSet: ForgePinnedDependencySet = {
    ...FORGE_PINNED_DEPENDENCY_SETS['rocm-peft'],
    platforms: [currentPlatform],
    packages: [
      { name: 'torch', version: '2.10.0+rocm7.1' },
      { name: 'peft', version: '0.17.1' },
      { name: 'trl', version: '0.23.0' },
    ],
  };
  const loraPreset: TrainingHyperparams = createMoESafeTrainingPreset({ method: 'LoRA', maxSteps: 3, saveSteps: 2 });
  const fakeSecret = `sk-fake-${'s'.repeat(32)}`;
  const parentEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    FORGE_FAKE_SECRET_API_KEY: fakeSecret,
    ANTHROPIC_API_KEY: fakeSecret,
    OPENAI_API_KEY: fakeSecret,
    HF_TOKEN: 'hf_parent_should_not_leak',
    AGENT_OS_FORGE_HF_TOKEN: 'hf_forge_token_for_worker',
    HTTPS_PROXY: 'http://user:secretpw@proxy.invalid:8080',
    HTTP_PROXY: 'http://proxy.invalid:8080',
    HF_HOME: join(scratch, 'hf-home'),
  };
  const makeSupervisor = (
    worker: string,
    extra: Partial<ConstructorParameters<typeof ForgeTrainingSupervisor>[0] & object> = {},
    runnerExtra: Record<string, unknown> = {},
  ): ForgeTrainingSupervisor =>
    new ForgeTrainingSupervisor({
      resolveDataset,
      runnerOptions: {
        uvBin,
        uvPrefixArgs,
        workerScriptPath: workerPaths[worker],
        baseEnv: parentEnv,
        pinnedSets: { 'rocm-peft': testRocmSet },
        killGraceMs: 1500,
        ...runnerExtra,
      },
      warn: () => {},
      ...extra,
    });
  const start = (sup: ForgeTrainingSupervisor, overrides: Record<string, unknown> = {}): ForgeTrainRun =>
    sup.startRun({
      workspaceDir: ws,
      datasetId: 'ds-train',
      manifestDigest: digest,
      baseModel: 'Qwen/Qwen3-8B',
      backend: 'rocm-peft',
      hyperparams: loraPreset,
      hardwareProfile: strixRocm,
      permissionStore: perms,
      grantId: grant.grantId,
      ...overrides,
    } as Parameters<ForgeTrainingSupervisor['startRun']>[0]);
  const finished = async (sup: ForgeTrainingSupervisor, id: string): Promise<ForgeTrainRun> =>
    (await sup.waitForRun(id, 60_000)) as ForgeTrainRun;

  let completedRun: ForgeTrainRun | undefined;
  let completedSup: ForgeTrainingSupervisor | undefined;

  try {
    // ------------------------------------------------------------------------------------------
    await check('Python worker compiles (py_compile) and `inventory` runs without torch, reporting it missing', () => {
      const py = findExecutable(isWin ? ['python', 'python3'] : ['python3', 'python']);
      if (!py) return skip('python worker', 'no python3/python on PATH');
      const pycDir = join(scratch, 'pyc');
      const comp = spawnSync(py, ['-c', `import py_compile,sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)`, workerPy, join(pycDir, 'w.pyc')], { encoding: 'utf8' });
      assert.equal(comp.status, 0, comp.stderr);
      const inv = spawnSync(py, ['-B', '-I', workerPy, 'inventory', '--backend', 'rocm-peft'], { encoding: 'utf8', timeout: 60_000 });
      assert.equal(inv.status, 0, inv.stderr);
      const lines = inv.stdout.trim().split('\n');
      assert.equal(lines.length, 1, 'inventory prints exactly one protocol line');
      const parsed = parseForgeWorkerEvent(lines[0]!);
      assert.ok(parsed.ok, 'inventory line passes TS validation');
      const ev = JSON.parse(lines[0]!) as { event: string; missing: string[]; device: Record<string, unknown>; packages: unknown[] };
      assert.equal(ev.event, 'inventory');
      const torchImportable = spawnSync(py, ['-c', 'import torch'], { encoding: 'utf8' }).status === 0;
      if (!torchImportable) {
        assert.ok(ev.missing.includes('torch'), 'torch reported missing');
        assert.equal(ev.device.torch_available, false);
        assert.match(String(ev.device.torch_error), /torch/);
      }
      assert.ok(Array.isArray(ev.packages));
      // Helpers importable without torch; llama.cpp detection and OOM classification.
      const probe = spawnSync(
        py,
        [
          '-B',
          '-I',
          '-c',
          [
            'import importlib.util, json, sys',
            'spec = importlib.util.spec_from_file_location("fw", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
            'print(json.dumps({"tools": m.find_llama_cpp_tools(None, ""), "oom_hip": m.is_oom(RuntimeError("HIP out of memory. Tried to allocate")), "oom_bloom": m.is_oom(ValueError("bloom tokenizer missing"))}))',
          ].join('\n'),
          workerPy,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(probe.status, 0, probe.stderr);
      const pr = JSON.parse(probe.stdout) as { tools: { convert: null; quantize: null }; oom_hip: boolean; oom_bloom: boolean };
      assert.deepEqual(pr.tools, { convert: null, quantize: null });
      assert.equal(pr.oom_hip, true);
      assert.equal(pr.oom_bloom, false);
      // Real `train` without torch: validates config + dataset, then reports unsupported (exit 4).
      const runDir = join(scratch, 'py-train');
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, 'train.jsonl'), JSON.stringify({ messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }] }) + '\n');
      const cfg = {
        schema: 'agent-os-forge-train/1', backend: 'rocm-peft', base_model: 'Qwen/Qwen3-0.6B',
        dataset_train_path: join(runDir, 'train.jsonl'), output_dir: join(runDir, 'output'), method: 'LoRA',
        lora: { rank: 8, alpha: 16, dropout: 0.05, target_modules: ['q_proj', 'v_proj'], freeze_routed_experts: true },
        learning_rate: 1e-4, epochs: 1, max_steps: 2, save_steps: 1, seed: 1, batch_size: 1,
        gradient_accumulation_steps: 1, max_seq_length: 256, warmup_steps: 0,
      };
      writeFileSync(join(runDir, 'config.json'), JSON.stringify(cfg));
      const tr = spawnSync(py, ['-B', '-I', workerPy, 'train', '--config', join(runDir, 'config.json')], { encoding: 'utf8', timeout: 60_000 });
      const trEvents = tr.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { event: string; reason?: string; code?: string });
      if (!torchImportable) {
        assert.equal(tr.status, 4, tr.stderr);
        assert.equal(trEvents.at(-1)?.event, 'unsupported');
        assert.match(trEvents.at(-1)?.reason ?? '', /PyTorch is not importable/);
      }
      writeFileSync(join(runDir, 'config.json'), JSON.stringify({ ...cfg, lora: { ...cfg.lora, rank: 0 } }));
      const bad = spawnSync(py, ['-B', '-I', workerPy, 'train', '--config', join(runDir, 'config.json')], { encoding: 'utf8', timeout: 60_000 });
      assert.equal(bad.status, 2);
      assert.match(bad.stdout, /"code": "config_error"/);
      writeFileSync(join(runDir, 'config.json'), JSON.stringify({ ...cfg, method: 'QLoRA' }));
      const qlora = spawnSync(py, ['-B', '-I', workerPy, 'train', '--config', join(runDir, 'config.json')], { encoding: 'utf8', timeout: 60_000 });
      assert.equal(qlora.status, 4);
      assert.match(qlora.stdout, /method QLoRA is not implemented by the local worker on rocm-peft/);
    });

    // ------------------------------------------------------------------------------------------
    await check('License gate normalizes metadata, honours reviewed exceptions and never excepts copyleft', () => {
      assert.equal(normalizeDependencyLicense('Apache 2.0 License'), 'Apache-2.0');
      assert.equal(normalizeDependencyLicense('3-Clause BSD License'), 'BSD-3-Clause');
      assert.equal(resolveInventoryLicense({ name: 'python-dateutil', version: '2.9.0', license: 'Dual License', licenseField: 'Dual License', licenseClassifiers: ['Apache Software License', 'BSD License'] }), 'Apache-2.0 OR BSD');
      const ok = verifyResolvedDependencyLicenses(
        [
          { name: 'transformers', version: '4.56.2', license: 'Apache 2.0 License', licenseField: 'Apache 2.0 License' },
          { name: 'packaging', version: '26.0', license: 'Apache-2.0 OR BSD-2-Clause', licenseExpression: 'Apache-2.0 OR BSD-2-Clause' },
          { name: 'numpy', version: '2.4.2', license: 'x', licenseExpression: 'BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0' },
          { name: 'nvidia-cublas-cu12', version: '12.8.4.1', license: 'x', licenseField: 'NVIDIA Proprietary Software', licenseClassifiers: ['Other/Proprietary License'] },
          { name: 'trl', version: '0.23.0', license: 'UNKNOWN' },
        ],
        { reviewedExceptions: FORGE_REVIEWED_LICENSE_EXCEPTIONS },
      );
      assert.equal(ok.ok, true, ok.reason);
      assert.deepEqual(ok.excepted?.map((e) => e.name).sort(), ['numpy', 'nvidia-cublas-cu12', 'trl']);
      const bad = verifyResolvedDependencyLicenses(
        [
          { name: 'unsloth-zoo', version: '2026.1', license: 'LGPL-3.0-or-later' },
          { name: 'mystery', version: '1.0', license: 'UNKNOWN' },
          { name: 'tqdm', version: '4.67.2', license: 'GPL-3.0' },
          { name: 'gpl-classifier', version: '1', license: 'x', licenseClassifiers: ['GNU General Public License v3 (GPLv3)'] },
        ],
        { reviewedExceptions: [...FORGE_REVIEWED_LICENSE_EXCEPTIONS, { name: 'unsloth-zoo', license: 'LGPL-3.0-or-later', rationale: 'attempted bypass' }] },
      );
      assert.equal(bad.ok, false);
      assert.deepEqual(bad.disallowed.map((d) => d.name), ['unsloth-zoo', 'mystery', 'tqdm', 'gpl-classifier']);
    });

    // ------------------------------------------------------------------------------------------
    await check('Hyperparameter validation rejects bad values; method gating; datasetId/manifestDigest required', () => {
      const bad: Array<[Partial<TrainingHyperparams> & Record<string, unknown>, RegExp]> = [
        [{ rank: 0 }, /rank/],
        [{ rank: 1.5 }, /rank must be an integer/],
        [{ rank: 512 }, /rank/],
        [{ alpha: 0 }, /alpha/],
        [{ alpha: 2048 }, /alpha/],
        [{ dropout: 0.6 }, /dropout/],
        [{ learningRate: 1 }, /learningRate/],
        [{ learningRate: 1e-9 }, /learningRate/],
        [{ learningRate: Number.NaN }, /learningRate/],
        [{ maxSteps: 0 }, /maxSteps/],
        [{ maxSteps: 100_001 }, /maxSteps/],
        [{ maxSteps: 10, saveSteps: 20 }, /saveSteps/],
        [{ targetModules: [] }, /targetModules/],
        [{ targetModules: ['q_proj; rm -rf /'] }, /targetModules entry/],
        [{ targetModules: ['experts.w1'], freezeRoutedExperts: true }, /routed experts/],
        [{ method: 'SFT' as never }, /method/],
        [{ learning_rate: 1e-4 } as never, /unknown hyperparameter/],
      ];
      for (const [over, re] of bad) {
        const res = validateTrainingHyperparams({ ...loraPreset, ...over });
        assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(over)}`);
        assert.match((res as { errors: string[] }).errors.join('; '), re);
      }
      const good = validateTrainingHyperparams(loraPreset);
      assert.ok(good.ok);
      assert.equal(good.ok && good.value.freezeRoutedExperts, true, 'MoE-safe freezing preserved');

      const sup = makeSupervisor('happy');
      const code = (fn: () => unknown): string => {
        try {
          fn();
        } catch (err) {
          assert.ok(err instanceof ForgeError, String(err));
          return `${err.code}:${err.status}`;
        }
        return 'no-throw';
      };
      assert.equal(code(() => start(sup, { datasetId: '' })), `${FORGE_INVALID_TRAINING_INPUT_CODE}:400`);
      assert.equal(code(() => start(sup, { manifestDigest: '   ' })), `${FORGE_INVALID_TRAINING_INPUT_CODE}:400`);
      assert.equal(code(() => start(sup, { hyperparams: { ...loraPreset, rank: 0 } })), `${FORGE_INVALID_TRAINING_INPUT_CODE}:400`);
      assert.equal(code(() => start(sup, { baseModel: '../../etc' })), `${FORGE_INVALID_TRAINING_INPUT_CODE}:400`);
      assert.equal(code(() => start(sup, { hyperparams: createMoESafeTrainingPreset() })), `${FORGE_UNSUPPORTED_TRAINING_METHOD_CODE}:400`, 'QLoRA refused on rocm-peft');
      // A method the backend's worker does not implement is refused before any record or process.
      const appleSilicon = detectHardwareProfile({
        platform: 'darwin',
        arch: 'arm64',
        totalRamMb: 65536,
        cpuModel: 'Apple M3 Max',
        gpus: [{ vendor: 'apple', model: 'Apple M3 Max', unifiedMemory: true, metalAvailable: true }],
      });
      assert.ok(appleSilicon.trainingSupport.supportedBackends.includes('mlx-lora'), 'fixture: mlx-lora is a supported backend on Apple Silicon');
      for (const method of ['DPO', 'ORPO', 'GRPO', 'QLoRA'] as const) {
        assert.equal(
          code(() => start(sup, { backend: 'mlx-lora', hardwareProfile: appleSilicon, hyperparams: createMoESafeTrainingPreset({ method }) })),
          `${FORGE_UNSUPPORTED_TRAINING_METHOD_CODE}:400`,
          `${method} refused on mlx-lora`,
        );
      }
      assert.deepEqual(
        FORGE_PINNED_DEPENDENCY_SETS['mlx-lora'].methods,
        ['LoRA'],
        'mlx-lora remains LoRA-only (DPO/ORPO/GRPO run on PyTorch ROCm/CUDA)',
      );
      assert.ok(FORGE_PINNED_DEPENDENCY_SETS['rocm-peft'].methods.includes('GRPO'), 'rocm-peft supports GRPO via trl');
      assert.ok(FORGE_PINNED_DEPENDENCY_SETS['unsloth-cuda'].methods.includes('DPO'), 'unsloth-cuda supports DPO via trl');
      assert.ok(FORGE_PINNED_DEPENDENCY_SETS['unsloth-cuda'].methods.includes('ORPO'), 'unsloth-cuda supports ORPO via trl');
      assert.ok(FORGE_PINNED_DEPENDENCY_SETS['unsloth-cuda'].methods.includes('GRPO'), 'unsloth-cuda supports GRPO via trl');
      assert.equal(sup.listRuns().length, 0, 'no run records for refused inputs');
    });

    // ------------------------------------------------------------------------------------------
    await check('Method-aware defaults: per-method learning rate, GRPO group size/divisibility, numGenerations GRPO-only', () => {
      const omitLr = (method: TrainingHyperparams['method']): TrainingHyperparams => {
        const { learningRate: _lr, ...rest } = createMoESafeTrainingPreset({ method });
        return rest as TrainingHyperparams;
      };
      for (const method of FORGE_TRAINING_METHODS) {
        const res = validateTrainingHyperparams(omitLr(method));
        assert.ok(res.ok, `${method}: ${!res.ok ? res.errors.join('; ') : ''}`);
        assert.equal(res.value.learningRate, FORGE_METHOD_DEFAULT_LEARNING_RATE[method], `${method} default learning rate`);
      }
      assert.ok(FORGE_METHOD_DEFAULT_LEARNING_RATE.DPO < FORGE_METHOD_DEFAULT_LEARNING_RATE.LoRA / 10, 'preference LR is far below the SFT LR');
      const explicit = validateTrainingHyperparams({ ...omitLr('DPO'), learningRate: 3e-6 });
      assert.ok(explicit.ok && explicit.value.learningRate === 3e-6, 'an explicit learning rate wins over the method default');

      const grpo = validateTrainingHyperparams(omitLr('GRPO'));
      assert.ok(grpo.ok);
      assert.equal(grpo.value.numGenerations, FORGE_GRPO_DEFAULT_NUM_GENERATIONS);
      const rejected: Array<[Partial<TrainingHyperparams>, RegExp]> = [
        [{ method: 'GRPO', batchSize: 1, gradientAccumulationSteps: 3 }, /divisible by numGenerations/],
        [{ method: 'GRPO', numGenerations: 1, batchSize: 1, gradientAccumulationSteps: 1 }, /numGenerations/],
        [{ method: 'GRPO', numGenerations: 65 }, /numGenerations/],
        [{ method: 'GRPO', numGenerations: 2.5 }, /numGenerations/],
        [{ method: 'DPO', numGenerations: 4 }, /numGenerations applies to GRPO only/],
      ];
      for (const [over, re] of rejected) {
        const res = validateTrainingHyperparams({ ...omitLr(over.method ?? 'GRPO'), ...over });
        assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(over)}`);
        assert.match((res as { errors: string[] }).errors.join('; '), re);
      }
      const six = validateTrainingHyperparams({ ...omitLr('GRPO'), numGenerations: 6, batchSize: 3, gradientAccumulationSteps: 2 });
      assert.ok(six.ok && six.value.numGenerations === 6, 'complete prompt groups (3 x 2 = 6) are accepted');
      const lens = grpoLengths(2048);
      assert.equal(lens.maxCompletionLength + lens.maxPromptLength, 2048);
      assert.ok(lens.maxCompletionLength <= 1024 && lens.maxPromptLength >= 1024);
    });

    // ------------------------------------------------------------------------------------------
    await check('Method-aware memory planner: DPO reference forward, GRPO rollouts, refusal when over budget', () => {
      const hp = (method: TrainingHyperparams['method'], numGenerations?: number) => ({
        method,
        rank: 16,
        batchSize: 1,
        maxSeqLength: 2048,
        ...(numGenerations !== undefined ? { numGenerations } : {}),
      });
      const lora = planTrainingMemory({ budgetMb: 60_000, paramsBillions: 8, hyperparams: hp('LoRA') });
      const dpo = planTrainingMemory({ budgetMb: 60_000, paramsBillions: 8, hyperparams: hp('DPO') });
      const orpo = planTrainingMemory({ budgetMb: 60_000, paramsBillions: 8, hyperparams: hp('ORPO') });
      const grpo4 = planTrainingMemory({ budgetMb: 60_000, paramsBillions: 8, hyperparams: hp('GRPO', 4) });
      const grpo16 = planTrainingMemory({ budgetMb: 60_000, paramsBillions: 8, hyperparams: hp('GRPO', 16) });
      const qlora = planTrainingMemory({ budgetMb: 60_000, paramsBillions: 8, hyperparams: hp('QLoRA') });
      assert.ok(lora.fits && lora.components.referenceForwardMb === 0 && lora.components.rolloutMb === 0);
      assert.ok(dpo.components.referenceForwardMb > 0, 'DPO accounts for the reference forward pass');
      assert.equal(orpo.components.referenceForwardMb, 0, 'ORPO is reference-free');
      assert.ok(orpo.components.activationsMb > lora.components.activationsMb, 'ORPO doubles sequences (chosen + rejected)');
      assert.ok(dpo.totalEstimatedMb > orpo.totalEstimatedMb && orpo.totalEstimatedMb > lora.totalEstimatedMb);
      assert.ok(grpo4.components.rolloutMb > 0, 'GRPO accounts for rollouts');
      assert.ok(grpo16.components.rolloutMb > grpo4.components.rolloutMb, 'rollout memory grows with the group size');
      assert.ok(qlora.components.weightsMb < lora.components.weightsMb / 3, 'QLoRA weights are 4-bit');
      const over = planTrainingMemory({ budgetMb: 16_000, paramsBillions: 8, hyperparams: hp('DPO') });
      assert.equal(over.fits, false);
      assert.equal(over.code, 'FORGE_TRAINING_MEMORY_EXCEEDED');
      assert.match(over.reason ?? '', /DPO on a 8B model needs ~\d+ MiB .*> budget 16000 MiB/);
      const invalid = planTrainingMemory({ budgetMb: 0, paramsBillions: 8, hyperparams: hp('LoRA') });
      assert.equal(invalid.code, 'FORGE_TRAINING_PLAN_INVALID');
      assert.equal(planTrainingMemory({ budgetMb: 1000, paramsBillions: Number.NaN, hyperparams: hp('LoRA') }).code, 'FORGE_TRAINING_PLAN_INVALID');
    });

    // ------------------------------------------------------------------------------------------
    await check('GRPO verifier registry: completion verifiers only, args validated, provenance rows refused with 409', () => {
      assert.deepEqual([...FORGE_GRPO_COMPLETION_VERIFIER_IDS].sort(), ['exact-answer', 'formal-invariant', 'json-schema', 'python-unit-tests', 'regex-full-match', 'repo-patch-test', 'smt-unsat']);
      assert.equal(grpoVerifierArgsError('repo-patch-test', [JSON.stringify({ verificationCommand: ['node', 'check.test.js'], files: { 'check.test.js': 'process.exit(1);\n' }, timeoutMs: 5000 })]), null);
      assert.match(grpoVerifierArgsError('repo-patch-test', [JSON.stringify({ verificationCommand: ['sh', '-c', 'echo hi'], files: { 'a.js': '1' } })]) ?? '', /not in the allowlisted/);
      assert.match(grpoVerifierArgsError('repo-patch-test', [JSON.stringify({ verificationCommand: ['node', 'a.js'], files: { '../escape.js': '1' } })]) ?? '', /unsafe/);
      assert.equal(getGrpoVerifierSpec('formal-invariant')?.scoredByPanelBridge, true);
      assert.equal(grpoVerifierArgsError('formal-invariant', [JSON.stringify({ kind: 'z3', template: '(declare-const x Int)(assert {{completion}})(check-sat)' })]), null);
      assert.match(grpoVerifierArgsError('formal-invariant', ['{nope']) ?? '', /not valid JSON/);
      assert.match(grpoVerifierArgsError('formal-invariant', [JSON.stringify({ kind: 'property', template: '{{completion}}' })]) ?? '', /lean4' or 'z3/);
      assert.match(grpoVerifierArgsError('formal-invariant', [JSON.stringify({ kind: 'z3', template: '(check-sat)' })]) ?? '', /exactly one \{\{completion\}\}/);
      assert.match(grpoVerifierArgsError('formal-invariant', [JSON.stringify({ kind: 'z3', template: '{{completion}}', reward: 1 })]) ?? '', /unknown field 'reward'/);
      assert.equal(getGrpoVerifierSpec('python-unit-tests')?.executesCode, true);
      assert.equal(getGrpoVerifierSpec('smt-unsat')?.requiresTool, 'z3');
      assert.equal(isGrpoCompletionVerifier('command-exit-zero'), false);
      assert.equal(grpoVerifierArgsError('exact-answer', ['42']), null);
      assert.equal(grpoVerifierArgsError('json-schema', ['{"type":"object","required":["a"]}']), null);
      assert.match(grpoVerifierArgsError('json-schema', ['{not json']) ?? '', /not valid JSON/);
      assert.match(grpoVerifierArgsError('json-schema', ['[1,2]']) ?? '', /JSON Schema object/);
      assert.match(grpoVerifierArgsError('exact-answer', []) ?? '', /exactly one non-empty/);
      assert.match(grpoVerifierArgsError('exact-answer', ['a', 'b']) ?? '', /exactly one non-empty/);
      assert.equal(grpoVerifierArgsError('smt-unsat', ['(declare-const x Int)(assert (> x {{completion}}))(assert (< x 0))(check-sat)']), null);
      assert.match(grpoVerifierArgsError('smt-unsat', ['(assert true)(check-sat)']) ?? '', /\{\{completion\}\}/);
      assert.match(grpoVerifierArgsError('smt-unsat', ['(assert {{completion}})(check-sat)(check-sat)']) ?? '', /exactly one \(check-sat\)/);
      assert.match(grpoVerifierArgsError('nope', ['x']) ?? '', /unknown GRPO verifier/);

      const code = (fn: () => unknown): string => {
        try {
          fn();
        } catch (err) {
          assert.ok(err instanceof ForgeError, String(err));
          return `${err.code}:${err.status}`;
        }
        return 'no-throw';
      };
      assert.equal(
        code(() => assertGrpoRowsExecutable([{ verifierId: 'exact-answer', expectedAssertions: ['4'] }, { verifierId: 'regex-full-match', expectedAssertions: ['\\d+'] }])),
        'no-throw',
      );
      assert.equal(
        code(() => assertGrpoRowsExecutable([{ verifierId: 'exact-answer', expectedAssertions: ['4'] }, { verifierId: 'command-exit-zero', expectedAssertions: ['command exited 0: npm test'] }])),
        `${FORGE_GRPO_VERIFIER_NOT_EXECUTABLE_CODE}:409`,
        'loop-captured provenance rows cannot drive GRPO',
      );
      assert.equal(code(() => assertGrpoRowsExecutable([{ verifierId: 'json-schema', expectedAssertions: ['nope'] }])), `${FORGE_GRPO_INVALID_VERIFIER_ARGS_CODE}:400`);
      assert.equal(code(() => assertGrpoRowsExecutable([{ verifierId: 'made-up', expectedAssertions: ['x'] }])), 'FORGE_UNKNOWN_VERIFIER_REJECTED:400');
    });

    // ------------------------------------------------------------------------------------------
    await check('GRPO run: worker config carries group size, zero-signal patience and sandbox policy; no_learning_signal → failed with failureCode', async () => {
      const sup = makeSupervisor('grpoNoSignal');
      const { learningRate: _lr, ...grpoNoLr } = createMoESafeTrainingPreset({ method: 'GRPO', maxSteps: 3, saveSteps: 2 });
      const run = await finished(sup, start(sup, { hyperparams: grpoNoLr }).runId);
      assert.equal(run.status, 'failed', run.error);
      assert.equal(run.failureCode, 'no_learning_signal');
      assert.match(run.error ?? '', /^no_learning_signal: GRPO rewards had zero spread/);
      assert.equal(run.artifactDigest, undefined, 'no artifact from a run without learning signal');
      const seen = JSON.parse(readFileSync(join(run.outputDir, 'seen-config.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(seen.method, 'GRPO');
      assert.equal(seen.learning_rate, FORGE_METHOD_DEFAULT_LEARNING_RATE.GRPO);
      assert.equal(seen.num_generations, FORGE_GRPO_DEFAULT_NUM_GENERATIONS);
      assert.equal(seen.grpo_zero_signal_patience, FORGE_GRPO_ZERO_SIGNAL_PATIENCE);
      const policy = seen.verifier_policy as Record<string, unknown>;
      assert.equal(policy.code_sandbox, 'bwrap', 'code-executing verifiers default to the bubblewrap jail');
      assert.equal(policy.unit_test_timeout_s, 10);
      assert.equal(resolveGrpoVerifierPolicy(undefined, { AGENT_OS_FORGE_CODE_VERIFIER_SANDBOX: 'rlimits' }).code_sandbox, 'rlimits');
      assert.equal(resolveGrpoVerifierPolicy(undefined, { AGENT_OS_FORGE_CODE_VERIFIER_SANDBOX: 'none' }).code_sandbox, 'bwrap', 'unknown values fail closed to bwrap');
      assert.equal(resolveGrpoVerifierPolicy(undefined, { AGENT_OS_FORGE_Z3_BIN: '/opt/z3/bin/z3' }).z3_path, '/opt/z3/bin/z3');
      assert.equal(resolveGrpoVerifierPolicy(undefined, { AGENT_OS_Z3_BIN: '/usr/local/bin/z3' }).z3_path, '/usr/local/bin/z3', 'shared AGENT_OS_Z3_BIN is the fallback');
      assert.equal(resolveGrpoVerifierPolicy(undefined, { AGENT_OS_FORGE_Z3_BIN: '/a/z3', AGENT_OS_Z3_BIN: '/b/z3' }).z3_path, '/a/z3', 'the Forge-specific variable wins');
      // A LoRA run's config carries no GRPO keys.
      const loraSup = makeSupervisor('noReload');
      const loraRun = await finished(loraSup, start(loraSup).runId);
      const loraSeen = JSON.parse(readFileSync(join(loraRun.outputDir, 'seen-config.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(loraSeen.num_generations, undefined);
      assert.equal(loraSeen.verifier_policy, undefined);
    });

    // ------------------------------------------------------------------------------------------
    await check('GRPO formal-invariant (AC5): job accepted; worker VerifierRuntime scores completions through the bridge with the real FormalInvariantVerifier', async () => {
      const py = findExecutable(isWin ? ['python', 'python3'] : ['python3', 'python']);
      if (!py) return skip('GRPO formal-invariant bridge', 'no python3/python on PATH');
      const fdir = join(scratch, 'formal-grpo');
      mkdirSync(fdir, { recursive: true });
      // Real z3 when configured / on PATH; else a fake z3 at the solver seam (the verifier path is real).
      const realZ3 = (process.env.AGENT_OS_Z3_BIN ?? '').trim() || (spawnSync('z3', ['--version'], { encoding: 'utf8' }).status === 0 ? 'z3' : '');
      const fakeZ3 = join(fdir, 'fake-z3.mjs');
      writeFileSync(
        fakeZ3,
        [
          "import { readFileSync } from 'node:fs';",
          'const args = process.argv.slice(2);',
          "if (args[0] === '--version') { console.log('Z3 version 4.13.0 (fake)'); process.exit(0); }",
          'const src = readFileSync(args[args.length - 1], "utf8");',
          "console.log(src.includes('(assert (< x 0))') ? 'unsat' : 'sat');",
        ].join('\n'),
      );
      const z3 = realZ3 ? { command: realZ3 } : { command: process.execPath, prefixArgs: [fakeZ3] };
      const scorerCalls: Array<{ completion: string; reward: number }> = [];
      const scorer = async (spec: string, completion: string): Promise<{ reward: number }> => {
        const res = await scoreFormalInvariantCompletion(spec, completion, { solvers: { z3 } });
        scorerCalls.push({ completion, reward: res.reward });
        return res;
      };
      const spec = JSON.stringify({ kind: 'z3', template: '(declare-const x Int)(assert (> x 0))(assert {{completion}})(check-sat)' });
      const foreignSpec = JSON.stringify({ kind: 'z3', template: '(declare-const x Int)(assert {{completion}})(check-sat)' });
      const grpoRows = [{ prompt: 'Give an SMT term over x that contradicts x > 0.', verifierId: 'formal-invariant', expectedAssertions: [spec] }];
      // The service-level gate accepts the rows (structural + deep spec validation both pass).
      assertGrpoRowsExecutable(grpoRows);
      assert.equal(parseFormalCompletionRewardSpec(spec).ok, true);
      const grpoPath = join(fdir, 'grpo-train.jsonl');
      writeFileSync(grpoPath, grpoRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      const harness = [
        'import json, sys',
        'from pathlib import Path',
        'sys.path.insert(0, sys.argv[1])',
        'import forge_worker as fw',
        'cfg = json.load(open(sys.argv[2], encoding="utf-8"))',
        'rows = fw.load_rows(Path(cfg["dataset_train_path"]))',
        'fw.check_rows_for_method("GRPO", rows)',
        'rt = fw.VerifierRuntime(cfg["verifier_policy"])',
        'rt.preflight({r["verifier_id"] for r in rows})',
        'guard = fw.RewardVarianceGuard(cfg["num_generations"], cfg["grpo_zero_signal_patience"])',
        'reward = fw.make_grpo_reward(rt, guard)',
        'comps = ["(< x 0)", "(> x 5)", "```smt2\\n(< x 0)\\n```", "(< x 0))(check-sat"]',
        'r = rows[0]',
        'n = len(comps)',
        'scores = reward(prompts=[r["prompt"]] * n, completions=comps, verifier_id=[r["verifier_id"]] * n, expected_assertions=[r["expected_assertions"]] * n)',
        'foreign = None',
        'try:',
        '    rt.score("formal-invariant", "(< x 0)", [sys.argv[3]])',
        'except fw.WorkerError as exc:',
        '    foreign = exc.code',
        'print(json.dumps({"scores": scores, "foreign": foreign}))',
      ].join('\n');
      const workerFile = join(fdir, 'grpo-formal-worker.mjs');
      writeFileSync(
        workerFile,
        `${workerHeader()}
import { spawnSync as runSync } from 'node:child_process';
const r = runSync(${JSON.stringify(py)}, ['-I', '-B', '-c', ${JSON.stringify(harness)}, ${JSON.stringify(dirname(workerPy))}, arg('--config'), ${JSON.stringify(foreignSpec)}], { encoding: 'utf8', timeout: 120000 });
writeFileSync(join(out, 'formal-scores.json'), JSON.stringify({ status: r.status, stdout: r.stdout, stderr: r.stderr }));
if (r.status !== 0) { emit({ event: 'error', code: 'training_error', message: 'formal reward harness failed' }); process.exit(1); }
emit({ event: 'step', step: 1, loss: 0.5, learning_rate: 0.000005, tokens_per_sec: 300, memory_mb: 31000 });
checkpoint(1);
writeAdapter();
emit({ event: 'reload_ok', sample: 'ok' });
emit({ event: 'done', adapter_dir: join(out, 'adapter') });
`,
      );
      const grpoPreset = createMoESafeTrainingPreset({ method: 'GRPO', maxSteps: 1, saveSteps: 1 });
      const sup = new ForgeTrainingSupervisor({
        resolveDataset: () => ({ trainPath: grpoPath, rowCount: grpoRows.length }),
        runnerOptions: { uvBin, uvPrefixArgs, workerScriptPath: workerFile, baseEnv: parentEnv, pinnedSets: { 'rocm-peft': testRocmSet }, killGraceMs: 1500 },
        warn: () => {},
        grpoFormalScorer: scorer,
      });
      const run = await finished(sup, start(sup, { hyperparams: grpoPreset }).runId);
      const harnessOut = JSON.parse(readFileSync(join(run.outputDir, 'formal-scores.json'), 'utf8')) as { status: number; stdout: string; stderr: string };
      assert.equal(harnessOut.status, 0, harnessOut.stderr);
      assert.equal(run.status, 'completed', run.error ?? run.unsupportedReason);
      const result = JSON.parse(harnessOut.stdout.trim()) as { scores: number[]; foreign: string | null };
      assert.deepEqual(result.scores, [1, 0, 1, 0], 'contradiction proven → 1; satisfiable → 0; fenced block → 1; injected command → 0');
      assert.equal(result.foreign, 'verifier_unavailable', "the bridge refuses a spec that is not in this run's dataset (403)");
      assert.deepEqual(scorerCalls.map((c) => c.reward), [1, 0, 1, 0], 'every reward came from the FormalInvariantVerifier');
      assert.deepEqual(run.formalBridge, { specs: 1, calls: 4, passed: 2 });
      const seen = JSON.parse(readFileSync(join(run.outputDir, 'seen-config.json'), 'utf8')) as { verifier_policy: { formal_bridge?: { url: string; token: string } } };
      const bridge = seen.verifier_policy.formal_bridge;
      assert.ok(bridge, 'the worker config carries the formal bridge');
      assert.match(bridge.url, /^http:\/\/127\.0\.0\.1:\d+\/score$/);
      assert.match(bridge.token, /^[A-Za-z0-9_-]{32,}$/);
      // The bridge closed with the run: the URL no longer answers.
      await assert.rejects(
        fetch(bridge.url, { method: 'POST', headers: { authorization: `Bearer ${bridge.token}` }, body: JSON.stringify({ spec, completion: '(< x 0)' }) }),
        'bridge is closed after the run',
      );

      // Without a scorer the job is refused honestly (never scored another way).
      const bare = new ForgeTrainingSupervisor({
        resolveDataset: () => ({ trainPath: grpoPath, rowCount: grpoRows.length }),
        runnerOptions: { uvBin, uvPrefixArgs, workerScriptPath: workerFile, baseEnv: parentEnv, pinnedSets: { 'rocm-peft': testRocmSet }, killGraceMs: 1500 },
        warn: () => {},
      });
      const refused = await finished(bare, start(bare, { hyperparams: grpoPreset }).runId);
      assert.equal(refused.status, 'unsupported');
      assert.match(refused.unsupportedReason ?? '', /formal-invariant/);
    });

    // ------------------------------------------------------------------------------------------
    await check('GRPO formal bridge guards: token, Host, path, method, body, run-only specs; invalid spec 400; missing solver 503', async () => {
      const spec = JSON.stringify({ kind: 'z3', template: '(declare-const x Int)(assert {{completion}})(check-sat)' });
      const bridge = await startGrpoFormalRewardBridge(
        async (s, completion) => {
          if (completion === 'BADSPEC') throw new TypeError('formal-invariant spec kind must be lean4 or z3');
          if (completion === 'NOSOLVER') return { reward: 0, code: 'unavailable', status: 'skipped', detail: 'z3 not found' };
          if (completion === 'BOOM') throw new Error('solver crashed');
          return { reward: completion === '(< x 0)' ? 1 : 0, status: 'passed' };
        },
        { allowedSpecs: [spec], maxBodyBytes: 4096 },
      );
      const call = (opts: { token?: string; host?: string; path?: string; method?: string; body?: string }): Promise<{ status: number; json: Record<string, unknown> }> =>
        new Promise((resolveCall, reject) => {
          const u = new URL(bridge.url);
          const req = httpRequest(
            {
              host: '127.0.0.1',
              port: Number(u.port),
              path: opts.path ?? '/score',
              method: opts.method ?? 'POST',
              headers: {
                host: opts.host ?? u.host,
                'content-type': 'application/json',
                ...(opts.token !== '' ? { authorization: `Bearer ${opts.token ?? bridge.token}` } : {}),
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => resolveCall({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> }));
            },
          );
          req.on('error', reject);
          req.end(opts.body ?? '');
        });
      const body = (completion: string, s = spec): string => JSON.stringify({ spec: s, completion });
      try {
        assert.equal((await call({ body: body('(< x 0)') })).json.reward, 1);
        assert.equal((await call({ body: body('(> x 0)') })).json.reward, 0);
        assert.equal((await call({ token: '', body: body('(< x 0)') })).status, 401);
        assert.equal((await call({ token: 'x'.repeat(43), body: body('(< x 0)') })).status, 401);
        assert.equal((await call({ host: 'evil.example:80', body: body('(< x 0)') })).status, 421, 'DNS-rebinding Host refused');
        assert.equal((await call({ path: '/other', body: body('(< x 0)') })).status, 404);
        assert.equal((await call({ method: 'PUT', body: body('(< x 0)') })).status, 405);
        assert.equal((await call({ body: 'x'.repeat(5000) })).status, 413);
        assert.equal((await call({ body: '{nope' })).status, 400);
        assert.equal((await call({ body: JSON.stringify({ spec, completion: 'x', reward: 1 }) })).status, 400, 'no extra fields (no caller-set reward)');
        const foreign = await call({ body: body('(< x 0)', JSON.stringify({ kind: 'z3', template: '(assert {{completion}})(check-sat)' })) });
        assert.equal(foreign.status, 403, 'the bridge is not a general solver oracle');
        const bad = await call({ body: body('BADSPEC') });
        assert.equal(bad.status, 400);
        assert.equal(bad.json.code, FORGE_GRPO_FORMAL_SPEC_INVALID_CODE);
        const missing = await call({ body: body('NOSOLVER') });
        assert.equal(missing.status, 503, 'a missing solver is never a 0 reward');
        assert.equal(missing.json.code, FORGE_GRPO_FORMAL_BRIDGE_UNAVAILABLE_CODE);
        assert.equal((await call({ body: body('BOOM') })).status, 500);
        assert.deepEqual(bridge.stats(), { calls: 2, passed: 1, refused: 2 });
      } finally {
        await bridge.close();
      }
    });

    // ------------------------------------------------------------------------------------------
    await check('Pinned dependency sets and exact uv argv (argv array, no shell)', () => {
      const set = FORGE_PINNED_DEPENDENCY_SETS['rocm-peft'];
      const argv = buildUvRunArgv(set, '/w/forge_worker.py', 'train', ['--config', '/r/config.json']);
      assert.deepEqual(argv.slice(0, 13), [
        'run', '--no-project', '--isolated', '--no-config', '--no-env-file', '--managed-python',
        '--python', '3.11', '--exclude-newer', FORGE_DEPENDENCY_RESOLUTION_CUTOFF,
        '--index', 'https://download.pytorch.org/whl/rocm7.1', '--index-strategy',
      ]);
      assert.ok(argv.includes('torch==2.10.0+rocm7.1'));
      assert.ok(!argv.some((a) => a.startsWith('bitsandbytes')), 'no bitsandbytes on ROCm');
      assert.deepEqual(argv.slice(-6), ['python', '-I', '/w/forge_worker.py', 'train', '--config', '/r/config.json']);
      for (const s of Object.values(FORGE_PINNED_DEPENDENCY_SETS)) {
        for (const p of s.packages) assert.match(p.version, /^\d+\.\d+(\.\d+)?(\+[a-z0-9.]+)?$/, `${p.name} pinned exactly`);
      }
      assert.ok(FORGE_PINNED_DEPENDENCY_SETS['unsloth-cuda'].packages.some((p) => p.name === 'torch' && p.version.endsWith('+cu128')));
      assert.deepEqual(FORGE_PINNED_DEPENDENCY_SETS['mlx-lora'].platforms, ['darwin-arm64']);
      assert.ok(!FORGE_PINNED_DEPENDENCY_SETS['unsloth-cuda'].packages.some((p) => p.name.startsWith('unsloth')), 'LGPL unsloth-zoo never installed');
      assert.equal(defaultForgeWorkerScriptPath(), workerPy);
    });

    // ------------------------------------------------------------------------------------------
    await check('Real uv accepts the exact flag combination (no heavy packages); worker compiles on Python 3.10', () => {
      const realUv = process.env.AGENT_OS_FORGE_UV_BIN || findExecutable(['uv']);
      if (!realUv) return skip('real uv flags', 'uv is not installed on this machine');
      const set = FORGE_PINNED_DEPENDENCY_SETS['rocm-peft'];
      // Exact flags (incl. --index / --index-strategy / --exclude-newer / --managed-python and
      // `python -I`), with no --with packages and `-c` in place of the worker script.
      const argv = buildUvRunArgv({ ...set, packages: [] }, '-c', 'inventory', []).slice(0, -2);
      assert.deepEqual(argv.slice(-2), ['python', '-I']);
      argv.push('-c', 'import sys; print("forge-uv-ok", sys.version_info[:2])');
      const res = spawnSync(realUv, argv, { encoding: 'utf8', timeout: 240_000, cwd: scratch });
      if (res.status !== 0 && /network|dns|connect|timed out|tls|certificate|download/i.test(res.stderr)) {
        return skip('real uv flags', `offline: ${res.stderr.trim().split('\n').pop()}`);
      }
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /forge-uv-ok \(3, 11\)/);
      // The worker is valid Python 3.10 (the oldest supported interpreter).
      const py310 = buildUvRunArgv({ ...set, pythonVersion: '3.10', packages: [] }, '-c', 'inventory', []).slice(0, -2);
      py310.push('-B', '-c', 'import sys; compile(open(sys.argv[1], encoding="utf-8").read(), sys.argv[1], "exec"); print("py310-ok")', workerPy);
      const r310 = spawnSync(realUv, py310, { encoding: 'utf8', timeout: 240_000, cwd: scratch });
      if (r310.status !== 0 && /network|dns|connect|timed out|tls|certificate|download/i.test(r310.stderr)) {
        return skip('worker on Python 3.10', `offline: ${r310.stderr.trim().split('\n').pop()}`);
      }
      assert.equal(r310.status, 0, r310.stderr);
      assert.match(r310.stdout, /py310-ok/);
    });

    // ------------------------------------------------------------------------------------------
    await check('Real uv + real worker inventory (tiny pinned set) → unsupported: torch missing, never a cloud fallback', async () => {
      const realUv = process.env.AGENT_OS_FORGE_UV_BIN || findExecutable(['uv']);
      if (!realUv) return skip('real uv inventory', 'uv is not installed on this machine');
      const sup = new ForgeTrainingSupervisor({
        resolveDataset,
        inventoryTimeoutMs: 300_000,
        runnerOptions: {
          uvBin: realUv,
          baseEnv: process.env,
          pinnedSets: { 'rocm-peft': { ...FORGE_PINNED_DEPENDENCY_SETS['rocm-peft'], platforms: [currentPlatform], packages: [{ name: 'six', version: '1.17.0' }] } },
        },
        warn: () => {},
      });
      const run = await finished(sup, start(sup).runId);
      if (run.status === 'failed' && /network|dns|connect|timed out|tls|certificate|download|resolve/i.test(run.error ?? '')) {
        return skip('real uv inventory', `offline: ${(run.error ?? '').split('\n')[0]}`);
      }
      assert.equal(run.status, 'unsupported', run.error);
      assert.match(run.unsupportedReason ?? '', /missing required Python modules for rocm-peft: torch/);
      assert.equal(run.workerTerminated, true);
      const six = run.inventory?.packages.find((p) => p.name === 'six');
      assert.equal(six?.version, '1.17.0');
      assert.equal(run.inventory?.python.startsWith('3.11'), true);
      assert.equal(run.evidence.steps, 0);
    });

    // ------------------------------------------------------------------------------------------
    await check('Interrupted Torch training restores a complete, verified checkpoint and rejects changed bytes', async () => {
      const stateDir = join(scratch, 'state-continuation');
      const sup = makeSupervisor('continuation', { stateDir });
      const stopped = await finished(sup, start(sup).runId);
      assert.equal(stopped.status, 'memory_exhausted');
      assert.equal(stopped.checkpoint?.step, 1);
      const fresh = makeSupervisor('continuation', { stateDir });
      const params = { resumedFromRunId: stopped.runId };
      const resumed = await finished(fresh, start(fresh, params).runId);
      assert.equal(resumed.status, 'completed', resumed.error);
      assert.equal(resumed.resumedAtStep, 1);
      writeFileSync(join(stopped.checkpointPath!, 'optimizer.pt'), 'changed');
      const bad = await finished(fresh, start(fresh, params).runId);
      assert.equal(bad.status, 'failed');
      assert.match(bad.error ?? '', /checkpoint has changed/);
      assert.equal(bad.evidence.steps, 0);
    });

    await check('Happy path: inventory gate → train → completed with telemetry, evidence, deterministic artifactDigest, scrubbed env', async () => {
      resetUvLog();
      const stateDir = join(scratch, 'state-happy');
      // POSIX: resolve uv through AGENT_OS_FORGE_UV_BIN instead of the explicit option.
      const sup = isWin
        ? makeSupervisor('happy', { stateDir })
        : makeSupervisor('happy', { stateDir }, { uvBin: undefined, baseEnv: { ...parentEnv, AGENT_OS_FORGE_UV_BIN: uvBin } });
      const run0 = start(sup);
      assert.equal(run0.status, 'queued');
      const run = await finished(sup, run0.runId);
      assert.equal(run.status, 'completed', run.error);
      assert.equal(run.workerTerminated, true);
      assert.equal(run.exitCode, 0);
      assert.equal(run.telemetry.length, 3);
      assert.deepEqual(run.telemetry.map((t) => t.step), [1, 2, 3]);
      assert.equal(run.telemetry[0]!.learningRate, 0.0001);
      assert.equal(run.telemetry[2]!.learningRate, undefined);
      assert.deepEqual(
        { steps: run.evidence.steps, checkpoints: run.evidence.checkpoints, reloadOk: run.evidence.reloadOk, done: run.evidence.done },
        { steps: 3, checkpoints: 1, reloadOk: true, done: true },
      );
      assert.ok(!run.evidence.reloadSample?.includes('sk-ant-api03'), 'reload sample redacted');
      assert.equal(run.adapterDir, join(run.outputDir, 'adapter'));
      assert.equal(run.artifactDigest, expectedDirDigest(run.adapterDir!));
      assert.equal(run.uv?.version, '0.11.32');
      assert.equal(run.dataset?.rowCount, 2);
      assert.equal(run.dataset?.sha256, createHash('sha256').update(readFileSync(datasetPath)).digest('hex'));
      assert.equal(run.licenseCheck?.ok, true);
      assert.deepEqual(run.licenseCheck?.excepted?.map((e) => e.name).sort(), ['certifi', 'trl']);
      assert.equal(run.inventory?.device.hipVersion, '7.1.25424');
      assert.deepEqual(run.dependencySet.packages.map((p) => p.name), ['torch', 'peft', 'trl']);
      assert.equal(run.dependencySet.index, 'https://download.pytorch.org/whl/rocm7.1');

      // Worker saw the validated config (MoE-safe freezing preserved, steps from the preset).
      const cfg = JSON.parse(readFileSync(join(run.outputDir, 'seen-config.json'), 'utf8')) as Record<string, any>;
      assert.equal(cfg.schema, 'agent-os-forge-train/1');
      assert.equal(cfg.method, 'LoRA');
      assert.equal(cfg.max_steps, 3);
      assert.equal(cfg.save_steps, 2);
      assert.equal(cfg.lora.freeze_routed_experts, true);
      assert.deepEqual(cfg.lora.target_modules, ['q_proj', 'k_proj', 'v_proj', 'o_proj', 'shared_expert_gate']);
      assert.equal(cfg.dataset_train_path, join(run.runDir, 'train.jsonl'));
      assert.equal(cfg.parent_pid, process.pid);

      // uv was invoked exactly with the built argv for inventory, then train.
      const log = readUvLog();
      assert.equal(log.length, 2);
      assert.deepEqual(log[0]!.argv, buildUvRunArgv(testRocmSet, workerPaths.happy!, 'inventory', ['--backend', 'rocm-peft']));
      assert.deepEqual(log[1]!.argv, buildUvRunArgv(testRocmSet, workerPaths.happy!, 'train', ['--config', join(run.runDir, 'config.json')]));

      // Env scrub: no secrets reach uv or the worker; HF_TOKEN only from AGENT_OS_FORGE_HF_TOKEN.
      const workerEnv = JSON.parse(readFileSync(join(run.outputDir, 'env.json'), 'utf8')) as Record<string, string>;
      for (const env of [log[0]!.env, log[1]!.env, workerEnv]) {
        const dump = JSON.stringify(env);
        assert.ok(!dump.includes(fakeSecret), 'fake secret never visible to the child');
        assert.ok(!dump.includes('hf_parent_should_not_leak'));
        assert.ok(!dump.includes('secretpw'), 'proxy credentials dropped');
        assert.equal(env.ANTHROPIC_API_KEY, undefined);
        assert.equal(env.FORGE_FAKE_SECRET_API_KEY, undefined);
        assert.equal(env.AGENT_OS_FORGE_HF_TOKEN, undefined);
        assert.equal(env.HF_TOKEN, 'hf_forge_token_for_worker');
        assert.equal(env.HTTP_PROXY, 'http://proxy.invalid:8080');
        assert.equal(env.HF_HOME, parentEnv.HF_HOME);
      }
      assert.equal(buildForgeWorkerEnv({ PATH: '/bin', GITHUB_TOKEN: 'x', HF_TOKEN: 'y' }).HF_TOKEN, undefined);

      // Deterministic digest: a second identical run yields the same adapter digest.
      const again = await finished(sup, start(sup).runId);
      assert.equal(again.status, 'completed', again.error);
      assert.equal(again.artifactDigest, run.artifactDigest);
      completedRun = run;
      completedSup = sup;
    });

    // ------------------------------------------------------------------------------------------
    await check('Missing reload_ok → failed "incomplete training evidence"', async () => {
      const sup = makeSupervisor('noReload');
      const run = await finished(sup, start(sup).runId);
      assert.equal(run.status, 'failed');
      assert.match(run.error ?? '', /incomplete training evidence \(missing: reload_ok\)/);
      assert.equal(run.artifactDigest, undefined);
    });

    // ------------------------------------------------------------------------------------------
    await check('AGPL package in the resolved environment → unsupported; training never launched', async () => {
      resetUvLog();
      const sup = makeSupervisor('agpl');
      const run = await finished(sup, start(sup).runId);
      assert.equal(run.status, 'unsupported');
      assert.match(run.unsupportedReason ?? '', /unsloth-studio@1\.0\.0 \(AGPL-3\.0\)/);
      assert.equal(run.licenseCheck?.ok, false);
      assert.equal(readUvLog().length, 1, 'only the inventory command ran');
      assert.equal(run.telemetry.length, 0);
    });

    await check('rocm-peft without torch.version.hip → unsupported with the exact reason', async () => {
      const sup = makeSupervisor('noHip');
      const run = await finished(sup, start(sup).runId);
      assert.equal(run.status, 'unsupported');
      assert.match(run.unsupportedReason ?? '', /torch\.version\.hip/);
      assert.match(run.unsupportedReason ?? '', /2\.10\.0\+cpu/);
    });

    await check('uv missing → unsupported (not failed), no cloud fallback; platform gate', async () => {
      const sup = makeSupervisor('happy', {}, { uvBin: join(scratch, 'no-such-dir', 'uv'), uvPrefixArgs: [] });
      const run = await finished(sup, start(sup).runId);
      assert.equal(run.status, 'unsupported');
      assert.match(run.unsupportedReason ?? '', /uv binary .* does not exist/);
      assert.match(run.unsupportedReason ?? '', /No cloud fallback/);
      const supPath = makeSupervisor('happy', {}, { uvBin: undefined, uvPrefixArgs: [], baseEnv: { PATH: join(scratch, 'empty-bin') } });
      const run2 = await finished(supPath, start(supPath).runId);
      assert.equal(run2.status, 'unsupported');
      assert.match(run2.unsupportedReason ?? '', /uv was not found on PATH/);
      const supPlat = makeSupervisor('happy', {}, { pinnedSets: { 'rocm-peft': { ...testRocmSet, platforms: ['darwin-arm64'] } } });
      const run3 = await finished(supPlat, start(supPlat).runId);
      assert.equal(run3.status, 'unsupported');
      assert.match(run3.unsupportedReason ?? '', /no reviewed dependency set for/);
    });

    // ------------------------------------------------------------------------------------------
    await check('OOM: worker memory_exhausted event and "HIP out of memory" stderr → memory_exhausted; "bloom" → failed', async () => {
      const supA = makeSupervisor('oomEvent');
      const runA = await finished(supA, start(supA).runId);
      assert.equal(runA.status, 'memory_exhausted');
      assert.match(runA.error ?? '', /HIP out of memory/);
      const supB = makeSupervisor('oomStderr');
      const runB = await finished(supB, start(supB).runId);
      assert.equal(runB.status, 'memory_exhausted', runB.error);
      const supC = makeSupervisor('bloom');
      const runC = await finished(supC, start(supC).runId);
      assert.equal(runC.status, 'failed');
      assert.match(runC.error ?? '', /bloom tokenizer/);
      assert.equal(isOutOfMemoryText('bloom filter / zoom / room'), false);
      assert.equal(isOutOfMemoryText('torch.OutOfMemoryError: CUDA out of memory.'), true);
      assert.equal(isOutOfMemoryText('[METAL] kIOGPUCommandBufferCallbackErrorOutOfMemory'), true);
      assert.equal(isOutOfMemoryText('process killed: OOM'), true);
    });

    // ------------------------------------------------------------------------------------------
    await check('Telemetry validation: NaN / huge / negative / fractional / unknown / oversized rejected; ring capped at 2000', async () => {
      const sup = makeSupervisor('telemetry');
      const run = await finished(sup, start(sup).runId);
      assert.equal(run.status, 'completed', run.error);
      assert.equal(run.telemetry.length, 2000);
      assert.equal(run.telemetryDropped, 100);
      assert.equal(run.telemetry[0]!.step, 101);
      assert.equal(run.telemetry[1999]!.step, 2100);
      assert.ok(run.telemetry.every((t) => Number.isFinite(t.loss) && t.loss <= 1e6 && t.memoryMb >= 0));
      assert.equal(run.evidence.steps, 2100);
      assert.ok(run.rejectedEvents >= 7, `rejected ${run.rejectedEvents}`);
      assert.equal(run.droppedLines, 1, 'oversized line dropped');
      assert.equal(run.evidence.checkpoints, 1, 'checkpoint outside the run dir rejected');
      const nan = parseForgeWorkerEvent('{"event":"step","step":1,"loss":NaN,"tokens_per_sec":1,"memory_mb":1}');
      assert.equal(nan.ok, false);
    });

    // ------------------------------------------------------------------------------------------
    await check('Cancel a worker that ignores SIGTERM: cancelling → SIGKILL after grace, workerTerminated only after exit, no telemetry after cancel, grandchild dead', async () => {
      const sup = makeSupervisor('stubborn');
      const run = start(sup);
      await waitFor(() => run.telemetry.length >= 3 && existsSync(join(run.outputDir, 'grandchild.pid')), 20_000, 'stubborn worker running');
      const grandchild = Number(readFileSync(join(run.outputDir, 'grandchild.pid'), 'utf8'));
      assert.ok(isProcessAlive(grandchild), 'grandchild alive before cancel');
      assert.equal(run.status, 'running');
      assert.equal(run.workerTerminated, false);
      const t0 = Date.now();
      const c1 = sup.cancelRun(run.runId);
      assert.equal(c1?.status, 'cancelling');
      assert.equal(c1?.workerTerminated, false);
      const telemetryAtCancel = run.telemetry.length;
      await sleep(400);
      assert.equal(run.status, 'cancelling', 'still waiting for the SIGTERM-ignoring worker');
      assert.equal(run.workerTerminated, false);
      assert.equal(sup.cancelRun(run.runId)?.status, 'cancelling', 'cancel is idempotent');
      await sup.waitForRun(run.runId, 30_000);
      const elapsed = Date.now() - t0;
      assert.equal(run.status, 'cancelled');
      assert.equal(run.workerTerminated, true);
      assert.ok(elapsed >= 1400, `SIGKILL only after the grace period (${elapsed} ms)`);
      assert.equal(run.telemetry.length, telemetryAtCancel, 'telemetry after cancel ignored');
      assert.ok(run.ignoredAfterCancel > 0);
      if (!isWin) {
        assert.equal(run.exitSignal, 'SIGKILL');
        await waitFor(() => !isProcessAlive(grandchild), 5_000, 'grandchild exit');
        assert.equal(isProcessAlive(grandchild), false, 'grandchild in the process group is dead');
      }
      assert.equal(sup.cancelRun(run.runId)?.status, 'cancelled', 'cancel after exit is idempotent');
    });

    await check('A descendant that outlives the worker and holds stdout is reaped; the run still completes', async () => {
      const sup = makeSupervisor('lingering');
      const t0 = Date.now();
      const run = await finished(sup, start(sup).runId);
      assert.equal(run.status, 'completed', run.error);
      assert.equal(run.workerTerminated, true);
      assert.ok(Date.now() - t0 < 20_000, 'never blocked on the lingering descendant');
      if (!isWin) {
        const grandchild = Number(readFileSync(join(run.outputDir, 'grandchild.pid'), 'utf8'));
        await waitFor(() => !isProcessAlive(grandchild), 5_000, 'lingering grandchild exit');
      }
    });

    // ------------------------------------------------------------------------------------------
    await check('Persistence: completed runs survive restart; active runs become interrupted; concurrency guard', async () => {
      const stateDir = join(scratch, 'state-happy');
      const reloaded = new ForgeTrainingSupervisor({ stateDir, warn: () => {} });
      const r = reloaded.getRun(completedRun!.runId);
      assert.equal(r?.status, 'completed');
      assert.equal(r?.artifactDigest, completedRun!.artifactDigest);
      assert.equal(r?.telemetry.length, 3);

      const liveDir = join(scratch, 'state-live');
      const sup = makeSupervisor('stubborn', { stateDir: liveDir });
      const run = start(sup);
      await waitFor(() => run.status === 'running' && run.telemetry.length >= 1, 20_000, 'live run');
      // Second job while one is active → busy.
      assert.throws(() => start(sup), (err: unknown) => err instanceof ForgeError && err.code === FORGE_TRAINING_BUSY_CODE && err.status === 409);
      const snapshot = join(scratch, 'snapshot.json');
      copyFileSync(join(liveDir, 'forge-runs.json'), snapshot);
      // "Restart" while the detached worker is alive.
      const restarted = new ForgeTrainingSupervisor({ stateDir: liveDir, warn: () => {} });
      const ri = restarted.getRun(run.runId)!;
      assert.equal(ri.status, 'interrupted');
      assert.equal(ri.workerTerminated, isWin ? true : false, 'worker still alive is reported honestly');
      sup.cancelRun(run.runId);
      await sup.waitForRun(run.runId, 30_000);
      assert.equal(run.status, 'cancelled');
      // Restart from a snapshot taken while running, after the worker is gone.
      const deadDir = join(scratch, 'state-dead');
      mkdirSync(deadDir, { recursive: true });
      copyFileSync(snapshot, join(deadDir, 'forge-runs.json'));
      const afterDeath = new ForgeTrainingSupervisor({ stateDir: deadDir, warn: () => {} });
      const rd = afterDeath.getRun(run.runId)!;
      assert.equal(rd.status, 'interrupted');
      assert.equal(rd.workerTerminated, true);
      assert.match(rd.error ?? '', /interrupted/);
      const persisted = JSON.parse(readFileSync(join(deadDir, 'forge-runs.json'), 'utf8')) as { runs: ForgeTrainRun[] };
      assert.equal(persisted.runs.find((x) => x.runId === run.runId)?.status, 'interrupted', 'interrupted state persisted');
    });

    await check('Corrupt or schema-invalid state file is quarantined and the supervisor starts empty', () => {
      for (const [i, body] of ['{not json', JSON.stringify({ version: 1, runs: [{ runId: 'bad' }], mergeJobs: [] })].entries()) {
        const dir = join(scratch, `state-corrupt-${i}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'forge-runs.json'), body);
        const warnings: string[] = [];
        const sup = new ForgeTrainingSupervisor({ stateDir: dir, warn: (m) => warnings.push(m) });
        assert.equal(sup.listRuns().length, 0);
        assert.equal(existsSync(join(dir, 'forge-runs.json')), false);
        assert.equal(readdirSync(dir).filter((f) => f.startsWith('forge-runs.json.corrupt-')).length, 1);
        assert.match(warnings.join('\n'), /quarantined/);
      }
    });

    // ------------------------------------------------------------------------------------------
    await check('Merge job: merged artifact digested; quantization without llama.cpp → unsupported; not-ready runs refused', async () => {
      const notReady = makeSupervisor('noReload');
      const failedRun = await finished(notReady, start(notReady).runId);
      assert.throws(
        () => notReady.startMergeJob({ runId: failedRun.runId, quant: 'Q4_K_M' }),
        (err: unknown) => err instanceof ForgeError && err.code === FORGE_MERGE_NOT_READY_CODE,
      );
      // Reuse the completed run from the happy path; switch the worker script to the merge fake.
      const stateDir = join(scratch, 'state-happy');
      const sup = makeSupervisor('merge', { stateDir });
      const job0 = sup.startMergeJob({ runId: completedRun!.runId, quant: 'Q4_K_M' });
      assert.equal(job0.status, 'queued');
      const job = (await sup.waitForRun(job0.jobId, 60_000)) as ForgeMergeJob;
      assert.equal(job.status, 'unsupported', job.error);
      assert.match(job.unsupportedReason ?? '', /llama\.cpp/);
      assert.equal(job.mergedPath, join(job.outputDir, 'merged'));
      assert.equal(job.mergedArtifactDigest, expectedDirDigest(job.mergedPath!));
      assert.equal(job.quantizedPath, undefined);
      assert.equal(job.workerTerminated, true);
      assert.equal(job.format, 'gguf');
      assert.equal(completedSup?.getRun(completedRun!.runId)?.status, 'completed');
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }

  console.log(`\nverify-phase37-forge-training: ${passed} passed, ${failed} failed, ${skipped} skipped`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
