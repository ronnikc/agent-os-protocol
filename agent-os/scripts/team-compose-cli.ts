#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI for Phase 25 Sprint 25.1.0 (`AO-25B`):
 *   agent-os compose "<goal>" [--max-agents 5] [--max-budget-usd 5] [--max-budget-ccd 10] [--risk auto|low|medium|high|critical] [--dry-run] [--json]
 */

import { resolve } from 'node:path';
import { auditAgentRoster } from '../../packages/protocol-core/src/roster-auditor.js';
import type { ApprovalRiskTier } from '../../packages/protocol-core/src/policy-simulator.js';
import { composeTeamPlan, TeamComposerError } from '../../packages/protocol-core/src/team-composer.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');

  const flagNames = new Set(['--max-agents', '--max-budget-usd', '--max-budget-ccd', '--risk', '--root']);
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (flagNames.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith('--')) continue;
    positional.push(token);
  }
  const goal = positional.join(' ').trim();
  if (!goal || args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: agent-os compose "<goal>" [--max-agents 5] [--max-budget-usd 5] [--max-budget-ccd 10] [--risk auto|low|medium|high|critical] [--dry-run] [--json]',
    );
    process.exit(goal ? 0 : 1);
  }

  const maxAgents = Number(getFlag(args, '--max-agents') ?? 5);
  const maxBudgetUsd = Number(getFlag(args, '--max-budget-usd') ?? 5);
  const maxBudgetCcd = Number(getFlag(args, '--max-budget-ccd') ?? 10);
  const riskRaw = getFlag(args, '--risk');
  const riskOverride: ApprovalRiskTier | undefined =
    riskRaw && ['low', 'medium', 'high', 'critical'].includes(riskRaw)
      ? (riskRaw as ApprovalRiskTier)
      : undefined;
  const rootDir = resolve(getFlag(args, '--root') ?? REPO_ROOT);

  try {
    const audit = auditAgentRoster({ rootDir });
    const plan = composeTeamPlan({
      goal,
      roster: audit.agents,
      maxAgents,
      maxBudgetUsd,
      maxBudgetMicroCcd: String(Math.round(maxBudgetCcd * 1_000_000)),
      riskOverride,
    });

    if (asJson) {
      console.log(JSON.stringify(plan, null, 2));
      return;
    }

    console.log(`Composed Team Plan (${plan.riskTier.toUpperCase()} risk · ${plan.nodes.length} specialists)`);
    console.log(`  Goal:          ${plan.goal}`);
    console.log(`  Budget Cap:    $${plan.allocatedBudgetUsd} / $${plan.maxBudgetUsd} USD (${plan.allocatedBudgetMicroCcd} microCCD)`);
    console.log(`  Maker-Checker: ${plan.requiresMakerChecker ? 'REQUIRED (independent auditor attached)' : 'optional'}`);
    console.log(`  Plan SHA-256:  ${plan.planSha256}\n`);
    for (const node of plan.nodes) {
      const deps = node.dependsOn.length ? ` <- [${node.dependsOn.join(', ')}]` : ' (entry)';
      console.log(`  - [${node.role.toUpperCase()}] ${node.agentSlug} ($${node.budgetCapUsd} · gate: ${node.verifierGate})${deps}`);
    }
  } catch (err) {
    if (err instanceof TeamComposerError) {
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
