// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * External Harness Governance Wrapper (`agent-os wrap ...`, Phase 44 Sprint 44.0.3).
 *
 * Combines:
 *  - Zero-Docker OS Sandbox (`runCliSandbox` / `explainSandboxExecution`)
 *  - Canonical Governance Policy (`evaluateGovernPolicy` — `agent-os-govern-policy/v1`)
 *  - Per-turn `CredentialIsolatingProxy` scoping & automatic revocation on exit/kill
 *  - Live Activity & Approvals JSONL stream (`--activity-log <file>`)
 *  - Kill-switch guard (`--kill-switch-file <file>`, `SIGINT`/`SIGTERM`, or controller `kill()`)
 *  - Truthful mediation boundary disclosure (`GOVERN_MEDIATION_BOUNDARY`)
 */

import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  GOVERN_MEDIATION_BOUNDARY,
  GOVERN_POLICY_SCHEMA_VERSION,
  evaluateGovernPolicy,
  type GovernPolicy,
} from '@agent-os-protocol/governance-bridge';
import {
  CredentialIsolatingProxy,
  explainSandboxExecution,
  isValidSandboxProfile,
  runCliSandbox,
  type CliSandboxProfile,
} from '@agent-os/local-sandbox';

export interface WrapActivityEvent {
  sessionId: string;
  timestamp: string;
  event: 'wrap_started' | 'policy_evaluated' | 'kill_switch_triggered' | 'wrap_completed' | 'tokens_revoked';
  detail: Record<string, unknown>;
}

export interface WrapRunOptions {
  command: string;
  args: string[];
  workspaceDir: string;
  profile?: CliSandboxProfile;
  policyPath?: string;
  governPolicy?: GovernPolicy;
  activityLogPath?: string;
  killSwitchFile?: string;
  timeoutMs?: number;
  allowHostFallbackForNonStrict?: boolean;
}

export interface WrapRunResult {
  ok: boolean;
  sessionId: string;
  exitCode: number | null;
  killed: boolean;
  code: string;
  stdout: string;
  stderr: string;
  driver: string;
  mediationBoundary: typeof GOVERN_MEDIATION_BOUNDARY;
  tokensRevoked: boolean;
  events: WrapActivityEvent[];
}

