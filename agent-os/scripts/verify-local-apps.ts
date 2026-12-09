#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 8.1.0 verification — Local-First Apps Hub, MCP Server Manager & Jog CI (R8-02, R8-03).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JOG_CI_REFERRAL_URL,
  JOG_RUNNER_TIERS,
  LocalMcpRegistry,
  applyLocalWorkspaceScaffold,
  convertWorkflowToJogRunner,
  discoverWorkspaceWorkflows,
  generateJogCiWorkflow,
} from '@agent-os-protocol/protocol-core';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  console.log('verify-local-apps — Phase 8 Sprint 8.1.0 Local Apps, MCP Manager & Jog CI checks\n');
  const root = mkdtempSync(join(tmpdir(), 'agent-os-local-apps-'));

  try {
    await check('Jog CI referral URL, runner tiers, and workflow generator produce valid GitHub Actions YAML', () => {
      assert.equal(JOG_CI_REFERRAL_URL, 'https://usejog.com/join/ronnikc');
      assert.ok(JOG_RUNNER_TIERS.some((t) => t.id === 'jog'));
      assert.ok(JOG_RUNNER_TIERS.some((t) => t.id === 'jog-max'));
      const yaml = generateJogCiWorkflow('jog-max-4vcpu', 'Fast CI');
      assert.ok(yaml.includes('runs-on: jog-max-4vcpu'));
      assert.ok(yaml.includes('https://usejog.com/join/ronnikc'));
    });

    await check('convertWorkflowToJogRunner safely rewrites ubuntu-* runners and returns diff preview', () => {
      const sample = [
        'name: CI',
        'jobs:',
        '  linux:',
        '    runs-on: ubuntu-latest',
        '  windows:',
        '    runs-on: windows-latest',
      ].join('\n');
      const res = convertWorkflowToJogRunner(sample, 'jog-max');
      assert.equal(res.changed, true);
      assert.equal(res.replacements, 1);
      assert.ok(res.updatedYaml.includes('runs-on: jog-max'));
      assert.ok(res.updatedYaml.includes('runs-on: windows-latest'), 'Non-ubuntu runners must stay intact');
      assert.equal(res.diffPreview.length, 2);
    });

    await check('applyLocalWorkspaceScaffold creates Jog CI & Vercel scaffolds and refuses silent overwrite (R8-02)', () => {
      const first = applyLocalWorkspaceScaffold(root, 'jog-ci', { runnerTier: 'jog-max' });
      assert.equal(first.ok, true);
      assert.deepEqual(first.filesWritten, ['.github/workflows/jog-ci.yml']);

      // Second call without overwrite skips existing file cleanly
      const second = applyLocalWorkspaceScaffold(root, 'jog-ci', { runnerTier: 'jog' });
      assert.equal(second.ok, true);
      assert.deepEqual(second.filesWritten, []);
      assert.deepEqual(second.filesSkipped, ['.github/workflows/jog-ci.yml']);

      const workflows = discoverWorkspaceWorkflows(root);
      assert.equal(workflows.length, 1);
      assert.equal(workflows[0].usesJog, true);

      const vercel = applyLocalWorkspaceScaffold(root, 'vercel');
      assert.equal(vercel.ok, true);
      assert.ok(readFileSync(join(root, 'vercel.json'), 'utf8').includes('cleanUrls'));
    });

    await check('LocalMcpRegistry rejects plaintext secrets (R8-03) and exports clean IDE JSON configs', () => {
      const reg = new LocalMcpRegistry();
      assert.ok(reg.list().length >= 3);

      const bad = reg.upsertServer({
        id: 'bad-mcp',
        name: 'Bad Server',
        transport: 'stdio',
        command: 'npx',
        args: ['--token', 'sk-ant-1234567890abcdef1234567890'],
        enabled: true,
      });
      assert.equal(bad.ok, false);

      const good = reg.upsertServer({
        id: 'postgres-mcp',
        name: 'Postgres MCP',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-postgres'],
        envVarNames: ['DATABASE_URL'],
        enabled: true,
      });
      assert.equal(good.ok, true);

      const ide = reg.exportIdeConfig('claude-desktop') as { mcpServers: Record<string, { env?: Record<string, string> }> };
      assert.equal(ide.mcpServers['postgres-mcp']?.env?.DATABASE_URL, '${DATABASE_URL}');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`\nverify-local-apps: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
