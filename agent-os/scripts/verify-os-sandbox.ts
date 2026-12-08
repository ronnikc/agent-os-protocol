// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 15.4.0 (`AO-15E`) Verification Gate — Rootless Cross-Platform OS Process Sandbox Tier.
 *
 * Verifies:
 *  1. macOS Seatbelt (`sandbox-exec`) SBPL profile grants RW strictly inside workspace + temp dir,
 *     denies ~/.ssh, ~/.aws, Keychains, and Concordium local vaults, and toggles network per mandate.
 *  2. Linux rootless `bubblewrap` (`bwrap`) argv scopes bind mount to workspace root, isolates PID/tmpfs,
 *     toggles `--unshare-net` when network is denied, and strips host secrets from child env.
 *  3. Windows Job Object + Restricted Token specification enforces KILL_ON_JOB_CLOSE, bounded
 *     memory/process limits, and strips secret env vars (API keys, Concordium seeds, AWS tokens).
 *  4. Fail-closed `os-native-strict` rejects missing native backend with `OS_SANDBOX_BACKEND_UNAVAILABLE`
 *     and actionable OS install guidance (never silently downgrading); `agent-os doctor --json`
 *     surfaces active sandbox isolation tier cleanly.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildLinuxBubblewrapArgs,
  buildMacOsSeatbeltProfile,
  buildWindowsJobSandboxSpec,
  probeOsSandboxCapabilities,
  resolveOsSandboxExecution,
  sanitizeSandboxEnvironment,
} from '@agent-os/adapters';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

let passed = 0;

