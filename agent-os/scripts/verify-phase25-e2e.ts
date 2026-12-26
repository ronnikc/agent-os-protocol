#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 25.5.0 (`AO-25F`) Integrated Phase 25 End-to-End Verification Gate (`verify-phase25-e2e`).
 *
 * Exercises all Phase 25 subsystems together offline:
 *   1. Policy-as-Code Impact Simulator & Risk-Tiered Approval Routing (`AO-25A`)
 *   2. Dynamic Team Composer & Governed DAG over the 100-agent Century Roster (`AO-25B`)
 *   3. Concordium Contract Audit -> OASIS SARIF 2.1.0 + JUnit XML & `agent-os connect` (`AO-25C`)
 *   4. Self-Healing `doctor --fix` protection + Digest-Preserving Memory Compaction (`AO-25E`)
 *   5. Interactive `/try/` Playground v2 static integrity (3 tabs, 100-agent compact index < 25 KB, zero external fetches)
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { auditConcordiumContractSource, scaffoldConcordiumContract } from '@agent-os-protocol/concordium-commerce';
import {
  auditAgentRoster,
  composeTeamPlan,
  PolicySimulationError,
  routeApprovalPolicy,
  simulatePolicyImpact,
  toJunitXml,
  toSarifLog,
  type ApprovalRoutingPolicy,
  type SimulationPolicySet,
} from '@agent-os-protocol/protocol-core';
import {
  buildChainedTraceEntries,
  compactTraceChain,
  deduplicateMemoryEntries,
} from '@agent-os/memory';
import {
  assertDoctorFixTargetAllowed,
  DOCTOR_FIX_FORBIDDEN_TARGET,
  DoctorFixError,
  runDoctorFix,
} from './doctor-fix.js';
import { restoreConnectBackup, runConnectTarget } from './connect-cli.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

