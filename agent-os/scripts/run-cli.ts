// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Headless CLI Runner, JSONL RPC Driver, ACP Stdio Launcher & Terminal Trace Replay
 * (`agent-os/scripts/run-cli.ts` — Phase 21 Sprint 21.2.0 / AO-21C).
 *
 * Commands wired via `bin/agent-os.mjs`:
 *   agent-os acp                                   Start ACP JSON-RPC 2.0 stdio server
 *   agent-os run "<task>" [--json] [--agent <id>] [--budget-usd <n>]
 *   agent-os run rpc                               Line-delimited JSON-RPC session driver
 *   agent-os replay <trace-or-audit-file>          Deterministic terminal timeline replay
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  ExecutionGovernancePipeline,
  ExecutionTraceDebugger,
  type ExecutionTraceSession,
  type GovernanceAuditBundle,
} from '@agent-os-protocol/protocol-core';
import {
  explainSandboxExecution,
  isValidSandboxProfile,
  runCliSandbox,
  type CliSandboxProfile,
} from '@agent-os/local-sandbox';
import { AcpGovernanceServer, type AcpJsonRpcRequest } from '../../packages/relay/src/acp-server.js';

export interface HeadlessRunEvent {
  type: 'session_started' | 'step_executed' | 'session_completed' | 'error';
  timestamp: string;
  agentId: string;
  budgetUsd: number;
  data: Record<string, unknown>;
}

export async function executeHeadlessRun(options: {
  task: string;
  agentId?: string;
  budgetUsd?: number;
}): Promise<{ ok: boolean; events: HeadlessRunEvent[]; summary: string }> {
  const agentId = options.agentId?.trim() || 'boss-agent';
  const budgetUsd = options.budgetUsd ?? 5.0;
  const events: HeadlessRunEvent[] = [];

  events.push({
    type: 'session_started',
    timestamp: new Date().toISOString(),
    agentId,
    budgetUsd,
    data: { task: options.task },
  });

  const pipeline = new ExecutionGovernancePipeline({
    organizationId: 'org-cli-run',
    lobbyId: 'lobby-cli-run',
    agentId,
    policyRuleSet: {
      version: 1,
      name: 'cli-headless-read-policy',
      defaultEffect: 'deny',
      rules: [{ id: 'allow-cli-plan', effect: 'allow', actions: ['cli.plan'], resourcePrefixes: ['workspace:'] }],
    },
  });

  const res = await pipeline.execute({
    callerKind: 'custom',
    action: 'cli.plan',
    resource: `workspace:${process.cwd()}`,
    terms: { task: options.task, budgetUsd },
    execute: () => ({
      task: options.task,
      status: 'planned',
      agentId,
      budgetUsd,
    }),
  });

  if (!res.ok) {
    events.push({
      type: 'error',
      timestamp: new Date().toISOString(),
      agentId,
      budgetUsd,
      data: { code: res.code, error: res.error },
    });
    return { ok: false, events, summary: `Blocked (${res.code}): ${res.error}` };
  }

  events.push({
    type: 'step_executed',
    timestamp: new Date().toISOString(),
    agentId,
    budgetUsd,
    data: { traceId: res.traceId, termsDigest: res.termsDigest, result: res.result },
  });

  const summary = `[${agentId}] Completed governed task "${options.task}" (trace=${res.traceId}, budget<=$${budgetUsd.toFixed(2)})`;
  events.push({
    type: 'session_completed',
    timestamp: new Date().toISOString(),
    agentId,
    budgetUsd,
    data: { summary },
  });

  return { ok: true, events, summary };
}

export function formatTraceReplayTimeline(raw: ExecutionTraceSession | GovernanceAuditBundle): string {
  const lines: string[] = [];
  if ('frames' in raw && Array.isArray(raw.frames)) {
    lines.push(`Agent OS Trace Replay — session=${raw.sessionId} agent=${raw.agentId} frames=${raw.frames.length}`);
    for (const f of raw.frames) {
      const tier = f.executionTier ? ` [${f.executionTier}]` : '';
      lines.push(
        `  #${f.stepIndex} ${f.recordedAt} | ${f.status.toUpperCase()}${tier} | ${f.action} @ ${f.resource} (${f.durationMs}ms)`,
      );
    }
    return lines.join('\n');
  }

  const bundle = raw as GovernanceAuditBundle;
  lines.push(
    `Agent OS Audit Replay — workspace=${bundle.workspaceName} lobby=${bundle.lobbyId} entries=${bundle.chain.length}`,
  );
  for (const entry of bundle.chain) {
    lines.push(`  #${entry.index} ${entry.timestamp} | ${entry.kind} | ${entry.summary}`);
  }
  return lines.join('\n');
}

