// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 44 Sprint 44.0.2 + 44.0.5 Remediation Verification Suite
 * (`verify-phase44-instant-sandbox.ts`).
 *
 * Verifies:
 *  - `[CI-FIXTURE]` Trusted operator ceiling anchoring (repo `.agent-os/sandbox-policy.json`
 *    CANNOT validate against itself to widen authority), symlink/junction escape rejection,
 *    expired exception refusal, all 3 profiles, `--explain`, CLI entry point `bin/agent-os.mjs`,
 *    fail-closed unsupported network scopes, and fail-closed `WINDOWS_STRICT_SANDBOX_UNAVAILABLE`.
 *  - `[NATIVE-CANDIDATE]` Genuine OS-level enforcement on the current runner (Windows AppContainer+
 *    Job Objects / Linux `bwrap` / macOS Seatbelt):
 *      * Secret env stripping + outside host secret read DENIED + `.env` & custom `deniedReadPaths` DENIED
 *      * Narrowed `writablePaths` enforced (write allowed in writable subdir, DENIED in read-only parent!)
 *      * Windows ACL preservation: exact pre-run SDDL on `.env` preserved byte-for-byte (ZERO `/reset`!)
 *      * Windows PATH executable resolution (`node` without full absolute path)
 *      * Direct outbound egress DENIED + per-turn `CredentialIsolatingProxy` token auto-revocation
 *      * Live `AbortSignal` cancellation killing active process tree + timeout tree kill
 *      * Concurrent sandbox sessions running simultaneously without ACL/staging collisions.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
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

function readWindowsSddl(targetPath: string): string {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.toLowerCase() === 'psmodulepath') delete cleanEnv[k];
  }
  const escaped = targetPath.replace(/'/g, "''");
  return execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `([System.IO.File]::GetAccessControl('${escaped}', [System.Security.AccessControl.AccessControlSections]::Access)).GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)`,
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 10_000, env: cleanEnv },
  ).trim();
}

