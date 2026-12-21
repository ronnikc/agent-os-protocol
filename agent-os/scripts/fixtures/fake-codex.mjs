#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Stand-in `codex` binary for suites that must exercise the Codex CLI adapter's real spawn path
 * (PATH lookup, argv, child environment) without the real CLI or an OpenAI account.
 *
 *   codex --version                       -> prints a version, exit 0
 *   codex exec <flags…> [resume <thread>] -> reads the prompt from stdin and emits a Codex
 *                                            `--experimental-json` JSONL transcript
 *
 * MCP servers are launched the way Codex launches stdio MCP servers: only from `-c mcp_servers.<n>.*`
 * overrides, with a SCRUBBED environment — the core variables Codex always passes (HOME, PATH, …)
 * plus the names listed in `mcp_servers.<n>.env_vars`, read from this process's own environment,
 * plus literal `mcp_servers.<n>.env` values. Each server gets `initialize`, then `tools/call` when
 * FAKE_CODEX_MCP_CALL holds `{"name":…,"arguments":…}`, else `tools/list`.
 *
 * FAKE_CODEX_LOG (optional): append one JSON line per `exec` with { argv, prompt, mcp,
 * envHasWatercoolerToken } so a suite can assert on what the adapter sent, what each MCP server
 * answered, and whether the per-agent Watercooler token reached this process's environment.
 */

import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// Codex's core pass-through set on Unix (codex-rs/rmcp-client/src/utils.rs DEFAULT_ENV_VARS).
const DEFAULT_ENV_VARS = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'USER', '__CF_USER_TEXT_ENCODING', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ'];

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write('codex-cli 0.0.0-fake\n');
  process.exit(0);
}
if (argv[0] !== 'exec') {
  process.stderr.write(`fake codex: unsupported invocation ${JSON.stringify(argv)}\n`);
  process.exit(2);
}

function parseValue(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const servers = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i] !== '-c' || i + 1 >= argv.length) continue;
  const kv = argv[++i];
  const eq = kv.indexOf('=');
  if (eq < 0) continue;
  const m = /^mcp_servers\.([A-Za-z0-9_-]+)\.(command|args|env_vars|env)$/.exec(kv.slice(0, eq));
  if (!m) continue;
  (servers[m[1]] ??= {})[m[2]] = parseValue(kv.slice(eq + 1));
}

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

function serverEnv(cfg) {
  const env = {};
  const names = [...DEFAULT_ENV_VARS, ...(Array.isArray(cfg.env_vars) ? cfg.env_vars : [])];
  for (const name of names) {
    const key = typeof name === 'string' ? name : name?.name;
    if (key && process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (cfg.env && typeof cfg.env === 'object') Object.assign(env, cfg.env);
  return env;
}

function talkToMcp(name, cfg) {
  return new Promise((resolve) => {
    const child = spawn(cfg.command, Array.isArray(cfg.args) ? cfg.args : [], {
      env: serverEnv(cfg),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d.toString()));
    const pending = new Map();
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    });
    let nextId = 1;
    const call = (method, params) =>
      new Promise((res) => {
        const id = nextId++;
        pending.set(id, res);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    const finish = (result) => {
      clearTimeout(timer);
      rl.close();
      child.kill();
      resolve({ server: name, ...result });
    };
    const timer = setTimeout(() => finish({ error: `timeout; stderr: ${stderr.slice(-500)}` }), 45_000);
    child.on('error', (err) => finish({ error: String(err) }));
    (async () => {
      await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-codex', version: '0' } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const spec = process.env.FAKE_CODEX_MCP_CALL ? JSON.parse(process.env.FAKE_CODEX_MCP_CALL) : null;
      const response = spec ? await call('tools/call', spec) : await call('tools/list', {});
      finish({ response });
    })().catch((err) => finish({ error: String(err) }));
  });
}

const prompt = await readStdin();
const mcp = [];
for (const [name, cfg] of Object.entries(servers)) {
  if (typeof cfg.command === 'string') mcp.push(await talkToMcp(name, cfg));
}
if (process.env.FAKE_CODEX_LOG) {
  const envHasWatercoolerToken = process.env.AGENT_OS_WATERCOOLER_AGENT_TOKEN !== undefined;
  appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ argv, prompt, mcp, envHasWatercoolerToken }) + '\n');
}
const out = (evt) => process.stdout.write(JSON.stringify(evt) + '\n');
const resumeAt = argv.indexOf('resume');
out({ type: 'thread.started', thread_id: resumeAt >= 0 ? argv[resumeAt + 1] : `thr_fake_${process.pid}` });
out({ type: 'turn.started' });
out({ type: 'item.completed', item: { id: 'msg_1', type: 'agent_message', text: `fake codex handled ${prompt.length} prompt chars` } });
out({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } });
