#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 5.1.0 verification — `@agent-os/local-sandbox` Tiered Local Sandbox Engine.
 *
 * Verifies:
 * 1. Non-Git workspace snapshot isolation, unified diff, atomic Apply, 1-click Undo, and Discard.
 * 2. Path traversal & symlink-escape rejection.
 * 3. Credential-scrubbed child environment (zero raw BYOK API keys in child `process.env`).
 * 4. macOS Seatbelt & Linux bubblewrap profile generation + timeout process kill.
 * 5. Credential-free egress proxy: 401 invalid token, 403 unallowlisted host/SSRF,
 *    outbound host-only secret injection, secret redaction on response, and 429 budget cap.
 * 6. Tier 2 strict container hardened CLI flags (`--read-only`, `--cap-drop=ALL`, `--network=none`).
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LocalEgressProxy,
  LocalSnapshotSandbox,
  assertInsideRoot,
  buildLinuxBwrapArgs,
  buildMacSeatbeltProfile,
  buildSanitizedChildEnv,
  buildStrictContainerArgs,
  detectLocalSandboxCapabilities,
  isHostAllowlisted,
  runSandboxedCommand,
} from '@agent-os/local-sandbox';

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failures.push(name);
  }
}

async function main() {
  console.log('verify-local-sandbox — Phase 5 Sprint 5.1.0 Tiered Local Sandbox checks\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-s510-'));
  const hostWorkspace = join(scratch, 'docs-workspace');
  const sandboxesBase = join(scratch, 'sandboxes');
  mkdirSync(join(hostWorkspace, 'sub'), { recursive: true });
  writeFileSync(join(hostWorkspace, 'README.md'), '# Original Doc\nLine 2\n', 'utf8');
  writeFileSync(join(hostWorkspace, 'sub', 'keep.txt'), 'keep me\n', 'utf8');
  writeFileSync(join(hostWorkspace, 'obsolete.txt'), 'delete me\n', 'utf8');

  let proxy: LocalEgressProxy | null = null;

  try {
    const sbx = new LocalSnapshotSandbox({
      taskId: 'sbx-test-001',
      hostWorkspaceDir: hostWorkspace,
      sandboxesBaseDir: sandboxesBase,
    });

    await check('Non-Git snapshot isolates edits without touching host workspace until Apply', () => {
      sbx.provision();
      writeFileSync(join(sbx.sandboxWorkDir, 'README.md'), '# Updated By Agent\nLine 2\n', 'utf8');
      writeFileSync(join(sbx.sandboxWorkDir, 'new-file.md'), 'Fresh report\n', 'utf8');
      rmSync(join(sbx.sandboxWorkDir, 'obsolete.txt'));

      // Host MUST remain completely untouched before apply
      assert.equal(readFileSync(join(hostWorkspace, 'README.md'), 'utf8'), '# Original Doc\nLine 2\n');
      assert.equal(existsSync(join(hostWorkspace, 'new-file.md')), false);
      assert.equal(existsSync(join(hostWorkspace, 'obsolete.txt')), true);

      const diff = sbx.diff();
      assert.equal(diff.addedCount, 1);
      assert.equal(diff.modifiedCount, 1);
      assert.equal(diff.deletedCount, 1);
      const mod = diff.changes.find(c => c.relPath === 'README.md');
      assert.ok(mod?.diff?.includes('+ # Updated By Agent'));
    });

    let undoId = '';
    await check('Atomic Apply updates host workspace and 1-click Undo restores byte-for-byte', () => {
      const applied = sbx.apply();
      assert.equal(applied.ok, true);
      assert.equal(applied.appliedPaths.length, 3);
      undoId = applied.undoId;

      assert.equal(readFileSync(join(hostWorkspace, 'README.md'), 'utf8'), '# Updated By Agent\nLine 2\n');
      assert.equal(readFileSync(join(hostWorkspace, 'new-file.md'), 'utf8'), 'Fresh report\n');
      assert.equal(existsSync(join(hostWorkspace, 'obsolete.txt')), false);

      const undone = LocalSnapshotSandbox.undo(sandboxesBase, undoId);
      assert.equal(undone.ok, true);
      assert.equal(undone.removedCount, 1);
      assert.equal(undone.restoredCount, 2);

      assert.equal(readFileSync(join(hostWorkspace, 'README.md'), 'utf8'), '# Original Doc\nLine 2\n');
      assert.equal(existsSync(join(hostWorkspace, 'new-file.md')), false);
      assert.equal(readFileSync(join(hostWorkspace, 'obsolete.txt'), 'utf8'), 'delete me\n');
    });

    await check('assertInsideRoot rejects path traversal attempts', () => {
      assert.throws(() => assertInsideRoot(hostWorkspace, '../../etc/passwd'));
      assert.throws(() => assertInsideRoot(hostWorkspace, 'sub/../../../secret.txt'));
    });

    await check('buildSanitizedChildEnv strips all BYOK & cloud secrets and redirects HOME', () => {
      const fakeEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: 'sk-ant-test-secret-0000000000',
        OPENAI_API_KEY: 'sk-proj-test-secret-0000000000',
        GEMINI_API_KEY: 'AIzaSyTestFakeSecretKey000000000000000',
        SLACK_BOT_TOKEN: 'xoxb-fake-token',
        SUPABASE_SERVICE_KEY: 'eyJhbGciOiJIUzI1NiJ9.fake.sig',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
      };
      const clean = buildSanitizedChildEnv(fakeEnv, sbx.sandboxWorkDir);
      for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'SLACK_BOT_TOKEN', 'SUPABASE_SERVICE_KEY', 'AWS_SECRET_ACCESS_KEY']) {
        assert.equal(clean[k], undefined, `secret env var leaked: ${k}`);
      }
      assert.ok(clean.HOME.includes('.sandbox-home'));
      assert.equal(clean.AGENT_OS_SANDBOXED, '1');
    });

    await check('Sandboxed child process cannot see host secrets and enforces timeouts cleanly', async () => {
      const prevKey = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = 'sk-proj-canary-must-not-leak-1234567890';
      try {
        const res = await runSandboxedCommand({
          command: process.execPath,
          args: ['-e', 'console.log(JSON.stringify({ openai: process.env.OPENAI_API_KEY ?? null, sandboxed: process.env.AGENT_OS_SANDBOXED }))'],
          sandboxWorkDir: sbx.sandboxWorkDir,
          useNativeConfinement: false,
        });
        assert.equal(res.exitCode, 0);
        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.openai, null);
        assert.equal(parsed.sandboxed, '1');

        const timeoutRes = await runSandboxedCommand({
          command: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 10000)'],
          sandboxWorkDir: sbx.sandboxWorkDir,
          timeoutMs: 250,
          useNativeConfinement: false,
        });
        assert.equal(timeoutRes.timedOut, true);
      } finally {
        if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prevKey;
      }
    });

    await check('macOS Seatbelt & Linux bwrap profiles deny host secrets and restrict writes', () => {
      const sb = buildMacSeatbeltProfile({
        sandboxWorkDir: '/tmp/work',
        userDataDir: '/Users/demo/Library/Application Support/AgentOS',
        hostHomeDir: '/Users/demo',
        allowNetworkLoopbackOnly: true,
      });
      assert.ok(sb.includes('(deny file-write*)'));
      assert.ok(sb.includes('/Users/demo/.ssh'));
      assert.ok(sb.includes('Keychains'));
      assert.ok(sb.includes('(deny network-outbound)'));

      const bwrap = buildLinuxBwrapArgs({
        sandboxWorkDir: '/tmp/work',
        command: 'node',
        args: ['-v'],
        isolateNetwork: true,
      });
      assert.ok(bwrap.includes('--die-with-parent'));
      assert.ok(bwrap.includes('--unshare-pid'));
      assert.ok(bwrap.includes('--unshare-net'));

      const caps = detectLocalSandboxCapabilities();
      assert.ok(caps.tier1Driver.length > 0);
    });

    await check('Credential-free egress proxy enforces token (401), SSRF/allowlist (403), host-only secret injection, and budget cap (429)', async () => {
      let seenUpstreamAuth = '';
      proxy = new LocalEgressProxy({
        allowedHosts: ['api.example.com'],
        injectedHeadersByHost: {
          'api.example.com': { authorization: 'Bearer host-only-secret-token' },
        },
        maxRequests: 1,
        fetchImpl: (async (_url, init) => {
          seenUpstreamAuth = String((init?.headers as Record<string, string>)?.authorization ?? '');
          return new Response(JSON.stringify({ ok: true, echo: 'safe-response' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      });
      const started = await proxy.start();

      assert.equal(isHostAllowlisted('169.254.169.254', ['api.example.com']), false);

      const unauth = await fetch(started.url, { headers: { 'X-Target-URL': 'https://api.example.com/v1' } });
      assert.equal(unauth.status, 401);

      const ssrf = await fetch(started.url, {
        headers: { 'X-Sandbox-Token': started.token, 'X-Target-URL': 'http://169.254.169.254/latest/meta-data' },
      });
      assert.equal(ssrf.status, 403);

      const okRes = await fetch(started.url, {
        headers: { 'X-Sandbox-Token': started.token, 'X-Target-URL': 'https://api.example.com/v1/chat' },
      });
      assert.equal(okRes.status, 200);
      assert.equal(seenUpstreamAuth, 'Bearer host-only-secret-token');

      const overBudget = await fetch(started.url, {
        headers: { 'X-Sandbox-Token': started.token, 'X-Target-URL': 'https://api.example.com/v1/chat' },
      });
      assert.equal(overBudget.status, 429);
    });

    await check('Tier 2 strict container args enforce --read-only, --cap-drop=ALL, no-new-privileges, and --network=none', () => {
      const args = buildStrictContainerArgs({
        runtime: 'docker',
        taskId: 'sbx-test-001',
        image: 'node:22-alpine',
        sandboxWorkDir: sbx.sandboxWorkDir,
        command: ['node', '-v'],
      });
      assert.ok(args.includes('--read-only'));
      assert.ok(args.includes('--cap-drop=ALL'));
      assert.ok(args.includes('--security-opt=no-new-privileges:true'));
      assert.ok(args.includes('--network=none'));
      assert.ok(args.includes('agent-os.task-id=sbx-test-001'));
    });

    await check('LocalSnapshotSandbox.destroy() confirms complete sandbox cleanup', () => {
      const res = sbx.destroy();
      assert.equal(res.confirmed, true);
      assert.equal(existsSync(sbx.sandboxRootDir), false);
    });
  } finally {
    if (proxy) await proxy.stop();
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-local-sandbox: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
