// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 37.4.0 PR 2 — Isolation Drivers, In-Memory Operator Token, Empty proxyScopes[],
 * Honest Refusals, and Windows Secret-File Path Guard Verification.
 *
 * Runs cross-platform unit + spawn checks AND executes live Windows path-guard spawn checks
 * directly on the Windows CI runner (`process.platform === 'win32'`).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE,
  assertNoWindowsSecretFileAccess,
  buildZeroCredentialChildEnv,
  findWindowsSecretPathSegment,
  inspectSandboxEnv,
  redactSensitiveText,
} from '@agent-os-protocol/protocol-core';
import { runSandboxedCommand } from '@agent-os/local-sandbox';
import {
  COMPUTER_DRIVER_UNAVAILABLE_CODE,
  CONTROLLER_BACKEND_UNAVAILABLE_CODE,
  CONTROLLER_INVALID_REQUEST_CODE,
  TargetControllerError,
  UnifiedTargetControllerManager,
  createCdpBrowserDriverFromEnv,
  createComputerDriverFromEnv,
  createDockerBackendFromEnv,
  createLocalTerminalExecutor,
} from '@agent-os/browser-tools';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  console.log(`\nverify-phase37-isolation-drivers — Sprint 37.4.0 PR 2 (${process.platform}/${process.arch})\n`);
  const root = mkdtempSync(join(tmpdir(), 'aos-iso-drv-'));

  try {
    await check('Operator token is blocked by shared TS/Rust secret-env vectors and redactSensitiveText', () => {
      const vectors = JSON.parse(
        readFileSync(join(process.cwd(), 'packages/local-sandbox/fixtures/sandbox-secret-env-vectors.json'), 'utf8'),
      ) as { vectors: Array<{ name: string; value: string; sensitive: boolean }> };
      const opName = vectors.vectors.find((v) => v.name === 'AGENT_OS_OPERATOR_TOKEN');
      const opVal = vectors.vectors.find((v) => v.value.startsWith('aosop_'));
      assert.ok(opName?.sensitive, 'AGENT_OS_OPERATOR_TOKEN must be marked sensitive in shared vectors');
      assert.ok(opVal?.sensitive, 'aosop_ value under harmless name must be marked sensitive in shared vectors');

      const fakeToken = 'aosop_0123456789abcdef0123456789abcdef0123456789abcdef';
      const insp = inspectSandboxEnv({ AGENT_OS_OPERATOR_TOKEN: 'x', HARMLESS: fakeToken });
      assert.equal(insp.clean, false);
      assert.ok(insp.leakedKeys.includes('AGENT_OS_OPERATOR_TOKEN'));
      assert.ok(insp.leakedKeys.includes('HARMLESS'));

      const built = buildZeroCredentialChildEnv({ PATH: '/usr/bin', AGENT_OS_OPERATOR_TOKEN: fakeToken, HARMLESS: fakeToken });
      assert.equal(built.env.AGENT_OS_OPERATOR_TOKEN, undefined);
      assert.equal(built.env.HARMLESS, undefined);
      assert.equal(built.verification.clean, true);

      const redacted = redactSensitiveText(`header=${fakeToken}`).text;
      assert.equal(redacted.includes(fakeToken), false, 'redactSensitiveText must mask aosop_ token');
      assert.ok(redacted.includes('[REDACTED:operator_token]'));
    });

    await check('Disabled CDP / Docker / OS Computer drivers keep honest 501 / recorded_only refusals with zero host fallback', async () => {
      assert.equal(createCdpBrowserDriverFromEnv({}), undefined);
      assert.equal(createDockerBackendFromEnv({}), undefined);
      assert.equal(createDockerBackendFromEnv({ AGENT_OS_CONTROLLER_DOCKER_ENABLED: '1' }), undefined);
      assert.equal(createComputerDriverFromEnv({}), undefined);
      assert.equal(createComputerDriverFromEnv({ AGENT_OS_COMPUTER_DRIVER: 'disabled' }), undefined);

      const mgr = new UnifiedTargetControllerManager({
        stateDir: join(root, 'state'),
        getTrustedSignerKeys: () => [],
      });
      try {
        assert.throws(
          () => mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'docker', terminalRoot: root }),
          (e: unknown) => e instanceof TargetControllerError && e.statusCode === 501 && e.code === CONTROLLER_BACKEND_UNAVAILABLE_CODE,
        );
        assert.throws(
          () => mgr.startSession({ controllers: ['terminal'], mode: 'native', targetBackend: 'noca-openshell', terminalRoot: root }),
          (e: unknown) => e instanceof TargetControllerError && e.statusCode === 501 && e.code === CONTROLLER_BACKEND_UNAVAILABLE_CODE,
        );
        assert.throws(
          () => mgr.startSession({ controllers: ['computer'], mode: 'native', targetBackend: 'local-os-sandbox', appAllowlist: ['Calc'] }),
          (e: unknown) => e instanceof TargetControllerError && e.statusCode === 501 && e.code === COMPUTER_DRIVER_UNAVAILABLE_CODE,
        );
        const br = mgr.startSession({
          controllers: ['browser'],
          mode: 'native',
          targetBackend: 'local-os-sandbox',
          allowedOrigins: ['https://example.com'],
        });
        const act = await mgr.dispatchAction(br.session.sessionId, {
          controller: 'browser',
          action: 'navigate',
          url: 'https://example.com/',
          grantId: br.grantId,
        });
        assert.equal(act.result.ok, false);
        assert.equal(act.result.outcome, 'recorded_only');
      } finally {
        mgr.dispose();
      }
    });

    await check('proxyScopes[] defaults to empty and refuses wildcard *', () => {
      assert.throws(
        () => new UnifiedTargetControllerManager({ stateDir: join(root, 'sc1'), getTrustedSignerKeys: () => [], proxyScopes: ['*'] }),
        (e: unknown) => e instanceof TargetControllerError && e.code === CONTROLLER_INVALID_REQUEST_CODE && e.statusCode === 400,
      );
      assert.throws(
        () => new UnifiedTargetControllerManager({ stateDir: join(root, 'sc2'), getTrustedSignerKeys: () => [], terminalProxyScope: { allowedActions: ['*'] } }),
        (e: unknown) => e instanceof TargetControllerError && e.code === CONTROLLER_INVALID_REQUEST_CODE && e.statusCode === 400,
      );
    });

    await check('Windows secret-file path guard blocks .env, .ssh, .aws, wallet vaults across \\, /, \\\\?\\ and case variants (templates allowed)', () => {
      const blocked = [
        'C:\\repo\\.env',
        '\\\\?\\C:\\repo\\.ENV.LOCAL',
        'C:/Users/alice/.ssh/id_rsa',
        'C:\\Users\\alice\\.AWS\\credentials',
        '--env-file=.env.production',
        'C:\\wallet\\local-wallet.vault.json',
        'C:\\repo\\.npmrc',
      ];
      for (const p of blocked) {
        assert.ok(findWindowsSecretPathSegment(p), `expected secret path match for: ${p}`);
        assert.throws(
          () => assertNoWindowsSecretFileAccess([process.execPath, p], root),
          (e: unknown) => (e as { code?: string }).code === SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE,
        );
      }
      for (const okPath of ['C:\\repo\\.env.example', 'C:\\repo\\.env.sample', 'C:\\repo\\.env.template', 'C:\\repo\\src\\index.ts']) {
        assert.equal(findWindowsSecretPathSegment(okPath), null, `expected template/source path allowed: ${okPath}`);
      }
    });

    if (process.platform === 'win32') {
      await check('[windows-ci] Real Windows spawn refuses .env & .ssh arguments via runSandboxedCommand and createLocalTerminalExecutor', async () => {
        const envFile = join(root, '.env');
        writeFileSync(envFile, 'OPENAI_API_KEY=sk-test-secret-0123456789\n');

        const sbxRes = await runSandboxedCommand({
          command: process.execPath,
          args: ['-e', 'console.log(require("fs").readFileSync(process.argv[1],"utf8"))', envFile],
          sandboxWorkDir: root,
          timeoutMs: 5000,
        });
        assert.equal(sbxRes.errorCode, SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE, 'runSandboxedCommand must block .env arg on Windows');
        assert.equal(sbxRes.exitCode, null);

        const exec = createLocalTerminalExecutor();
        const termRes = await exec({
          sessionId: 'win-guard-test',
          command: process.execPath,
          args: ['-e', 'console.log("should-not-run")', envFile],
          cwd: root,
          env: { PATH: process.env.PATH ?? '' },
          timeoutMs: 5000,
          signal: new AbortController().signal,
        });
        assert.equal(termRes.exitStatus, 'spawn_error', 'createLocalTerminalExecutor must refuse .env arg on Windows');
        assert.ok(termRes.stderr.includes(SANDBOX_WINDOWS_SECRET_PATH_BLOCKED_CODE));
        assert.equal(termRes.stdout, '', 'child must never have spawned');
      });
    } else {
      console.log('  (info) Live Windows spawn check runs on windows-latest CI runner.');
    }

    console.log(`\nverify-phase37-isolation-drivers: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

void main();
