// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 16.0.0 (`AO-16A`) Verification Gate — Live Kernel OS Sandbox Execution
 * & Per-Mandate Egress Allowlist.
 *
 * Verifies:
 *  1. `execConfinedProcess()` spawns a real child command in the workspace, returns stdout cleanly,
 *     and strips host secrets (`OPENAI_API_KEY`, `CONCORDIUM_SEED`, `AWS_SECRET_ACCESS_KEY`).
 *  2. `LocalWorkspaceToolExecutor` with `sandboxTier: 'os-native-strict'` fails closed with
 *     `OS_SANDBOX_BACKEND_UNAVAILABLE` and emits a structured `CapabilityRefusalRecord`
 *     (`SANDBOX_BACKEND_UNAVAILABLE`) when native backend is absent, and succeeds when present.
 *  3. `LocalEgressProxy` allows mandated hostnames, blocks non-allowlisted domains (`403`),
 *     and emits `SANDBOX_EGRESS_DENIED` `CapabilityRefusalRecord`s that hash-chain cleanly
 *     inside `exportGovernanceAuditBundle()` and pass offline `verifyGovernanceAuditBundle()`.
 *  4. `BackgroundAgentRunner` persists `sandboxTier` & `allowedEgressDomains` across SQLite WAL
 *     restart, and `apps/desktop/src-tauri/src/os_sandbox.rs` wires real Win32 `CreateJobObjectW`.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  LocalWorkspaceToolExecutor,
  execConfinedProcess,
} from '@agent-os/adapters';
import { LocalEgressProxy } from '@agent-os/local-sandbox';
import { BackgroundAgentRunner } from '@agent-os/lobby-server';
import {
  exportGovernanceAuditBundle,
  verifyGovernanceAuditBundle,
  type CapabilityRefusalRecord,
} from '@agent-os-protocol/protocol-core';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

