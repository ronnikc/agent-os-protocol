#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.7 Verification (`D09` & `D10`):
 * - Single wallet authority reusing Phase 38 wallet-only mode (zero second vault, disconnected bridge, $0 automatic spend).
 * - Deep links (`agent-os://open-approval?request_id=...`) open review only (zero auto-signing or spend).
 * - The desktop HTTP fallback must never acknowledge a mock approval or settlement.
 * - Installed approval lifecycle, relock and delivery recovery require separate evidence.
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
      pendingApprovals: number | null;
      unlockGrantsSpend: boolean;
      launchAtLoginDefault: boolean;
    };
    assert.equal(status.singleVaultAuthority, true);
    assert.equal(status.secondVaultForbidden, true);
    assert.equal(status.walletState, 'Disconnected');
    assert.equal(status.pendingApprovals, null);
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
    console.log('  [PASS] 40.0.7-1: Single wallet authority, disconnected bridge & review-only deep-link boundary verified');

    // No HTTP route can stage synthetic approvals or report payment recovery.
    for (const action of ['approvals/stage', 'approvals/example/decide', 'orders/reconcile']) {
      const result = await fetch(baseUrl + '/api/desktop/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      assert.equal(result.status, 409);
      const body = await result.json() as Record<string, unknown>;
      assert.equal(body.code, 'NATIVE_REVIEW_REQUIRED');
      assert.equal(body.order, undefined);
      assert.equal(body.approval, undefined);
    }
    const view = readFileSync(join(REPO_ROOT, 'apps/workbench-ui/src/views/WalletAndApprovalsView.tsx'), 'utf8');
    for (const method of ['get_wallet_mode_status', 'open_wallet_review', 'list_wallet_history']) assert.ok(view.includes(method));
    assert.ok(!view.includes('demo-check-order'));

    // 5. OS native controls contract check (Win/macOS/Linux trayless fallback + autostart OFF)
    const sidecarRs = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'src', 'sidecar.rs'), 'utf8');
    assert.ok(sidecarRs.includes('System tray'));
    assert.ok(sidecarRs.includes('Menu bar'));
    assert.ok(sidecarRs.includes('Status menu'));
    assert.ok(sidecarRs.includes('launch_at_login_default: false'));
    console.log('  [PASS] 40.0.7-2: Unavailable bridge cannot produce approvals or receipts. Native command and tray contracts present');
  } finally {
    if (proc && proc.exitCode === null && !proc.killed) {
      await new Promise<void>((r) => { const t = setTimeout(r, 3_000); proc!.once('exit', () => { clearTimeout(t); r(); }); proc!.kill(); });
    }
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
