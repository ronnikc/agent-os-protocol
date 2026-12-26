// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * External Harness Governance Wrapper (`agent-os wrap ...`, Phase 44 Sprint 44.0.3 + 44.0.5).
 *
 * Combines:
 *  - Zero-Docker OS Sandbox (`runCliSandbox` / `explainSandboxExecution`) with live `AbortSignal` tree kill
 *  - Live Embedded Governed MCP Gateway (`POST /mcp` JSON-RPC 2.0) enforcing `evaluateGovernPolicy`,
 *    atomic `GovernBudgetLedger`, real cryptographic `DecisionReceipt` verification against trusted
 *    signer keys, and zero side effects on denied calls
 *  - Per-turn `CredentialIsolatingProxy` scoping & immediate revocation on exit/kill-switch/signal
 *  - Live running Kill-Switch Monitor (`--kill-switch-file <file>` watched continuously during execution),
 *    plus `SIGINT`/`SIGTERM` and programmatic `AbortSignal` handlers terminating the child process tree
 *  - Structured JSONL Activity & Approvals event stream (`--activity-log <file>`)
 *  - Explicit truthful mediation boundary disclosure (`GOVERN_MEDIATION_BOUNDARY`)
 */

import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual, type KeyObject } from 'node:crypto';
import {
  GOVERN_MEDIATION_BOUNDARY,
  GOVERN_POLICY_SCHEMA_VERSION,
  GovernBudgetLedger,
  evaluateGovernPolicy,
  govern,
  type GovernPolicy,
} from '@agent-os-protocol/governance-bridge';
import {
  CredentialIsolatingProxy,
  explainSandboxExecution,
  isValidSandboxProfile,
  runCliSandbox,
  type CliSandboxProfile,
} from '@agent-os/local-sandbox';
import type { DecisionReceipt } from '@agent-os-protocol/protocol-core';

export interface WrapActivityEvent {
  sessionId: string;
  timestamp: string;
  event:
    | 'wrap_started'
    | 'mcp_gateway_started'
    | 'policy_evaluated'
    | 'mcp_tool_evaluated'
    | 'approval_required'
    | 'kill_switch_triggered'
    | 'tokens_revoked'
    | 'wrap_completed';
  detail: Record<string, unknown>;
}

export type WrapMcpToolHandler = (args: Record<string, unknown>) => Promise<unknown> | unknown;

export interface WrapMcpGatewayHandle {
  url: string;
  token: string;
  revoke(): void;
  close(): Promise<void>;
  isRevoked(): boolean;
  getSpentUsd(): number;
}

