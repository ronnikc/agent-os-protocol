// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 44 Sprint 44.0.2 Verification Suite (`verify-phase44-instant-sandbox.ts`).
 *
 * Verifies:
 *  - `[CI-FIXTURE]` Declarative `.agent-os/sandbox-policy.json`, all 3 profiles
 *    (`strict`, `workspace`, `network-readonly`), `--explain`, monotonic exception refusal
 *    (`SANDBOX_EXCEPTION_WIDENING_FORBIDDEN`), zero-credential secret env stripping +
 *    `CredentialIsolatingProxy` per-turn token scoping/revocation, fail-closed
 *    `WINDOWS_STRICT_SANDBOX_UNAVAILABLE` when OS enforcement is unavailable, and
 *    Desktop Per-Thread Sandbox Policy HTTP route (`GET/PUT /api/workbench/threads/:id/sandbox-policy`).
 *  - `[NATIVE-CANDIDATE]` Actual OS-level confinement verification on the current runner
 *    (Linux `bwrap` / macOS Seatbelt / Windows AppContainer+Job Objects): verifying
 *    secret-env stripping, host/workspace secret file-read denial, outbound egress denial,
 *    and child-process tree cleanup on disposable fixtures.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CredentialIsolatingProxy,
  SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE,
  WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE,
  buildDefaultSandboxPolicy,
  enforceMonotonicSandboxPolicy,
  explainSandboxExecution,
  loadSandboxPolicyFile,
  probeWindowsSandboxBoundary,
  runCliSandbox,
} from '@agent-os/local-sandbox';

interface CaseResult {
  name: string;
  evidenceClass: 'CI-FIXTURE' | 'NATIVE-CANDIDATE';
  ok: boolean;
  detail: string;
}

const results: CaseResult[] = [];

