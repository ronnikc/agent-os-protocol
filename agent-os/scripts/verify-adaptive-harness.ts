// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 11.2.0 (`AO-11C`) Verification — Adaptive Harness Profiles,
 * Per-Turn Resource Meter & Model-Editable Context (`context_manage`).
 *
 * Verifies:
 * 1. resolveHarnessProfile('auto', ...) picks `structured` for local open-weights providers
 *    and `minimal-shell` for frontier cloud providers, honoring explicit overrides
 * 2. ResourceMeter formats local (`$0.00 local`) and cloud (`$x.xx/$y.yy`) telemetry and
 *    detects FinOps spend cap overrun
 * 3. WorkingContextManager (`context_manage`) lists turns, prunes verbose historical tool
 *    outputs, compacts ranges, and protects recent tail & non-tool messages
 * 4. Frontier ApiRuntimeAdapter (`auto` -> `minimal-shell`) exposes minimal shell +
 *    context_manage, injects compact environment prompt, appends `[meter: ...]`, prunes
 *    old output mid-loop, and stops cleanly when FinOps spendCapUsd is reached
 * 5. LocalApiRuntimeAdapter (`auto` -> `structured` for unsloth-local) exposes full typed
 *    workspace schemas and `$0.00 local` per-turn meter
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CompletionMessage } from '@agent-os-protocol/protocol-core';
import {
  LocalWorkspaceToolExecutor,
  ResourceMeter,
  WorkingContextManager,
  createApiRuntimeAdapter,
  createLocalApiRuntimeAdapter,
  parseHarnessProfile,
  resolveHarnessProfile,
} from '@agent-os/adapters';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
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