function runCheck(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

console.log('verify-os-sandbox — Sprint 15.4.0 Rootless Cross-Platform OS Process Sandbox\n');

// Check 1: macOS Seatbelt profile generation & network toggle
runCheck('Check 1: macOS Seatbelt profile denies SSH/AWS/Keychain/vaults & toggles network', () => {
  const offlinePlan = resolveOsSandboxExecution({
    workspaceRoot: '/Users/dev/workspace/demo',
    tempDir: '/tmp/agent-os-demo',
    command: 'node',
    args: ['-v'],
    tier: 'os-native-strict',
    allowNetwork: false,
    platform: 'darwin',
    probeOverride: { nativeAvailable: true, binaryPath: '/usr/bin/sandbox-exec' },
    env: {
      PATH: '/usr/bin:/bin',
      OPENAI_API_KEY: 'sk-test-secret-should-strip',
      CONCORDIUM_SEED: 'abandon abandon abandon',
    },
  });

  assert.equal(offlinePlan.ok, true);
  assert.equal(offlinePlan.backend, 'macos-seatbelt');
  assert.equal(offlinePlan.rootless, true);
  assert.equal(offlinePlan.executable, '/usr/bin/sandbox-exec');
  assert.ok(offlinePlan.seatbeltProfile, 'Seatbelt profile must be generated');
  assert.ok(offlinePlan.seatbeltProfile.includes('(deny default)'));
  assert.ok(offlinePlan.seatbeltProfile.includes('/.ssh(/|$)'));
  assert.ok(offlinePlan.seatbeltProfile.includes('/.aws(/|$)'));
  assert.ok(offlinePlan.seatbeltProfile.includes('/Library/Keychains(/|$)'));
  assert.ok(offlinePlan.seatbeltProfile.includes('/local-wallet.vault.json(/|$)'));
  assert.ok(offlinePlan.seatbeltProfile.includes('(subpath "/Users/dev/workspace/demo")'));
  assert.ok(offlinePlan.seatbeltProfile.includes('(deny network*)'));
  assert.equal(offlinePlan.env.OPENAI_API_KEY, undefined, 'OPENAI_API_KEY must be stripped');
  assert.equal(offlinePlan.env.CONCORDIUM_SEED, undefined, 'CONCORDIUM_SEED must be stripped');

  const onlineProfile = buildMacOsSeatbeltProfile({
    workspaceRoot: '/Users/dev/workspace/demo',
    tempDir: '/tmp/agent-os-demo',
    allowNetwork: true,
  });
  assert.ok(onlineProfile.includes('(allow network*)'));
  assert.ok(!onlineProfile.includes('(deny network*)'));
});

// Check 2: Linux rootless bubblewrap (bwrap) argv construction
runCheck('Check 2: Linux rootless bubblewrap scopes workspace bind & unshares network', () => {
  const plan = resolveOsSandboxExecution({
    workspaceRoot: '/home/dev/project',
    command: 'npm',
    args: ['test'],
    tier: 'os-native-strict',
    allowNetwork: false,
    platform: 'linux',
    probeOverride: { nativeAvailable: true, binaryPath: '/usr/bin/bwrap' },
    env: {
      PATH: '/usr/bin:/bin',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
    },
  });

  assert.equal(plan.ok, true);
  assert.equal(plan.backend, 'linux-bubblewrap');
  assert.equal(plan.rootless, true);
  assert.equal(plan.executable, '/usr/bin/bwrap');
  assert.ok(plan.args.includes('--unshare-pid'));
  assert.ok(plan.args.includes('--die-with-parent'));
  assert.ok(plan.args.includes('--unshare-net'));
  assert.ok(plan.args.includes('--tmpfs'));
  const bindIdx = plan.args.indexOf('--bind');
  assert.ok(bindIdx >= 0);
  assert.equal(plan.args[bindIdx + 1], '/home/dev/project');
  assert.equal(plan.args[bindIdx + 2], '/home/dev/project');
  assert.equal(plan.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(plan.env.AWS_SECRET_ACCESS_KEY, undefined);

  const onlineArgs = buildLinuxBubblewrapArgs({
    workspaceRoot: '/home/dev/project',
    command: 'npm',
    args: ['test'],
    allowNetwork: true,
  });
  assert.ok(!onlineArgs.includes('--unshare-net'));
  assert.ok(onlineArgs.includes('/etc/resolv.conf'));
});

// Check 3: Windows Job Object + Restricted Token spec & secret env sanitization
runCheck('Check 3: Windows Job Object + Restricted Token spec & secret env sanitization', () => {
  const plan = resolveOsSandboxExecution({
    workspaceRoot: 'C:\\Workspaces\\demo-app',
    command: 'node',
    args: ['index.mjs'],
    tier: 'os-native-strict',
    allowNetwork: false,
    memoryLimitMb: 512,
    maxProcesses: 8,
    platform: 'win32',
    probeOverride: { nativeAvailable: true, binaryPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' },
    env: {
      PATH: 'C:\\Windows\\System32',
      GITHUB_TOKEN: 'ghp_secret_token',
      AGENT_OS_WALLET_PASS: 'vault-passphrase',
    },
  });

  assert.equal(plan.ok, true);
  assert.equal(plan.backend, 'windows-job-object');
  assert.equal(plan.rootless, true);
  assert.ok(plan.windowsJobSpec, 'windowsJobSpec must be populated');
  assert.equal(plan.windowsJobSpec.killOnJobClose, true);
  assert.equal(plan.windowsJobSpec.restrictedToken, true);
  assert.equal(plan.windowsJobSpec.memoryLimitBytes, 512 * 1024 * 1024);
  assert.equal(plan.windowsJobSpec.activeProcessLimit, 8);
  assert.equal(plan.windowsJobSpec.networkPolicy, 'deny');
  assert.equal(plan.env.AGENT_OS_WIN_JOB_KILL_ON_CLOSE, '1');
  assert.equal(plan.env.AGENT_OS_WIN_RESTRICTED_TOKEN, '1');
  assert.equal(plan.env.GITHUB_TOKEN, undefined);
  assert.equal(plan.env.AGENT_OS_WALLET_PASS, undefined);

  // Verify clamping & env sanitization directly
  const clamped = buildWindowsJobSandboxSpec({
    workspaceRoot: 'C:\\Workspaces\\demo-app',
    allowNetwork: true,
    memoryLimitMb: 1,
    maxProcesses: 0,
  });
  assert.equal(clamped.memoryLimitBytes, 64 * 1024 * 1024);
  assert.equal(clamped.activeProcessLimit, 1);

  const sanitized = sanitizeSandboxEnvironment(
    { PATH: '/usr/bin', GEMINI_API_KEY: 'AIzaSecret', CUSTOM_UNSAFE: 'nope' },
    '/tmp/ws',
    '/tmp',
  );
  assert.equal(sanitized.env.GEMINI_API_KEY, undefined);
  assert.equal(sanitized.env.CUSTOM_UNSAFE, undefined);
  assert.ok(sanitized.strippedKeys.includes('GEMINI_API_KEY'));

  // Verify Tauri Desktop Rust os_sandbox module is wired cleanly
  const rustSandboxPath = resolve(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'src', 'os_sandbox.rs');
  assert.equal(existsSync(rustSandboxPath), true, 'apps/desktop/src-tauri/src/os_sandbox.rs must exist');
  const rustSrc = readFileSync(rustSandboxPath, 'utf8');
  assert.ok(rustSrc.includes('build_macos_seatbelt_profile'));
  assert.ok(rustSrc.includes('build_linux_bwrap_args'));
  assert.ok(rustSrc.includes('build_windows_job_limits'));
});

// Check 4: Fail-closed os-native-strict rejection & doctor diagnostics
runCheck('Check 4: Fail-closed os-native-strict rejects missing backend & doctor surfaces tier', () => {
  const strictMissing = resolveOsSandboxExecution({
    workspaceRoot: '/home/dev/project',
    command: 'node',
    args: ['-v'],
    tier: 'os-native-strict',
    platform: 'linux',
    probeOverride: { nativeAvailable: false },
  });
  assert.equal(strictMissing.ok, false, 'os-native-strict must fail closed when backend is missing');
  assert.equal(strictMissing.errorCode, 'OS_SANDBOX_BACKEND_UNAVAILABLE');
  assert.ok(strictMissing.installGuidance.some((line) => line.includes('bubblewrap')));

  const softFallback = resolveOsSandboxExecution({
    workspaceRoot: '/home/dev/project',
    command: 'node',
    args: ['-v'],
    tier: 'os-native',
    platform: 'linux',
    probeOverride: { nativeAvailable: false },
  });
  assert.equal(softFallback.ok, true);
  assert.equal(softFallback.effectiveTier, 'snapshot');
  assert.equal(softFallback.backend, 'snapshot-fallback');

  const caps = probeOsSandboxCapabilities({ platform: 'linux', probeOverride: { nativeAvailable: false } });
  assert.equal(caps.rootless, true);
  assert.equal(caps.nativeBackend, 'linux-bubblewrap');
  assert.ok(caps.installGuidance.length > 0);

  // Verify CLI `agent-os doctor --json --no-local-probe` surfaces sandbox diagnostics
  const doctorOut = execFileSync(
    process.execPath,
    [resolve(REPO_ROOT, 'bin', 'agent-os.mjs'), 'doctor', '--json', '--no-local-probe'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 20_000 },
  );
  const doctorJson = JSON.parse(doctorOut) as { sandbox?: { activeTier?: string; rootless?: boolean; nativeBackend?: string } };
  assert.ok(doctorJson.sandbox, 'doctor --json must include sandbox capabilities');
  assert.equal(doctorJson.sandbox.rootless, true);
  assert.ok(
    ['snapshot', 'os-native', 'os-native-strict', 'container'].includes(String(doctorJson.sandbox.activeTier)),
    'sandbox.activeTier must be a valid SandboxTier',
  );
});

console.log(`\nPASS: verify-os-sandbox (${passed}/4 checks passed)`);
