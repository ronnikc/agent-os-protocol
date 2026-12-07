// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 11.1.0 (`AO-11B`) Verification — Local Workspace Tool-Use Engine,
 * Cross-Platform Shell Execution & Local MCP Tool Bridge.
 *
 * Verifies:
 * 1. resolveLocalShell() across mocked Windows (pwsh / powershell.exe / git-bash),
 *    macOS (zsh / bash), and Linux (bash / sh), plus buildSanitizedToolEnv() secret scrubbing
 * 2. LocalWorkspaceToolExecutor file CRUD, search, real host shell execution (with
 *    env secret scrubbing), async background job + poll_shell_job, and path/secret confinement
 * 3. LocalSnapshotSandbox + LocalWorkspaceToolExecutor isolation, apply(), and 1-click undo()
 * 4. End-to-end mocked Unsloth Desktop (/v1/messages Bearer) multi-turn LocalApiRuntimeAdapter
 *    invoking read_file -> edit_file -> run_shell -> MCP tool (request_approval) -> final reply
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalWorkspaceToolExecutor,
  buildSanitizedToolEnv,
  createLocalApiRuntimeAdapter,
  resolveLocalShell,
  type McpToolBridgeProvider,
} from '@agent-os/adapters';
import { LocalSnapshotSandbox } from '@agent-os/local-sandbox';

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
  console.log('verify-local-agent-tools — Sprint 11.1.0 Local Tools, Cross-Platform Shell & MCP Bridge\n');

  await test('1. resolveLocalShell() resolves Win/Mac/Linux shells and buildSanitizedToolEnv() scrubs secrets', () => {
    // Windows: prefers pwsh, falls back to powershell.exe, supports git-bash override
    const winPwsh = resolveLocalShell({ platform: 'win32', checkBinary: (b) => b === 'pwsh' });
    assert.equal(winPwsh.id, 'pwsh');
    assert.ok(winPwsh.argsFor('echo hi').includes('-NoProfile'));

    const winPs5 = resolveLocalShell({ platform: 'win32', checkBinary: () => false });
    assert.equal(winPs5.id, 'powershell');
    assert.equal(winPs5.command, 'powershell.exe');

    const winGitBash = resolveLocalShell({
      platform: 'win32',
      preferredShell: 'git-bash',
      checkBinary: (b) => b === 'bash',
    });
    assert.equal(winGitBash.id, 'git-bash');

    // macOS: prefers zsh, falls back to bash
    const macZsh = resolveLocalShell({ platform: 'darwin', checkBinary: (b) => b === 'zsh' });
    assert.equal(macZsh.id, 'zsh');
    const macBash = resolveLocalShell({ platform: 'darwin', checkBinary: (b) => b === 'bash' });
    assert.equal(macBash.id, 'bash');

    // Linux: prefers bash, falls back to /bin/sh
    const linuxBash = resolveLocalShell({ platform: 'linux', checkBinary: (b) => b === 'bash' });
    assert.equal(linuxBash.id, 'bash');
    const linuxSh = resolveLocalShell({ platform: 'linux', checkBinary: () => false });
    assert.equal(linuxSh.id, 'sh');

    // Secret env scrubbing
    const clean = buildSanitizedToolEnv({
      PATH: '/usr/bin',
      HOME: '/home/dev',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      ANTHROPIC_AUTH_TOKEN: 'sk-unsloth-secret',
      UNSLOTH_AUTH_TOKEN: 'sk-unsloth-secret-2',
      OPENAI_API_KEY: 'sk-openai-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      AGENT_OS_DECISION_HOOK_TOKEN: 'hook-secret',
      SAFE_VAR: 'keep-me',
    });
    assert.equal(clean.SAFE_VAR, 'keep-me');
    assert.equal(clean.AGENT_OS_TOOL_SANDBOX, '1');
    assert.equal(clean.ANTHROPIC_API_KEY, undefined);
    assert.equal(clean.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(clean.UNSLOTH_AUTH_TOKEN, undefined);
    assert.equal(clean.OPENAI_API_KEY, undefined);
    assert.equal(clean.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(clean.AGENT_OS_DECISION_HOOK_TOKEN, undefined);
  });

  await test('2. LocalWorkspaceToolExecutor executes workspace tools, real host shell & background jobs while blocking secrets/traversal', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'agent-os-tools-'));
    try {
      writeFileSync(join(workDir, '.env'), 'SECRET_TOKEN=super-secret-value\n', 'utf8');
      writeFileSync(join(workDir, 'secrets.vault.json'), '{"encrypted":true}\n', 'utf8');

      const prevKey = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak-into-shell';
      const executor = new LocalWorkspaceToolExecutor({ workspaceDir: workDir });

      try {
        const writeRes = await executor.execute('write_file', {
          path: 'src/hello.ts',
          content: 'export const greeting = "hello world";\n',
        });
        assert.ok(writeRes.includes('src/hello.ts'));

        const readRes = await executor.execute('read_file', { path: 'src/hello.ts' });
        assert.ok(readRes.includes('hello world'));

        const editRes = await executor.execute('edit_file', {
          path: 'src/hello.ts',
          target: 'hello world',
          replacement: 'hello agent-os',
        });
        assert.ok(editRes.includes('1 replacement'));

        const listRes = await executor.execute('list_files', { path: '.' });
        assert.ok(listRes.includes('src/'));
        assert.ok(!listRes.includes('.env'), '.env must be hidden from list_files');
        assert.ok(!listRes.includes('secrets.vault.json'), 'vault must be hidden from list_files');

        const searchRes = await executor.execute('search_files', { query: 'hello agent-os' });
        assert.ok(searchRes.includes('src/hello.ts'));

        // Security confinement checks
        const envBlocked = await executor.execute('read_file', { path: '.env' });
        assert.ok(envBlocked.toLowerCase().includes('error'));
        const travBlocked = await executor.execute('read_file', { path: '../../etc/passwd' });
        assert.ok(travBlocked.toLowerCase().includes('error'));
        const keyBlocked = await executor.execute('write_file', { path: 'id_rsa', content: 'nope' });
        assert.ok(keyBlocked.toLowerCase().includes('error'));

        // Real host shell execution + secret scrubbing verification
        const shellRes = await executor.execute('run_shell', {
          command: `node -e "console.log('sbx=' + process.env.AGENT_OS_TOOL_SANDBOX + ';key=' + (process.env.ANTHROPIC_API_KEY || 'SCRUBBED'))"`,
          timeout_ms: 15_000,
        });
        assert.ok(shellRes.includes('exit_code=0'), `expected exit_code=0, got: ${shellRes}`);
        assert.ok(shellRes.includes('sbx=1;key=SCRUBBED'), `expected scrubbed env, got: ${shellRes}`);

        // Background shell job + poll_shell_job
        const bgStartRaw = await executor.execute('run_shell', {
          command: `node -e "setTimeout(() => console.log('bg-job-complete'), 120)"`,
          background: true,
        });
        const bgStart = JSON.parse(bgStartRaw) as { job_id: string; status: string };
        assert.equal(bgStart.status, 'running');
        assert.ok(bgStart.job_id.startsWith('job_'));

        let finalPoll: { status: string; stdout: string } | null = null;
        for (let i = 0; i < 25; i++) {
          await new Promise((r) => setTimeout(r, 100));
          const polled = JSON.parse(await executor.execute('poll_shell_job', { job_id: bgStart.job_id })) as {
            status: string;
            stdout: string;
          };
          if (polled.status === 'exited') {
            finalPoll = polled;
            break;
          }
        }
        assert.ok(finalPoll, 'background shell job should finish and report exited');
        assert.ok(finalPoll.stdout.includes('bg-job-complete'));
      } finally {
        executor.dispose();
        if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = prevKey;
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  await test('3. LocalSnapshotSandbox isolates LocalWorkspaceToolExecutor edits until apply() and restores via undo()', async () => {
    const baseTmp = mkdtempSync(join(tmpdir(), 'agent-os-sbx-tools-'));
    const hostDir = join(baseTmp, 'host');
    const sandboxesDir = join(baseTmp, 'sandboxes');
    try {
      const fs = await import('node:fs');
      fs.mkdirSync(hostDir, { recursive: true });
      fs.mkdirSync(sandboxesDir, { recursive: true });
      writeFileSync(join(hostDir, 'app.txt'), 'original host content\n', 'utf8');

      const sandbox = new LocalSnapshotSandbox({
        taskId: `sbx-tools-${Date.now()}`,
        hostWorkspaceDir: hostDir,
        sandboxesBaseDir: sandboxesDir,
      });
      sandbox.provision();

      const executor = new LocalWorkspaceToolExecutor({ workspaceDir: sandbox.sandboxWorkDir });
      try {
        await executor.execute('edit_file', {
          path: 'app.txt',
          target: 'original host content',
          replacement: 'sandboxed agent edit',
        });
        // Host workspace MUST remain completely untouched before apply()
        assert.equal(readFileSync(join(hostDir, 'app.txt'), 'utf8'), 'original host content\n');
        assert.equal(readFileSync(join(sandbox.sandboxWorkDir, 'app.txt'), 'utf8'), 'sandboxed agent edit\n');

        const diff = sandbox.diff();
        assert.equal(diff.modifiedCount, 1);

        const applied = sandbox.apply();
        assert.equal(applied.ok, true);
        assert.equal(readFileSync(join(hostDir, 'app.txt'), 'utf8'), 'sandboxed agent edit\n');

        const undone = LocalSnapshotSandbox.undo(sandboxesDir, applied.undoId);
        assert.equal(undone.ok, true);
        assert.equal(readFileSync(join(hostDir, 'app.txt'), 'utf8'), 'original host content\n');
      } finally {
        executor.dispose();
        sandbox.destroy();
      }
    } finally {
      rmSync(baseTmp, { recursive: true, force: true });
    }
  });

  await test('4. LocalApiRuntimeAdapter drives multi-turn Unsloth Desktop loop across read_file, edit_file, run_shell & MCP bridge', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'agent-os-unsloth-e2e-'));
    try {
      writeFileSync(join(workDir, 'notes.txt'), 'status=draft\n', 'utf8');

      let mcpCalledWith: Record<string, unknown> | null = null;
      const mockMcpBridge: McpToolBridgeProvider = {
        listTools: () => [
          {
            name: 'request_approval',
            description: 'Raise a governance approval request to the local lobby.',
            properties: {
              title: { type: 'string', description: 'Approval title' },
            },
            required: ['title'],
          },
        ],
        callTool: async (name, args) => {
          assert.equal(name, 'request_approval');
          mcpCalledWith = args;
          return JSON.stringify({ requestId: 'req_local_1', status: 'pending' });
        },
      };

      let turn = 0;
      const seenToolsPerTurn: string[][] = [];
      const mockFetch = (async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (!u.includes('/v1/messages')) return new Response('', { status: 404 });
        const headers = (init?.headers ?? {}) as Record<string, string>;
        assert.equal(headers.authorization, 'Bearer sk-unsloth-local-e2e');
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          tools?: Array<{ name: string }>;
          messages?: Array<{ role: string; content: unknown }>;
        };
        seenToolsPerTurn.push((body.tools ?? []).map((t) => t.name));
        turn++;

        if (turn === 1) {
          return new Response(
            JSON.stringify({
              content: [{ type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'notes.txt' } }],
              usage: { input_tokens: 100, output_tokens: 20 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (turn === 2) {
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: 'tool_use',
                  id: 'tu_2',
                  name: 'edit_file',
                  input: { path: 'notes.txt', target: 'status=draft', replacement: 'status=ready' },
                },
              ],
              usage: { input_tokens: 140, output_tokens: 25 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (turn === 3) {
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: 'tool_use',
                  id: 'tu_3',
                  name: 'run_shell',
                  input: { command: `node -e "console.log('verified-ready')"` },
                },
              ],
              usage: { input_tokens: 180, output_tokens: 25 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (turn === 4) {
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: 'tool_use',
                  id: 'tu_4',
                  name: 'request_approval',
                  input: { title: 'Publish notes.txt update' },
                },
              ],
              usage: { input_tokens: 210, output_tokens: 20 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'Updated notes.txt, verified via shell, and filed req_local_1.' }],
            usage: { input_tokens: 240, output_tokens: 22 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const adapter = createLocalApiRuntimeAdapter({
        env: {
          UNSLOTH_BASE_URL: 'http://127.0.0.1:8888',
          UNSLOTH_AUTH_TOKEN: 'sk-unsloth-local-e2e',
          UNSLOTH_MODEL: 'unsloth/qwen3-coder-30b',
        },
        fetchFn: mockFetch,
        mcpBridge: mockMcpBridge,
      });

      const handle = await adapter.startAgent({
        cwd: workDir,
        systemPrompt: 'You are a local Unsloth Desktop coding agent.',
      });
      await adapter.sendInput(handle, { type: 'user', content: 'Update notes.txt and request approval.' });

      let finalOutput = '';
      for await (const ev of adapter.readOutput(handle)) {
        if (ev.type === 'output' && ev.content) finalOutput += ev.content;
      }
      await adapter.stopAgent(handle);

      assert.equal(turn, 5);
      assert.ok(seenToolsPerTurn[0].includes('read_file'));
      assert.ok(seenToolsPerTurn[0].includes('run_shell'));
      assert.ok(seenToolsPerTurn[0].includes('request_approval'));
      assert.equal(readFileSync(join(workDir, 'notes.txt'), 'utf8'), 'status=ready\n');
      assert.deepEqual(mcpCalledWith, { title: 'Publish notes.txt update' });
      assert.ok(finalOutput.includes('req_local_1'));
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  console.log(`\nverify-local-agent-tools: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