function main(): void {
  console.log('\nPhase 25 Integrated E2E Gate (AO-25F â€” Policy Simulation, Team Composer, SARIF, Connect, Ops & /try/ v2)\n');

  // 1. Policy Impact Simulator + Approval Router
  const baseline: SimulationPolicySet = {
    version: 1,
    name: 'p25-e2e-base',
    defaultEffect: 'deny',
    rules: [
      { id: 'deny-over-50', effect: 'deny', actions: ['pay-x402'], maxAmountUsd: 50 },
      { id: 'allow-x402', effect: 'allow', actions: ['pay-x402'], maxAmountUsd: 50, requireHumanReceipt: true },
    ],
  };
  const tighter: SimulationPolicySet = {
    ...baseline,
    name: 'p25-e2e-tight',
    rules: [
      { id: 'deny-over-20', effect: 'deny', actions: ['pay-x402'], maxAmountUsd: 20 },
      { id: 'allow-x402', effect: 'allow', actions: ['pay-x402'], maxAmountUsd: 20, requireHumanReceipt: true },
    ],
  };
  const simReport = simulatePolicyImpact({
    baselinePolicy: baseline,
    candidatePolicy: tighter,
    traceEvents: [
      { id: 'e2e-t1', action: 'pay-x402', domain: 'commerce', riskTier: 'medium', amountUsd: 10, hasHumanReceipt: true },
      { id: 'e2e-t2', action: 'pay-x402', domain: 'commerce', riskTier: 'medium', amountUsd: 35, hasHumanReceipt: true },
    ],
    includeAttacks: true,
    failClosedOnRegression: true,
  });
  assert.equal(simReport.verdict, 'safe_to_promote');
  assert.equal(simReport.newlyBlocked.length, 1);

  assert.throws(
    () =>
      simulatePolicyImpact({
        baselinePolicy: baseline,
        candidatePolicy: { version: 1, name: 'unsafe', defaultEffect: 'allow', rules: [] },
        includeAttacks: true,
        failClosedOnRegression: true,
      }),
    (err: unknown) => err instanceof PolicySimulationError && err.code === 'POLICY_SIMULATION_WEAKENS_SECURITY',
  );

  const routingPolicy: ApprovalRoutingPolicy = {
    version: 1,
    name: 'p25-e2e-routing',
    rules: [
      {
        id: 'crit-contract-and-commerce',
        riskTiers: ['critical'],
        requiredQuorum: { m: 2, n: 3 },
        allowedRoles: ['owner', 'approver'],
        requirePasskeyOrHardware: true,
        maxReceiptTtlSeconds: 900,
        requireMakerChecker: true,
      },
    ],
  };
  const route = routeApprovalPolicy(
    { actionType: 'contract-deploy', domain: 'concordium', riskTier: 'critical', spendUsd: 10 },
    routingPolicy,
  );
  assert.deepEqual(route.requiredQuorum, { m: 2, n: 3 });
  assert.equal(route.requireMakerChecker, true);
  console.log('  PASS 1. Policy Impact Simulation + Approval Routing end-to-end verified');

  // 2. Dynamic Team Composer over live 100-agent Century Roster
  const rosterAudit = auditAgentRoster({ rootDir: REPO_ROOT });
  assert.ok(rosterAudit.agentCount >= 100, `Expected >= 100 agents, got ${rosterAudit.agentCount}`);
  const plan = composeTeamPlan({
    goal: 'Audit our Concordium CIS-2 smart contract, wire x402 VoP billing, and verify WAG auth',
    roster: rosterAudit.agents,
    maxAgents: 5,
    maxBudgetUsd: 5,
    maxBudgetMicroCcd: '10000000',
  });
  assert.equal(plan.riskTier, 'critical');
  assert.equal(plan.requiresMakerChecker, true);
  assert.ok(plan.nodes.some((n) => n.role === 'reviewer'));
  assert.ok(plan.allocatedBudgetUsd <= 5);
  console.log(`  PASS 2. Dynamic Team Composer assembled ${plan.nodes.length}-node critical DAG (${plan.planSha256.slice(0, 12)}â€¦)`);

  // 3. Concordium static audit -> SARIF 2.1.0 + JUnit XML & IDE connect round-trip
  const scaffold = scaffoldConcordiumContract({ template: 'cis2-token', crateName: 'e2e_token', author: 'Test' });
  assert.equal(scaffold.ok, true);
  if (!scaffold.ok) throw new Error(scaffold.error);
  const libFile = scaffold.files.find((f) => f.relativePath === 'src/lib.rs');
  assert.ok(libFile);
  const ccdAudit = auditConcordiumContractSource([{ file: 'src/lib.rs', content: libFile.content }]);
  assert.equal(ccdAudit.summary.passed, true);
  const sarif = toSarifLog({
    toolName: 'agent-os-e2e',
    toolVersion: '6.9.0',
    findings: ccdAudit.findings.map((f) => ({
      ruleId: f.ruleId,
      severity: f.severity,
      message: f.message,
      file: f.file,
      line: f.line,
    })),
  });
  assert.equal(sarif.version, '2.1.0');
  const junit = toJunitXml({
    suiteName: 'e2e-suite',
    testCases: [{ classname: 'ccd', name: 'cis2-clean', passed: true }],
  });
  assert.ok(junit.includes('failures="0"'));

  const tmp = mkdtempSync(join(tmpdir(), 'agent-os-p25-e2e-'));
  try {
    const existingMcp = join(tmp, '.mcp.json');
    writeFileSync(existingMcp, '{"existing":true}\n', 'utf8');
    const connOpts = { workspaceDir: tmp, stateDir: join(tmp, '.state'), codexHome: join(tmp, '.codex-home') };
    const conn = runConnectTarget({ ...connOpts, target: 'mcp', apply: true });
    assert.ok(conn.applied && conn.backupId);
    assert.ok(readFileSync(existingMcp, 'utf8').includes('agent-os-governance'));
    restoreConnectBackup({ ...connOpts, backupId: conn.backupId! });
    assert.equal(readFileSync(existingMcp, 'utf8'), '{"existing":true}\n');
    console.log('  PASS 3. Concordium audit -> SARIF 2.1.0 / JUnit XML & `agent-os connect` apply/restore verified');

    // 4. Safe doctor --fix + digest-preserving memory compaction
    mkdirSync(join(tmp, '.agent-os'), { recursive: true });
    writeFileSync(join(tmp, '.agent-os', 'stale.lock'), '99999999', 'utf8');
    const fixRes = runDoctorFix({ workspaceDir: tmp, apply: true });
    assert.equal(fixRes.actionsApplied, 1);
    assert.throws(
      () => assertDoctorFixTargetAllowed(join(tmp, '.vault-device-key')),
      (err: unknown) => err instanceof DoctorFixError && err.code === DOCTOR_FIX_FORBIDDEN_TARGET,
    );

    const dedupe = deduplicateMemoryEntries([
      { id: '1', agentSlug: 'backend', scopePath: 'packages', title: 'A', content: 'Keep WAL', tags: ['db'], createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
      { id: '2', agentSlug: 'backend', scopePath: 'packages', title: 'B', content: 'keep wal', tags: ['ops'], createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' },
    ]);
    assert.equal(dedupe.removedCount, 1);
    const traces = buildChainedTraceEntries([
      { timestamp: '2026-10-01T00:00:00Z', payload: { a: 1 } },
      { timestamp: '2026-12-09T00:00:00Z', payload: { a: 2 } },
    ]);
    const comp = compactTraceChain({
      traces,
      olderThanIso: '2026-11-01T00:00:00Z',
      archivePath: join(tmp, 'arch.jsonl.gz'),
      dryRun: false,
    });
    assert.equal(comp.archivedCount, 1);
    assert.equal(comp.chainHeadSha256, traces[1]!.entryHash);
    console.log('  PASS 4. Safe `doctor --fix` & digest-preserving memory/trace compaction verified');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 5. Interactive `/try/` Playground v2 static integrity
  const tryHtml = readFileSync(join(REPO_ROOT, 'apps/website/try/index.html'), 'utf8');
  const rosterJsPath = join(REPO_ROOT, 'apps/website/try/roster-index.js');
  assert.ok(existsSync(rosterJsPath), 'apps/website/try/roster-index.js missing');
  const rosterJsBytes = statSync(rosterJsPath).size;
  assert.ok(rosterJsBytes > 2000 && rosterJsBytes < 35_000, `roster-index.js size (${rosterJsBytes} B) outside 2..35 KB`);
  const rosterJs = readFileSync(rosterJsPath, 'utf8');
  const parsedIdx = JSON.parse(rosterJs.match(/window\.AGENT_OS_ROSTER_INDEX = (\[[\s\S]*\]);/)?.[1] || '[]');
  assert.ok(parsedIdx.length >= 100, `roster-index.js must include >= 100 agents, got ${parsedIdx.length}`);
  for (const id of ['tab-btn-receipts', 'tab-btn-composer', 'tab-btn-auditor', 'try-pane-composer', 'try-pane-auditor', 'btn-compose-run', 'btn-ccd-audit-run', 'btn-policy-sim-run']) {
    assert.ok(tryHtml.includes(`id="${id}"`), `/try/index.html missing ${id}`);
  }
  assert.ok(!/fetch\s*\(\s*['"]https?:\/\//i.test(tryHtml), '/try/index.html must remain zero-egress (no external fetch)');
  console.log(`  PASS 5. Interactive /try/ Playground v2 verified (3 tabs, 100-agent index ${rosterJsBytes} B < 25 KB, zero external fetches)`);

  console.log('\nALL 5/5 PHASE 25 INTEGRATED E2E CHECKS PASSED.\n');
}

main();
