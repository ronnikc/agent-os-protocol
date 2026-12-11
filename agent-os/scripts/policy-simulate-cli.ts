#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI for Phase 25 Sprint 25.0.0 (`AO-25A`):
 *   agent-os policy simulate --baseline <path> --candidate <path> [--traces <file-or-dir>] [--no-attacks] [--promote] [--json]
 *   agent-os policy route --policy <path> --action <json-or-file> [--json]
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  PolicySimulationError,
  routeApprovalPolicy,
  simulatePolicyImpact,
  type ApprovalActionEnvelope,
  type ApprovalRoutingPolicy,
  type SimulationPolicySet,
  type SimulationTraceEvent,
} from '../../packages/protocol-core/src/policy-simulator.js';

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function loadTraceEvents(targetPath?: string): SimulationTraceEvent[] {
  if (!targetPath) return [];
  const abs = resolve(targetPath);
  if (!existsSync(abs)) {
    throw new Error(`Traces path not found: ${targetPath}`);
  }
  const files: string[] = [];
  if (statSync(abs).isDirectory()) {
    for (const entry of readdirSync(abs).sort()) {
      if (entry.endsWith('.json')) files.push(join(abs, entry));
    }
  } else {
    files.push(abs);
  }
  const events: SimulationTraceEvent[] = [];
  for (const f of files) {
    const parsed = JSON.parse(readFileSync(f, 'utf8')) as unknown;
    if (Array.isArray(parsed)) {
      events.push(...(parsed as SimulationTraceEvent[]));
    } else if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>;
      if (Array.isArray(rec.events)) {
        events.push(...(rec.events as SimulationTraceEvent[]));
      } else if (Array.isArray(rec.traceEvents)) {
        events.push(...(rec.traceEvents as SimulationTraceEvent[]));
      }
    }
  }
  return events;
}

function main(): void {
  const args = process.argv.slice(2);
  const sub = args[0];
  const asJson = args.includes('--json');

  try {
    if (sub === 'simulate') {
      const baselinePath = getFlag(args, '--baseline');
      const candidatePath = getFlag(args, '--candidate');
      if (!baselinePath || !candidatePath) {
        console.error('Usage: agent-os policy simulate --baseline <path> --candidate <path> [--traces <path>] [--no-attacks] [--promote] [--json]');
        process.exit(1);
      }
      const baselinePolicy = JSON.parse(readFileSync(resolve(baselinePath), 'utf8')) as SimulationPolicySet;
      const candidatePolicy = JSON.parse(readFileSync(resolve(candidatePath), 'utf8')) as SimulationPolicySet;
      const traceEvents = loadTraceEvents(getFlag(args, '--traces'));
      const includeAttacks = !args.includes('--no-attacks');
      const promote = args.includes('--promote');

      const report = simulatePolicyImpact({
        baselinePolicy,
        candidatePolicy,
        traceEvents,
        includeAttacks,
        failClosedOnRegression: promote,
      });

      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`Policy Impact Simulation (${report.baselinePolicyName} -> ${report.candidatePolicyName})`);
        console.log(`  Verdict:              ${report.verdict}`);
        console.log(`  Events evaluated:     ${report.totalEventsEvaluated} (${report.unchangedCount} unchanged)`);
        console.log(`  Newly blocked:        ${report.newlyBlocked.length}`);
        console.log(`  Newly allowed:        ${report.newlyAllowed.length}`);
        console.log(`  Security regressions: ${report.securityRegressions.length}`);
        console.log(`  Spend delta:          $${report.spendDeltaUsd} / ${report.spendDeltaMicroCcd} microCCD`);
        console.log(`  SHA-256:              ${report.simulationSha256}`);
      }
      process.exit(report.securityRegressions.length > 0 ? 1 : 0);
    }

    if (sub === 'route') {
      const policyPath = getFlag(args, '--policy');
      const actionArg = getFlag(args, '--action');
      if (!policyPath || !actionArg) {
        console.error('Usage: agent-os policy route --policy <path> --action <json-or-file> [--json]');
        process.exit(1);
      }
      const routingPolicy = JSON.parse(readFileSync(resolve(policyPath), 'utf8')) as ApprovalRoutingPolicy;
      const envelope: ApprovalActionEnvelope = existsSync(resolve(actionArg))
        ? (JSON.parse(readFileSync(resolve(actionArg), 'utf8')) as ApprovalActionEnvelope)
        : (JSON.parse(actionArg) as ApprovalActionEnvelope);

      const decision = routeApprovalPolicy(envelope, routingPolicy);
      if (asJson) {
        console.log(JSON.stringify(decision, null, 2));
      } else {
        console.log(`Approval Route Decision (${decision.matchedRuleId})`);
        console.log(`  Quorum:         ${decision.requiredQuorum.m}-of-${decision.requiredQuorum.n}`);
        console.log(`  Allowed roles:  ${decision.allowedRoles.join(', ')}`);
        console.log(`  Passkey/HW:     ${decision.requirePasskeyOrHardware}`);
        console.log(`  Maker-Checker:  ${decision.requireMakerChecker}`);
        console.log(`  Max TTL:        ${decision.maxReceiptTtlSeconds}s`);
        console.log(`  SHA-256:        ${decision.decisionSha256}`);
      }
      process.exit(0);
    }

    console.log('Usage: agent-os policy <simulate|route> [options]');
    process.exit(sub === '--help' || sub === '-h' || !sub ? 0 : 1);
  } catch (err) {
    if (err instanceof PolicySimulationError) {
      if (asJson) {
        console.log(JSON.stringify({ ok: false, code: err.code, error: err.message, details: err.details }, null, 2));
      } else {
        console.error(`ERROR [${err.code}]: ${err.message}`);
      }
      process.exit(2);
    }
    console.error((err as Error).message);
    process.exit(1);
  }
}

main();
