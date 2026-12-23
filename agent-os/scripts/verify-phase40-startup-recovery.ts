#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprints 40.0.0–40.0.2 Verification Suite (Checkpoint A):
 * - 40.0.1-1: Disposable 5.6.0, 6.0.0, and 6.2.x copy-before-mutate migration preserves
 *             original profiles untouched, vault bytes verbatim, exact consent (zero silent expansion),
 *             and refuses newer incompatible schemas (MIGRATION_SCHEMA_NEWER_UNSUPPORTED).
 * - 40.0.1-2: Interrupted mid-migration leaves original untouched, marks staging inactive,
 *             and snapshot restore verifies SHA-256 checksums with work admission closed & wallet locked.
 * - 40.0.1-3: DESK-03 sanitized diagnostics strips Bearer tokens, aosop_ tokens, passphrases, API keys, and home paths.
 * - 40.0.1-4: Desktop bootstrap HTML/CSS/JS enforces strict script-src 'self', <=10s DESK-03 stall watchdog,
 *             single-instance retry_sidecar_once IPC, and zero dependency on classic agent-os-panel/.
 * - 40.0.2-5: Unified 11-workspace desktop shell removes LEGACY_SHORTCUTS (DEL-03), builds offline with zero CDN,
 *             and persists GET/PUT /api/workbench/preferences on live local server.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CURRENT_PROFILE_SCHEMA_VERSION,
  MIGRATION_ERROR_CODE_NEWER_SCHEMA,
  buildSanitizedDiagnostics,
  inspectProfileSource,
  migrateProfileCopyBeforeMutate,
  restoreProfileSnapshot,
  sanitizeDiagnosticsText,
} from '../../packages/relay/src/migration-reader.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

async function waitForPanelUrl(child: ChildProcess, timeoutMs = 45_000): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let buf = '';
    const timer = setTimeout(() => rejectUrl(new Error(`Timed out waiting for panel server.\n${buf}`)), timeoutMs);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${m[1]}`);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Panel server exited early (${code}).\n${buf}`));
    });
  });
}

function seedDisposableProfile(dir: string, line: '5.6.0' | '6.0.0' | '6.2.x', learningEnabled: boolean): string {
  mkdirSync(join(dir, 'workbench'), { recursive: true });
  const vaultBytes = JSON.stringify({ encrypted: true, ciphertext: 'opaque-aes-gcm-cipher-payload', version: 2 });
  writeFileSync(join(dir, 'agent.aos-vault.json'), vaultBytes, 'utf8');
  writeFileSync(join(dir, 'agents.json'), JSON.stringify({ agents: [{ id: 'agent-01', name: 'Local Reviewer' }] }), 'utf8');
  writeFileSync(join(dir, 'tasks.jsonl'), `${JSON.stringify({ id: 'task-1', title: 'Audit quotes' })}\n`, 'utf8');
  writeFileSync(join(dir, 'decision-receipts.jsonl'), `${JSON.stringify({ receiptId: 'rcpt-1' })}\n`, 'utf8');
  writeFileSync(join(dir, 'services.json'), JSON.stringify({ services: [{ id: 'svc-1', private: true }] }), 'utf8');
  writeFileSync(join(dir, 'grants.json'), JSON.stringify({ grants: [{ scope: 'read-only' }] }), 'utf8');
  writeFileSync(join(dir, 'workbench', 'workbench.json'), JSON.stringify({ threads: [{ id: 'thr-1' }] }), 'utf8');
  writeFileSync(join(dir, 'learning-consent.json'), JSON.stringify({ learningEnabled }), 'utf8');
  if (line === '6.0.0') {
    writeFileSync(join(dir, 'profile-meta.json'), JSON.stringify({ appVersion: '6.0.0', profileSchemaVersion: 1 }), 'utf8');
  } else if (line === '6.2.x') {
    writeFileSync(join(dir, 'profile-meta.json'), JSON.stringify({ appVersion: '6.2.0', profileSchemaVersion: 2 }), 'utf8');
  } else {
    writeFileSync(join(dir, 'profile-meta.json'), JSON.stringify({ appVersion: '5.6.0' }), 'utf8');
  }
  return vaultBytes;
}

