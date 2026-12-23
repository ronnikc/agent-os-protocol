#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.7 Verification (`D09` & `D10`):
 * - Single wallet authority reusing Phase 38 wallet-only mode (zero second vault, locked default, $0 automatic spend).
 * - Deep links (`agent-os://open-approval?request_id=...`) open review only (zero auto-signing or spend).
 * - Approval lifecycle handles approve-once + immediate relock, decline, expiry (409), and changed terms (409).
 * - Interrupted-delivery order recovery prevents duplicate charges ($0 additional charge).
 * - Native Rust platform controls keep launch_at_login_default=false and provide Linux trayless fallback.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  console.log('\n=== Phase 40 Sprint 40.0.7: Single-Authority Wallet Bridge, Approvals & Native Controls (D09/D10) ===');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p40-d09-'));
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

    // 1. Single-authority locked wallet status
    const status = (await (await fetch(`${baseUrl}/api/desktop/wallet/bridge-status`)).json()) as {
      singleVaultAuthority: boolean;
      secondVaultForbidden: boolean;
      walletState: string;
      unlockGrantsSpend: boolean;
      launchAtLoginDefault: boolean;
    };
    assert.equal(status.singleVaultAuthority, true);
    assert.equal(status.secondVaultForbidden, true);
    assert.equal(status.walletState, 'Locked');
    assert.equal(status.unlockGrantsSpend, false);
    assert.equal(status.launchAtLoginDefault, false);

    // 2. Deep-link review-only check (never signs or spends)
    const dl = (await (await fetch(`${baseUrl}/api/desktop/wallet/parse-deep-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uri: 'agent-os://open-approval?request_id=req_review_1' }),
    })).json()) as { mode: string; autoExecuted: boolean; signingGranted: boolean; spendGranted: boolean };
    assert.equal(dl.mode, 'review_only');
    assert.equal(dl.autoExecuted, false);
    assert.equal(dl.signingGranted, false);
    assert.equal(dl.spendGranted, false);

    const badDl = await fetch(`${baseUrl}/api/desktop/wallet/parse-deep-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uri: 'https://evil.example/sign' }),
    });
    assert.equal(badDl.status, 400);
    console.log('  [PASS] 40.0.7-1: Single wallet authority, locked default & review-only deep-link boundary verified');

    // 3. Approval expiry, changed terms, decline & single-op relock
    const expiredStage = (await (await fetch(`${baseUrl}/api/desktop/approvals/stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: 'Agent A', action: 'Test expiry', ttlMs: -10 }),
    })).json()) as { approval: { id: string; termsDigest: string } };
    const expiredDecide = await fetch(`${baseUrl}/api/desktop/approvals/${expiredStage.approval.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve_once', expectedTermsDigest: expiredStage.approval.termsDigest }),
    });
    assert.equal(expiredDecide.status, 409);

    const termsStage = (await (await fetch(`${baseUrl}/api/desktop/approvals/stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: 'Agent A', action: 'Test term drift', maxCostUsd: 5 }),
    })).json()) as { approval: { id: string; termsDigest: string } };
    const driftDecide = await fetch(`${baseUrl}/api/desktop/approvals/${termsStage.approval.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve_once', expectedTermsDigest: 'stale-digest-0000' }),
    });
    assert.equal(driftDecide.status, 409);

    const okStage = (await (await fetch(`${baseUrl}/api/desktop/approvals/stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ actor: 'Agent A', action: 'Approve once', maxCostUsd: 0 }),
    })).json()) as { approval: { id: string; termsDigest: string } };
    const okDecide = (await (await fetch(`${baseUrl}/api/desktop/approvals/${okStage.approval.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve_once', expectedTermsDigest: okStage.approval.termsDigest }),
    })).json()) as { ok: boolean; relockedAfterOperation: boolean };
    assert.equal(okDecide.ok, true);
    assert.equal(okDecide.relockedAfterOperation, true);

    // 4. Interrupted delivery order recovery prevents duplicate charge
    const rec1 = (await (await fetch(`${baseUrl}/api/desktop/orders/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: 'ord-40-1', txHash: '0xtxhash401', chargedUsd: 2 }),
    })).json()) as { duplicateChargePrevented: boolean; additionalChargeUsd: number; order: { chargeCount: number } };
    const rec2 = (await (await fetch(`${baseUrl}/api/desktop/orders/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: 'ord-40-1', txHash: '0xtxhash401', chargedUsd: 2 }),
    })).json()) as { duplicateChargePrevented: boolean; additionalChargeUsd: number; order: { chargeCount: number } };
    assert.equal(rec1.duplicateChargePrevented, true);
    assert.equal(rec2.duplicateChargePrevented, true);
    assert.equal(rec2.additionalChargeUsd, 0);
    assert.equal(rec2.order.chargeCount, 1);

    // 5. OS native controls contract check (Win/macOS/Linux trayless fallback + autostart OFF)
    const sidecarRs = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'src', 'sidecar.rs'), 'utf8');
    assert.ok(sidecarRs.includes('System tray'));
    assert.ok(sidecarRs.includes('Menu bar'));
    assert.ok(sidecarRs.includes('Status menu'));
    assert.ok(sidecarRs.includes('launch_at_login_default: false'));
    console.log('  [PASS] 40.0.7-2: Approval expiry/drift/relock, 0-duplicate order recovery & OS trayless controls verified');
  } finally {
    if (proc && proc.exitCode === null && !proc.killed) {
      await new Promise<void>((r) => { const t = setTimeout(r, 3_000); proc!.once('exit', () => { clearTimeout(t); r(); }); proc!.kill(); });
    }
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