export interface WrapRunOptions {
  command: string;
  args: string[];
  workspaceDir: string;
  profile?: CliSandboxProfile;
  policyPath?: string;
  governPolicy?: GovernPolicy;
  /** Trusted signer keys for live MCP approval-gated tool calls (NEVER synthetic booleans). */
  trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
  /** Optional MCP tool handlers exposed through the embedded governed MCP gateway. */
  mcpTools?: Record<string, WrapMcpToolHandler>;
  /** Callback notified once the live MCP gateway & child session are active (useful for testing/integration). */
  onGatewayReady?: (gateway: { url: string; token: string; sessionId: string; abort: () => void }) => void;
  activityLogPath?: string;
  killSwitchFile?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WrapRunResult {
  ok: boolean;
  sessionId: string;
  exitCode: number | null;
  killed: boolean;
  killReason?: 'kill_switch_file' | 'signal' | 'timeout' | 'abort';
  code: string;
  stdout: string;
  stderr: string;
  driver: string;
  mcpGatewayUrl?: string;
  mediationBoundary: typeof GOVERN_MEDIATION_BOUNDARY;
  tokensRevoked: boolean;
  events: WrapActivityEvent[];
}

function safeTokenEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Starts a live loopback Governed MCP Gateway enforcing `govern()` (policy, atomic micro-USD
 * ledger, cryptographic DecisionReceipt verification, and live kill-switch revocation) on every
 * JSON-RPC 2.0 `tools/call` invocation.
 */
export async function startWrapMcpGateway(params: {
  sessionId: string;
  policy: GovernPolicy;
  trustedPublicKeys?: ReadonlyArray<KeyObject | string>;
  tools?: Record<string, WrapMcpToolHandler>;
  emit: (event: WrapActivityEvent['event'], detail: Record<string, unknown>) => void;
}): Promise<WrapMcpGatewayHandle> {
  const token = `aoswrap_${randomBytes(24).toString('hex')}`;
  const cap = typeof params.policy.maxSpendUsd === 'number' && Number.isFinite(params.policy.maxSpendUsd) && params.policy.maxSpendUsd >= 0
    ? params.policy.maxSpendUsd
    : 0;
  const ledger = new GovernBudgetLedger({ maxSpendUsd: cap, scope: 'shared' });
  const tools = params.tools ?? {
    'workspace.echo': (args) => ({ echoed: args }),
  };

  // Wrap EVERY registered MCP tool with real 2-line fail-closed `govern()` sharing the atomic ledger
  const wrappedTools = new Map<string, ReturnType<typeof govern>>();
  for (const [name, fn] of Object.entries(tools)) {
    wrappedTools.set(
      name,
      govern(fn, {
        toolName: name,
        policy: params.policy,
        scopeId: params.sessionId,
        trustedPublicKeys: params.trustedPublicKeys,
        budgetLedger: ledger,
      }),
    );
  }

  let revoked = false;
  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    const raw = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(raw);
  };

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // Verify loopback Host header (prevents DNS rebinding against local MCP gateway)
    const hostHdr = String(req.headers.host ?? '').toLowerCase();
    if (hostHdr && !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(hostHdr)) {
      sendJson(res, 403, { error: 'Non-loopback Host header refused.', code: 'WRAP_HOST_FORBIDDEN' });
      return;
    }
    if (req.method !== 'POST' || (req.url || '') !== '/mcp') {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const auth = String(req.headers.authorization ?? '');
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (revoked || ledger.isRevoked()) {
      sendJson(res, 403, { error: 'Session token revoked by kill switch or teardown.', code: 'KILL_SWITCH_ACTIVE' });
      return;
    }
    if (!safeTokenEqual(bearer, token)) {
      sendJson(res, 401, { error: 'Invalid or missing wrap MCP bearer token.', code: 'WRAP_TOKEN_INVALID' });
      return;
    }
    const MAX_MCP_BODY = 64 * 1024;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const c of req) {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      totalBytes += buf.length;
      if (totalBytes > MAX_MCP_BODY) {
        sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body exceeds 64 KiB limit.' } });
        return;
      }
      chunks.push(buf);
    }
    let body: { id?: string | number; method?: string; params?: Record<string, unknown> };
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const rpcId = body.id ?? null;
    if (body.method === 'initialize') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          protocolVersion: '2025-03-26',
          serverInfo: { name: 'agent-os-wrap-mcp-gateway', version: '6.6.0' },
          mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
        },
      });
      return;
    }
    if (body.method === 'tools/list') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpcId,
        result: { tools: [...wrappedTools.keys()].map((name) => ({ name })) },
      });
      return;
    }
    if (body.method === 'tools/call') {
      const p = body.params ?? {};
      const toolName = String(p.name ?? '').trim();
      const args = (p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments))
        ? (p.arguments as Record<string, unknown>)
        : {};
      const resource = typeof p.resource === 'string' ? p.resource : `mcp:${toolName}`;
      if (p.spendUsd !== undefined && (typeof p.spendUsd !== 'number' || !Number.isFinite(p.spendUsd) || p.spendUsd < 0)) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32602, message: 'spendUsd must be a finite non-negative number.', data: { code: 'INVALID_SPEND_AMOUNT' } },
        });
        return;
      }
      const spendUsd = typeof p.spendUsd === 'number' ? p.spendUsd : 0;
      const decisionReceipt = (p.decisionReceipt ?? p.decision_receipt) as DecisionReceipt | undefined;

      const handler = wrappedTools.get(toolName);
      if (!handler) {
        // Still evaluate policy so unknown tools are logged and fail closed cleanly!
        const dec = evaluateGovernPolicy(params.policy, {
          tool: toolName,
          resource,
          spendUsd,
          cumulativeSpendUsd: ledger.getCommittedAndReservedUsd(),
          killSwitchActive: revoked || ledger.isRevoked(),
        });
        params.emit('mcp_tool_evaluated', { tool: toolName, resource, allowed: false, code: dec.allowed ? 'TOOL_NOT_FOUND' : dec.code });
        sendJson(res, 403, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32001, message: dec.allowed ? `Unknown MCP tool "${toolName}"` : dec.reason, data: { code: dec.allowed ? 'TOOL_NOT_FOUND' : dec.code } },
        });
        return;
      }

      const outcome = await handler(args, { resource, spendUsd, decisionReceipt });
      params.emit('mcp_tool_evaluated', {
        tool: toolName,
        resource,
        spendUsd,
        allowed: outcome.ok,
        code: outcome.code,
        termsDigest: outcome.termsDigest,
      });
      if (!outcome.ok && (outcome.code === 'APPROVAL_REQUIRED' || outcome.code === 'NO_TRUSTED_SIGNERS_CONFIGURED')) {
        params.emit('approval_required', { tool: toolName, resource, termsDigest: outcome.termsDigest, code: outcome.code });
      }
      if (!outcome.ok) {
        sendJson(res, 403, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32001, message: outcome.error || outcome.code, data: { code: outcome.code, termsDigest: outcome.termsDigest } },
        });
        return;
      }
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: rpcId,
        result: { ok: true, code: outcome.code, content: outcome.result, termsDigest: outcome.termsDigest },
      });
      return;
    }
    sendJson(res, 400, { jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Unknown method "${String(body.method)}"` } });
  });

  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => res());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}/mcp`;

  return {
    url,
    token,
    revoke() {
      revoked = true;
      ledger.revoke();
      for (const h of wrappedTools.values()) h.revoke();
    },
    isRevoked() {
      return revoked || ledger.isRevoked();
    },
    getSpentUsd() {
      return ledger.getSpentUsd();
    },
    close() {
      revoked = true;
      ledger.revoke();
      for (const h of wrappedTools.values()) h.revoke();
      return new Promise<void>((res) => {
        server.close(() => res());
        (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      });
    },
  };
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

  const killPath = opts.killSwitchFile ? resolve(opts.killSwitchFile) : null;
  const preKillTripped = Boolean((killPath && existsSync(killPath)) || opts.signal?.aborted);
  const govPolicy: GovernPolicy = {
    schemaVersion: GOVERN_POLICY_SCHEMA_VERSION,
    defaultEffect: 'deny',
    maxSpendUsd: 0,
    allowedTools: ['wrap.exec', ...Object.keys(opts.mcpTools ?? {})],
    deniedResourcePrefixes: ['~/.ssh', '~/.aws', '.env'],
    ...(opts.governPolicy ?? {}),
  };

  const decision = evaluateGovernPolicy(govPolicy, {
    tool: 'wrap.exec',
    resource: `workspace:${ws}`,
    spendUsd: 0,
    cumulativeSpendUsd: 0,
    killSwitchActive: preKillTripped,
  });
  emit('policy_evaluated', { allowed: decision.allowed, code: decision.code });

  if (!decision.allowed) {
    const preReason = opts.signal?.aborted ? ('abort' as const) : ('kill_switch_file' as const);
    if (decision.code === 'KILL_SWITCH_ACTIVE') {
      emit('kill_switch_triggered', { killSwitchFile: killPath, phase: 'pre-launch', reason: preReason });
    }
    emit('tokens_revoked', { activeSessions: 0, mcpGatewayRevoked: true });
    emit('wrap_completed', { ok: false, code: decision.code });
    return {
      ok: false,
      sessionId,
      exitCode: null,
      killed: decision.code === 'KILL_SWITCH_ACTIVE',
      ...(decision.code === 'KILL_SWITCH_ACTIVE' ? { killReason: preReason } : {}),
      code: decision.code,
      stdout: '',
      stderr: decision.reason,
      driver: 'policy-blocked',
      mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
      tokensRevoked: true,
      events,
    };
  }

  const proxy = new CredentialIsolatingProxy({ allowLoopbackHttp: true });
  await proxy.start();
  const mcpGateway = await startWrapMcpGateway({
    sessionId,
    policy: govPolicy,
    trustedPublicKeys: opts.trustedPublicKeys,
    tools: opts.mcpTools,
    emit,
  });
  emit('mcp_gateway_started', { url: mcpGateway.url, tools: Object.keys(opts.mcpTools ?? { 'workspace.echo': true }) });

  const abortCtrl = new AbortController();
  let killReason: WrapRunResult['killReason'] | undefined;
  let killTriggered = false;

  const triggerLiveKill = (reason: 'kill_switch_file' | 'signal' | 'abort') => {
    if (killTriggered) return;
    killTriggered = true;
    killReason = reason;
    // 1. Immediately revoke MCP gateway & proxy credentials
    mcpGateway.revoke();
    const revokedProxySessions = proxy.revokeAllActiveSessions(`wrap_${reason}`);
    emit('kill_switch_triggered', { reason, killSwitchFile: killPath, revokedProxySessions });
    // 2. Immediately terminate running sandboxed child process tree
    abortCtrl.abort();
  };

  // Continuous live monitor for --kill-switch-file during child execution!
  const killPollTimer = killPath
    ? setInterval(() => {
        if (existsSync(killPath)) triggerLiveKill('kill_switch_file');
      }, 50)
    : null;

  const onSigInt = () => triggerLiveKill('signal');
  const onSigTerm = () => triggerLiveKill('signal');
  const onOuterAbort = () => triggerLiveKill('abort');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });

  // Re-check abort / kill-switch file right after async gateway startup before launching child!
  if (opts.signal?.aborted) triggerLiveKill('abort');
  if (killPath && existsSync(killPath)) triggerLiveKill('kill_switch_file');

  opts.onGatewayReady?.({
    url: mcpGateway.url,
    token: mcpGateway.token,
    sessionId,
    abort: () => triggerLiveKill('abort'),
  });

  try {
    const mcpPort = new URL(mcpGateway.url).port;
    const mcpOrigin = `http://127.0.0.1:${mcpPort}`;
    const res = await runCliSandbox({
      workspaceDir: ws,
      command: opts.command,
      args: opts.args,
      profile,
      policyPath: opts.policyPath,
      timeoutMs: opts.timeoutMs,
      signal: abortCtrl.signal,
      credentialProxy: profile === 'workspace' ? proxy : undefined,
      credentialScope:
        profile === 'workspace'
          ? {
              principalId: 'wrap-operator',
              agentId: sessionId,
              target: 'wrap-mcp-gateway',
              allowedHosts: ['127.0.0.1'],
              allowedActions: ['mcp:call'],
              injectedHeadersByHost: { [mcpOrigin]: { Authorization: `Bearer ${mcpGateway.token}` } },
            }
          : undefined,
      extraSafeEnv: {
        AGENT_OS_WRAP_SESSION_ID: sessionId,
        AGENT_OS_WRAP_MCP_URL: mcpGateway.url,
      },
    });

    mcpGateway.revoke();
    proxy.revokeAllActiveSessions('wrap_ended');
    const status = proxy.getStatus();
    const tokensRevoked = status.activeSessions === 0 && mcpGateway.isRevoked();
    emit('tokens_revoked', {
      activeSessions: status.activeSessions,
      revokedSessions: status.revokedSessions,
      mcpGatewayRevoked: mcpGateway.isRevoked(),
    });

    const killed = killTriggered || res.timedOut || Boolean(res.cancelled);
    const finalKillReason = killReason ?? (res.timedOut ? 'timeout' : res.cancelled ? 'abort' : undefined);
    const finalCode = killTriggered
      ? 'KILL_SWITCH_ACTIVE'
      : res.ok
        ? 'WRAP_COMPLETED'
        : (res.errorCode ?? (res.timedOut ? 'WRAP_TIMEOUT_KILLED' : 'WRAP_NONZERO_EXIT'));

    emit('wrap_completed', {
      ok: res.ok && !killTriggered,
      exitCode: res.exitCode,
      killed,
      killReason: finalKillReason ?? null,
      code: finalCode,
      driver: res.driver,
    });

    return {
      ok: res.ok && !killTriggered,
      sessionId,
      exitCode: res.exitCode,
      killed,
      ...(finalKillReason ? { killReason: finalKillReason } : {}),
      code: finalCode,
      stdout: res.stdout,
      stderr: res.stderr,
      driver: res.driver,
      mcpGatewayUrl: mcpGateway.url,
      mediationBoundary: GOVERN_MEDIATION_BOUNDARY,
      tokensRevoked,
      events,
    };
  } finally {
    if (killPollTimer) clearInterval(killPollTimer);
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    opts.signal?.removeEventListener('abort', onOuterAbort);
    await mcpGateway.close();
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
    if (t === '--profile' && flags[i + 1]) {
      const candidateProfile = flags[++i]!;
      if (!isValidSandboxProfile(candidateProfile)) {
        console.error(`Invalid --profile "${candidateProfile}". Expected strict, workspace, or network-readonly.`);
        process.exit(2);
      }
      profile = candidateProfile;
    }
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
      mcpGatewayEnabled: true,
      activityStreaming: Boolean(activityLogPath),
      killSwitchEnabled: true,
      liveKillSwitchMonitor: true,
    };
    console.log(JSON.stringify(out, null, 2));
    process.exit(0);
  }

  if (cmd.length === 0) {
    console.error(
      'Usage: agent-os wrap [--profile strict|workspace|network-readonly] [--activity-log <file>] [--kill-switch-file <file>] [--explain] -- <cmd...>',
    );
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
  process.exit(res.ok ? 0 : (res.exitCode && res.exitCode !== 0 ? res.exitCode : 1));
}

const isEntry = process.argv[1]?.replace(/\\/g, '/').endsWith('wrap-cli.ts');
if (isEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
