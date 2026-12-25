// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * One-Command Zero-Docker OS Sandbox CLI (`agent-os sandbox ...`, Phase 44 Sprint 44.0.2).
 *
 * Usage:
 *   agent-os sandbox [--profile strict|workspace|network-readonly]
 *                    [--policy .agent-os/sandbox-policy.json]
 *                    [--cwd <dir>]
 *                    [--timeout-ms <n>]
 *                    [--explain] [--json]
 *                    -- <cmd...>
 */

import { resolve } from 'node:path';
import {
  explainSandboxExecution,
  isValidSandboxProfile,
  runCliSandbox,
  type CliSandboxProfile,
} from '@agent-os/local-sandbox';

function parseSandboxCliArgs(argv: string[]): {
  profile?: CliSandboxProfile;
  policyPath?: string;
  cwd: string;
  timeoutMs?: number;
  explain: boolean;
  asJson: boolean;
  windowsDriver?: 'auto' | 'appcontainer' | 'container' | 'wsl2';
  command: string[];
} {
  const sepIdx = argv.indexOf('--');
  const flags = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv;
  const command = sepIdx >= 0 ? argv.slice(sepIdx + 1) : [];

  let profile: CliSandboxProfile | undefined;
  let policyPath: string | undefined;
  let cwd = process.cwd();
  let timeoutMs: number | undefined;
  let explain = false;
  let asJson = false;
  let windowsDriver: 'auto' | 'appcontainer' | 'container' | 'wsl2' | undefined;

  for (let i = 0; i < flags.length; i += 1) {
    const tok = flags[i];
    if (tok === '--profile' && flags[i + 1]) {
      const val = flags[++i];
      if (!isValidSandboxProfile(val)) {
        throw new Error(`Invalid --profile "${val}". Expected strict | workspace | network-readonly.`);
      }
      profile = val;
    } else if (tok === '--policy' && flags[i + 1]) {
      policyPath = flags[++i];
    } else if (tok === '--cwd' && flags[i + 1]) {
      cwd = resolve(flags[++i]);
    } else if (tok === '--timeout-ms' && flags[i + 1]) {
      timeoutMs = Math.max(1_000, Number(flags[++i]) || 30_000);
    } else if (tok === '--windows-driver' && flags[i + 1]) {
      const val = flags[++i];
      if (val === 'auto' || val === 'appcontainer' || val === 'container' || val === 'wsl2') {
        windowsDriver = val;
      }
    } else if (tok === '--explain') {
      explain = true;
    } else if (tok === '--json') {
      asJson = true;
    }
  }

  return { profile, policyPath, cwd, timeoutMs, explain, asJson, windowsDriver, command };
}

async function main(): Promise<void> {
  const opts = parseSandboxCliArgs(process.argv.slice(2));
  if (opts.explain) {
    const plan = explainSandboxExecution({
      workspaceDir: opts.cwd,
      command: opts.command,
      profile: opts.profile,
      policyPath: opts.policyPath,
    });
    if (opts.asJson) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(`Agent OS Sandbox Plan (--explain)\n`);
      console.log(`  Platform / Driver:   ${plan.platform} / ${plan.driver} (enforceable=${plan.enforceable})`);
      console.log(`  Profile / Network:   ${plan.profile} / ${plan.networkMode}`);
      console.log(`  Workspace:           ${plan.workspaceDir}`);
      console.log(`  Writable Paths:      ${plan.writablePaths.join(', ') || '(read-only)'}`);
      console.log(`  Masked Secrets:      ${plan.maskedSecrets.join(', ') || '(none detected in workspace)'}`);
      console.log(`  Denied Host Reads:   ${plan.deniedReadPaths.join(', ')}`);
      console.log(`  Allowed Domains:     ${plan.allowedNetworkDomains.join(', ') || '(none — egress denied)'}`);
      console.log(`  Child Inheritance:   recursive=${plan.recursiveChildInheritance} · proxy=${plan.credentialProxyEnabled}`);
      console.log(`  Boundaries:          read=${plan.guarantees.filesystemReadConfined} write=${plan.guarantees.filesystemWriteConfined} egress=${plan.guarantees.networkEgressConfined} treeKill=${plan.guarantees.processTreeKillGuaranteed} envScrub=${plan.guarantees.credentialEnvScrubbed}`);
      console.log(`  Detail:              ${plan.detail}`);
    }
    process.exit(0);
  }

  if (opts.command.length === 0) {
    console.error('Usage: agent-os sandbox [--profile strict|workspace|network-readonly] [--policy <file>] [--explain] -- <cmd...>');
    process.exit(2);
  }

  const res = await runCliSandbox({
    workspaceDir: opts.cwd,
    command: opts.command[0]!,
    args: opts.command.slice(1),
    profile: opts.profile,
    policyPath: opts.policyPath,
    timeoutMs: opts.timeoutMs,
    windowsDriver: opts.windowsDriver,
  });

  if (opts.asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  }
  process.exit(res.ok ? 0 : (res.exitCode ?? 1));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
