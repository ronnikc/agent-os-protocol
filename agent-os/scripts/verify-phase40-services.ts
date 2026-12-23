#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.6 Verification (`D07` & `D08`):
 * - Blank custom service draft defaults strictly to private/local ($0, unlisted).
 * - Fresh-input trial binds to exact serviceRevisionHash + agentRevisionHash.
 * - Editing service rule or agent revision IMMEDIATELY invalidates stale trial and blocks activation (409).
 * - Re-trialing allows private activation; separate second-device share succeeds and revoking denies immediately (403).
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
  console.log('\n=== Phase 40 Sprint 40.0.6: Blank Private Services, Revision-Bound Trials & Revocation (D07/D08) ===');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p40-d07-'));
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

    // 1. Create blank custom draft -> defaults strictly to private/local ($0, unlisted)
    const createRes = await fetch(`${baseUrl}/api/desktop/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromBlankDraft: true,
        name: 'Custom SLA Auditor',
        inputsSchema: 'Supplier quote markdown',
        deliverableSpec: 'Pass/fail compliance checklist',
        acceptanceRule: 'Every risk cites a line item',
      }),
    });
    assert.equal(createRes.status, 201);
    const svc = ((await createRes.json()) as { service: { id: string; publicListed: boolean; priceUsd: number; visibilityLabel: string; serviceRevisionHash: string } }).service;
    assert.equal(svc.publicListed, false);
    assert.equal(svc.priceUsd, 0);
    assert.ok(svc.visibilityLabel.includes('$0'));

    // Activation without trial blocked (409)
    const blockNoTrial = await fetch(`${baseUrl}/api/desktop/services/${svc.id}/activate-private`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(blockNoTrial.status, 409);

    // Run fresh-input trial bound to exact revision
    const trial1 = await fetch(`${baseUrl}/api/desktop/services/${svc.id}/trials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ freshInput: 'Vendor quote #2026-Q4' }),
    });
    assert.equal(trial1.status, 200);

    // Edit acceptance rule -> immediately invalidates trial & blocks activation (409)
    const editRes = (await (await fetch(`${baseUrl}/api/desktop/services/${svc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ acceptanceRule: 'Every risk cites a line item AND freight window' }),
    })).json()) as { trialInvalidated: boolean; service: { status: string; serviceRevisionHash: string } };
    assert.equal(editRes.trialInvalidated, true);
    assert.equal(editRes.service.status, 'Trial stale');
    assert.notEqual(editRes.service.serviceRevisionHash, svc.serviceRevisionHash);

    const blockStale = await fetch(`${baseUrl}/api/desktop/services/${svc.id}/activate-private`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(blockStale.status, 409, 'Stale trial after edit must block activation');
    console.log('  [PASS] 40.0.6-1: Blank draft private default, revision-bound trial & automatic stale-trial invalidation verified');

    // 2. Re-trial on new revision -> private activation succeeds -> separate second-device share & instant revocation
    const trial2 = await fetch(`${baseUrl}/api/desktop/services/${svc.id}/trials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ freshInput: 'Vendor quote #2026-Q4 revised' }),
    });
    assert.equal(trial2.status, 200);

    const activateOk = await fetch(`${baseUrl}/api/desktop/services/${svc.id}/activate-private`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(activateOk.status, 200);

    // Sharing requires explicit separate approval
    const shareBlocked = await fetch(`${baseUrl}/api/desktop/services/${svc.id}/share-device`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceLabel: 'Workstation B', explicitShareApproved: false }) });
    assert.equal(shareBlocked.status, 400);

    const shareOk = (await (await fetch(`${baseUrl}/api/desktop/services/${svc.id}/share-device`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceLabel: 'Workstation B', explicitShareApproved: true }),
    })).json()) as { bearerToken: string; publicListed: boolean; priceUsd: number };
    assert.equal(shareOk.publicListed, false);
    assert.equal(shareOk.priceUsd, 0);
    assert.ok(shareOk.bearerToken.startsWith('aos_dev_'));

    // Unauthenticated invocation denied (401)
    const noAuth = await fetch(`${baseUrl}/api/desktop/services/${svc.id}/invoke-private`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(noAuth.status, 401);

    // Authorized second-device invocation succeeds ($0, unlisted)
    const authed = await fetch(`${baseUrl}/api/desktop/services/${svc.id}/invoke-private`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shareOk.bearerToken}` },
      body: '{}',
    });
    assert.equal(authed.status, 200);
    const authedJson = (await authed.json()) as { chargedUsd: number; publicListed: boolean };
    assert.equal(authedJson.chargedUsd, 0);
    assert.equal(authedJson.publicListed, false);

    // Revoke access -> immediate 403 denial on next call
    const revoke = await fetch(`${baseUrl}/api/desktop/services/${svc.id}/revoke-access`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(revoke.status, 200);

    const deniedAfterRevoke = await fetch(`${baseUrl}/api/desktop/services/${svc.id}/invoke-private`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shareOk.bearerToken}` },
      body: '{}',
    });
    assert.equal(deniedAfterRevoke.status, 403, 'Revoked second-device token must be denied immediately');
    console.log('  [PASS] 40.0.6-2: Private activation, separate second-device share, zero public listing & instant revocation verified');
  } finally {
    if (proc && proc.exitCode === null && !proc.killed) {
      await new Promise<void>((r) => { const t = setTimeout(r, 3_000); proc!.once('exit', () => { clearTimeout(t); r(); }); proc!.kill(); });
    }
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