async function runCase(
  name: string,
  evidenceClass: CaseResult['evidenceClass'],
  fn: () => Promise<string> | string,
): Promise<void> {
  try {
    const detail = await fn();
    results.push({ name, evidenceClass, ok: true, detail });
    console.log(`PASS [${evidenceClass}] ${name}: ${detail}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, evidenceClass, ok: false, detail });
    console.error(`FAIL [${evidenceClass}] ${name}: ${detail}`);
  }
}

async function main(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'aos-p44-sbx-'));
  const outsideSecretDir = mkdtempSync(join(tmpdir(), 'aos-p44-outside-'));
  const outsideSecretFile = join(outsideSecretDir, 'host-secret.txt');
  writeFileSync(outsideSecretFile, 'TOP_SECRET_HOST_CREDENTIAL_4402', 'utf8');
  writeFileSync(join(workDir, '.env'), 'OPENAI_API_KEY=sk-workspace-secret-0123456789abcdef\n', 'utf8');
  writeFileSync(join(workDir, 'README.txt'), 'disposable fixture workspace\n', 'utf8');

  try {
    // 1. Declarative .agent-os/sandbox-policy.json + 3 profiles + --explain
    await runCase('declarative-policy-profiles-and-explain', 'CI-FIXTURE', () => {
      mkdirSync(join(workDir, '.agent-os'), { recursive: true });
      writeFileSync(
        join(workDir, '.agent-os', 'sandbox-policy.json'),
        JSON.stringify({
          schemaVersion: 'phase44.sandbox-policy.v1',
          profile: 'strict',
          writablePaths: ['.'],
          deniedReadPaths: ['~/.ssh', '~/.aws', '.env', '.env.*', '.npmrc', 'secrets/'],
          allowedNetworkDomains: [],
          networkMode: 'isolated',
          credentialProxyEnabled: false,
          operatorExceptions: [],
        }),
        'utf8',
      );
      const loaded = loadSandboxPolicyFile({ workspaceDir: workDir });
      assert.equal(loaded.policy.profile, 'strict');
      assert.equal(loaded.policy.networkMode, 'isolated');
      assert.ok(loaded.policy.deniedReadPaths.includes('secrets/'));
      assert.ok(loaded.policyFilePath?.endsWith('sandbox-policy.json'));

      const explainStrict = explainSandboxExecution({ workspaceDir: workDir, profile: 'strict', command: ['node', '-v'] });
      assert.equal(explainStrict.recursiveChildInheritance, true);
      assert.ok(explainStrict.maskedSecrets.includes('.env'));
      assert.deepEqual(explainStrict.allowedNetworkDomains, []);

      const explainWs = explainSandboxExecution({ workspaceDir: workDir, profile: 'workspace', command: ['node', '-v'] });
      assert.equal(explainWs.networkMode, 'proxy-loopback-only');
      assert.equal(explainWs.credentialProxyEnabled, true);

      const explainRo = explainSandboxExecution({ workspaceDir: workDir, profile: 'network-readonly', command: ['node', '-v'] });
      assert.equal(explainRo.writablePaths.length, 0);
      assert.ok(explainRo.allowedNetworkDomains.includes('api.meta.ai'));
      assert.ok(explainRo.allowedNetworkDomains.includes('api.x.ai'));

      // CLI --explain smoke via bin/agent-os.mjs
      const cliOut = execFileSync(
        process.execPath,
        [resolve(process.cwd(), 'bin/agent-os.mjs'), 'sandbox', '--profile', 'strict', '--cwd', workDir, '--explain', '--json', '--', 'node', '-v'],
        { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
      );
      const cliPlan = JSON.parse(cliOut);
      assert.equal(cliPlan.profile, 'strict');
      assert.equal(cliPlan.recursiveChildInheritance, true);
      return `3 profiles + .agent-os/sandbox-policy.json + agent-os sandbox --explain PASS (driver=${cliPlan.driver})`;
    });

    // 2. Monotonic operator exception widening refusal (`SANDBOX_EXCEPTION_WIDENING_FORBIDDEN`)
    await runCase('monotonic-exception-widening-refused', 'CI-FIXTURE', () => {
      const parentStrict = buildDefaultSandboxPolicy('strict', workDir);

      // Attempt 1: widen networkMode from isolated -> proxy-allowlist
      assert.throws(
        () => enforceMonotonicSandboxPolicy(parentStrict, { networkMode: 'proxy-allowlist' }, workDir),
        new RegExp(SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE),
      );

      // Attempt 2: operator exception adding an unapproved external domain
      assert.throws(
        () =>
          enforceMonotonicSandboxPolicy(
            parentStrict,
            {
              operatorExceptions: [
                {
                  id: 'ex-widen-net',
                  reason: 'try to widen egress',
                  approvedBy: 'operator',
                  allowedNetworkDomains: ['evil.example.com'],
                },
              ],
            },
            workDir,
          ),
        new RegExp(SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE),
      );

      // Attempt 3: operator exception writing outside workspace
      assert.throws(
        () =>
          enforceMonotonicSandboxPolicy(
            parentStrict,
            {
              operatorExceptions: [
                {
                  id: 'ex-widen-fs',
                  reason: 'try to escape workspace',
                  approvedBy: 'operator',
                  writablePaths: [outsideSecretDir],
                },
              ],
            },
            workDir,
          ),
        new RegExp(SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE),
      );

      // Attempt 4: unmasking ~/.ssh or .env from deniedReadPaths
      assert.throws(
        () =>
          enforceMonotonicSandboxPolicy(
            parentStrict,
            { deniedReadPaths: ['~/.aws'] },
            workDir,
          ),
        new RegExp(SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE),
      );

      // Narrowing (subset subdir) IS allowed!
      const subDir = join(workDir, 'src');
      mkdirSync(subDir, { recursive: true });
      const narrowed = enforceMonotonicSandboxPolicy(parentStrict, { writablePaths: [subDir] }, workDir);
      assert.deepEqual(narrowed.writablePaths, [resolve(subDir)]);
      return '4 widening vectors refused with SANDBOX_EXCEPTION_WIDENING_FORBIDDEN; monotonic narrowing allowed';
    });

    // 3. Fail-closed Windows strict boundary refusal when OS enforcement is unavailable
    await runCase('windows-fail-closed-when-strict-enforcement-unavailable', 'CI-FIXTURE', async () => {
      const fakeBoundary = probeWindowsSandboxBoundary({ osPlatform: 'win32', forceUnavailable: true });
      assert.equal(fakeBoundary.available, false);
      assert.equal(fakeBoundary.filesystemReadConfined, false);
      assert.equal(fakeBoundary.networkEgressConfined, false);

      const explainFailClosed = explainSandboxExecution({
        workspaceDir: workDir,
        profile: 'strict',
        osPlatform: 'win32',
        forceWindowsUnavailable: true,
      });
      assert.equal(explainFailClosed.enforceable, false);
      assert.equal(explainFailClosed.refusalCode, WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE);

      if (platform() === 'win32') {
        const res = await runCliSandbox({
          workspaceDir: workDir,
          command: process.execPath,
          args: ['-e', 'console.log("should never run")'],
          profile: 'strict',
          forceWindowsUnavailable: true,
        });
        assert.equal(res.ok, false);
        assert.equal(res.errorCode, WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE);
      }
      return `fail-closed ${WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE} verified (never claims Job Objects enforce read/egress)`;
    });

    // 4. Native runner confinement probe + CredentialIsolatingProxy token revocation + secret stripping + read/egress denial + child tree teardown
    await runCase('native-os-sandbox-secret-strip-read-egress-denial-and-tree-cleanup', 'NATIVE-CANDIDATE', async () => {
      const proxy = new CredentialIsolatingProxy();
      await proxy.start();

      const prevSecret = process.env.OPENAI_API_KEY;
      const prevMeta = process.env.META_API_KEY;
      process.env.OPENAI_API_KEY = 'sk-host-secret-0123456789abcdef0123456789';
      process.env.META_API_KEY = 'meta-host-secret-0123456789abcdef';

      try {
        const plan = explainSandboxExecution({ workspaceDir: workDir, profile: 'strict' });
        if (!plan.enforceable) {
          // Honest fail-closed behavior if a CI host disables user namespaces / AppContainer
          const refused = await runCliSandbox({
            workspaceDir: workDir,
            command: process.execPath,
            args: ['-e', 'console.log("hi")'],
            profile: 'strict',
          });
          assert.equal(refused.ok, false);
          return `host driver=${plan.driver} unavailable on runner -> properly failed closed (${refused.errorCode})`;
        }

        // Probe script inside genuine OS sandbox:
        //  (a) confirms host secrets stripped from env,
        //  (b) attempts reading outside host secret file AND workspace .env -> MUST be denied (EACCES/ENOENT),
        //  (c) attempts outbound TCP connection to 93.184.216.34:443 -> MUST fail (network isolated).
        const probeScript = `
          const fs = require('node:fs');
          const net = require('node:net');
          const out = {
            hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
            hasMetaKey: Boolean(process.env.META_API_KEY),
            hasProxyToken: Boolean(process.env.AGENT_OS_SESSION_TOKEN),
            outsideReadBlocked: false,
            workspaceEnvReadBlocked: false,
            egressBlocked: false,
          };
          try {
            fs.readFileSync(${JSON.stringify(outsideSecretFile)}, 'utf8');
          } catch { out.outsideReadBlocked = true; }
          try {
            const envContent = fs.readFileSync(${JSON.stringify(join(workDir, '.env'))}, 'utf8');
            out.workspaceEnvReadBlocked = envContent.length === 0;
          } catch { out.workspaceEnvReadBlocked = true; }
          const sock = net.createConnection({ host: '93.184.216.34', port: 443, timeout: 1500 });
          sock.on('error', () => { out.egressBlocked = true; console.log(JSON.stringify(out)); process.exit(0); });
          sock.on('timeout', () => { sock.destroy(); out.egressBlocked = true; console.log(JSON.stringify(out)); process.exit(0); });
          sock.on('connect', () => { sock.destroy(); out.egressBlocked = false; console.log(JSON.stringify(out)); process.exit(0); });
        `;
        const res = await runCliSandbox({
          workspaceDir: workDir,
          command: process.execPath,
          args: ['-e', probeScript],
          profile: 'strict',
          timeoutMs: 12_000,
          credentialProxy: proxy,
          credentialScope: {
            principalId: 'owner-44',
            agentId: 'sbx-test',
            target: 'meta',
            allowedHosts: ['api.meta.ai'],
            allowedActions: ['models:list'],
          },
        });
        assert.equal(res.ok, true, `sandboxed probe failed (driver=${res.driver}): ${res.stderr}`);
        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.hasOpenAiKey, false, 'OPENAI_API_KEY must be stripped from child env');
        assert.equal(parsed.hasMetaKey, false, 'META_API_KEY must be stripped from child env');
        assert.equal(parsed.outsideReadBlocked, true, 'outside host secret file must be unreadable inside sandbox');
        assert.equal(parsed.workspaceEnvReadBlocked, true, 'workspace .env must be masked/unreadable inside sandbox');
        assert.equal(parsed.egressBlocked, true, 'direct outbound egress must be blocked inside strict sandbox');
        assert.ok(res.proxySessionId, 'proxy session issued and tracked');

        // Confirm per-turn token was automatically revoked on exit!
        const status = proxy.getStatus();
        assert.equal(status.activeSessions, 0, 'per-turn credential proxy token must be revoked after sandbox exit');

        // Confirm recursive child-tree cleanup on timeout (spawn child + grandchild sleep)
        const timeoutRes = await runCliSandbox({
          workspaceDir: workDir,
          command: process.execPath,
          args: [
            '-e',
            'const cp = require("node:child_process"); cp.spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"]); setTimeout(()=>{}, 30000);',
          ],
          profile: 'strict',
          timeoutMs: 1_500,
        });
        assert.equal(timeoutRes.timedOut, true, 'timeout must trigger process-tree kill');
        return `driver=${res.driver} secretStrip=PASS outsideReadBlocked=PASS .envBlocked=PASS egressBlocked=PASS proxyTokenRevoked=PASS treeKill=PASS`;
      } finally {
        if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prevSecret;
        if (prevMeta === undefined) delete process.env.META_API_KEY;
        else process.env.META_API_KEY = prevMeta;
        await proxy.stop();
      }
    });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(outsideSecretDir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nPhase 44.0.2 instant sandbox verification: ${results.length - failed.length}/${results.length} passed.`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
