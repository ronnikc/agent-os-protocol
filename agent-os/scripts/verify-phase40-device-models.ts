#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.3 Verification (`D03`):
 * - Hardware detection strictly separated from verified runtime capability.
 * - Unified/shared memory counted once (never double-counted RAM + VRAM).
 * - Zero shipped LLM (`shipsWithModel: false`) & zero silent cloud fallback (`silentCloudFallback: false`).
 * - Sample, unsupported backends and insufficient memory cannot establish inference.
 * - Connected provider requires explicit egress review (`400 EGRESS_REVIEW_REQUIRED` when unreviewed).
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

async function waitForPanelUrl(child: ChildProcess, timeoutMs = 45_000): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let buf = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for panel server.\n${buf}`)), timeoutMs);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (m) { clearTimeout(timer); resolveUrl(`http://127.0.0.1:${m[1]}`); }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); rejectUrl(new Error(`Panel exited (${code})\n${buf}`)); });
  });
}

async function main() {
  console.log('\n=== Phase 40 Sprint 40.0.3: Device Capabilities & Honest BYO Model Selection (D03) ===');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p40-d03-'));
  let proc: ChildProcess | null = null;

  try {
    const userDataDir = join(scratch, 'user-data');
    mkdirSync(userDataDir, { recursive: true });
    proc = spawn(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
      { cwd: REPO_ROOT, env: { ...process.env, AGENT_OS_USER_DATA_DIR: userDataDir, AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const baseUrl = await waitForPanelUrl(proc);

    // 1. Hardware probe vs verified capability separation + shared memory counted once
    const probeRes = await fetch(`${baseUrl}/api/models/hardware-probe`);
    assert.equal(probeRes.status, 200);
    const probe = (await probeRes.json()) as {
      ok: boolean;
      shipsWithModel: boolean;
      silentCloudFallback: boolean;
      detectedHardware: { sharedMemoryCountedOnce: boolean; totalRamGb: number; usableMemoryGb: number };
      verifiedRuntime: { status: string };
    };
    assert.equal(probe.ok, true);
    assert.equal(probe.shipsWithModel, false);
    assert.equal(probe.silentCloudFallback, false);
    assert.equal(probe.detectedHardware.sharedMemoryCountedOnce, true);
    assert.ok(probe.detectedHardware.usableMemoryGb < probe.detectedHardware.totalRamGb || probe.detectedHardware.totalRamGb <= 1);
    assert.equal(probe.verifiedRuntime.status, 'unverified_until_probed');
    console.log('  [PASS] 40.0.3-1: Hardware detection separated from runtime capability & shared memory counted once');

    // 2. All negative fault paths recover cleanly with zero silent cloud fallback
    for (const cond of ['missing_backend', 'insufficient_memory', 'offline-sample', 'unsupported_file', 'provider'] as const) {
      const res = await fetch(`${baseUrl}/api/models/verify-capability`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cond === 'insufficient_memory' ? { backend: 'ollama', requiredMemoryGb: Number.MAX_SAFE_INTEGER } : { backend: cond }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as { inferenceVerified: boolean; trainingVerified: boolean; silentCloudFallback: boolean; fallbackReason: string };
      assert.equal(data.inferenceVerified, false, `${cond} must not claim inferenceVerified`);
      assert.equal(data.trainingVerified, false);
      assert.equal(data.silentCloudFallback, false, `${cond} must never silently fall back to cloud`);
      assert.ok(data.fallbackReason.length > 10);
    }
    console.log('  [PASS] 40.0.3-2: Missing backend, memory limit, unsupported backend, sample and provider never verify local inference');

    // 3. Connected provider requires explicit egress review
    const unreviewed = await fetch(`${baseUrl}/api/models/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'provider', backend: 'openai', modelId: 'gpt-5', egressReviewed: false }),
    });
    assert.equal(unreviewed.status, 400);
    const unreviewedJson = (await unreviewed.json()) as { code: string };
    assert.equal(unreviewedJson.code, 'EGRESS_REVIEW_REQUIRED');

    const reviewed = await fetch(`${baseUrl}/api/models/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'provider', backend: 'openai', modelId: 'gpt-5', egressDestination: 'https://api.openai.com', egressReviewed: true }),
    });
    assert.equal(reviewed.status, 200);

    const sampleRollback = await fetch(`${baseUrl}/api/models/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'sample' }),
    });
    assert.equal(sampleRollback.status, 200);
    console.log('  [PASS] 40.0.3-3: Provider egress-review gate & offline sample rollback verified');
  } finally {
    if (proc && proc.exitCode === null && !proc.killed) {
      await new Promise<void>((r) => { const t = setTimeout(r, 3_000); proc!.once('exit', () => { clearTimeout(t); r(); }); proc!.kill(); });
    }
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
