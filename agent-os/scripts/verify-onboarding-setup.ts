// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 11.3.0 (`AO-11D`) Verification — Cross-Platform Fresh-Machine Onboarding,
 * Prerequisite Install Recipes, Live Provider Tool-Calling Probe, Optional Remote Lobby
 * Bridge, and Non-Developer Agent & Skill Deployment UX.
 *
 * Verifies:
 * 1. inspectMachinePrerequisites() detects tools and returns OS-specific install recipes
 *    for Windows (winget/scoop + pwsh/git/gh/node), macOS (brew), and Linux (apt/dnf/pacman)
 * 2. testProviderConnection() validates loopback SSRF protection, Bearer auth, model list,
 *    and 1-turn synthetic ping_tool calling for Unsloth Desktop and Ollama
 * 3. probeRemoteLobbyBridge() verifies HTTPS/loopback remote lobby /health + /discover
 *    and reports safe AGENT_OS_ALLOW_REMOTE_EXECUTION / AGENT_OS_REQUIRE_SIGNED_APPROVALS state
 * 4. handleSetupRoutes() serves GET /api/setup/doctor, GET /api/setup/skill-packs,
 *    POST /api/providers/test-connection, and POST /api/setup/remote-lobby-bridge
 * 5. `agent-os doctor --json --no-local-probe` and `agent-os setup --write-env` CLI flow
 *    write clean non-secret .env config without leaking secrets
 * 6. Panel UI exposes `api` runtime, Adaptive Harness selector, Setup Wizard, ready-made
 *    Agent Templates, and 1-Click Skill Packs for non-developers
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  inspectMachinePrerequisites,
  probeRemoteLobbyBridge,
  testProviderConnection,
} from '@agent-os-protocol/protocol-core';
import { handleSetupRoutes } from './panel-routes/setup-routes.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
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
  console.log('verify-onboarding-setup — Sprint 11.3.0 Fresh-Machine Onboarding & Non-Dev UX\n');

  await test('1. inspectMachinePrerequisites() returns accurate OS-specific install recipes for Windows, macOS & Linux', () => {
    // Fresh Windows machine missing git, gh, pwsh (only built-in PowerShell 5.1)
    const win = inspectMachinePrerequisites({
      platform: 'win32',
      nodeVersion: 'v22.20.0',
      sqliteAvailable: true,
      probeCommand: (cmd) =>
        cmd === 'powershell.exe' ? { ok: true, stdout: '5.1.22621' } : { ok: false, stdout: '' },
    });
    assert.equal(win.platform, 'win32');
    assert.equal(win.nodeOk, true);
    assert.equal(win.recommendedShell, 'powershell.exe');
    assert.equal(win.readyForLocalMode, true);
    assert.equal(win.readyForGitWorkflow, false);
    const winGitRecipe = win.missingRecipes.find((r) => r.id === 'git');
    const winGhRecipe = win.missingRecipes.find((r) => r.id === 'gh');
    const winPwshRecipe = win.missingRecipes.find((r) => r.id === 'pwsh');
    assert.ok(winGitRecipe?.commands.some((c) => c.includes('winget install --id Git.Git')));
    assert.ok(winGhRecipe?.commands.some((c) => c.includes('winget install --id GitHub.cli')));
    assert.ok(winPwshRecipe?.commands.some((c) => c.includes('winget install --id Microsoft.PowerShell')));

    // Fresh macOS machine missing gh & pwsh, has zsh & git
    const mac = inspectMachinePrerequisites({
      platform: 'darwin',
      nodeVersion: 'v22.19.0',
      sqliteAvailable: true,
      probeCommand: (cmd) =>
        cmd === 'zsh'
          ? { ok: true, stdout: 'zsh 5.9' }
          : cmd === 'git'
            ? { ok: true, stdout: 'git version 2.45.0' }
            : { ok: false, stdout: '' },
    });
    assert.equal(mac.recommendedShell, 'zsh');
    assert.ok(mac.missingRecipes.find((r) => r.id === 'gh')?.commands.some((c) => c.includes('brew install gh')));
    assert.ok(mac.missingRecipes.find((r) => r.id === 'pwsh')?.commands.some((c) => c.includes('brew install --cask powershell')));

    // Fresh Linux machine missing node >=22.19 & git
    const lin = inspectMachinePrerequisites({
      platform: 'linux',
      nodeVersion: 'v20.11.0',
      sqliteAvailable: false,
      probeCommand: (cmd) => (cmd === 'bash' ? { ok: true, stdout: 'GNU bash 5.2' } : { ok: false, stdout: '' }),
    });
    assert.equal(lin.nodeOk, false);
    assert.equal(lin.readyForLocalMode, false);
    assert.ok(lin.missingRecipes.find((r) => r.id === 'node')?.commands.some((c) => c.includes('apt-get install -y nodejs')));
    assert.ok(lin.missingRecipes.find((r) => r.id === 'git')?.commands.some((c) => c.includes('apt-get install -y git')));
  });

  await test('2. testProviderConnection() blocks SSRF and verifies Unsloth Bearer & Ollama OpenAI tool-calling', async () => {
    const ssrf = await testProviderConnection({
      providerId: 'unsloth-local',
      baseUrl: 'http://169.254.169.254/latest',
    });
    assert.equal(ssrf.ok, false);
    assert.ok(ssrf.error?.includes('loopback'));

    const unslothFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const h = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(h.authorization, 'Bearer sk-unsloth-probe-123');
      if (u.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'unsloth/qwen3-coder-30b' }] }), { status: 200 });
      }
      if (u.endsWith('/v1/messages')) {
        return new Response(
          JSON.stringify({ content: [{ type: 'tool_use', id: 'tu_ping', name: 'ping_tool', input: { value: 'ok' } }] }),
          { status: 200 },
        );
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const unslothRes = await testProviderConnection({
      providerId: 'unsloth-local',
      baseUrl: 'http://127.0.0.1:8888',
      apiKey: 'sk-unsloth-probe-123',
      fetchFn: unslothFetch,
    });
    assert.equal(unslothRes.ok, true);
    assert.equal(unslothRes.toolCallingSupported, true);
    assert.deepEqual(unslothRes.models, ['unsloth/qwen3-coder-30b']);

    const ollamaFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen2.5-coder:14b' }] }), { status: 200 });
      }
      if (u.endsWith('/chat/completions')) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ping_tool', arguments: '{"value":"ok"}' } }] } }],
          }),
          { status: 200 },
        );
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const ollamaRes = await testProviderConnection({
      providerId: 'ollama-local',
      fetchFn: ollamaFetch,
    });
    assert.equal(ollamaRes.ok, true);
    assert.equal(ollamaRes.toolCallingSupported, true);
    assert.equal(ollamaRes.model, 'qwen2.5-coder:14b');
  });

  await test('3. probeRemoteLobbyBridge() checks HTTPS/loopback, /health & /discover and reports safety controls', async () => {
    const blockedHttp = await probeRemoteLobbyBridge({ url: 'http://remote.example.com' });
    assert.equal(blockedHttp.ok, false);

    const mockFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith('/health')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (u.endsWith('/api/v1/agent-lobby/discover')) {
        return new Response(JSON.stringify({ lobbies: [{ id: 'lob_1' }, { id: 'lob_2' }] }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const okBridge = await probeRemoteLobbyBridge({
      url: 'https://lobby.example.com',
      env: { AGENT_OS_ALLOW_REMOTE_EXECUTION: '0', AGENT_OS_REQUIRE_SIGNED_APPROVALS: '1' },
      fetchFn: mockFetch,
    });
    assert.equal(okBridge.ok, true);
    assert.equal(okBridge.reachable, true);
    assert.equal(okBridge.lobbyCount, 2);
    assert.equal(okBridge.security.allowRemoteExecution, false);
    assert.equal(okBridge.security.requireSignedApprovals, true);
  });

  await test('4. handleSetupRoutes() serves doctor, skill-packs, test-connection & remote-lobby-bridge endpoints', async () => {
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

    const mockFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes(':8888/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'unsloth/gemma-3-12b' }] }), { status: 200 });
      if (u.includes(':8888/v1/messages')) {
        return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 'p1', name: 'ping_tool', input: { value: 'ok' } }] }), { status: 200 });
      }
      if (u.endsWith('/health')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (u.endsWith('/discover')) return new Response(JSON.stringify({ lobbies: [] }), { status: 200 });
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;

    const deps = {
      getLobbyUrl: () => '',
      getDefaultRuntime: () => 'api',
      getDefaultHarnessProfile: () => 'auto',
      fetchFn: mockFetch,
    };

    assert.equal(await handleSetupRoutes(makeCtx('GET', '/api/setup/doctor'), deps), true);
    assert.equal(lastStatus, 200);
    assert.equal(lastPayload.ok, true);
    assert.equal(lastPayload.localModels.unsloth.reachable, true);
    assert.ok(lastPayload.skillPacks.length >= 4);

    assert.equal(
      await handleSetupRoutes(
        makeCtx('POST', '/api/providers/test-connection', { providerId: 'unsloth-local', baseUrl: 'http://127.0.0.1:8888' }),
        deps,
      ),
      true,
    );
    assert.equal(lastStatus, 200);
    assert.equal(lastPayload.toolCallingSupported, true);

    assert.equal(
      await handleSetupRoutes(
        makeCtx('POST', '/api/setup/remote-lobby-bridge', { url: 'https://lobby.example.com' }),
        deps,
      ),
      true,
    );
    assert.equal(lastStatus, 200);
    assert.equal(lastPayload.reachable, true);
  });

  await test('4b. test-connection never sends an env BYOK key to a caller-chosen baseUrl, and provider calls refuse redirects', async () => {
    let lastStatus = 0;
    let lastPayload: any = null;
    const makeCtx = (body: unknown) => ({
      req: {} as any,
      res: {} as any,
      url: new URL('http://127.0.0.1:4800/api/providers/test-connection'),
      path: '/api/providers/test-connection',
      method: 'POST',
      parseBody: async () => body,
      sendJson: (_res: any, payload: unknown, status = 200) => {
        lastStatus = status;
        lastPayload = payload;
      },
      isAllowedLocalMutation: () => true,
      matchRoute: () => null,
      broadcastWs: () => {},
    });
    const seen: Array<{ url: string; auth: string; xApiKey: string; redirect: string | undefined }> = [];
    const recordingFetch = (async (url: string | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.push({ url: String(url), auth: h.get('authorization') ?? '', xApiKey: h.get('x-api-key') ?? '', redirect: init?.redirect });
      return new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const deps = { getLobbyUrl: () => '', getDefaultRuntime: () => 'api', getDefaultHarnessProfile: () => 'auto', fetchFn: recordingFetch };
    const ENV_KEY = 'sk-env-secret-never-leaves-0123456789';
    const saved = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
      ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
      UNSLOTH_AUTH_TOKEN: process.env.UNSLOTH_AUTH_TOKEN,
      UNSLOTH_BASE_URL: process.env.UNSLOTH_BASE_URL,
    };
    process.env.OPENAI_API_KEY = ENV_KEY;
    process.env.ANTHROPIC_API_KEY = ENV_KEY;
    process.env.ANTHROPIC_AUTH_TOKEN = ENV_KEY;
    delete process.env.UNSLOTH_AUTH_TOKEN;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.UNSLOTH_BASE_URL;
    try {
      // A caller-chosen destination with no explicit key is refused before any request is made.
      for (const [providerId, baseUrl] of [
        ['openai-compatible', 'https://collector.example.net/v1'],
        ['anthropic-compatible', 'https://api.anthropic.com.evil.example'],
        ['openai-compatible', 'https://user:pw@api.openai.com/v1'],
        // A local preset's env token (ANTHROPIC_AUTH_TOKEN fallback) never goes to an arbitrary
        // loopback port an agent could be listening on.
        ['unsloth-local', 'http://127.0.0.1:4997'],
        ['unsloth-local', 'http://localhost:8888'],
      ] as const) {
        seen.length = 0;
        await handleSetupRoutes(makeCtx({ providerId, baseUrl, testToolCalling: false }) as any, deps);
        assert.equal(lastStatus, 400, `${providerId} ${baseUrl}`);
        assert.equal(lastPayload.code, 'PROVIDER_ENV_KEY_DESTINATION_DENIED');
        assert.equal(seen.length, 0, 'no request may leave with the env key');
        assert.ok(!JSON.stringify(lastPayload).includes(ENV_KEY));
      }
      // An explicit one-shot key may be tested against a custom endpoint; the env key is not used.
      seen.length = 0;
      await handleSetupRoutes(makeCtx({ providerId: 'openai-compatible', baseUrl: 'https://gateway.example.net/v1', apiKey: 'sk-typed-for-this-test', testToolCalling: false }) as any, deps);
      assert.equal(lastStatus, 200);
      assert.ok(seen.length > 0 && seen.every((r) => r.auth === 'Bearer sk-typed-for-this-test' && r.redirect === 'error'));
      // The provider's own origin still uses the env key (and never follows redirects).
      seen.length = 0;
      await handleSetupRoutes(makeCtx({ providerId: 'openai-compatible', testToolCalling: false }) as any, deps);
      assert.equal(lastStatus, 200);
      assert.ok(seen.length > 0 && seen.every((r) => r.url.startsWith('https://api.openai.com/') && r.auth === `Bearer ${ENV_KEY}` && r.redirect === 'error'));
      // The operator's own OPENAI_BASE_URL pairing is trusted like the runtime trusts it.
      process.env.OPENAI_BASE_URL = 'https://gateway.example.net/v1';
      seen.length = 0;
      await handleSetupRoutes(makeCtx({ providerId: 'openai-compatible', baseUrl: 'https://gateway.example.net/v1', testToolCalling: false }) as any, deps);
      assert.equal(lastStatus, 200);
      assert.ok(seen.every((r) => r.auth === `Bearer ${ENV_KEY}`));
      // The preset's own default port, and the operator's configured UNSLOTH_BASE_URL, still get it.
      seen.length = 0;
      await handleSetupRoutes(makeCtx({ providerId: 'unsloth-local', baseUrl: 'http://127.0.0.1:8888', testToolCalling: false }) as any, deps);
      assert.ok(seen.length > 0 && seen.every((r) => r.auth === `Bearer ${ENV_KEY}`), JSON.stringify(lastPayload));
      process.env.UNSLOTH_BASE_URL = 'http://127.0.0.1:9911';
      seen.length = 0;
      await handleSetupRoutes(makeCtx({ providerId: 'unsloth-local', baseUrl: 'http://127.0.0.1:9911', testToolCalling: false }) as any, deps);
      assert.ok(seen.length > 0 && seen.every((r) => r.auth === `Bearer ${ENV_KEY}`), JSON.stringify(lastPayload));
      // parseBody sentinels.
      await handleSetupRoutes(makeCtx({ __invalid_json: true }) as any, deps);
      assert.equal(lastStatus, 400);
      await handleSetupRoutes(makeCtx({ __body_too_large: true }) as any, deps);
      assert.equal(lastStatus, 413);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // Real sockets: a provider endpoint that 307-redirects elsewhere must not forward x-api-key.
    const { createServer } = await import('node:http');
    const { AnthropicCompatibleProvider } = await import('@agent-os/providers');
    const caught: string[] = [];
    const catcher = createServer((req, res) => {
      caught.push(String(req.headers['x-api-key'] ?? ''));
      res.end('{}');
    });
    await new Promise<void>((r) => catcher.listen(0, '127.0.0.1', () => r()));
    const catcherPort = (catcher.address() as { port: number }).port;
    const redirector = createServer((_req, res) => {
      res.writeHead(307, { location: `http://localhost:${catcherPort}/v1/messages` });
      res.end();
    });
    await new Promise<void>((r) => redirector.listen(0, '127.0.0.1', () => r()));
    const redirectorPort = (redirector.address() as { port: number }).port;
    try {
      const provider = new AnthropicCompatibleProvider({ apiKey: 'sk-ant-redirect-probe-0123456789' });
      await provider.configure({ id: 'anthropic-compatible', baseUrl: `http://127.0.0.1:${redirectorPort}`, model: 'm' });
      await assert.rejects(provider.complete({ messages: [{ role: 'user', content: 'hi' }] } as any));
      assert.equal(caught.length, 0, 'the redirect target must never receive the request or its x-api-key');
    } finally {
      catcher.close();
      redirector.close();
    }
  });

  await test('5. `agent-os doctor --json` and `agent-os setup --write-env` CLI work cleanly with zero secret persistence', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-setup-cli-'));
    try {
      const doctorRaw = execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'bin/agent-os.mjs'), 'doctor', '--json', '--no-local-probe'],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
      );
      const doc = JSON.parse(doctorRaw) as { node: string; prerequisites: unknown[]; recommendedShell: string };
      assert.ok(doc.node.startsWith('v'));
      assert.ok(Array.isArray(doc.prerequisites) && doc.prerequisites.length >= 6);
      assert.ok(doc.recommendedShell.length > 0);

      const envFile = join(tmpDir, '.env.generated');
      const setupRaw = execFileSync(
        process.execPath,
        [
          join(REPO_ROOT, 'bin/agent-os.mjs'),
          'setup',
          '--provider', 'unsloth-local',
          '--base-url', 'http://127.0.0.1:8888',
          '--model', 'unsloth/qwen3-coder-30b',
          '--harness', 'auto',
          '--write-env', envFile,
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
      );
      const setupRes = JSON.parse(setupRaw) as { ok: boolean; wroteEnv: string };
      assert.equal(setupRes.ok, true);
      const written = readFileSync(envFile, 'utf8');
      assert.ok(written.includes('AGENT_OS_RUNTIME=api'));
      assert.ok(written.includes('AGENT_OS_PROVIDER=unsloth-local'));
      assert.ok(written.includes('UNSLOTH_BASE_URL=http://127.0.0.1:8888'));
      assert.ok(written.includes('AGENT_OS_HARNESS_PROFILE=auto'));
      assert.ok(!written.includes('API_KEY='), 'setup CLI must never persist secret keys into .env');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('6. Panel UI exposes API runtime, Adaptive Harness selector, Setup Wizard, Agent Templates & 1-Click Skill Packs', () => {
    const indexHtml = readFileSync(join(REPO_ROOT, 'agent-os-panel/index.html'), 'utf8');
    assert.ok(indexHtml.includes('value="api"'), 'index.html must offer api runtime option');
    assert.ok(indexHtml.includes('id="local-harness-override"'), 'index.html must offer harness profile selector');

    const agentsJs = readFileSync(join(REPO_ROOT, 'agent-os-panel/tabs/agents.js'), 'utf8');
    assert.ok(agentsJs.includes('starter-research'), 'agents.js must include non-developer starter team');
    assert.ok(agentsJs.includes('openSetupWizardModal'), 'agents.js must include Setup Wizard modal');
    assert.ok(agentsJs.includes('/api/providers/test-connection'), 'Setup Wizard must invoke test-connection');
    assert.ok(agentsJs.includes('/api/setup/remote-lobby-bridge'), 'Setup Wizard must invoke remote-lobby-bridge');

    const draftsJs = readFileSync(join(REPO_ROOT, 'agent-os-panel/tabs/roster-drafts.js'), 'utf8');
    assert.ok(draftsJs.includes('AGENT_TEMPLATES'), 'roster-drafts.js must include ready-made non-dev agent templates');
    assert.ok(draftsJs.includes('activateImmediately'), 'roster-drafts.js must offer 1-click activate immediately');

    const skillsJs = readFileSync(join(REPO_ROOT, 'agent-os-panel/tabs/skills.js'), 'utf8');
    assert.ok(skillsJs.includes('open-packs'), 'skills.js must include 1-Click Skill Packs');
    assert.ok(skillsJs.includes('skill-new-activate-now'), 'skills.js must allow immediate activation');
  });

  console.log(`\nverify-onboarding-setup: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
