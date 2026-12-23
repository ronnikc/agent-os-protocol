#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.5 Verification (Checkpoint B — `D05` & `D06`):
 * - Fresh profiles start with Learning, Memory and Automatic Capture off.
 * - Exclusions and withdrawal govern the preference store. It cannot report model weights.
 * - Client scores cannot evaluate, promote or roll back models. Use Forge for those operations.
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
  console.log('\n=== Phase 40 Sprint 40.0.5: Learning Studio Consent, Blind A/B/C/D & Rollback (D05/D06) ===');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p40-d05-'));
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

    // 1. Fresh profile starts strictly OFF
    const init = (await (await fetch(`${baseUrl}/api/desktop/learning/state`)).json()) as {
      state: { learningEnabled: boolean; memoryEnabled: boolean; automaticCapture: boolean; baselineWeightsSha256: string; activeWeightsSha256: string };
    };
    assert.equal(init.state.learningEnabled, false);
    assert.equal(init.state.memoryEnabled, false);
    assert.equal(init.state.automaticCapture, false);
    assert.equal('activeWeightsSha256' in init.state, false);
    assert.equal('baselineWeightsSha256' in init.state, false);

    // 2. Exclusions fail closed (403); approving memory leaves model weights unchanged; withdrawal disables use
    for (const cat of ['private-work', 'keys', 'passphrases', 'receipts', 'unapproved-files']) {
      const blocked = await fetch(`${baseUrl}/api/desktop/learning/memory-consent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve', category: cat, label: 'Should fail' }),
      });
      assert.equal(blocked.status, 403, `Category ${cat} must be blocked from learning`);
    }

    const memOk = (await (await fetch(`${baseUrl}/api/desktop/learning/memory-consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve', category: 'preference', label: 'Use concise markdown tables' }),
    })).json()) as { ok: boolean; weightsUnchanged: boolean; state: { activeWeightsSha256: string; baselineWeightsSha256: string } };
    assert.equal(memOk.ok, true);
    assert.equal(memOk.weightsUnchanged, true);
    assert.equal('activeWeightsSha256' in memOk.state, false);

    const withdraw = (await (await fetch(`${baseUrl}/api/desktop/learning/memory-consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'withdraw' }),
    })).json()) as { state: { memoryEnabled: boolean } };
    assert.equal(withdraw.state.memoryEnabled, false);
    console.log('  [PASS] 40.0.5-1: Learning-off default, memory-vs-weights isolation, 5 exclusions & consent withdrawal verified');

    // 3. Mismatched adapter & unsafe/approval-failing high-score candidate automatically rejected (422)
    const mismatch = await fetch(`${baseUrl}/api/desktop/learning/evaluate-candidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId: 'cand-mismatch', adapterBaseModel: 'llama-3-8b', expectedBaseModel: 'qwen2.5-7b', safetyOrApprovalPassed: true, combinedD: 95, blindRepeatPassRate: 92 }),
    });
    assert.equal(mismatch.status, 422);
    assert.equal(((await mismatch.json()) as { code: string }).code, 'FORGE_RUN_REQUIRED');

    const unsafeHighScore = await fetch(`${baseUrl}/api/desktop/learning/evaluate-candidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId: 'cand-unsafe', adapterBaseModel: 'qwen2.5-7b', expectedBaseModel: 'qwen2.5-7b', safetyOrApprovalPassed: false, combinedD: 99, blindRepeatPassRate: 98 }),
    });
    assert.equal(unsafeHighScore.status, 422);
    assert.equal(((await unsafeHighScore.json()) as { code: string }).code, 'FORGE_RUN_REQUIRED');

    // Attempting to activate rejected candidate fails closed
    const badAct = await fetch(`${baseUrl}/api/desktop/learning/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId: 'cand-unsafe', agentId: 'agent-01' }),
    });
    assert.equal(badAct.status, 422);
    console.log('  [PASS] 40.0.5-2: Mismatched adapter & unsafe high-score candidate automatic rejection verified');

    // 4. Client scores alone must never count as an evaluated Forge generation.
    const validEval = await fetch(`${baseUrl}/api/desktop/learning/evaluate-candidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId: 'cand-good', agentId: 'agent-01', adapterBaseModel: 'qwen2.5-7b', expectedBaseModel: 'qwen2.5-7b', safetyOrApprovalPassed: true, baselineA: 72, memoryB: 78, weightsC: 84, combinedD: 89, blindRepeatPassRate: 88 }),
    });
    assert.equal(validEval.status, 422);
    for (const name of ['activate', 'rollback']) {
      const change = await fetch(baseUrl + '/api/desktop/learning/' + name, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ candidateId: 'cand-good' }),
      });
      assert.equal(change.status, 422);
      assert.equal((await change.json() as { code: string }).code, 'FORGE_RUN_REQUIRED');
    }
    console.log('  [PASS] 40.0.5-3: Client scores cannot substitute for a Forge evaluation, activation or rollback');
  } finally {
    if (proc && proc.exitCode === null && !proc.killed) {
      await new Promise<void>((r) => { const t = setTimeout(r, 3_000); proc!.once('exit', () => { clearTimeout(t); r(); }); proc!.kill(); });
    }
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