async function main(): Promise<void> {
  console.log('verify-adaptive-harness — Sprint 11.2.0 Adaptive Harness, Resource Meter & context_manage\n');

  await test('1. resolveHarnessProfile() auto-selects structured for local models and minimal-shell for frontier cloud models', () => {
    assert.equal(resolveHarnessProfile('auto', 'unsloth-local'), 'structured');
    assert.equal(resolveHarnessProfile('auto', 'ollama-local'), 'structured');
    assert.equal(resolveHarnessProfile('auto', 'lmstudio-local'), 'structured');

    assert.equal(resolveHarnessProfile('auto', 'anthropic-compatible'), 'minimal-shell');
    assert.equal(resolveHarnessProfile('auto', 'openai-compatible'), 'minimal-shell');
    assert.equal(resolveHarnessProfile('auto', 'gemini-compatible'), 'minimal-shell');

    // Explicit overrides always win
    assert.equal(resolveHarnessProfile('minimal-shell', 'unsloth-local'), 'minimal-shell');
    assert.equal(resolveHarnessProfile('structured', 'anthropic-compatible'), 'structured');
    assert.equal(parseHarnessProfile('unknown-value'), 'auto');
  });

  await test('2. ResourceMeter formats local and cloud telemetry accurately and flags FinOps spend cap overrun', () => {
    let clock = 10_000;
    const localMeter = new ResourceMeter({
      providerId: 'unsloth-local',
      model: 'unsloth/qwen3-coder-30b',
      contextWindowTokens: 128_000,
      maxToolTurns: 25,
      nowFn: () => clock,
    });
    clock += 4_200;
    localMeter.recordTurn({ inputTokens: 28_400, outputTokens: 500, cachedInputTokens: 18_176 });
    const localLine = localMeter.formatLine();
    assert.ok(localLine.includes('[meter: ctx 22% (28.4k/128.0k) | cached 64% | turn 1/25 | $0.00 local | 4.2s]'), localLine);
    assert.equal(localMeter.isOverBudget().exceeded, false);

    const cloudMeter = new ResourceMeter({
      providerId: 'anthropic-compatible',
      model: 'claude-sonnet-4-6',
      spendCapUsd: 0.05,
      nowFn: () => clock,
    });
    cloudMeter.recordTurn({ inputTokens: 20_000, outputTokens: 2_000, cachedInputTokens: 0 });
    // 20k * $3/1M ($0.06) + 2k * $15/1M ($0.03) = $0.09 > $0.05 cap
    const over = cloudMeter.isOverBudget();
    assert.equal(over.exceeded, true);
    assert.ok(over.reason?.includes('FinOps spend cap'));
    assert.ok(cloudMeter.formatLine().includes('/$0.05'));
  });

  await test('3. WorkingContextManager lists turns, prunes verbose historical tool outputs, and protects recent tail', () => {
    const mgr = new WorkingContextManager({ minProtectedTail: 2 });
    const msgs: CompletionMessage[] = [
      { role: 'user', content: 'Analyze the build log' },
      { role: 'assistant', content: 'Checking build log' },
      { role: 'tool', tool_call_id: 't1', name: 'run_shell', content: 'LOG '.repeat(1200) },
      { role: 'assistant', content: 'Checking second log' },
      { role: 'tool', tool_call_id: 't2', name: 'run_shell', content: 'SECOND '.repeat(800) },
      { role: 'assistant', content: 'Still thinking' },
      { role: 'tool', tool_call_id: 't3', name: 'run_shell', content: 'RECENT_PROTECTED_OUTPUT' },
    ];

    const listOut = mgr.execute(msgs, { action: 'list_turns' });
    assert.ok(listOut.includes('[2] tool:run_shell'));
    assert.ok(listOut.includes('[6] tool:run_shell'));
    assert.ok(listOut.includes('[recent-protected]'));

    // Cannot prune recent protected message
    const blockedTail = mgr.execute(msgs, { action: 'prune_tool_output', index: 6 });
    assert.ok(blockedTail.toLowerCase().includes('error'));

    // Cannot prune non-tool message
    const blockedUser = mgr.execute(msgs, { action: 'prune_tool_output', index: 0 });
    assert.ok(blockedUser.toLowerCase().includes('error'));

    // Prune historical tool message [2]
    const pruned = mgr.execute(msgs, {
      action: 'prune_tool_output',
      index: 2,
      summary: 'build succeeded with 0 errors',
    });
    assert.ok(pruned.includes('Pruned message [2]'));
    assert.ok(msgs[2].content.includes('build succeeded with 0 errors'));
    assert.ok(msgs[2].content.length < 150);

    // Compact range [0..6] only compacts remaining unpruned historical tool output [4], leaves [6] intact
    const compacted = mgr.execute(msgs, {
      action: 'compact_range',
      start_index: 0,
      end_index: 6,
      summary: 'earlier checks passed',
    });
    assert.ok(compacted.includes('Compacted 1 historical tool output'));
    assert.ok(msgs[4].content.includes('earlier checks passed'));
    assert.equal(msgs[6].content, 'RECENT_PROTECTED_OUTPUT');
  });

  await test('4. Frontier ApiRuntimeAdapter in minimal-shell mode exposes compact tools, injects meter, supports context_manage & enforces FinOps cap', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'agent-os-harness-ms-'));
    try {
      let seenToolNames: string[] = [];
      let seenSystem = '';
      let seenMeterInToolResult = false;
      let turn = 0;

      const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          system?: string;
          tools?: Array<{ name: string }>;
          messages?: Array<{ role: string; content: unknown }>;
        };
        turn++;
        if (turn === 1) {
          seenToolNames = (body.tools ?? []).map((t) => t.name);
          seenSystem = body.system ?? '';
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: 'tool_use',
                  id: 'tu_sh',
                  name: 'run_shell',
                  input: { command: `node -e "console.log('VERBOSE_'.repeat(300))"` },
                },
              ],
              usage: { input_tokens: 10_000, output_tokens: 150, cached_input_tokens: 0, cache_read_input_tokens: 5_000 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (turn === 2) {
          const serialized = JSON.stringify(body.messages ?? []);
          if (serialized.includes('[meter: ctx ')) seenMeterInToolResult = true;
          return new Response(
            JSON.stringify({
              content: [{ type: 'tool_use', id: 'tu_cm', name: 'context_manage', input: { action: 'list_turns' } }],
              usage: { input_tokens: 12_000, output_tokens: 120, cache_read_input_tokens: 8_000 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'Completed minimal-shell check.' }],
            usage: { input_tokens: 13_000, output_tokens: 50, cache_read_input_tokens: 9_000 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const localTools = new LocalWorkspaceToolExecutor({ workspaceDir: workDir });
      const adapter = createApiRuntimeAdapter({
        provider: { id: 'anthropic-compatible', model: 'claude-sonnet-4-6' },
        apiKey: 'sk-ant-test-key',
        fetchFn: mockFetch,
        localTools,
        harnessProfile: 'auto', // Frontier -> minimal-shell
        maxToolTurns: 25,
        runtimeMode: 'hosted',
      });

      assert.equal(adapter.getResolvedHarnessProfile(), 'minimal-shell');
      const handle = await adapter.startAgent({ cwd: workDir, systemPrompt: 'Base prompt.' });
      await adapter.sendInput(handle, { type: 'user', content: 'Run check' });

      const statusLines: string[] = [];
      let output = '';
      for await (const ev of adapter.readOutput(handle)) {
        if (ev.type === 'status' && ev.content) statusLines.push(ev.content);
        if (ev.type === 'output' && ev.content) output += ev.content;
      }
      await adapter.stopAgent(handle);

      assert.deepEqual(seenToolNames.sort(), ['context_manage', 'poll_shell_job', 'run_shell', 'wait_shell_job']);
      assert.ok(seenSystem.includes('[ADAPTIVE HARNESS: minimal-shell | mode=hosted]'));
      assert.equal(seenMeterInToolResult, true, 'ResourceMeter line must be appended to tool output');
      assert.ok(statusLines.some((s) => s.includes('[meter: ctx ') && s.includes('turn 1/25')));
      assert.ok(output.includes('Completed minimal-shell check.'));

      // Verify FinOps spendCapUsd hard-stops a runaway cloud loop cleanly
      const capAdapter = createApiRuntimeAdapter({
        provider: { id: 'anthropic-compatible', model: 'claude-sonnet-4-6' },
        apiKey: 'sk-ant-test-key',
        spendCapUsd: 0.01,
        harnessProfile: 'minimal-shell',
        fetchFn: (async () =>
          new Response(
            JSON.stringify({
              content: [{ type: 'tool_use', id: 'tu_cap', name: 'context_manage', input: { action: 'list_turns' } }],
              usage: { input_tokens: 50_000, output_tokens: 1_000 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as unknown as typeof fetch,
      });
      const capHandle = await capAdapter.startAgent({ cwd: workDir });
      await capAdapter.sendInput(capHandle, { type: 'user', content: 'Expensive turn' });
      const capErrors: string[] = [];
      for await (const ev of capAdapter.readOutput(capHandle)) {
        if (ev.type === 'error' && ev.content) capErrors.push(ev.content);
      }
      await capAdapter.stopAgent(capHandle);
      assert.ok(capErrors.some((e) => e.includes('FinOps spend cap')));
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  await test('5. LocalApiRuntimeAdapter in auto mode selects structured profile for unsloth-local with $0.00 local meter', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'agent-os-harness-local-'));
    try {
      writeFileSync(join(workDir, 'README.txt'), 'local harness test\n', 'utf8');
      let seenToolNames: string[] = [];
      const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { tools?: Array<{ name: string }> };
        seenToolNames = (body.tools ?? []).map((t) => t.name);
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'Structured local reply.' }],
            usage: { input_tokens: 512, output_tokens: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const localApi = createLocalApiRuntimeAdapter({
        env: {
          UNSLOTH_BASE_URL: 'http://127.0.0.1:8888',
          UNSLOTH_MODEL: 'unsloth/qwen3-coder-30b',
          AGENT_OS_HARNESS_PROFILE: 'auto',
        },
        fetchFn: mockFetch,
      });

      const handle = await localApi.startAgent({ cwd: workDir });
      await localApi.sendInput(handle, { type: 'user', content: 'Hello local' });
      const statuses: string[] = [];
      for await (const ev of localApi.readOutput(handle)) {
        if (ev.type === 'status' && ev.content) statuses.push(ev.content);
      }
      await localApi.stopAgent(handle);

      assert.ok(seenToolNames.includes('read_file'));
      assert.ok(seenToolNames.includes('edit_file'));
      assert.ok(seenToolNames.includes('run_shell'));
      assert.ok(seenToolNames.includes('context_manage'));
      assert.ok(statuses.some((s) => s.includes('$0.00 local')));
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  console.log(`\nverify-adaptive-harness: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
