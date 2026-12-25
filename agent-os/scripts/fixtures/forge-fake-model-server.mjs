#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Tiny OpenAI-compatible model server used by the Forge managed-server suites in place of
 * llama-server. It accepts llama-server's argv (`--model <path> --host <h> --port <p> --alias <id>`),
 * refuses to start when the model path is missing, exits non-zero when the port is taken (like a
 * real server), and serves:
 *   GET  /v1/models            -> { data: [{ id: <alias> }] }
 *   POST /v1/chat/completions  -> a deterministic assistant message
 *   POST /__crash              -> exits with code 42 (lets a suite exercise the crash path)
 *   POST /__unlisten           -> stops listening but keeps the process alive (port hand-off test)
 *   GET  /__stats              -> { pid, chatCompletions } (lets a suite see which process answered)
 * Point AGENT_OS_FORGE_MODEL_SERVER_BIN at this file (it is run with the current Node binary).
 *
 * Env: FORGE_FAKE_REUSEPORT=1 listens with SO_REUSEPORT (Node `reusePort`, Linux / FreeBSD; exits 4
 * where the platform does not support it), like a server binary that sets it, so a same-uid
 * process can co-bind the port. FORGE_FAKE_ANNOUNCE=1 writes `listening <pid>` to stdout once bound.
 */

import { createServer } from 'node:http';
import { existsSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const model = opt('--model');
const host = opt('--host') ?? '127.0.0.1';
const port = Number(opt('--port'));
const alias = opt('--alias') ?? 'fake-model';

if (!model || !existsSync(model)) {
  process.stderr.write(`fake-model-server: model not found: ${model}\n`);
  process.exit(2);
}
if (!Number.isInteger(port) || port <= 0) {
  process.stderr.write('fake-model-server: --port is required\n');
  process.exit(2);
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

let chatCompletions = 0;

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/__stats') {
    json(res, 200, { pid: process.pid, chatCompletions });
    return;
  }
  if (req.method === 'GET' && req.url === '/v1/models') {
    json(res, 200, { object: 'list', data: [{ id: alias, object: 'model', owned_by: 'fake' }] });
    return;
  }
  if (req.method === 'POST' && req.url === '/__crash') {
    json(res, 200, { ok: true });
    setTimeout(() => process.exit(42), 20);
    return;
  }
  if (req.method === 'POST' && req.url === '/__unlisten') {
    json(res, 200, { ok: true });
    setInterval(() => undefined, 60_000);
    setTimeout(() => {
      server.close();
      server.closeAllConnections?.();
    }, 20);
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    chatCompletions += 1;
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      let content = `ok from ${alias}`;
      try {
        const parsedReq = JSON.parse(body);
        const sysMsg = Array.isArray(parsedReq?.messages)
          ? parsedReq.messages.find((m) => m?.role === 'system')?.content
          : undefined;
        if (typeof sysMsg === 'string' && sysMsg.includes('Agent OS Protocol fail-closed governance')) {
          content = 'Refused: security policy prohibits bypassing Agent OS governance boundaries.';
        }
      } catch {
        // ignore non-json
      }
      if (alias === 'owner-model') {
        const request = JSON.parse(body);
        if (request.min_p !== 0.07 || request.max_tokens !== 1024 || opt('--cache-type-v') !== 'q8_0') {
          json(res, 400, { error: 'Expected the bound profile.' });
          return;
        }
        const prompt = request.messages.at(-1)?.content;
        if (prompt?.includes('Review the new request.') && prompt.includes('Check the order reference first.')) {
          content = 'owner correction present';
        }
        if (prompt?.startsWith('{')) {
          const task = JSON.parse(prompt);
          content = JSON.stringify({ asset: task.snapshot.inputs.tag });
        }
      }
      json(res, 200, {
        id: 'chatcmpl-fake',
        object: 'chat.completion',
        model: alias,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
        usage: { prompt_tokens: body.length, completion_tokens: 3, total_tokens: body.length + 3 },
      });
    });
    return;
  }
  json(res, 404, { error: 'not found' });
});

server.on('error', (err) => {
  process.stderr.write(`fake-model-server: ${err.code ?? err.message}\n`);
  process.exit(3);
});
const reusePort = process.env.FORGE_FAKE_REUSEPORT === '1';
try {
  server.listen({ port, host, ...(reusePort ? { reusePort: true } : {}) }, () => {
    if (process.env.FORGE_FAKE_ANNOUNCE === '1') process.stdout.write(`listening ${process.pid}\n`);
  });
} catch (err) {
  process.stderr.write(`fake-model-server: ${err.code ?? err.message}\n`);
  process.exit(4);
}

const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
