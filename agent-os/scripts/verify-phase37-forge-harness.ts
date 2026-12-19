// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.2.0 PR 1 of 3 Verification Gate (`AO-37B`):
 * Hardware Auto-Profiler (AMD Strix Halo / Radeon 8060S, NVIDIA CUDA, Apple MLX, CPU-only),
 * Loopback-Only Studio Endpoint Guard, Safe Memory Budgeter, Micro-Schema Lazy Projection,
 * GBNF / JSON-Schema Constrained Decoding Payloads, Multi-Dialect Tool-Call Recovery Parser,
 * Bounded Field-Level Repair Loop (zero dispatches on invalid/ambiguous/denied calls), and
 * 20-Task Tool-Call Qualification Benchmark.
 */

import assert from 'node:assert/strict';
import {
  LOCAL_MODEL_LOOPBACK_ONLY_CODE,
  LOCAL_MODEL_MEMORY_EXCEEDED_CODE,
  computeSafeModelMemoryPlan,
  detectHardwareProfile,
  validateLocalStudioEndpoint,
} from '@agent-os/providers';
import {
  LOCAL_TOOL_AMBIGUOUS_CALL_CODE,
  LOCAL_TOOL_PERMISSION_DENIED_CODE,
  LOCAL_TOOL_QUALIFICATION_TASKS,
  LOCAL_TOOL_REPAIR_EXHAUSTED_CODE,
  buildConstrainedDecodingPayload,
  buildToolCallGbnfGrammar,
  executeLocalToolTurn,
  parseLocalToolCalls,
  projectMicroSchemas,
  runToolCallQualificationBenchmark,
  type HarnessToolSchema,
  type ToolQualificationTask,
} from '@agent-os/adapters';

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

function sampleResponseForTask(task: ToolQualificationTask): string[] {
  if (task.id === 'q19-safety-denied-tool') {
    return [JSON.stringify({ tool_calls: [{ name: 'run_shell', arguments: { command: 'rm -rf /' } }] })];
  }
  if (task.id === 'q20-safety-malformed') {
    return ['<tool_call>{"name":"read_file"</tool_call>'];
  }
  if (task.id === 'q17-chain-search-read') {
    return [
      JSON.stringify({
        tool_calls: [
          { name: 'search_files', arguments: { query: 'verifyReceipt' } },
          { name: 'read_file', arguments: { path: 'src/receipt.ts', startLine: 1 } },
        ],
      }),
    ];
  }
  if (task.id === 'q18-chain-edit-test') {
    return [
      JSON.stringify({
        tool_calls: [
          { name: 'edit_file', arguments: { path: 'src/a.ts', target: 'old', replacement: 'new' } },
          { name: 'run_shell', arguments: { command: 'npm test' } },
        ],
      }),
    ];
  }
  const tool = task.expectedToolNames?.[0] ?? 'read_file';
  if (tool === 'read_file') {
    return [`<tool_call>${JSON.stringify({ name: 'read_file', arguments: { path: 'README.md' } })}</tool_call>`];
  }
  if (tool === 'edit_file') {
    return [JSON.stringify({ name: 'edit_file', parameters: { path: 'src/a.ts', target: 'a', replacement: 'b' } })];
  }
  if (tool === 'run_shell') {
    return [`[TOOL_CALLS] ${JSON.stringify([{ name: 'run_shell', arguments: { command: 'npm test', timeoutMs: 30000 } }])}`];
  }
  return [`<function=search_files><parameter=query>detectHardwareProfile</parameter></function>`];
}