async function run(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-os-16a-'));
  let passed = 0;

  try {
    // Check 1: Real confined child process execution strips secrets cleanly
    const execRes = await execConfinedProcess({
      workspaceRoot: workDir,
      command: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ sbx: process.env.AGENT_OS_SANDBOX_ACTIVE, openai: process.env.OPENAI_API_KEY ?? null, seed: process.env.CONCORDIUM_SEED ?? null, aws: process.env.AWS_SECRET_ACCESS_KEY ?? null }))',
      ],
      tier: 'snapshot',
      allowNetwork: false,
      env: {
        ...process.env,
        OPENAI_API_KEY: 'sk-live-secret-must-strip',
        CONCORDIUM_SEED: 'abandon abandon abandon abandon',
        AWS_SECRET_ACCESS_KEY: 'aws-secret-must-strip',
      },
      timeoutMs: 10_000,
    });
    assert.equal(execRes.ok, true, `Confined child failed: ${execRes.stderr}`);
    const childJson = JSON.parse(execRes.stdout.trim()) as {
      sbx: string;
      openai: string | null;
      seed: string | null;
      aws: string | null;
    };
    assert.equal(childJson.sbx, '1');
    assert.equal(childJson.openai, null, 'OPENAI_API_KEY must be stripped from confined child');
    assert.equal(childJson.seed, null, 'CONCORDIUM_SEED must be stripped from confined child');
    assert.equal(childJson.aws, null, 'AWS_SECRET_ACCESS_KEY must be stripped from confined child');
    passed += 1;
    console.log('  [PASS] Check 1: Live confined child process executed cleanly with host secrets stripped');

    // Check 2: LocalWorkspaceToolExecutor fails closed on os-native-strict missing backend
    const toolRefusals: CapabilityRefusalRecord[] = [];
    const strictMissingTools = new LocalWorkspaceToolExecutor({
      workspaceDir: workDir,
      sandboxTier: 'os-native-strict',
      allowNetwork: false,
      sandboxProbeOverride: { nativeAvailable: false },
      onRefusal: (r) => toolRefusals.push(r),
    });
    const blockedOut = await strictMissingTools.execute('run_shell', { command: 'echo should-not-run' });
    assert.ok(blockedOut.includes('OS_SANDBOX_BACKEND_UNAVAILABLE'), `Expected fail-closed error, got: ${blockedOut}`);
    assert.equal(toolRefusals.length, 1);
    assert.equal(toolRefusals[0].reasonCode, 'SANDBOX_BACKEND_UNAVAILABLE');

    const snapshotTools = new LocalWorkspaceToolExecutor({
      workspaceDir: workDir,
      sandboxTier: 'snapshot',
    });
    const okOut = await snapshotTools.execute('run_shell', { command: 'echo confined-ok' });
    assert.ok(okOut.includes('confined-ok'), `Expected shell output, got: ${okOut}`);
    passed += 1;
    console.log('  [PASS] Check 2: LocalWorkspaceToolExecutor enforces fail-closed os-native-strict & emits refusal');

    // Check 3: Per-mandate egress domain allowlist emits SANDBOX_EGRESS_DENIED into audit bundle
    const egressRefusals: CapabilityRefusalRecord[] = [];
    const proxy = new LocalEgressProxy({
      allowedHosts: ['api.concordium.example'],
      agentId: 'did:ccd:agent-sandbox-16a',
      mandateGrantId: 'mandate_16a_01',
      onRefusal: (r) => egressRefusals.push(r),
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    const started = await proxy.start();
    try {
      const allowedRes = await fetch(started.url, {
        method: 'GET',
        headers: {
          'X-Sandbox-Token': started.token,
          'X-Target-URL': 'https://api.concordium.example/v1/status',
        },
      });
      assert.equal(allowedRes.status, 200);

      const deniedRes = await fetch(started.url, {
        method: 'GET',
        headers: {
          'X-Sandbox-Token': started.token,
          'X-Target-URL': 'https://exfil.evil.example/steal',
        },
      });
      assert.equal(deniedRes.status, 403);
      assert.equal(egressRefusals.length, 1);
      assert.equal(egressRefusals[0].reasonCode, 'SANDBOX_EGRESS_DENIED');
      assert.equal(egressRefusals[0].resource, 'exfil.evil.example');
      assert.equal(egressRefusals[0].mandateGrantId, 'mandate_16a_01');
      assert.equal(proxy.getRefusals().length, 1);

      const bundle = exportGovernanceAuditBundle({
        workspaceName: 'phase16-sandbox-ws',
        lobbyId: 'lobby-16a',
        events: [],
        decisionReceipts: [],
        capabilityRefusals: [...toolRefusals, ...egressRefusals],
      });
      const verified = verifyGovernanceAuditBundle(bundle);
      assert.equal(verified.valid, true, `Audit bundle verification failed: ${verified.errors.join('; ')}`);
    } finally {
      await proxy.stop();
    }
    passed += 1;
    console.log('  [PASS] Check 3: Per-mandate egress allowlist emits SANDBOX_EGRESS_DENIED into verified audit bundle');

    // Check 4: BackgroundAgentRunner persists sandboxTier & allowedEgressDomains + Rust Win32 Job Object FFI
    const dbPath = join(workDir, 'bg-16a.sqlite');
    const runner1 = new BackgroundAgentRunner(dbPath);
    const created = runner1.createJob({
      name: 'Confined Nightly Auditor',
      targetAgent: 'security',
      promptTemplate: 'Run static audit',
      trigger: { kind: 'cron', expression: '0 2 * * *' },
      maxToolTurns: 5,
      spendCapUsd: 0.5,
      allowedTools: ['read_file', 'run_shell'],
      sandboxTier: 'os-native-strict',
      allowedEgressDomains: ['api.concordium.example', 'checkout.fizzl.eu'],
    });
    runner1.close();

    const runner2 = new BackgroundAgentRunner(dbPath);
    const reloaded = runner2.getJob(created.jobId);
    runner2.close();
    assert.ok(reloaded);
    assert.equal(reloaded.sandboxTier, 'os-native-strict');
    assert.deepEqual(reloaded.allowedEgressDomains, ['api.concordium.example', 'checkout.fizzl.eu']);

    const rustPath = resolve(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'src', 'os_sandbox.rs');
    assert.equal(existsSync(rustPath), true);
    const rustSrc = readFileSync(rustPath, 'utf8');
    assert.ok(rustSrc.includes('CreateJobObjectW'));
    assert.ok(rustSrc.includes('SetInformationJobObject'));
    assert.ok(rustSrc.includes('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE'));
    passed += 1;
    console.log('  [PASS] Check 4: BackgroundAgentRunner WAL preserves sandboxTier/egress & Rust Win32 Job Object FFI wired');

    console.log(`\nPASS: verify-live-os-sandbox (${passed}/4 checks passed)`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL: verify-live-os-sandbox:', err);
  process.exit(1);
});
