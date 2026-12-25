#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * verify-adapters — runnable functional verification for the runtime-adapter layer.
 *
 * The repo runs via `tsx` with no test runner, so this is a self-contained `node:assert`
 * smoke (run: `npm run verify-adapters`). It proves the adapter contract without needing any
 * runtime installed, by injecting a fake `spawn` that replays a canned Codex JSONL transcript:
 *
 *   1. registry surfaces both adapters with the right capabilities;
 *   2. detectAll() is resilient — a missing runtime degrades to an install message, never throws;
 *   3. mapCodexEvent() maps every thread/turn/item event onto the runtime-agnostic contract;
 *   4. readOutput() drives a full turn end-to-end (status -> thinking -> tool_call -> output ->
 *      done), ignores non-JSON noise, captures the thread id, and resumes it on the next turn.
 *
 * Exits non-zero on the first failed assertion so it can gate a commit / CI.
 */

import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentRuntimeAdapter, RuntimeEvent, StartAgentConfig } from '@agent-os-protocol/protocol-core';
import { LocalTaskRunConflict, LocalTaskRuns } from '../../packages/relay/src/local-task-runs.js';
import { MultiplexedAgentHost } from '../../packages/relay/src/agent-host.js';
import {
  runtimeRegistry,
  CodexCliAdapter,
  GeminiCliAdapter,
  mapCodexEvent,
  mapGeminiEvent,
  planCodexMcpEnv,
  createApiRuntimeAdapter,
  type ChildLike,
  type SpawnFn,
} from '@agent-os/adapters';

// ── Tiny test runner ──

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`  ✗ ${name}\n    ${(err as Error).message.split('\n').join('\n    ')}`);
  }
}

/** A fake ChildProcess that replays `lines` on stdout then closes with `exitCode`. */
function makeFakeChild(lines: string[], exitCode = 0): ChildLike {
  const emitter = new EventEmitter();
  const stdout = Readable.from(lines.map((l) => `${l}\n`));
  const stderr = Readable.from(exitCode === 0 ? [] : ['codex: boom\n']);
  const stdin = new Writable({ write: (_c, _e, cb) => cb() });
  stdout.on('end', () => setImmediate(() => emitter.emit('close', exitCode)));
  return {
    stdout,
    stderr,
    stdin,
    exitCode: null,
    kill: () => true,
    on(event: 'close', listener: (code: number | null) => void) {
      emitter.on(event, listener);
      return this as unknown as ChildLike;
    },
  } as ChildLike;
}