export async function processRpcLine(server: AcpGovernanceServer, line: string): Promise<string | null> {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const parsed = JSON.parse(trimmed) as AcpJsonRpcRequest;
  const resp = await server.handleRequest(parsed);
  return JSON.stringify(resp);
}

async function main(): Promise<void> {
  const [subcmd, ...args] = process.argv.slice(2);

  if (subcmd === 'acp') {
    const server = new AcpGovernanceServer({
      onNotification: (note) => process.stdout.write(`${JSON.stringify(note)}\n`),
    });
    server.serveStdio();
    return;
  }

  if (subcmd === 'replay') {
    const fileArg = args[0];
    if (!fileArg) {
      console.error('Usage: agent-os replay <trace-or-audit.json>');
      process.exit(1);
    }
    const parsed = JSON.parse(readFileSync(resolve(fileArg), 'utf8')) as ExecutionTraceSession | GovernanceAuditBundle;
    console.log(formatTraceReplayTimeline(parsed));
    return;
  }

  if (subcmd === 'run') {
    if (args[0] === 'rpc') {
      const server = new AcpGovernanceServer({
        onNotification: (note) => process.stdout.write(`${JSON.stringify(note)}\n`),
      });
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on('line', async (line) => {
        try {
          const out = await processRpcLine(server, line);
          if (out) process.stdout.write(`${out}\n`);
        } catch (err) {
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(err) } })}\n`,
          );
        }
      });
      return;
    }

    const asJson = args.includes('--json');
    const sandboxIdx = args.indexOf('--sandbox');
    if (sandboxIdx >= 0) {
      const nextTok = args[sandboxIdx + 1];
      const profile: CliSandboxProfile = nextTok && isValidSandboxProfile(nextTok) ? nextTok : 'strict';
      const policyIdx = args.indexOf('--policy');
      const policyPath = policyIdx >= 0 ? args[policyIdx + 1] : undefined;
      const explain = args.includes('--explain');
      const sepIdx = args.indexOf('--');
      const command = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];
      if (explain) {
        const plan = explainSandboxExecution({ workspaceDir: process.cwd(), command, profile, policyPath });
        console.log(JSON.stringify(plan, null, 2));
        process.exit(0);
      }
      if (command.length === 0) {
        console.error('Usage: agent-os run --sandbox [strict|workspace|network-readonly] [--policy <file>] [--explain] -- <cmd...>');
        process.exit(2);
      }
      const res = await runCliSandbox({
        workspaceDir: process.cwd(),
        command: command[0]!,
        args: command.slice(1),
        profile,
        policyPath,
      });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        if (res.stdout) process.stdout.write(res.stdout);
        if (res.stderr) process.stderr.write(res.stderr);
      }
      process.exit(res.ok ? 0 : (res.exitCode ?? 1));
    }

    const agentIdx = args.indexOf('--agent');
    const budgetIdx = args.indexOf('--budget-usd');
    const agentId = agentIdx >= 0 ? args[agentIdx + 1] : undefined;
    const budgetUsd = budgetIdx >= 0 ? Number(args[budgetIdx + 1]) : undefined;
    const task = args.find(
      (a, idx) =>
        !a.startsWith('--') &&
        (agentIdx < 0 || idx !== agentIdx + 1) &&
        (budgetIdx < 0 || idx !== budgetIdx + 1),
    );
    if (!task) {
      console.error('Usage: agent-os run "<task>" [--json] [--agent <id>] [--budget-usd <n>]');
      process.exit(1);
    }
    const result = await executeHeadlessRun({ task, agentId, budgetUsd });
    if (asJson) {
      for (const ev of result.events) {
        console.log(JSON.stringify(ev));
      }
    } else {
      console.log(result.summary);
    }
    process.exit(result.ok ? 0 : 1);
  }

  console.error('Usage: agent-os <acp|run|replay> [options]');
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

export { ExecutionTraceDebugger };
