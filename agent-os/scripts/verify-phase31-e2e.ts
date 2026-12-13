// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 31 Integrated End-to-End Verification Gate (`AO-31A` .. `AO-31F`):
 *  - Verifies Watch & Take Over Browser Panel endpoints live over HTTP
 *  - Verifies Python BYOA harnesses (`wrap_pydantic_ai_tool`, `wrap_llamaindex_tool`, `wrap_strands_tool`, `wrap_ag2_tool`)
 *  - Verifies rootless 1-command `deploy/Dockerfile.lobby-all-in-one` security hygiene & GHCR workflow
 *  - Verifies all Phase 31 docs, OpenAPI/AsyncAPI specs, SVG diagrams, `prompt.txt`, and AG-UI starter kit exist
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { WorkspaceFinOpsGuard } from '@agent-os-protocol/protocol-core';
import { handleOpsRoutes } from './panel-routes/ops-routes.js';

function hasCommand(cmd: string, args: string[] = ['--version']): boolean {
  try {
    execFileSync(cmd, args, { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  console.log('\n=== Phase 31 End-to-End Verification Gate (AO-31A..AO-31F) ===');
  const root = process.cwd();

  // 1. Live loopback HTTP verification of /api/ops/browser/session/* (AO-31A)
  const finOps = new WorkspaceFinOpsGuard({ dailyCapUsd: 100, monthlyCapUsd: 1000, singleCallPauseUsd: 50 });
  const server = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const ctx = {
      req,
      res,
      path: u.pathname,
      method: req.method || 'GET',
      url: u,
      sendJson: (r: typeof res, data: unknown, status = 200) => {
        r.writeHead(status, { 'content-type': 'application/json' });
        r.end(JSON.stringify(data));
      },
      parseBody: async (r: typeof req) => {
        const chunks: Buffer[] = [];
        for await (const c of r) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8');
        return raw ? JSON.parse(raw) : {};
      },
      isAllowedLocalMutation: () => true,
    };
    void handleOpsRoutes(ctx as Parameters<typeof handleOpsRoutes>[0], {
      localLobbyId: 'local-31',
      localLobbyStore: {} as never,
      coordinator: {} as never,
      automationEngine: {} as never,
      workspaceFinOpsGuard: finOps,
      unifiedReceiptStore: {} as never,
      getActiveWorkspaceDir: () => root,
      getTelemetryStore: () => ({}) as never,
      getLivingMemoryStore: () => ({}) as never,
    }).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const startRes = await fetch(`${base}/api/ops/browser/session/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'e2e-browser-31', allowedOrigins: ['https://app.example.com'] }),
    });
    assert.equal(startRes.status, 200);

    const takeRes = await fetch(`${base}/api/ops/browser/session/takeover`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'e2e-browser-31', reason: '2FA sign-in' }),
    });
    assert.equal(takeRes.status, 200);

    const recRes = await fetch(`${base}/api/ops/browser/session/record-step`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'e2e-browser-31',
        actor: 'human',
        action: 'type',
        url: 'https://app.example.com/login',
        selector: 'input[type="password"]',
        value: 'HiddenPass999!',
      }),
    });
    assert.equal(recRes.status, 200);
    const recJson = (await recRes.json()) as { ok: boolean; step: { secretRedacted: boolean; value: string } };
    assert.equal(recJson.step.secretRedacted, true);
    assert.equal(recJson.step.value, '[REDACTED_INPUT]');

    const handRes = await fetch(`${base}/api/ops/browser/session/handback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'e2e-browser-31' }),
    });
    assert.equal(handRes.status, 200);

    const compRes = await fetch(`${base}/api/ops/browser/session/compile-skill`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'e2e-browser-31',
        title: 'Example App Login Workflow',
        whenToUse: 'Run login workflow with operator takeover pause.',
      }),
    });
    assert.equal(compRes.status, 200);
    const compJson = (await compRes.json()) as { ok: boolean; candidate: { safetyLintPassed: boolean; markdown: string } };
    assert.equal(compJson.candidate.safetyLintPassed, true);
    assert.ok(!compJson.candidate.markdown.includes('HiddenPass999!'));
    console.log('  [PASS] Live loopback /api/ops/browser/session/* Takeover & Skill Recorder routes verified');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 2. Python BYOA harness unit tests (PydanticAI, LlamaIndex, Strands, AG2)
  const pyCmd = hasCommand('python3') ? 'python3' : hasCommand('python') ? 'python' : null;
  if (pyCmd) {
    execFileSync(
      pyCmd,
      ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_byoa_harnesses.py'],
      { cwd: join(root, 'sdks/python/agent_os_bridge'), stdio: 'pipe', windowsHide: true },
    );
    console.log(`  [PASS] Python zero-dep BYOA harnesses passed (${pyCmd})`);
  }

  // 3. 1-Command All-in-One Docker Image & GHCR Workflow Hygiene (AO-31F)
  const dockerfile = readFileSync(join(root, 'deploy/Dockerfile.lobby-all-in-one'), 'utf8');
  assert.ok(dockerfile.includes('FROM node:22-slim'), 'Dockerfile must use node:22-slim');
  assert.ok(dockerfile.includes('USER node'), 'Dockerfile must run rootless as USER node');
  assert.ok(dockerfile.includes('HEALTHCHECK'), 'Dockerfile must include HEALTHCHECK');
  assert.ok(dockerfile.includes('AGENT_OS_ALLOW_REMOTE_EXECUTION=0'), 'Dockerfile must default AGENT_OS_ALLOW_REMOTE_EXECUTION=0');

  const wf = readFileSync(join(root, '.github/workflows/publish-lobby-image.yml'), 'utf8');
  assert.ok(wf.includes('ghcr.io/ronnikc/agent-os-protocol-lobby'), 'GHCR workflow missing target image');
  assert.ok(wf.includes('/health'), 'GHCR workflow must smoke test /health');

  // 4. All Phase 31 artifacts present
  for (const rel of [
    'docs/phase-31/README.md',
    'docs/release-history.md',
    'docs/assets/agent-os-stack-dark.svg',
    'docs/assets/agent-os-stack-light.svg',
    'prompt.txt',
    'api/openapi.yaml',
    'api/asyncapi.yaml',
    'api/accepted-breaking-changes.md',
    'examples/ag-ui-governed-agent/index.mjs',
    'apps/panel/js/browser-viewport.js',
  ]) {
    assert.equal(existsSync(join(root, rel)), true, `Missing Phase 31 artifact: ${rel}`);
  }

  console.log('  [PASS] Rootless 1-command Lobby Dockerfile, GHCR workflow & all Phase 31 deliverables verified');
}

main().catch((err) => {
  console.error('[verify-phase31-e2e] FAILED:', err);
  process.exit(1);
});