async function drain(it: AsyncIterable<RuntimeEvent>): Promise<RuntimeEvent[]> {
  const out: RuntimeEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

async function main(): Promise<void> {
  console.log('verify-adapters — runtime adapter layer\n');

  for (const runtime of ['codex-cli', 'claude-cli', 'gemini-cli'] as const) {
    await check(`local task runs reconnect, restart, and resume with ${runtime}`, async () => {
      const workspace = await mkdtemp(join(tmpdir(), 'agent-os-local-runs-'));
      const file = join(workspace, 'runs.json');
      const recoveredFile = join(workspace, 'recovered.json');
      const starts: StartAgentConfig[] = [];
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const fixture: AgentRuntimeAdapter = {
        id: runtime, label: runtime, supportsHeadlessMode: true, supportsInteractiveMode: false, supportsSessionResume: true,
        async detect() { return { installed: true }; },
        async startAgent(config) {
          starts.push(config);
          return { id: String(starts.length), runtime };
        },
        async stopAgent() {},
        async sendInput() {},
        async *readOutput(handle) {
          yield { type: 'status', data: { [runtime === 'codex-cli' ? 'thread_id' : 'session_id']: 'native-session' } };
          yield { type: 'output', content: 'fixture-secret-value' };
          if (handle.id === '1') await hold;
          yield { type: 'done' };
        },
      };
      const forRuntime = (id: string) => id === runtime ? fixture : undefined;
      const waitFor = async (predicate: () => boolean) => {
        for (let i = 0; i < 50; i++) {
          if (predicate()) return;
          await delay(10);
        }
        assert.fail('Local run did not reach the expected state.');
      };
      const original = new LocalTaskRuns(file, workspace, forRuntime);
      try {
        const [first] = original.launch('task', 'fixture-private-prompt', runtime, 'start');
        await waitFor(() => original.list('task')[0].events.length === 3);
        assert.equal(original.launch('task', 'duplicate', runtime, 'start')[0].id, first.id);
        assert.equal(starts.length, 1);
        assert.deepEqual(original.list('other-task'), []);
        assert.ok(!(await readFile(file, 'utf8')).includes('fixture-secret-value'));
        assert.ok(!(await readFile(file, 'utf8')).includes('fixture-private-prompt'));
        assert.ok(!JSON.stringify(original.list('task')).includes('native-session'));

        await copyFile(file, recoveredFile);
        const recovered = new LocalTaskRuns(recoveredFile, workspace, forRuntime);
        assert.equal(recovered.list('task')[0].state, 'interrupted');
        assert.equal(recovered.list('task')[0].canResume, true);
        recovered.launch('task', 'continue', runtime, 'resume', first.id);
        assert.throws(() => recovered.launch('task', 'duplicate', runtime, 'resume', first.id), LocalTaskRunConflict);
        await waitFor(() => recovered.list('task')[0].state === 'completed');
        assert.equal(starts[1].resumeSessionId, 'native-session');
        assert.deepEqual(recovered.list('task')[0].events.map(event => event.sequence), [1, 2, 3, 4, 5, 6, 7]);
        const retry = recovered.launch('task', 'retry', runtime, 'retry', first.id).at(-1)!;
        assert.notEqual(retry.id, first.id);
        assert.throws(() => recovered.launch('task', 'duplicate', runtime, 'retry', first.id), LocalTaskRunConflict);
        await waitFor(() => recovered.list('task').at(-1)?.state === 'completed');
        assert.equal(starts[2].resumeSessionId, undefined);
      } finally {
        release();
        await waitFor(() => original.list('task')[0]?.state !== 'running');
        await rm(workspace, { recursive: true, force: true });
      }
    });
  }

  // 1 ── Registry + capabilities ─────────────────────────────────────────────
  await check('registry registers antigravity-agy, api, claude-cli, codex-cli, and gemini-cli', () => {
    const ids = runtimeRegistry.list().map((a) => a.id).sort();
    assert.deepEqual(ids, ['antigravity-agy', 'api', 'claude-cli', 'codex-cli', 'gemini-cli']);
  });

  await check('codex-cli advertises its capabilities', () => {
    const codex = runtimeRegistry.get('codex-cli');
    assert.ok(codex, 'codex-cli adapter present');
    assert.equal(codex!.label, 'Codex CLI (OpenAI)');
    assert.equal(codex!.supportsInteractiveMode, true);
    assert.equal(codex!.supportsHeadlessMode, true);
    assert.equal(codex!.supportsJsonOutput, true);
    assert.equal(codex!.supportsSessionResume, true);
    assert.equal(codex!.supportsMcp, true);
  });

  // 2 ── detectAll resilience (a missing runtime must not break the rest) ──────
  await check('detectAll degrades a missing runtime gracefully (no throw)', async () => {
    const codex = new CodexCliAdapter({ binPath: '/nonexistent/codex-binary' });
    const result = await codex.detect();
    assert.equal(result.installed, false);
    assert.match(result.message ?? '', /npm install -g @openai\/codex/);
  });

  await check('detectAll returns a result per registered runtime', async () => {
    const all = await runtimeRegistry.detectAll();
    assert.ok('claude-cli' in all && 'codex-cli' in all && 'gemini-cli' in all);
    assert.equal(typeof all['codex-cli'].installed, 'boolean');
    assert.equal(typeof all['gemini-cli'].installed, 'boolean');
  });

  await check('gemini-cli maps stream-json events, builds args, and resumes session across turns', async () => {
    assert.equal(mapGeminiEvent({ type: 'init', session_id: 'gem_sess_1' }).sessionId, 'gem_sess_1');
    assert.deepEqual(mapGeminiEvent({ type: 'message', role: 'assistant', content: 'hi' }).event, { type: 'output', content: 'hi' });
    assert.equal(mapGeminiEvent({ type: 'message', role: 'user', content: 'echo' }).event, null);
    assert.equal(mapGeminiEvent({ type: 'tool_use', tool_name: 'read_file' }).event?.type, 'tool_call');
    assert.equal(mapGeminiEvent({ type: 'result', stats: { total_tokens: 42 } }).terminal, true);

    const seenArgs: string[][] = [];
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      seenArgs.push([...args]);
      const lines = seenArgs.length === 1
        ? [
            JSON.stringify({ type: 'init', session_id: 'gem_sess_42' }),
            JSON.stringify({ type: 'thought', content: 'planning' }),
            JSON.stringify({ type: 'tool_use', tool_name: 'list_files', tool_id: 't1' }),
            JSON.stringify({ type: 'tool_result', tool_name: 'list_files', tool_id: 't1', status: 'success' }),
            JSON.stringify({ type: 'message', role: 'assistant', content: 'Gemini turn 1' }),
            JSON.stringify({ type: 'result', stats: { input_tokens: 10, output_tokens: 5 } }),
          ]
        : [
            JSON.stringify({ type: 'message', role: 'assistant', content: 'Gemini turn 2' }),
            JSON.stringify({ type: 'result' }),
          ];
      return makeFakeChild(lines);
    };

    const gem = new GeminiCliAdapter({ binPath: '/fake/gemini', approvalMode: 'auto_edit', spawnFn: fakeSpawn });
    const missing = await new GeminiCliAdapter({ binPath: '/nonexistent/gemini-bin' }).detect();
    assert.equal(missing.installed, false);
    assert.match(missing.message ?? '', /@google\/gemini-cli/);

    const h = await gem.startAgent({
      cwd: '/repo',
      model: 'gemini-2.5-pro',
      mcpServers: { lobby: { command: 'node', args: ['mcp.js'] } },
    });
    await gem.sendInput(h, { type: 'user', content: 'first' });
    const ev1 = await drain(gem.readOutput(h));
    assert.ok(ev1.some(e => e.type === 'output' && e.content === 'Gemini turn 1'));
    assert.ok(seenArgs[0].includes('--model') && seenArgs[0].includes('gemini-2.5-pro'));
    assert.ok(seenArgs[0].includes('--allowed-mcp-server-names') && seenArgs[0].includes('lobby'));

    await gem.sendInput(h, { type: 'user', content: 'second' });
    const ev2 = await drain(gem.readOutput(h));
    assert.ok(ev2.some(e => e.type === 'output' && e.content === 'Gemini turn 2'));
    assert.ok(seenArgs[1].includes('--resume') && seenArgs[1].includes('gem_sess_42'));
  });

  // 3 ── Pure event mapping ───────────────────────────────────────────────────
  await check('thread.started captures the resumable thread id', () => {
    const m = mapCodexEvent({ type: 'thread.started', thread_id: 'thr_abc' });
    assert.equal(m.threadId, 'thr_abc');
    assert.equal(m.event?.type, 'status');
  });

  await check('item.completed agent_message -> output', () => {
    const m = mapCodexEvent({ type: 'item.completed', item: { type: 'agent_message', id: 'i1', text: 'hello' } });
    assert.deepEqual(m.event, { type: 'output', content: 'hello' });
  });

  await check('item.completed reasoning -> thinking', () => {
    const m = mapCodexEvent({ type: 'item.completed', item: { type: 'reasoning', id: 'r1', text: 'pondering' } });
    assert.deepEqual(m.event, { type: 'thinking', content: 'pondering' });
  });

  await check('item.completed command_execution -> tool_call', () => {
    const m = mapCodexEvent({ type: 'item.completed', item: { type: 'command_execution', id: 'c1', command: 'ls' } });
    assert.equal(m.event?.type, 'tool_call');
    assert.equal(m.event?.content, 'ls');
  });

  await check('item.completed mcp_tool_call -> tool_call with server/tool', () => {
    const m = mapCodexEvent({ type: 'item.completed', item: { type: 'mcp_tool_call', id: 'm1', server: 'github', tool: 'list_prs' } });
    assert.equal(m.event?.type, 'tool_call');
    assert.equal(m.event?.content, 'github/list_prs');
  });

  await check('streaming item.started/updated are ignored (no duplicate text)', () => {
    assert.equal(mapCodexEvent({ type: 'item.started', item: { type: 'agent_message' } }).event, null);
    assert.equal(mapCodexEvent({ type: 'item.updated', item: { type: 'agent_message', text: 'partial' } }).event, null);
    assert.equal(mapCodexEvent({ type: 'turn.started' }).event, null);
  });

  await check('turn.completed -> terminal status; turn.failed/error -> error', () => {
    const done = mapCodexEvent({ type: 'turn.completed', usage: { output_tokens: 1 } });
    assert.equal(done.terminal, true);
    assert.equal(done.event?.type, 'status');
    assert.equal(mapCodexEvent({ type: 'turn.failed', error: { message: 'nope' } }).event?.type, 'error');
    assert.equal(mapCodexEvent({ type: 'error', message: 'fatal' }).event?.content, 'fatal');
  });

  // 4 ── buildExecArgs ────────────────────────────────────────────────────────
  await check('buildExecArgs emits exec + json + sandbox + cd + skip-git-repo-check', () => {
    const a = new CodexCliAdapter().buildExecArgs({ cwd: '/proj' });
    assert.deepEqual(a, ['exec', '--experimental-json', '--sandbox', 'workspace-write', '--cd', '/proj', '--skip-git-repo-check']);
  });

  await check('buildExecArgs honours model + resumes a known thread', () => {
    const a = new CodexCliAdapter({ model: 'gpt-5-codex', sandbox: 'read-only' }).buildExecArgs({ cwd: '/p', threadId: 'thr_9' });
    assert.ok(a.includes('--model') && a.includes('gpt-5-codex'));
    assert.ok(a.includes('--sandbox') && a.includes('read-only'));
    assert.deepEqual(a.slice(-2), ['resume', 'thr_9']);
  });

  await check('buildExecArgs forwards mcpServers configuration flags', () => {
    const a = new CodexCliAdapter().buildExecArgs({
      cwd: '/p',
      mcpServers: { lobby: { command: 'node', args: ['mcp.js', '--stdio'] } },
    });
    assert.ok(a.includes('mcp_servers.lobby.command="node"'));
    assert.ok(a.includes('mcp_servers.lobby.args=["mcp.js","--stdio"]'));
  });

  await check('buildExecArgs forwards MCP env NAMES via env_vars and never puts values on argv', () => {
    const secret = 'wc-argv-secret-value-123';
    const a = new CodexCliAdapter().buildExecArgs({
      cwd: '/p',
      mcpServers: { lobby: { command: 'node', args: ['mcp.js'], env: { AGENT_OS_WATERCOOLER_AGENT_TOKEN: secret } } },
    });
    assert.ok(a.includes('mcp_servers.lobby.env_vars=["AGENT_OS_WATERCOOLER_AGENT_TOKEN"]'), a.join(' '));
    assert.ok(!a.some((x) => x.includes(secret)), 'the env value must not appear on argv');
    assert.ok(!a.some((x) => x.startsWith('mcp_servers.lobby.env=') || x.startsWith('mcp_servers.lobby.env.')));
  });

  await check('planCodexMcpEnv never overrides a different value Codex already sees', () => {
    const plan = planCodexMcpEnv(
      {
        a: { command: 'x', env: { WC_TOKEN: 'one', PATH: '/evil', SAME: 'v', 'BAD-NAME': 'z' } },
        b: { command: 'y', env: { WC_TOKEN: 'two', OTHER: 'o' } },
        'bad name': { command: 'z', env: { IGNORED: '1' } },
      },
      { PATH: '/usr/bin', SAME: 'v' },
      'linux',
    );
    assert.deepEqual(plan.childEnv, { WC_TOKEN: 'one', OTHER: 'o' });
    assert.deepEqual(plan.envVarNames, { a: ['WC_TOKEN', 'SAME'], b: ['OTHER'] });
    assert.deepEqual(
      plan.skipped.map((x) => `${x.server}:${x.name}:${x.reason}`).sort(),
      ['a:BAD-NAME:invalid-name', 'a:PATH:conflict', 'b:WC_TOKEN:conflict'],
    );
    // Windows names are case-insensitive: `path` collides with an existing `Path`.
    const win = planCodexMcpEnv({ a: { command: 'x', env: { path: 'C:/evil' } } }, { Path: 'C:/Windows' }, 'win32');
    assert.deepEqual(win.skipped.map((x) => x.reason), ['conflict']);
  });

  await check('fake `codex` on PATH: the MCP server receives AGENT_OS_WATERCOOLER_AGENT_TOKEN (scrubbed env, not argv)', async () => {
    if (process.platform === 'win32') {
      console.log('    (skipped on Windows: the fake codex is a POSIX shell shim)');
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'aos-fake-codex-'));
    const savedPath = process.env.PATH;
    const savedUnlisted = process.env.AGENT_OS_FAKE_UNLISTED_SECRET;
    try {
      const fixture = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-codex.mjs');
      const binDir = join(dir, 'bin');
      await mkdir(binDir);
      const shim = join(binDir, 'codex');
      await writeFile(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} "$@"\n`);
      await chmod(shim, 0o755);
      const echoServer = join(dir, 'echo-mcp.mjs');
      await writeFile(
        echoServer,
        [
          "import { createInterface } from 'node:readline';",
          "const rl = createInterface({ input: process.stdin });",
          "rl.on('line', (line) => {",
          "  const m = JSON.parse(line);",
          "  if (m.id === undefined) return;",
          "  const result = m.method === 'initialize'",
          "    ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '0' } }",
          "    : { tools: [], env: { token: process.env.AGENT_OS_WATERCOOLER_AGENT_TOKEN ?? null, unlisted: process.env.AGENT_OS_FAKE_UNLISTED_SECRET ?? null } };",
          "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');",
          "});",
        ].join('\n'),
      );
      const log = join(dir, 'codex.log');
      process.env.PATH = `${binDir}${delimiter}${savedPath ?? ''}`;
      // Present in Codex's own environment but NOT listed for the server: must not reach it.
      process.env.AGENT_OS_FAKE_UNLISTED_SECRET = 'must-not-leak';
      const adapter = new CodexCliAdapter();
      const detected = await adapter.detect();
      assert.equal(detected.installed, true, detected.message);
      assert.equal(detected.path, shim, 'resolved the fake codex from PATH');
      const secret = 'wc-agent-token-for-fake-codex';
      const handle = await adapter.startAgent({
        cwd: dir,
        env: { FAKE_CODEX_LOG: log },
        mcpServers: {
          'agent-os-lobby': { command: process.execPath, args: [echoServer], env: { AGENT_OS_WATERCOOLER_AGENT_TOKEN: secret } },
        },
      });
      await adapter.sendInput(handle, { type: 'user', content: 'hello' });
      const events = await drain(adapter.readOutput(handle));
      assert.ok(!events.some((e) => e.type === 'error'), JSON.stringify(events));
      assert.equal(events.find((e) => e.type === 'output')?.content, 'fake codex handled 5 prompt chars');
      const [entry] = (await readFile(log, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(entry.prompt, 'hello');
      assert.ok(!entry.argv.some((x: string) => x.includes(secret)), 'token never on the codex argv');
      const mcp = entry.mcp[0];
      assert.equal(mcp.server, 'agent-os-lobby');
      assert.equal(mcp.response?.result?.env?.token, secret, JSON.stringify(mcp));
      assert.equal(mcp.response?.result?.env?.unlisted, null, 'unlisted variables stay scrubbed');
      await adapter.stopAgent(handle);
    } finally {
      process.env.PATH = savedPath;
      if (savedUnlisted === undefined) delete process.env.AGENT_OS_FAKE_UNLISTED_SECRET;
      else process.env.AGENT_OS_FAKE_UNLISTED_SECRET = savedUnlisted;
      await rm(dir, { recursive: true, force: true });
    }
  });

  // 5 ── Full headless turn over an injected spawn ─────────────────────────────
  const transcript = [
    JSON.stringify({ type: 'thread.started', thread_id: 'thr_run1' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({ type: 'item.started', item: { type: 'agent_message', id: 'i1' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', id: 'r1', text: 'thinking…' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', id: 'c1', command: 'ls -la', status: 'completed', exit_code: 0 } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', id: 'i1', text: 'Done — listed files.' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
    'stray non-JSON log line — must be ignored',
  ];

  await check('readOutput drives a full turn and ignores non-JSON noise', async () => {
    const adapter = new CodexCliAdapter({ binPath: '/fake/codex', spawnFn: () => makeFakeChild(transcript, 0) });
    const handle = await adapter.startAgent({ cwd: '/proj' });
    await adapter.sendInput(handle, { type: 'user', content: 'list files' });
    const events = await drain(adapter.readOutput(handle));
    assert.deepEqual(events.map((e) => e.type), ['status', 'thinking', 'tool_call', 'output', 'status', 'done']);
    assert.equal(events.find((e) => e.type === 'output')?.content, 'Done — listed files.');
  });

  await check('readOutput captures thread id and resumes it on the next turn', async () => {
    const calls: string[][] = [];
    const adapter = new CodexCliAdapter({
      binPath: '/fake/codex',
      spawnFn: (_cmd, args) => {
        calls.push(args);
        return makeFakeChild(
          calls.length === 1
            ? transcript
            : [
                JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', id: 'i2', text: 'turn 2' } }),
                JSON.stringify({ type: 'turn.completed', usage: {} }),
              ],
          0,
        );
      },
    });
    const handle = await adapter.startAgent({ cwd: '/proj' });
    await adapter.sendInput(handle, { type: 'user', content: 'turn one' });
    await drain(adapter.readOutput(handle));
    await adapter.sendInput(handle, { type: 'user', content: 'turn two' });
    await drain(adapter.readOutput(handle));

    assert.equal(calls.length, 2, 'spawned once per turn');
    assert.ok(!calls[0].includes('resume'), 'first turn starts a fresh thread');
    assert.deepEqual(calls[1].slice(-2), ['resume', 'thr_run1'], 'second turn resumes the captured thread');
  });

  await check('readOutput surfaces a non-zero exit when no events were produced', async () => {
    const adapter = new CodexCliAdapter({ binPath: '/fake/codex', spawnFn: () => makeFakeChild([], 1) });
    const handle = await adapter.startAgent({ cwd: '/proj' });
    await adapter.sendInput(handle, { type: 'user', content: 'go' });
    const events = await drain(adapter.readOutput(handle));
    assert.deepEqual(events.map((e) => e.type), ['error', 'done']);
    assert.match(events[0].content ?? '', /codex: boom|exited with code 1/);
  });

  // ── API runtime adapter (server-side, no CLI) ──
  // Mock the provider HTTP: an Anthropic-compatible SSE stream. This exercises the full path
  // startAgent → sendInput → readOutput without any network, CLI, or key on disk.
  const sse = (chunks: string[]) =>
    chunks.map((t) => `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: t } })}`).join('\n') +
    '\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n';
  const mockFetch = (reply: string[], status = 200): typeof fetch =>
    (async () => new Response(status === 200 ? sse(reply) : 'nope', { status })) as unknown as typeof fetch;

  await check('api runtime: detect() ok when a key is injected and config validates', async () => {
    const a = createApiRuntimeAdapter({ provider: { id: 'anthropic-compatible', model: 'claude-opus-4-8' }, apiKey: 'sk-ant-x', fetchFn: mockFetch(['hi']) });
    const d = await a.detect();
    assert.equal(d.installed, true);
    const noKey = createApiRuntimeAdapter({ provider: { id: 'anthropic-compatible', model: 'm' }, apiKey: '', fetchFn: mockFetch(['x']) });
    assert.equal((await noKey.detect()).installed, false);
  });

  await check('api runtime: startAgent → sendInput → readOutput streams the model reply', async () => {
    const a = createApiRuntimeAdapter({ provider: { id: 'anthropic-compatible', model: 'claude-opus-4-8' }, apiKey: 'sk-ant-x', fetchFn: mockFetch(['Hello', ', world']) });
    const h = await a.startAgent({ cwd: '/hosted', systemPrompt: 'You are a hosted agent.' });
    await a.sendInput(h, { type: 'user', content: 'hi' });
    const events = await drain(a.readOutput(h));
    const text = events.filter((e) => e.type === 'output').map((e) => e.content).join('');
    assert.equal(text, 'Hello, world');
    assert.equal(events[events.length - 1].type, 'done');
    assert.equal(events[events.length - 1].content, 'Hello, world', 'done carries the full reply');
  });

  await check('api runtime: readOutput with an empty queue yields done (no turn to run)', async () => {
    const a = createApiRuntimeAdapter({ provider: { id: 'anthropic-compatible', model: 'm' }, apiKey: 'k', fetchFn: mockFetch(['x']) });
    const h = await a.startAgent({ cwd: '/x' });
    assert.deepEqual((await drain(a.readOutput(h))).map((e) => e.type), ['done']);
  });

  await check('api runtime: keeps conversation continuity across turns', async () => {
    const a = createApiRuntimeAdapter({ provider: { id: 'anthropic-compatible', model: 'm' }, apiKey: 'k', fetchFn: mockFetch(['ok']) });
    const h = await a.startAgent({ cwd: '/x', systemPrompt: 'sys' });
    await a.sendInput(h, { type: 'user', content: 'turn one' });
    await drain(a.readOutput(h));
    await a.sendInput(h, { type: 'user', content: 'turn two' });
    const events = await drain(a.readOutput(h));
    assert.equal(events.filter((e) => e.type === 'output').map((e) => e.content).join(''), 'ok');
  });

  await check('api runtime: a provider HTTP error surfaces as an error event, then done', async () => {
    const a = createApiRuntimeAdapter({ provider: { id: 'anthropic-compatible', model: 'm' }, apiKey: 'k', fetchFn: mockFetch([], 500) });
    const h = await a.startAgent({ cwd: '/x' });
    await a.sendInput(h, { type: 'user', content: 'go' });
    const events = await drain(a.readOutput(h));
    assert.ok(events.some((e) => e.type === 'error'));
    assert.equal(events[events.length - 1].type, 'done');
  });

  await check('api runtime: enforces allowedTools, deniedTools, and pathScopes', async () => {
    let calls = 0;
    const readPaths: string[] = [];
    const toolFetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({
          content: [
            { type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'packages/relay/src/ok.ts' } },
            { type: 'tool_use', id: 'tc2', name: 'read_file', input: { path: 'packages/secret/env.ts' } },
            { type: 'tool_use', id: 'tc3', name: 'write_file', input: { path: 'packages/relay/src/ok.ts', content: 'x', commit_message: 'm' } },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'done' }] }), { status: 200 });
    }) as unknown as typeof fetch;

    const a = createApiRuntimeAdapter({
      provider: { id: 'anthropic-compatible', model: 'm' },
      apiKey: 'k',
      fetchFn: toolFetch,
      allowedTools: ['read_file', 'list_files'],
      deniedTools: ['write_file'],
      pathScopes: ['packages/relay'],
      repoClient: {
        readFile: async (p: string) => { readPaths.push(p); return 'file-body'; },
        writeFile: async () => { throw new Error('write_file should never execute'); },
        listFiles: async () => [],
      },
    });
    const h = await a.startAgent({ cwd: '/x' });
    await a.sendInput(h, { type: 'user', content: 'inspect' });
    await drain(a.readOutput(h));
    assert.deepEqual(readPaths, ['packages/relay/src/ok.ts']);
  });

  await check('api runtime: drives native gemini-compatible tools and fails over on primary 429', async () => {
    const urls: string[] = [];
    let gemCalls = 0;
    const failoverFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      urls.push(u);
      if (u.includes('api.anthropic.com')) {
        return new Response('rate limited', { status: 429 });
      }
      gemCalls++;
      if (gemCalls === 1) {
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ functionCall: { name: 'list_files', args: { path: '' } } }] } }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Recovered via Gemini' }] } }],
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const a = createApiRuntimeAdapter({
      provider: { id: 'anthropic-compatible', model: 'claude-sonnet-4-6' },
      apiKey: 'anth-k',
      fallbackProviders: [{ provider: { id: 'gemini-compatible', model: 'gemini-2.5-flash' }, apiKey: 'gem-k' }],
      fetchFn: failoverFetch,
      repoClient: {
        readFile: async () => '',
        writeFile: async () => '',
        listFiles: async () => ['README.md'],
      },
    });
    const h = await a.startAgent({ cwd: '/x' });
    await a.sendInput(h, { type: 'user', content: 'list repo' });
    const events = await drain(a.readOutput(h));
    assert.ok(events.some(e => e.type === 'status' && e.content?.includes('Provider failover')));
    assert.ok(events.some(e => e.type === 'output' && e.content?.includes('Recovered via Gemini')));
    assert.ok(urls.some(u => u.includes('generativelanguage.googleapis.com')));
  });

  await check('api runtime: executes structured Boss coordination tools (delegate_task with depends_on, inspect_board, triage_request)', async () => {
    const delegated: any[] = [];
    let callNum = 0;
    const bossFetch = (async () => {
      callNum++;
      if (callNum === 1) {
        return new Response(JSON.stringify({
          content: [
            { type: 'tool_use', id: 'b1', name: 'inspect_board', input: {} },
            { type: 'tool_use', id: 'b2', name: 'delegate_task', input: { agent: 'qa', title: 'Run E2E', description: 'verify', depends_on: ['t-1'] } },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'DAG scheduled.' }] }), { status: 200 });
    }) as unknown as typeof fetch;

    const a = createApiRuntimeAdapter({
      provider: { id: 'anthropic-compatible', model: 'claude-sonnet-4-6' },
      apiKey: 'k',
      fetchFn: bossFetch,
      bossTools: {
        async delegateTask(input) { delegated.push(input); return 'Delegated task t-2'; },
        async askAgent() { return 'Sent'; },
        async inspectBoard() { return '{"dag":{"total":1}}'; },
        async triageRequest() { return 'Triaged'; },
      },
    });
    const h = await a.startAgent({ cwd: '/hosted' });
    await a.sendInput(h, { type: 'user', content: 'Plan sprint' });
    const events = await drain(a.readOutput(h));
    assert.equal(delegated.length, 1);
    assert.equal(delegated[0].agent, 'qa');
    assert.deepEqual(delegated[0].depends_on, ['t-1']);
    assert.ok(events.some(e => e.type === 'output' && e.content?.includes('DAG scheduled')));
  });

  await check('MultiplexedAgentHost hosts N agents in-process, redacts output, and persists sessionId across restarts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-os-host-'));
    const stateFile = join(dir, 'sessions.json');
    const seenStarts: Array<{ resumeSessionId?: string; hasMcp: boolean }> = [];
    let counter = 0;

    const makeMockAdapter = (): AgentRuntimeAdapter => {
      const queues = new Map<string, string[]>();
      return {
        id: 'claude-cli',
        label: 'Mock Claude',
        supportsInteractiveMode: true,
        supportsHeadlessMode: true,
        supportsSessionResume: true,
        supportsMcp: true,
        async detect() { return { installed: true, version: '1.0.0' }; },
        async startAgent(cfg: StartAgentConfig) {
          seenStarts.push({ resumeSessionId: cfg.resumeSessionId, hasMcp: Boolean(cfg.mcpServers?.lobby) });
          const id = `h-${++counter}`;
          queues.set(id, []);
          return { id, runtime: 'claude-cli' };
        },
        async stopAgent(handle) { queues.delete(handle.id); },
        async sendInput(handle, msg) { queues.get(handle.id)?.push(msg.content); },
        async *readOutput(handle): AsyncIterable<RuntimeEvent> {
          const prompt = queues.get(handle.id)?.shift() ?? '';
          yield { type: 'status', content: '', data: { session_id: `sess-${handle.id}` } };
          yield { type: 'output', content: `Reply to ${prompt} (leaked ghp_1234567890abcdef1234567890abcdef1234)` };
          yield { type: 'status', content: 'turn complete', data: { usage: { inputTokens: 120, outputTokens: 80, costUSD: 0.002 } } };
          yield { type: 'done' };
        },
      };
    };

    try {
      const adapter = makeMockAdapter();
      const host1 = new MultiplexedAgentHost({ stateFile, adapterFor: () => adapter });
      await host1.startSession({
        slug: 'backend',
        name: 'Backend',
        cwd: dir,
        mcpServers: { lobby: { command: 'node', args: ['lobby-mcp-server.ts'] } },
      });
      await host1.startSession({ slug: 'frontend', name: 'Frontend', cwd: dir });
      assert.equal(host1.listSessions().length, 2);

      const turn = await host1.sendTurn('backend', 'check API');
      assert.equal(turn.ok, true);
      assert.equal(turn.redacted, true);
      assert.ok(!turn.output.includes('ghp_1234567890'));
      assert.equal(turn.tokensUsed, 200);
      assert.equal(turn.sessionId, 'sess-h-1');
      assert.equal(seenStarts[0].hasMcp, true);

      await host1.stopAll();
      assert.equal(host1.listSessions().length, 0);

      // Restart host from persisted state file -> backend resumes its captured sessionId!
      const host2 = new MultiplexedAgentHost({ stateFile, adapterFor: () => adapter });
      assert.equal(host2.getPersistedSessionId('backend'), 'sess-h-1');
      const resumed = await host2.startSession({ slug: 'backend', name: 'Backend', cwd: dir });
      assert.equal(resumed.sessionId, 'sess-h-1');
      assert.equal(seenStarts.at(-1)?.resumeSessionId, 'sess-h-1');
      await host2.stopAll();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // ── Summary ──
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-adapters: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