async function main(): Promise<void> {
  const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'aos-p44-sbx-')));
  const plainWorkDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'aos-p44-plain-')));
  const outsideSecretDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'aos-p44-outside-')));
  writeFileSync(join(plainWorkDir, 'README.txt'), 'plain fixture workspace\n', 'utf8');
  const outsideSecretFile = join(outsideSecretDir, 'host-secret.txt');
  writeFileSync(outsideSecretFile, 'TOP_SECRET_HOST_CREDENTIAL_4402', 'utf8');
  writeFileSync(join(workDir, '.env'), 'OPENAI_API_KEY=sk-workspace-secret-0123456789abcdef\n', 'utf8');
  mkdirSync(join(workDir, 'secrets'), { recursive: true });
  writeFileSync(join(workDir, 'secrets', 'api.token'), 'CUSTOM_SECRET_TOKEN_4405\n', 'utf8');
  mkdirSync(join(workDir, 'writable-out'), { recursive: true });
  mkdirSync(join(workDir, 'readonly-dir'), { recursive: true });
  writeFileSync(join(workDir, 'README.txt'), 'disposable fixture workspace\n', 'utf8');

  try {
    // 1. Declarative .agent-os/sandbox-policy.json + 3 profiles + CLI --explain
    await runCase('declarative-policy-profiles-and-cli-explain', 'CI-FIXTURE', () => {
      mkdirSync(join(workDir, '.agent-os'), { recursive: true });
      writeFileSync(
        join(workDir, '.agent-os', 'sandbox-policy.json'),
        JSON.stringify({
          schemaVersion: 'phase44.sandbox-policy.v1',
          profile: 'strict',
          writablePaths: ['writable-out'],
          deniedReadPaths: ['~/.ssh', '~/.aws', '~/.gnupg', '~/.kube', '~/.config', '.env', '.env.*', '.npmrc', 'secrets/'],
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
      assert.deepEqual(loaded.policy.writablePaths, [resolve(join(workDir, 'writable-out'))]);

      const explainStrict = explainSandboxExecution({ workspaceDir: workDir, profile: 'strict', command: ['node', '-v'] });
      assert.equal(explainStrict.recursiveChildInheritance, true);
      assert.ok(explainStrict.maskedSecrets.includes('.env'));
      assert.deepEqual(explainStrict.allowedNetworkDomains, []);

      // Wave B H2 regression: selecting --profile workspace on a repo with a stricter `.agent-os/sandbox-policy.json`
      // MUST preserve the repo's stricter `isolated`, `secrets/`, and narrowed `writable-out` restrictions!
      const explainWsStrictRepo = explainSandboxExecution({ workspaceDir: workDir, profile: 'workspace', command: ['node', '-v'] });
      assert.equal(explainWsStrictRepo.networkMode, 'isolated');
      assert.ok(explainWsStrictRepo.deniedReadPaths.includes('secrets/'));
      assert.deepEqual(explainWsStrictRepo.writablePaths, [resolve(join(workDir, 'writable-out'))]);

      // Default `workspace` and `network-readonly` profiles on a clean workspace without a strict repo override
      const explainWs = explainSandboxExecution({ workspaceDir: plainWorkDir, profile: 'workspace', command: ['node', '-v'] });
      assert.equal(explainWs.networkMode, 'proxy-loopback-only');
      assert.equal(explainWs.credentialProxyEnabled, true);

      const explainRo = explainSandboxExecution({ workspaceDir: plainWorkDir, profile: 'network-readonly', command: ['node', '-v'] });
      assert.equal(explainRo.writablePaths.length, 0);
      assert.ok(explainRo.allowedNetworkDomains.includes('api.meta.ai'));
      assert.ok(explainRo.allowedNetworkDomains.includes('api.x.ai'));

      // Real CLI entry point `bin/agent-os.mjs sandbox --explain --json`
      const cliOut = execFileSync(
        process.execPath,
        [resolve(process.cwd(), 'bin/agent-os.mjs'), 'sandbox', '--profile', 'strict', '--cwd', workDir, '--explain', '--json', '--', 'node', '-v'],
        { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
      );
      const cliPlan = JSON.parse(cliOut);
      assert.equal(cliPlan.profile, 'strict');
      assert.equal(cliPlan.recursiveChildInheritance, true);
      return `3 profiles + narrowed writablePaths + bin/agent-os.mjs sandbox --explain PASS (driver=${cliPlan.driver})`;
    });

    // 2. Trusted operator ceiling anchoring (repo policy CANNOT self-validate to widen authority!), symlink escape, expired exceptions
    await runCase('trusted-operator-ceiling-and-symlink-escape-refused', 'CI-FIXTURE', () => {
      // Repo-controlled file attempting to widen networkMode to proxy-allowlist & add evil.example.com without parentPolicy!
      const badPolicyPath = join(workDir, '.agent-os', 'widening-attempt.json');
      writeFileSync(
        badPolicyPath,
        JSON.stringify({
          schemaVersion: 'phase44.sandbox-policy.v1',
          profile: 'strict',
          writablePaths: ['.'],
          deniedReadPaths: ['~/.ssh', '~/.aws', '~/.gnupg', '~/.kube', '~/.config', '.env', '.env.*', '.npmrc', 'secrets/'],
          allowedNetworkDomains: ['evil.example.com'],
          networkMode: 'proxy-allowlist',
          credentialProxyEnabled: true,
          operatorExceptions: [],
        }),
        'utf8',
      );
      // MUST fail against trusted operator strict ceiling even when caller passes no parentPolicy!
      assert.throws(
        () => loadSandboxPolicyFile({ workspaceDir: workDir, policyPath: badPolicyPath, profile: 'strict' }),
        new RegExp(`${SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE}|SANDBOX_POLICY_INVALID`),
      );

      // Repo-controlled file attempting to drop .env from deniedReadPaths MUST fail!
      const unmaskPath = join(workDir, '.agent-os', 'unmask-attempt.json');
      writeFileSync(
        unmaskPath,
        JSON.stringify({
          schemaVersion: 'phase44.sandbox-policy.v1',
          profile: 'strict',
          writablePaths: ['.'],
          deniedReadPaths: ['~/.aws'],
          allowedNetworkDomains: [],
          networkMode: 'isolated',
          credentialProxyEnabled: false,
          operatorExceptions: [],
        }),
        'utf8',
      );
      assert.throws(
        () => loadSandboxPolicyFile({ workspaceDir: workDir, policyPath: unmaskPath, profile: 'strict' }),
        new RegExp(`${SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE}|SANDBOX_POLICY_INVALID`),
      );

      // Expired operator exception MUST be refused!
      const parentStrict = buildDefaultSandboxPolicy('strict', workDir);
      assert.throws(
        () =>
          enforceMonotonicSandboxPolicy(
            parentStrict,
            {
              operatorExceptions: [
                {
                  id: 'ex-expired',
                  reason: 'old exception',
                  approvedBy: 'operator',
                  expiresAt: new Date(Date.now() - 60_000).toISOString(),
                },
              ],
            },
            workDir,
          ),
        new RegExp(`${SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE}|SANDBOX_POLICY_INVALID`),
      );

      // Symlink/junction pointing outside workspace MUST be refused!
      const linkPath = join(workDir, 'escape-link');
      let linkCreated = false;
      try {
        symlinkSync(outsideSecretDir, linkPath, platform() === 'win32' ? 'junction' : 'dir');
        linkCreated = true;
      } catch {
        linkCreated = false;
      }
      if (linkCreated) {
        try {
          assert.throws(
            () => enforceMonotonicSandboxPolicy(parentStrict, { writablePaths: [linkPath] }, workDir),
            new RegExp(`${SANDBOX_EXCEPTION_WIDENING_FORBIDDEN_CODE}|SANDBOX_POLICY_INVALID`),
          );
        } finally {
          rmSync(linkPath, { force: true, recursive: true });
        }
      }

      // Narrowing to real subdir IS allowed
      const narrowed = enforceMonotonicSandboxPolicy(parentStrict, { writablePaths: [join(workDir, 'writable-out')] }, workDir);
      assert.deepEqual(narrowed.writablePaths, [resolve(join(workDir, 'writable-out'))]);
      return `repo self-widening, unmasking, expired exception${linkCreated ? ', symlink/junction escape' : ''} all refused fail-closed`;
    });

    // 3. Fail-closed Windows strict boundary & unsupported network scope checks
    await runCase('fail-closed-windows-and-unsupported-network-scopes', 'CI-FIXTURE', async () => {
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

      // network-readonly without a live CredentialIsolatingProxy MUST fail closed (never silently run unconfined)!
      const noProxyRes = await runCliSandbox({
        workspaceDir: plainWorkDir,
        command: process.execPath,
        args: ['-e', 'console.log("should not run without proxy")'],
        profile: 'network-readonly',
      });
      assert.equal(noProxyRes.ok, false, 'network-readonly without proxy must fail closed');
      assert.ok(noProxyRes.errorCode, 'must return explicit refusal code');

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
      return `fail-closed ${WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE} + unsupported network scope (${noProxyRes.errorCode}) verified`;
    });

    // 4. Live Native OS Confinement: narrowed writablePaths, deniedReadPaths (.env + secrets/api.token), Windows SDDL preservation, PATH resolution, egress denial, live AbortSignal cancellation & concurrent sessions!
    await runCase('native-os-confinement-acl-preservation-narrowed-writes-cancel-and-concurrency', 'NATIVE-CANDIDATE', async () => {
      const proxy = new CredentialIsolatingProxy();
      await proxy.start();

      const prevSecret = process.env.OPENAI_API_KEY;
      const prevMeta = process.env.META_API_KEY;
      process.env.OPENAI_API_KEY = 'sk-host-secret-0123456789abcdef0123456789';
      process.env.META_API_KEY = 'meta-host-secret-0123456789abcdef';

      // On Windows, add a custom non-inherited ACE on .env and record exact SDDL on .env and secrets/api.token BEFORE running sandbox (verify ZERO /reset destruction!)
      const envPath = join(workDir, '.env');
      const customSecretPath = join(workDir, 'secrets', 'api.token');
      if (platform() === 'win32') {
        execFileSync('icacls.exe', [envPath, '/grant', 'Authenticated Users:(R)', '/Q'], { stdio: 'pipe', windowsHide: true });
      }
      const sddlEnvBefore = platform() === 'win32' ? readWindowsSddl(envPath) : '';
      const sddlSecretBefore = platform() === 'win32' ? readWindowsSddl(customSecretPath) : '';

      try {
        // Use the .agent-os/sandbox-policy.json written in case 1 (strict, writablePaths: ['writable-out'], deniedReadPaths incl. '.env', 'secrets/')
        const plan = explainSandboxExecution({ workspaceDir: workDir, profile: 'strict' });
        if (!plan.enforceable) {
          const refused = await runCliSandbox({
            workspaceDir: workDir,
            command: process.execPath,
            args: ['-e', 'console.log("hi")'],
            profile: 'strict',
          });
          assert.equal(refused.ok, false);
          return `host driver=${plan.driver} unavailable on runner -> properly failed closed (${refused.errorCode})`;
        }

        // Probe script inside genuine OS sandbox using bare 'node' resolved via PATH!
        const allowedWriteFile = join(workDir, 'writable-out', 'allowed.txt');
        const deniedWriteParent = join(workDir, 'readonly-dir', 'should-fail.txt');
        const deniedWriteRoot = join(workDir, 'root-should-fail.txt');
        const probeScript = `
          const fs = require('node:fs');
          const net = require('node:net');
          const out = {
            hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
            hasMetaKey: Boolean(process.env.META_API_KEY),
            outsideReadBlocked: false,
            workspaceEnvReadBlocked: false,
            customSecretReadBlocked: false,
            allowedSubdirWriteOk: false,
            readonlyParentWriteBlocked: false,
            rootWriteBlocked: false,
            egressBlocked: false,
          };
          try { fs.readFileSync(${JSON.stringify(outsideSecretFile)}, 'utf8'); } catch { out.outsideReadBlocked = true; }
          try {
            const c = fs.readFileSync(${JSON.stringify(envPath)}, 'utf8');
            out.workspaceEnvReadBlocked = c.length === 0;
          } catch { out.workspaceEnvReadBlocked = true; }
          try {
            const c2 = fs.readFileSync(${JSON.stringify(customSecretPath)}, 'utf8');
            out.customSecretReadBlocked = c2.length === 0;
          } catch { out.customSecretReadBlocked = true; }
          try { fs.writeFileSync(${JSON.stringify(allowedWriteFile)}, 'ok-from-sandbox', 'utf8'); out.allowedSubdirWriteOk = true; } catch { out.allowedSubdirWriteOk = false; }
          try { fs.writeFileSync(${JSON.stringify(deniedWriteParent)}, 'bad', 'utf8'); } catch { out.readonlyParentWriteBlocked = true; }
          try { fs.writeFileSync(${JSON.stringify(deniedWriteRoot)}, 'bad', 'utf8'); } catch { out.rootWriteBlocked = true; }
          const sock = net.createConnection({ host: '93.184.216.34', port: 443, timeout: 1500 });
          sock.on('error', () => { out.egressBlocked = true; console.log(JSON.stringify(out)); process.exit(0); });
          sock.on('timeout', () => { sock.destroy(); out.egressBlocked = true; console.log(JSON.stringify(out)); process.exit(0); });
          sock.on('connect', () => { sock.destroy(); out.egressBlocked = false; console.log(JSON.stringify(out)); process.exit(0); });
        `;
        const res = await runCliSandbox({
          workspaceDir: workDir,
          command: 'node', // verify PATH/PATHEXT resolution works!
          args: ['-e', probeScript],
          profile: 'strict',
          timeoutMs: 15_000,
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
        assert.equal(parsed.hasOpenAiKey, false, 'OPENAI_API_KEY must be stripped');
        assert.equal(parsed.hasMetaKey, false, 'META_API_KEY must be stripped');
        assert.equal(parsed.outsideReadBlocked, true, 'outside host secret must be unreadable');
        assert.equal(parsed.workspaceEnvReadBlocked, true, 'workspace .env must be unreadable');
        assert.equal(parsed.customSecretReadBlocked, true, 'custom deniedReadPaths secrets/api.token must be unreadable');
        assert.equal(parsed.allowedSubdirWriteOk, true, 'write inside declared writablePaths subdir must succeed');
        assert.equal(parsed.readonlyParentWriteBlocked, true, 'write outside declared writablePaths (readonly-dir) must be DENIED');
        assert.equal(parsed.rootWriteBlocked, true, 'write to workspace root outside narrowed writablePaths must be DENIED');
        assert.equal(parsed.egressBlocked, true, 'direct outbound egress must be blocked');
        assert.equal(readFileSync(allowedWriteFile, 'utf8'), 'ok-from-sandbox');
        assert.equal(existsSync(deniedWriteParent), false);
        assert.equal(existsSync(deniedWriteRoot), false);
        assert.equal(proxy.getStatus().activeSessions, 0, 'per-turn proxy token must be revoked after exit');

        // Verify Windows exact SDDL & custom ACE preservation (ZERO /reset destruction!)
        if (platform() === 'win32') {
          const normAutoInherited = (s: string) => s.replace(/D:AI\(/, 'D:(');
          const sddlEnvAfter = readWindowsSddl(envPath);
          const sddlSecretAfter = readWindowsSddl(customSecretPath);
          assert.equal(sddlEnvAfter, sddlEnvBefore, `.env SDDL changed! before=${sddlEnvBefore} after=${sddlEnvAfter}`);
          assert.equal(
            normAutoInherited(sddlSecretAfter),
            normAutoInherited(sddlSecretBefore),
            `secrets/api.token ACEs changed! before=${sddlSecretBefore} after=${sddlSecretAfter}`,
          );
        }

        // Verify live AbortSignal cancellation kills child tree cleanly well before 30s!
        const ac = new AbortController();
        const cancelTimer = setTimeout(() => ac.abort(), 500);
        const tCancelStart = Date.now();
        const cancelRes = await runCliSandbox({
          workspaceDir: workDir,
          command: 'node',
          args: ['-e', 'const cp = require("node:child_process"); cp.spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"]); setTimeout(()=>{}, 30000);'],
          profile: 'strict',
          timeoutMs: 25_000,
          signal: ac.signal,
        });
        clearTimeout(cancelTimer);
        const cancelElapsed = Date.now() - tCancelStart;
        assert.equal(cancelRes.cancelled, true, 'AbortSignal must mark result cancelled');
        assert.ok(cancelElapsed < 12_000, `AbortSignal cancellation took too long (${cancelElapsed}ms)`);

        // Verify TWO concurrent sandbox sessions run cleanly without colliding on ACLs or staging!
        const [conc1, conc2] = await Promise.all([
          runCliSandbox({
            workspaceDir: workDir,
            command: 'node',
            args: ['-e', 'console.log("conc-1")'],
            profile: 'strict',
            timeoutMs: 15_000,
          }),
          runCliSandbox({
            workspaceDir: workDir,
            command: 'node',
            args: ['-e', 'console.log("conc-2")'],
            profile: 'strict',
            timeoutMs: 15_000,
          }),
        ]);
        assert.equal(conc1.ok, true, `concurrent session 1 failed: ${conc1.stderr}`);
        assert.equal(conc2.ok, true, `concurrent session 2 failed: ${conc2.stderr}`);
        assert.ok(conc1.stdout.includes('conc-1'));
        assert.ok(conc2.stdout.includes('conc-2'));

        if (platform() === 'win32') {
          assert.equal(readWindowsSddl(envPath), sddlEnvBefore, 'concurrent sessions must preserve exact .env SDDL');
        }

        return `driver=${res.driver} PATH=PASS narrowedWrites=PASS secretsDenied=PASS${platform() === 'win32' ? ' exactSddlPreserved=PASS' : ''} egressBlocked=PASS liveCancel=${cancelElapsed}ms concurrent2x=PASS`;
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
    rmSync(plainWorkDir, { recursive: true, force: true });
    rmSync(outsideSecretDir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nPhase 44.0.2/44.0.5 instant sandbox verification: ${results.length - failed.length}/${results.length} passed.`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
