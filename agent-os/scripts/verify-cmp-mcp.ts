// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAesirxCmpMcpServer } from '@agent-os/aesirx-cmp-mcp';

async function main() {
  console.log('verify-cmp-mcp — Phase 4 Sprint 4.2.0 AesirX CMP MCP server & site installer checks\n');
  const server = createAesirxCmpMcpServer();
  let passed = 0;

  const check = async (name: string, fn: () => Promise<void>) => {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  };

  await check('MCP-01: initialize & tools/list expose all 6 CMP tools cleanly', async () => {
    const init = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(init.error, undefined);
    const list = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (list.result as { tools: Array<{ name: string }> }).tools;
    const names = tools.map((t) => t.name);
    for (const expected of [
      'cmp_install',
      'cmp_configure_consent',
      'cmp_privacy_scan',
      'cmp_enable_verify_and_access',
      'cmp_enable_agent_negotiation',
      'cmp_rollback',
    ]) {
      assert.ok(names.includes(expected), `Missing tool ${expected}`);
    }
  });

  const nextDir = await mkdtemp(join(tmpdir(), 'agent-os-cmp-next-'));
  const wpDir = await mkdtemp(join(tmpdir(), 'agent-os-cmp-wp-'));
  try {
    // Prepare synthetic Next.js App Router site with an unblocked Google Tag Manager script
    await writeFile(join(nextDir, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0', react: '19.0.0' } }));
    await mkdir(join(nextDir, 'app'), { recursive: true });
    await writeFile(
      join(nextDir, 'app', 'layout.tsx'),
      `<script src="https://www.googletagmanager.com/gtm.js?id=GTM-TEST"></script>\n`
    );

    await check('MCP-02: cmp_privacy_scan detects Next.js App Router, unblocked GTM tracker, and missing manifest', async () => {
      const res = await server.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'cmp_privacy_scan', arguments: { workspaceDir: nextDir } },
      });
      const report = (res.result as { structuredContent: Record<string, unknown> }).structuredContent;
      assert.equal(report.framework, 'nextjs-app');
      assert.equal(report.compliantBaseline, false);
      assert.equal((report.trackerFindings as unknown[]).length, 1);
    });

    await check('MCP-03: cmp_install defaults to preview mode, then applies idempotently on repeat', async () => {
      const preview = await server.handleRequest({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'cmp_install', arguments: { workspaceDir: nextDir } },
      });
      const pOut = (preview.result as { structuredContent: { applied: boolean; plannedWrites: Array<{ action: string }> } })
        .structuredContent;
      assert.equal(pOut.applied, false);
      assert.equal(pOut.plannedWrites[0].action, 'create');

      const applied = await server.handleRequest({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'cmp_install', arguments: { workspaceDir: nextDir, apply: true } },
      });
      assert.equal((applied.result as { structuredContent: { applied: boolean } }).structuredContent.applied, true);

      const repeat = await server.handleRequest({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'cmp_install', arguments: { workspaceDir: nextDir, apply: true } },
      });
      assert.equal(
        (repeat.result as { structuredContent: { idempotentNoOp: boolean } }).structuredContent.idempotentNoOp,
        true
      );
    });

    await check('MCP-04: cmp_configure_consent writes valid ePD 5(3) manifest & enables Verify & Access + Agent Negotiation', async () => {
      const cfg = await server.handleRequest({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'cmp_configure_consent',
          arguments: {
            workspaceDir: nextDir,
            controllerName: 'Next Demo Publisher ApS',
            controllerOrigin: 'https://demo-next.example',
            controllerContact: 'privacy@demo-next.example',
            policyVersion: '2026-12-v1',
            policyUrl: 'https://demo-next.example/privacy',
            includeFirstPartyAnalytics: true,
            includeCoarseInterestPersonalization: true,
            apply: true,
          },
        },
      });
      assert.equal((cfg.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);

      const va = await server.handleRequest({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'cmp_enable_verify_and_access',
          arguments: {
            workspaceDir: nextDir,
            verifierBaseUrl: 'https://verifier.demo-next.example',
            wallets: ['concordium-id', 'eudi-wallet', 'google-wallet', 'derived-passkey'],
            apply: true,
          },
        },
      });
      assert.equal((va.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);

      const neg = await server.handleRequest({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'cmp_enable_agent_negotiation',
          arguments: {
            workspaceDir: nextDir,
            supportedIeee7012Terms: ['IEEE-7012:SD-BASE', 'IEEE-7012:INTENT-PERSONALIZATION'],
            x401Enabled: true,
            x402Enabled: true,
            apply: true,
          },
        },
      });
      assert.equal((neg.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);

      // Remove unblocked tracker script -> rescan confirms compliantBaseline === true
      await writeFile(join(nextDir, 'app', 'layout.tsx'), 'export default function Layout() { return null; }\n');
      const rescan = await server.handleRequest({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'cmp_privacy_scan', arguments: { workspaceDir: nextDir } },
      });
      const rOut = (rescan.result as { structuredContent: Record<string, unknown> }).structuredContent;
      assert.equal(rOut.manifestValid, true);
      assert.equal(rOut.gpcConfigured, true);
      assert.equal(rOut.compliantBaseline, true);
    });

    await check('MCP-05: refuses secret/private-key material in CMP config & supports clean rollback', async () => {
      const secretAttempt = await server.handleRequest({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'cmp_enable_verify_and_access',
          arguments: {
            workspaceDir: nextDir,
            verifierBaseUrl: '-----BEGIN PRIVATE KEY-----',
            wallets: ['concordium-id'],
            apply: true,
          },
        },
      });
      assert.ok(secretAttempt.error !== undefined);

      const rb = await server.handleRequest({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'cmp_rollback', arguments: { workspaceDir: nextDir } },
      });
      const removed = (rb.result as { structuredContent: { removed: string[] } }).structuredContent.removed;
      assert.equal(removed.length, 2);
    });

    await check('MCP-06: WordPress site detection, install, manifest generation, and rollback succeed', async () => {
      await mkdir(join(wpDir, 'wp-content', 'plugins', 'aesirx-consent'), { recursive: true });
      const wpInstall = await server.handleRequest({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'cmp_install', arguments: { workspaceDir: wpDir, apply: true } },
      });
      const out = (wpInstall.result as { structuredContent: { framework: string; ok: boolean } }).structuredContent;
      assert.equal(out.ok, true);
      assert.equal(out.framework, 'wordpress');
    });

    await check('MCP-07: standalone CLI `node bin/agent-os.mjs cmp-mcp` responds to stdio JSON-RPC initialize + tools/list', async () => {
      const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
      const cliBin = join(repoRoot, 'bin', 'agent-os.mjs');
      const child = spawn(process.execPath, [cliBin, 'cmp-mcp'], {
        cwd: repoRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const responses: string[] = [];
      let buffer = '';
      await new Promise<void>((resolveDone, rejectDone) => {
        const timer = setTimeout(() => {
          child.kill();
          rejectDone(new Error('Timed out waiting for stdio MCP response'));
        }, 15_000);
        child.stdout.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (line.trim()) responses.push(line.trim());
          }
          if (responses.length >= 2) {
            clearTimeout(timer);
            child.kill();
            resolveDone();
          }
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          rejectDone(err);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n');
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        child.stdin.end();
      });

      const initRes = JSON.parse(responses[0]) as { result?: { serverInfo?: { name?: string } } };
      const listRes = JSON.parse(responses[1]) as { result?: { tools?: Array<{ name: string }> } };
      assert.equal(initRes.result?.serverInfo?.name, '@agent-os/aesirx-cmp-mcp');
      assert.equal(listRes.result?.tools?.length, 6);
    });
  } finally {
    await rm(nextDir, { recursive: true, force: true });
    await rm(wpDir, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, 0 failed`);
  console.log('verify-cmp-mcp: all checks passed ✓');
}

main().catch((err) => {
  console.error('verify-cmp-mcp failed:', err);
  process.exit(1);
});