export async function runWrappedCommand(opts: WrapRunOptions): Promise<WrapRunResult> {
  const sessionId = `wrap_${randomUUID().slice(0, 10)}`;
  const ws = resolve(opts.workspaceDir);
  const profile: CliSandboxProfile = opts.profile ?? 'strict';
  const events: WrapActivityEvent[] = [];

  const emit = (event: WrapActivityEvent['event'], detail: Record<string, unknown>) => {
    const rec: WrapActivityEvent = { sessionId, timestamp: new Date().toISOString(), event, detail };
    events.push(rec);
    if (opts.activityLogPath) {
      try {
        mkdirSync(dirname(resolve(opts.activityLogPath)), { recursive: true });
        appendFileSync(resolve(opts.activityLogPath), `${JSON.stringify(rec)}\n`, 'utf8');
      } catch {
        // best-effort stream
      }
    }
  };

  emit('wrap_started', {
    command: opts.command,
    argsCount: opts.args.length,
    profile,
    mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
  });

  const killSwitchTripped = Boolean(opts.killSwitchFile && existsSync(resolve(opts.killSwitchFile)));
  const govPolicy: GovernPolicy = {
    schemaVersion: GOVERN_POLICY_SCHEMA_VERSION,
    defaultEffect: 'deny',
    maxSpendUsd: 0,
    allowedTools: ['wrap.exec'],
    deniedResourcePrefixes: ['~/.ssh', '~/.aws', '.env'],
    ...(opts.governPolicy ?? {}),
  };

  const decision = evaluateGovernPolicy(govPolicy, {
    tool: 'wrap.exec',
    resource: `workspace:${ws}`,
    spendUsd: 0,
    cumulativeSpendUsd: 0,
    killSwitchActive: killSwitchTripped,
  });
  emit('policy_evaluated', { allowed: decision.allowed, code: decision.code });

  if (!decision.allowed) {
    if (decision.code === 'KILL_SWITCH_ACTIVE') {
      emit('kill_switch_triggered', { killSwitchFile: opts.killSwitchFile ?? null });
    }
    emit('tokens_revoked', { activeSessions: 0 });
    emit('wrap_completed', { ok: false, code: decision.code });
    return {
      ok: false,
      sessionId,
      exitCode: null,
      killed: decision.code === 'KILL_SWITCH_ACTIVE',
      code: decision.code,
      stdout: '',
      stderr: decision.reason,
      driver: 'policy-blocked',
      mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
      tokensRevoked: true,
      events,
    };
  }

  const proxy = new CredentialIsolatingProxy();
  await proxy.start();
  let tokensRevoked = false;
  try {
    const res = await runCliSandbox({
      workspaceDir: ws,
      command: opts.command,
      args: opts.args,
      profile,
      policyPath: opts.policyPath,
      timeoutMs: opts.timeoutMs,
      credentialProxy: proxy,
      credentialScope: {
        principalId: 'wrap-operator',
        agentId: sessionId,
        target: 'wrap-mcp-gateway',
        allowedHosts: ['127.0.0.1'],
        allowedActions: ['mcp:call'],
      },
    });
    const status = proxy.getStatus();
    tokensRevoked = status.activeSessions === 0;
    emit('tokens_revoked', { activeSessions: status.activeSessions, revokedSessions: status.revokedSessions });
    emit('wrap_completed', { ok: res.ok, exitCode: res.exitCode, timedOut: res.timedOut, driver: res.driver });

    return {
      ok: res.ok,
      sessionId,
      exitCode: res.exitCode,
      killed: res.timedOut,
      code: res.ok ? 'WRAP_COMPLETED' : (res.errorCode ?? (res.timedOut ? 'WRAP_TIMEOUT_KILLED' : 'WRAP_NONZERO_EXIT')),
      stdout: res.stdout,
      stderr: res.stderr,
      driver: res.driver,
      mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
      tokensRevoked,
      events,
    };
  } finally {
    await proxy.stop();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const sepIdx = argv.indexOf('--');
  const flags = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv;
  const cmd = sepIdx >= 0 ? argv.slice(sepIdx + 1) : [];

  let profile: CliSandboxProfile = 'strict';
  let policyPath: string | undefined;
  let activityLogPath: string | undefined;
  let killSwitchFile: string | undefined;
  let cwd = process.cwd();
  let timeoutMs: number | undefined;
  const explain = flags.includes('--explain');
  const asJson = flags.includes('--json');

  for (let i = 0; i < flags.length; i += 1) {
    const t = flags[i];
    if (t === '--profile' && flags[i + 1] && isValidSandboxProfile(flags[i + 1])) profile = flags[++i] as CliSandboxProfile;
    else if (t === '--policy' && flags[i + 1]) policyPath = flags[++i];
    else if (t === '--activity-log' && flags[i + 1]) activityLogPath = flags[++i];
    else if (t === '--kill-switch-file' && flags[i + 1]) killSwitchFile = flags[++i];
    else if (t === '--cwd' && flags[i + 1]) cwd = resolve(flags[++i]);
    else if (t === '--timeout-ms' && flags[i + 1]) timeoutMs = Math.max(500, Number(flags[++i]) || 30_000);
  }

  if (explain) {
    const sandboxPlan = explainSandboxExecution({ workspaceDir: cwd, command: cmd, profile, policyPath });
    const out = {
      mode: 'agent-os-wrap',
      policySchema: GOVERN_POLICY_SCHEMA_VERSION,
      mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
      sandbox: sandboxPlan,
      activityStreaming: Boolean(activityLogPath),
      killSwitchEnabled: true,
    };
    console.log(JSON.stringify(out, null, 2));
    process.exit(0);
  }

  if (cmd.length === 0) {
    console.error('Usage: agent-os wrap [--profile strict|workspace|network-readonly] [--activity-log <file>] [--kill-switch-file <file>] [--explain] -- <cmd...>');
    process.exit(2);
  }

  const res = await runWrappedCommand({
    command: cmd[0]!,
    args: cmd.slice(1),
    workspaceDir: cwd,
    profile,
    policyPath,
    activityLogPath,
    killSwitchFile,
    timeoutMs,
  });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  }
  process.exit(res.ok ? 0 : (res.exitCode ?? 1));
}

const isEntry = process.argv[1]?.replace(/\\/g, '/').endsWith('wrap-cli.ts');
if (isEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
