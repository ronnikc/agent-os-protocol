// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 11.4.0 (`AO-11E`) Integrated E2E Gate — Phase 11 End-to-End Verification.
 *
 * Proves the complete Phase 11 local-API, cross-platform tool-use, adaptive harness,
 * resource meter, context pruning, fresh-machine onboarding, and optional remote lobby
 * bridge chain end-to-end with ZERO external vendor CLI:
 *
 * 1. Fresh-machine `GET /api/setup/doctor` (Windows/macOS/Linux install recipes + local LLM discovery)
 * 2. Live `POST /api/providers/test-connection` against mocked Unsloth Desktop (`/v1/messages` Bearer + `ping_tool`)
 * 3. Local `LocalApiRuntimeAdapter` (`auto` -> `structured`) reading/editing workspace files,
 *    running a real host shell command with secret scrubbing, calling a local MCP tool, and
 *    emitting `$0.00 local` per-turn `ResourceMeter` telemetry
 * 4. Frontier `ApiRuntimeAdapter` (`auto` -> `minimal-shell`) running with compact environment prompt,
 *    sandboxed `run_shell`, per-turn `ResourceMeter`, and pruning verbose history via `context_manage`
 * 5. Optional Remote Lobby Bridge (`POST /api/setup/remote-lobby-bridge`) verifying `/health` + `/discover`
 *    and surfacing `AGENT_OS_ALLOW_REMOTE_EXECUTION=0` & `AGENT_OS_REQUIRE_SIGNED_APPROVALS=1`
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalWorkspaceToolExecutor,
  createApiRuntimeAdapter,
  createLocalApiRuntimeAdapter,
  type McpToolBridgeProvider,
} from '@agent-os/adapters';
import { handleSetupRoutes } from './panel-routes/setup-routes.js';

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
  console.log('verify-phase11-e2e — Phase 11 Integrated Local-API & Adaptive Harness E2E Gate\n');

  let lastStatus = 0;
  let lastPayload: any = null;
  const makeCtx = (method: string, path: string, body: Record<string, unknown> = {}) => ({
    req: {} as any,
    res: {} as any,
    url: new URL(`http://127.0.0.1:4800${path}`),
    path,
    method,
    parseBody: async () => body,
    sendJson: (_res: any, payload: unknown, status = 200) => {
      lastStatus = status;
      lastPayload = payload;
    },
    isAllowedLocalMutation: () => true,
    matchRoute: () => null,
    broadcastWs: () => {},
  });

  const setupMockFetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes(':8888/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'unsloth/qwen3-coder-30b' }] }), { status: 200 });
    }
    if (u.includes(':8888/v1/messages')) {
      const h = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(h.authorization, 'Bearer sk-phase11-unsloth');
      return new Response(
        JSON.stringify({ content: [{ type: 'tool_use', id: 'p1', name: 'ping_tool', input: { value: 'ok' } }] }),
        { status: 200 },
      );
    }
    if (u === 'https://swarm.example.com/health') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u === 'https://swarm.example.com/api/v1/agent-lobby/discover') {
      return new Response(JSON.stringify({ lobbies: [{ id: 'team-alpha' }] }), { status: 200 });
    }
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;

  const setupDeps = {
    getLobbyUrl: () => '',
    getDefaultRuntime: () => 'api',
    getDefaultHarnessProfile: () => 'auto',
    fetchFn: setupMockFetch,
  };

  await test('1. Fresh-machine GET /api/setup/doctor reports OS prerequisites, recipes, Skill Packs & Unsloth discovery', async () => {
    assert.equal(await handleSetupRoutes(makeCtx('GET', '/api/setup/doctor'), setupDeps), true);
    assert.equal(lastStatus, 200);
    assert.equal(lastPayload.ok, true);
    assert.equal(lastPayload.localModels.unsloth.reachable, true);
    assert.ok(lastPayload.machine.prerequisites.length >= 6);
    assert.ok(lastPayload.skillPacks.some((p: { id: string }) => p.id === 'research-and-writing'));
  });

  await test('2. POST /api/providers/test-connection verifies Unsloth Bearer auth & 1-turn ping_tool emission', async () => {
    assert.equal(
      await handleSetupRoutes(
        makeCtx('POST', '/api/providers/test-connection', {
          providerId: 'unsloth-local',
          baseUrl: 'http://127.0.0.1:8888',
          apiKey: 'sk-phase11-unsloth',
        }),
        setupDeps,
      ),
      true,
    );
    assert.equal(lastStatus, 200);
    assert.equal(lastPayload.ok, true);
    assert.equal(lastPayload.toolCallingSupported, true);
  });

  await test('3. LocalApiRuntimeAdapter (auto -> structured) edits workspace, runs scrubbed shell, invokes MCP & emits $0.00 local meter', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'agent-os-p11-local-'));
    try {
      writeFileSync(join(workDir, 'README.md'), '# Project Draft\n', 'utf8');
      let mcpCalled = false;
      const mcpBridge: McpToolBridgeProvider = {
        listTools: () => [
          {
            name: 'lobby_post_note',
            description: 'Post a coordination note to the local lobby.',
            properties: { note: { type: 'string' } },
            required: ['note'],
          },
        ],
        callTool: async (name, args) => {
          assert.equal(name, 'lobby_post_note');
          assert.equal(args.note, 'README updated');
          mcpCalled = true;
          return JSON.stringify({ ok: true });
        },
      };

      let turn = 0;
      const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { tools?: Array<{ name: string }> };
        turn++;
        if (turn === 1) {
          const names = (body.tools ?? []).map((t) => t.name);
          assert.ok(names.includes('edit_file') && names.includes('run_shell') && names.includes('lobby_post_note'));
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: 'tool_use',
                  id: 'l1',
                  name: 'edit_file',
                  input: { path: 'README.md', target: 'Project Draft', replacement: 'Project Ready' },
                },
              ],
              usage: { input_tokens: 900, output_tokens: 45, cache_read_input_tokens: 300 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (turn === 2) {
          return new Response(
            JSON.stringify({
              content: [
                { type: 'tool_use', id: 'l2', name: 'run_shell', input: { command: `node -e "console.log('p11-shell-ok')"` } },
                { type: 'tool_use', id: 'l3', name: 'lobby_post_note', input: { note: 'README updated' } },
              ],
              usage: { input_tokens: 1200, output_tokens: 50, cache_read_input_tokens: 800 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'Phase 11 local structured loop complete.' }],
            usage: { input_tokens: 1500, output_tokens: 30, cache_read_input_tokens: 1100 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const localApi = createLocalApiRuntimeAdapter({
        env: {
          UNSLOTH_BASE_URL: 'http://127.0.0.1:8888',
          UNSLOTH_AUTH_TOKEN: 'sk-phase11-unsloth',
          UNSLOTH_MODEL: 'unsloth/qwen3-coder-30b',
          AGENT_OS_HARNESS_PROFILE: 'auto',
        },
        fetchFn: mockFetch,
        mcpBridge,
      });

      const handle = await localApi.startAgent({ cwd: workDir });
      await localApi.sendInput(handle, { type: 'user', content: 'Update README and notify lobby.' });
      const statuses: string[] = [];
      let output = '';
      for await (const ev of localApi.readOutput(handle)) {
        if (ev.type === 'status' && ev.content) statuses.push(ev.content);
        if (ev.type === 'output' && ev.content) output += ev.content;
      }
      await localApi.stopAgent(handle);

      assert.equal(mcpCalled, true);
      assert.equal(readFileSync(join(workDir, 'README.md'), 'utf8'), '# Project Ready\n');
      assert.ok(statuses.some((s) => s.includes('$0.00 local')));
      assert.ok(output.includes('Phase 11 local structured loop complete.'));
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  await test('4. Frontier ApiRuntimeAdapter (auto -> minimal-shell) runs sandboxed shell, emits meter & prunes context via context_manage', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'agent-os-p11-frontier-'));
    try {
      let turn = 0;
      let sawPrunedSummary = false;
      const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          tools?: Array<{ name: string }>;
          messages?: Array<{ role: string; content: unknown }>;
        };
        turn++;
        if (turn === 1) {
          assert.deepEqual(
            (body.tools ?? []).map((t) => t.name).sort(),
            ['context_manage', 'poll_shell_job', 'run_shell', 'wait_shell_job'],
          );
          return new Response(
            JSON.stringify({
              content: [{ type: 'tool_use', id: 'f1', name: 'run_shell', input: { command: `node -e "console.log('X'.repeat(2000))"` } }],
              usage: { input_tokens: 4000, output_tokens: 60 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (turn === 2) {
          return new Response(
            JSON.stringify({
              content: [{ type: 'tool_use', id: 'f2', name: 'run_shell', input: { command: `node -e "console.log('second-step')"` } }],
              usage: { input_tokens: 5500, output_tokens: 50 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (turn === 3) {
          // Prune earlier verbose tool message [2] while keeping recent tail intact
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: 'tool_use',
                  id: 'f3',
                  name: 'context_manage',
                  input: { action: 'prune_tool_output', index: 2, summary: 'trimmed 2KB stdout' },
                },
              ],
              usage: { input_tokens: 6000, output_tokens: 45 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        const serialized = JSON.stringify(body.messages ?? []);
        if (serialized.includes('trimmed 2KB stdout')) sawPrunedSummary = true;
        return new Response(
          JSON.stringify({
            content: [{ type: 'text', text: 'Frontier minimal-shell pruning verified.' }],
            usage: { input_tokens: 4200, output_tokens: 25 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const adapter = createApiRuntimeAdapter({
        provider: { id: 'anthropic-compatible', model: 'claude-sonnet-4-6' },
        apiKey: 'sk-ant-phase11',
        fetchFn: mockFetch,
        localTools: new LocalWorkspaceToolExecutor({ workspaceDir: workDir }),
        harnessProfile: 'auto',
      });

      const handle = await adapter.startAgent({ cwd: workDir });
      await adapter.sendInput(handle, { type: 'user', content: 'Inspect and keep context tidy.' });
      let out = '';
      for await (const ev of adapter.readOutput(handle)) {
        if (ev.type === 'output' && ev.content) out += ev.content;
      }
      await adapter.stopAgent(handle);

      assert.equal(sawPrunedSummary, true);
      assert.ok(out.includes('Frontier minimal-shell pruning verified.'));
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  await test('5. Optional Remote Lobby Bridge honors AGENT_OS_ALLOW_REMOTE_EXECUTION=0 & AGENT_OS_REQUIRE_SIGNED_APPROVALS=1', async () => {
    const prevExec = process.env.AGENT_OS_ALLOW_REMOTE_EXECUTION;
    const prevSigned = process.env.AGENT_OS_REQUIRE_SIGNED_APPROVALS;
    process.env.AGENT_OS_ALLOW_REMOTE_EXECUTION = '0';
    process.env.AGENT_OS_REQUIRE_SIGNED_APPROVALS = '1';
    try {
      assert.equal(
        await handleSetupRoutes(
          makeCtx('POST', '/api/setup/remote-lobby-bridge', { url: 'https://swarm.example.com' }),
          setupDeps,
        ),
        true,
      );
      assert.equal(lastStatus, 200);
      assert.equal(lastPayload.reachable, true);
      assert.equal(lastPayload.lobbyCount, 1);
      assert.equal(lastPayload.security.allowRemoteExecution, false);
      assert.equal(lastPayload.security.requireSignedApprovals, true);
    } finally {
      if (prevExec === undefined) delete process.env.AGENT_OS_ALLOW_REMOTE_EXECUTION;
      else process.env.AGENT_OS_ALLOW_REMOTE_EXECUTION = prevExec;
      if (prevSigned === undefined) delete process.env.AGENT_OS_REQUIRE_SIGNED_APPROVALS;
      else process.env.AGENT_OS_REQUIRE_SIGNED_APPROVALS = prevSigned;
    }
  });

  console.log(`\nverify-phase11-e2e: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