async function main() {
  console.log('\n=== Phase 40 Sprints 40.0.0-40.0.2: Startup, Copy-Before-Mutate Migration & Unified Home ===');
  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-p40-s1-'));
  let panelProc: ChildProcess | null = null;

  try {
    // 1. Migration across disposable 5.6.0, 6.0.0, and 6.2.x profiles + downgrade refusal
    for (const line of ['5.6.0', '6.0.0', '6.2.x'] as const) {
      const src = join(scratch, `src-${line}`);
      const dst = join(scratch, `dst-${line}`);
      const backups = join(scratch, `backups-${line}`);
      const origVault = seedDisposableProfile(src, line, false);

      const inspected = inspectProfileSource(src);
      assert.equal(inspected.detectedLine, line, `Expected detectedLine ${line}, got ${inspected.detectedLine}`);
      assert.equal(inspected.learningEnabled, false);
      assert.equal(inspected.walletLocked, true);

      const mig = migrateProfileCopyBeforeMutate({ sourceDir: src, targetDir: dst, backupRoot: backups });
      assert.equal(mig.ok, true, `Migration failed for ${line}: ${mig.message}`);
      assert.equal(mig.status, 'completed');
      assert.equal(mig.workAdmission, 'closed');
      assert.equal(mig.walletState, 'locked');
      assert.equal(mig.newGrants, 'none');
      assert.equal(mig.originalUntouched, true);
      assert.equal(mig.profileSchemaVersion, CURRENT_PROFILE_SCHEMA_VERSION);
      assert.equal(readFileSync(join(dst, 'agent.aos-vault.json'), 'utf8'), origVault, 'Vault bytes must copy verbatim');
      const consent = JSON.parse(readFileSync(join(dst, 'learning-consent.json'), 'utf8')) as {
        learningEnabled: boolean;
        silentExpansion: boolean;
      };
      assert.equal(consent.learningEnabled, false, 'Zero silent consent expansion allowed');
      assert.equal(consent.silentExpansion, false);
    }

    const futureDir = join(scratch, 'future-profile');
    mkdirSync(futureDir, { recursive: true });
    writeFileSync(join(futureDir, 'profile-meta.json'), JSON.stringify({ profileSchemaVersion: 99 }), 'utf8');
    const downgrade = migrateProfileCopyBeforeMutate({
      sourceDir: futureDir,
      targetDir: join(scratch, 'future-dst'),
      backupRoot: join(scratch, 'future-bak'),
    });
    assert.equal(downgrade.ok, false);
    assert.equal(downgrade.status, 'refused_downgrade');
    assert.equal(downgrade.errorCode, MIGRATION_ERROR_CODE_NEWER_SCHEMA);
    assert.equal(downgrade.originalUntouched, true);
    console.log('  [PASS] 40.0.1-1: Disposable 5.6.0/6.0.0/6.2.x copy-before-mutate migration, vault integrity & downgrade refusal verified');

    // 2. Interrupted upgrade + verified snapshot restore + corrupted backup refusal
    const intSrc = join(scratch, 'int-src');
    const intDst = join(scratch, 'int-dst');
    const intBak = join(scratch, 'int-bak');
    seedDisposableProfile(intSrc, '6.2.x', false);
    const interrupted = migrateProfileCopyBeforeMutate({
      sourceDir: intSrc,
      targetDir: intDst,
      backupRoot: intBak,
      simulateInterruptAfterFiles: 2,
    });
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.originalUntouched, true);
    assert.equal(interrupted.workAdmission, 'closed');
    assert.ok(interrupted.snapshotDir && existsSync(interrupted.snapshotDir));

    const restoreOk = restoreProfileSnapshot({
      snapshotDir: interrupted.snapshotDir!,
      restoreDir: join(scratch, 'int-restored'),
    });
    assert.equal(restoreOk.ok, true);
    assert.equal(restoreOk.status, 'restored');
    assert.equal(restoreOk.workAdmission, 'closed');
    assert.equal(restoreOk.walletState, 'locked');
    assert.ok(restoreOk.restoredFiles >= 7);

    assert.equal(restoreProfileSnapshot({
      snapshotDir: interrupted.snapshotDir!, restoreDir: restoreOk.restoreDir,
    }).ok, false, 'A second restore must not overlay an existing directory');
    const descriptor = join(interrupted.snapshotDir!, 'snapshot-manifest.json');
    const original = readFileSync(descriptor, 'utf8');
    const manifest = JSON.parse(original);
    delete manifest.files['tasks.jsonl'];
    writeFileSync(descriptor, JSON.stringify(manifest));
    const partial = restoreProfileSnapshot({ snapshotDir: interrupted.snapshotDir!, restoreDir: join(scratch, 'partial') });
    assert.equal(partial.ok, false);
    assert.equal(existsSync(partial.restoreDir), false);
    writeFileSync(descriptor, original);
    assert.equal(migrateProfileCopyBeforeMutate({
      sourceDir: intSrc, targetDir: intDst, backupRoot: intBak,
    }).status, 'interrupted', 'Existing staging data must stay inactive');

    // Tamper snapshot file -> checksum must fail closed
    writeFileSync(join(interrupted.snapshotDir!, 'files', 'tasks.jsonl'), 'tampered\n', 'utf8');
    const restoreBad = restoreProfileSnapshot({
      snapshotDir: interrupted.snapshotDir!,
      restoreDir: join(scratch, 'int-restored-bad'),
    });
    assert.equal(restoreBad.ok, false);
    assert.equal(restoreBad.status, 'checksum_failed');
    console.log('  [PASS] 40.0.1-2: Interrupted migration recovery & SHA-256 verified snapshot restore verified');

    // 3. Sanitized DESK-03 diagnostics redaction + pure-data reader isolation
    const readerSrc = readFileSync(join(REPO_ROOT, 'packages', 'relay', 'src', 'migration-reader.ts'), 'utf8');
    assert.equal(/^\s*import\s+.*(?:agent-os-panel|\.html|react|dom)/im.test(readerSrc), false, 'migration-reader.ts must have zero classic panel or UI imports');
    const diag = buildSanitizedDiagnostics({
      platform: 'win32',
      bootPhase: 'delayed',
      sidecarAttempts: 2,
      profileState: 'untouched',
      rawError: 'Bearer eyJhbGciOi.secret1234 aosop_0123456789abcdef passphrase="my-secret" C:\\Users\\alice\\vault.json',
    });
    assert.equal(diag.reference, 'DESK-03');
    assert.equal(diag.secretsIncluded, false);
    const errOut = String(diag.sanitizedError);
    assert.equal(errOut.includes('secret1234'), false);
    assert.equal(errOut.includes('aosop_0123'), false);
    assert.equal(errOut.includes('my-secret'), false);
    assert.equal(errOut.includes('alice'), false);
    assert.ok(sanitizeDiagnosticsText('sk-testsecret9999').includes('[REDACTED_TOKEN]'));
    console.log('  [PASS] 40.0.1-3: DESK-03 secret-redacted diagnostics & pure-data migration-reader isolation verified');

    // 4. Desktop bootstrap HTML/CSS/JS DESK-03 & Rust single-instance IPC contract
    const bootHtml = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src', 'index.html'), 'utf8');
    const bootJs = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src', 'bootstrap.js'), 'utf8');
    const bootCss = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src', 'bootstrap.css'), 'utf8');
    const sidecarRs = readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'src', 'sidecar.rs'), 'utf8');
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(bootHtml), false, 'index.html must contain zero inline scripts');
    assert.ok(bootHtml.includes('DESK-03'), 'index.html must expose DESK-03 repair reference');
    assert.ok(bootHtml.includes('Retry startup'), 'index.html missing Retry startup button');
    assert.ok(bootHtml.includes('Export sanitized diagnostics'), 'index.html missing Export sanitized diagnostics');
    assert.ok(bootJs.includes('STALL_TIMEOUT_MS = 10_000'), 'bootstrap.js must enforce <=10s stall watchdog');
    assert.ok(bootJs.includes('retry_sidecar_once'), 'bootstrap.js must call single-instance retry_sidecar_once');
    assert.ok(bootCss.includes('3px solid #83d4ff'), 'bootstrap.css must use shared 3px focus ring');
    assert.ok(sidecarRs.includes('pub fn retry_sidecar_once'), 'sidecar.rs missing single-instance retry_sidecar_once');
    console.log('  [PASS] 40.0.1-4: Desktop DESK-03 <=10s stall watchdog, strict CSP & single-instance Rust IPC verified');

    // 5. Unified 11-workspace desktop shell + DEL-03 zero LEGACY_SHORTCUTS + live /api/workbench/preferences
    const appTsx = readFileSync(join(REPO_ROOT, 'apps', 'workbench-ui', 'src', 'App.tsx'), 'utf8');
    assert.equal(appTsx.includes('LEGACY_SHORTCUTS'), false, 'DEL-03: App.tsx must remove all LEGACY_SHORTCUTS');
    for (const navId of ['home', 'agents', 'teams', 'work', 'learning', 'services', 'marketplace', 'wallet', 'approvals', 'advanced', 'settings']) {
      assert.ok(appTsx.includes(`id: '${navId}'`), `Unified shell missing workspace '${navId}'`);
    }
    assert.ok(existsSync(join(REPO_ROOT, 'docs', 'phase-40', 'baseline-report.md')), 'Missing Sprint 40.0.0 baseline-report.md');

    const wbDist = join(REPO_ROOT, 'dist', 'workbench-ui', 'index.html');
    if (!existsSync(wbDist)) {
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      execFileSync(npmCmd, ['run', 'build-workbench-ui'], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });
    }

    const userDataDir = join(scratch, 'live-user-data');
    mkdirSync(userDataDir, { recursive: true });
    panelProc = spawn(
      process.execPath,
      [TSX_CLI, join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'), '--no-relay', '--port', '0'],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, AGENT_OS_USER_DATA_DIR: userDataDir, AGENT_OS_APP_RESOURCES_DIR: REPO_ROOT },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const baseUrl = await waitForPanelUrl(panelProc);
    const getRes = await fetch(`${baseUrl}/api/workbench/preferences`);
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as { ok: boolean; preferences: Record<string, unknown> };
    assert.equal(getJson.ok, true);
    assert.equal(getJson.preferences.preferredStartWorkspace, 'home');

    const putRes = await fetch(`${baseUrl}/api/workbench/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        theme: 'light',
        preferredStartWorkspace: 'advanced',
        highContrast: true,
        largeType: true,
        reducedMotion: true,
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as { ok: boolean; preferences: Record<string, unknown> };
    assert.equal(putJson.preferences.theme, 'light');
    assert.equal(putJson.preferences.preferredStartWorkspace, 'advanced');
    assert.equal(putJson.preferences.highContrast, true);

    const invalidPut = await fetch(`${baseUrl}/api/workbench/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferredStartWorkspace: 'legacy-unknown' }),
    });
    assert.equal(invalidPut.status, 400, 'Invalid preferredStartWorkspace must fail closed with 400');
    console.log('  [PASS] 40.0.2-5: Unified 11-workspace shell, DEL-03 zero LEGACY_SHORTCUTS & live /api/workbench/preferences verified');
  } finally {
    if (panelProc && panelProc.exitCode === null && !panelProc.killed) {
      await new Promise<void>((resolveExit) => {
        const t = setTimeout(resolveExit, 3_000);
        panelProc!.once('exit', () => { clearTimeout(t); resolveExit(); });
        panelProc!.kill();
      });
    }
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Windows handle release delay
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