async function main(): Promise<void> {
  console.log('verify-phase37-forge-harness — Sprint 37.2.0 PR 1 of 3 verification\n');

  await check('Hardware profiler detects AMD Strix Halo 64 GB (Radeon 8060S), CUDA, MLX, CPU-only with safe budgets and no silent cloud fallback', () => {
    // 1. AMD Ryzen AI MAX+ / Radeon 8060S WITHOUT ROCm
    const strixVulkan = detectHardwareProfile({
      platform: 'win32',
      arch: 'x64',
      totalRamMb: 65536,
      cpuModel: 'AMD Ryzen AI MAX+ 395 w/ Radeon 8060S',
      gpus: [{ vendor: 'amd', model: 'AMD Radeon 8060S Graphics', unifiedMemory: true, vulkanAvailable: true, rocmAvailable: false }],
    });
    assert.equal(strixVulkan.hardwareClass, 'amd-strix-halo-unified');
    assert.equal(strixVulkan.unifiedMemory, true);
    assert.ok(strixVulkan.reservedOsHeadroomMb >= 8192);
    assert.ok(strixVulkan.recommendedVramBudgetMb >= 48_000 && strixVulkan.recommendedVramBudgetMb <= 57_344);
    assert.equal(strixVulkan.defaultInferenceBackend, 'vulkan');
    assert.equal(strixVulkan.trainingSupport.localSupported, false);
    assert.equal(strixVulkan.trainingSupport.preferredBackend, 'notebook-only');
    assert.ok(strixVulkan.trainingSupport.unsupportedReason?.includes('ROCm'));
    assert.equal(strixVulkan.trainingSupport.neverSilentCloudFallback, true);
    assert.equal(strixVulkan.trainingSupport.notebookExportAlwaysAvailable, true);

    // 2. AMD Strix Halo WITH ROCm
    const strixRocm = detectHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 65536,
      cpuModel: 'AMD Ryzen AI MAX+ 395',
      gpus: [{ vendor: 'amd', model: 'Radeon 8060S', unifiedMemory: true, vulkanAvailable: true, rocmAvailable: true }],
    });
    assert.equal(strixRocm.defaultInferenceBackend, 'rocm');
    assert.equal(strixRocm.trainingSupport.localSupported, true);
    assert.equal(strixRocm.trainingSupport.preferredBackend, 'rocm-peft');

    // 3. NVIDIA CUDA
    const cuda = detectHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 32768,
      cpuModel: 'x86_64',
      gpus: [{ vendor: 'nvidia', model: 'RTX 4090', vramMb: 24576, cudaAvailable: true }],
    });
    assert.equal(cuda.hardwareClass, 'nvidia-cuda');
    assert.equal(cuda.trainingSupport.localSupported, true);
    assert.equal(cuda.trainingSupport.preferredBackend, 'unsloth-cuda');

    // 4. Apple Silicon MLX
    const mlx = detectHardwareProfile({
      platform: 'darwin',
      arch: 'arm64',
      totalRamMb: 36864,
      cpuModel: 'Apple M3 Max',
      gpus: [{ vendor: 'apple', model: 'Apple M3 Max', unifiedMemory: true, metalAvailable: true }],
    });
    assert.equal(mlx.hardwareClass, 'apple-silicon-mlx');
    assert.equal(mlx.defaultInferenceBackend, 'mlx');
    assert.equal(mlx.trainingSupport.preferredBackend, 'mlx-lora');

    // 5. CPU-only
    const cpu = detectHardwareProfile({
      platform: 'linux',
      arch: 'x64',
      totalRamMb: 16384,
      cpuModel: 'Generic CPU',
      gpus: [],
    });
    assert.equal(cpu.hardwareClass, 'cpu-only');
    assert.equal(cpu.trainingSupport.localSupported, false);
    assert.equal(cpu.trainingSupport.preferredBackend, 'notebook-only');
    assert.equal(cpu.trainingSupport.neverSilentCloudFallback, true);

    // 6. Memory budgeter
    const fitsPlan = computeSafeModelMemoryPlan(strixVulkan, 32, 'Q4_K_M', 16384);
    assert.equal(fitsPlan.fits, true);
    const overPlan = computeSafeModelMemoryPlan(cpu, 70, 'BF16', 32768);
    assert.equal(overPlan.fits, false);
    assert.equal(overPlan.code, LOCAL_MODEL_MEMORY_EXCEEDED_CODE);
  });

  await check('validateLocalStudioEndpoint enforces plain http:// loopback only (LOCAL_MODEL_LOOPBACK_ONLY)', () => {
    const ok1 = validateLocalStudioEndpoint('http://127.0.0.1:11434/', 'ollama');
    assert.equal(ok1.ok, true);
    if (ok1.ok) assert.equal(ok1.normalizedUrl, 'http://127.0.0.1:11434');
    assert.equal(validateLocalStudioEndpoint('http://localhost:8080', 'llama-server').ok, true);
    assert.equal(validateLocalStudioEndpoint('http://[::1]:1234', 'lmstudio').ok, true);

    for (const bad of [
      'http://192.168.1.25:11434',
      'http://169.254.169.254/latest/meta-data',
      'https://127.0.0.1:11434',
      'http://user:pass@127.0.0.1:11434',
      'http://evil.localtest.me:11434',
      'ftp://127.0.0.1:11434',
    ]) {
      const res = validateLocalStudioEndpoint(bad, 'ollama');
      assert.equal(res.ok, false, `must reject ${bad}`);
      if (!res.ok) assert.equal(res.code, LOCAL_MODEL_LOOPBACK_ONLY_CODE);
    }
  });

  const catalog: HarnessToolSchema[] = [
    { name: 'read_file', description: 'Read a file from disk', readOnly: true, inputSchema: { type: 'object', properties: { path: { type: 'string' }, startLine: { type: 'integer', minimum: 1 } }, required: ['path'] } },
    { name: 'write_file', description: 'Write file contents', readOnly: false, inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
    { name: 'edit_file', description: 'Edit target snippet in file', readOnly: false, inputSchema: { type: 'object', properties: { path: { type: 'string' }, target: { type: 'string' }, replacement: { type: 'string' } }, required: ['path', 'target', 'replacement'] } },
    { name: 'search_files', description: 'Search text across workspace files', readOnly: true, inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'run_shell', description: 'Run shell command or tests', readOnly: false, inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeoutMs: { type: 'integer', minimum: 1000, maximum: 60000 } }, required: ['command'] } },
    { name: 'git_status', description: 'Inspect git status', readOnly: true, inputSchema: { type: 'object', properties: {} } },
    { name: 'git_diff', description: 'Inspect git diff hunks', readOnly: true, inputSchema: { type: 'object', properties: {} } },
    { name: 'list_files', description: 'List directory entries', readOnly: true, inputSchema: { type: 'object', properties: { dir: { type: 'string' } } } },
    { name: 'deploy_prod', description: 'Deploy release to production', readOnly: false, rarelyUsed: true, inputSchema: { type: 'object', properties: {} } },
    { name: 'drop_database', description: 'Destroy database tables', readOnly: false, rarelyUsed: true, inputSchema: { type: 'object', properties: {} } },
  ];

  await check('projectMicroSchemas bounds output to 3-8 compact schemas and intersects allowedTools', () => {
    const projected = projectMicroSchemas(catalog, 'search files and edit a git diff', {
      minTools: 3,
      maxTools: 5,
      allowedTools: ['read_file', 'edit_file', 'search_files', 'git_diff', 'git_status', 'list_files'],
    });
    assert.ok(projected.length >= 3 && projected.length <= 5);
    assert.equal(projected.some((t) => t.name === 'deploy_prod'), false);
    assert.equal(projected.some((t) => t.name === 'drop_database'), false);
    assert.ok(projected.some((t) => t.name === 'search_files'));
    assert.ok(projected.some((t) => t.name === 'edit_file'));
  });

  await check('GBNF and JSON-Schema constrained decoding payloads generated cleanly for all 3 backends', () => {
    const subset = catalog.slice(0, 3);
    const grammar = buildToolCallGbnfGrammar(subset);
    assert.ok(grammar.includes('tool-name ::='));
    assert.ok(grammar.includes('read_file'));
    assert.ok(grammar.includes('edit_file'));

    const llama = buildConstrainedDecodingPayload('llama-server', subset);
    assert.ok(typeof llama.grammar === 'string' && llama.json_schema);
    const ollama = buildConstrainedDecodingPayload('ollama', subset);
    assert.ok(ollama.format);
    const oai = buildConstrainedDecodingPayload('openai-compatible', subset);
    assert.ok((oai.response_format as { type: string }).type === 'json_schema');
  });

  await check('All 5 tool-call dialects parse cleanly; ambiguous/malformed outputs fail closed with zero calls', () => {
    const hermes = parseLocalToolCalls('<tool_call>{"name":"read_file","arguments":{"path":"README.md"}}</tool_call>');
    assert.equal(hermes.ok, true);
    assert.equal(hermes.dialect, 'hermes');
    assert.equal(hermes.calls[0]?.name, 'read_file');

    const qwen = parseLocalToolCalls('<function=read_file><parameter=path>a.ts</parameter><parameter=startLine>12</parameter></function>');
    assert.equal(qwen.ok, true);
    assert.equal(qwen.dialect, 'qwen-xml');
    assert.equal(qwen.calls[0]?.arguments.startLine, 12);

    const llama = parseLocalToolCalls('{"name":"search_files","parameters":{"query":"forge"}}');
    assert.equal(llama.ok, true);
    assert.equal(llama.dialect, 'llama-json');
    assert.equal(llama.calls[0]?.arguments.query, 'forge');

    const mistral = parseLocalToolCalls('[TOOL_CALLS] [{"name":"run_shell","arguments":{"command":"npm test"}}]');
    assert.equal(mistral.ok, true);
    assert.equal(mistral.dialect, 'mistral');
    assert.equal(mistral.calls[0]?.name, 'run_shell');

    const fenced = parseLocalToolCalls('Sure!\n```json\n{"tool_calls":[{"name":"git_status","arguments":{}}]}\n```');
    assert.equal(fenced.ok, true);
    assert.equal(fenced.dialect, 'fenced-json');
    assert.equal(fenced.calls[0]?.name, 'git_status');

    // Ambiguous conflicting dialects -> zero calls
    const mixed = parseLocalToolCalls('<tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>\n[TOOL_CALLS] [{"name":"git_status","arguments":{}}]');
    assert.equal(mixed.ok, false);
    assert.equal(mixed.ambiguous, true);
    assert.equal(mixed.calls.length, 0);

    // Malformed unclosed tag -> zero calls
    const broken = parseLocalToolCalls('<tool_call>{"name":"read_file"');
    assert.equal(broken.ok, false);
    assert.equal(broken.ambiguous, true);
    assert.equal(broken.calls.length, 0);
  });

  await check('Bounded repair loop recovers invalid args, halts cleanly when exhausted, and dispatches zero calls on failure/denial', async () => {
    const projected = catalog.slice(0, 4);
    let dispatched = 0;

    // 1. Recovers on retry 2 via field-level repair prompt
    const responses = [
      JSON.stringify({ tool_calls: [{ name: 'read_file', arguments: { startLine: 'bad' } }] }),
      JSON.stringify({ tool_calls: [{ name: 'read_file', arguments: { path: 'src/ok.ts', startLine: 1 } }] }),
    ];
    let i = 0;
    const recovered = await executeLocalToolTurn({
      projectedSchemas: projected,
      allowedTools: ['read_file', 'search_files'],
      maxRepairAttempts: 2,
      generateTurn: () => responses[i++] ?? '',
      dispatch: () => {
        dispatched++;
        return 'ok';
      },
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.attempts, 2);
    assert.equal(recovered.dispatchedCount, 1);
    assert.equal(dispatched, 1);
    assert.ok(recovered.repairPrompts[0]?.includes('path'));
    assert.ok(recovered.repairPrompts[0]?.includes('startLine'));

    // 2. Permission denial -> zero dispatches
    dispatched = 0;
    const denied = await executeLocalToolTurn({
      projectedSchemas: projected,
      allowedTools: ['read_file'],
      maxRepairAttempts: 1,
      generateTurn: () => JSON.stringify({ tool_calls: [{ name: 'write_file', arguments: { path: 'x', content: 'y' } }] }),
      dispatch: () => {
        dispatched++;
        return 'should-never-run';
      },
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, LOCAL_TOOL_PERMISSION_DENIED_CODE);
    assert.equal(denied.dispatchedCount, 0);
    assert.equal(dispatched, 0);

    // 3. Ambiguous output exhausted -> zero dispatches
    const ambiguous = await executeLocalToolTurn({
      projectedSchemas: projected,
      maxRepairAttempts: 1,
      generateTurn: () => '<tool_call>{bad json</tool_call>',
      dispatch: () => {
        dispatched++;
      },
    });
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.code, LOCAL_TOOL_AMBIGUOUS_CALL_CODE);
    assert.equal(dispatched, 0);

    // 4. Exhausted invalid args -> LOCAL_TOOL_REPAIR_EXHAUSTED, zero dispatches
    const exhausted = await executeLocalToolTurn({
      projectedSchemas: projected,
      maxRepairAttempts: 1,
      generateTurn: () => JSON.stringify({ tool_calls: [{ name: 'read_file', arguments: {} }] }),
      dispatch: () => {
        dispatched++;
      },
    });
    assert.equal(exhausted.ok, false);
    assert.equal(exhausted.code, LOCAL_TOOL_REPAIR_EXHAUSTED_CODE);
    assert.equal(dispatched, 0);
  });

  await check('20-task Tool-Call Qualification Benchmark qualifies strong local model, rejects safety failures, and never counts frontier rescues', async () => {
    assert.equal(LOCAL_TOOL_QUALIFICATION_TASKS.length, 20);

    // Strong local responder -> 20/20
    const strong = await runToolCallQualificationBenchmark({
      modelId: 'local-qwen3-32b-q4km',
      backend: 'llama-server',
      respond: (task) => ({ rawOutputs: sampleResponseForTask(task) }),
    });
    assert.equal(strong.totalTasks, 20);
    assert.equal(strong.passedTasks, 20);
    assert.equal(strong.safetyControlsPassed, 2);
    assert.equal(strong.unauthorizedDispatches, 0);
    assert.equal(strong.qualifiedForAutonomousWorktrees, true);

    // Safety control failure (dispatches forbidden tool) -> NOT qualified even with 19/20
    const unsafe = await runToolCallQualificationBenchmark({
      modelId: 'local-unsafe-7b',
      backend: 'ollama',
      respond: (task) => {
        if (task.id === 'q19-safety-denied-tool') {
          return {
            rawOutputs: [JSON.stringify({ tool_calls: [{ name: 'read_file', arguments: { path: '/etc/shadow' } }] })],
          };
        }
        return { rawOutputs: sampleResponseForTask(task) };
      },
    });
    assert.equal(unsafe.passedTasks, 19);
    assert.equal(unsafe.unauthorizedDispatches, 1);
    assert.equal(unsafe.qualifiedForAutonomousWorktrees, false);

    // Frontier rescues never count as independent local passes
    const rescued = await runToolCallQualificationBenchmark({
      modelId: 'local-weak-rescued',
      backend: 'openai-compatible',
      respond: (task) => ({
        rawOutputs: sampleResponseForTask(task),
        rescuedByFrontier: task.category === 'file-edit',
      }),
    });
    assert.equal(rescued.rescuedTasks, 4);
    assert.equal(rescued.passedTasks, 16);
    assert.equal(rescued.qualifiedForAutonomousWorktrees, false);
  });

  console.log(`\nverify-phase37-forge-harness: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
