#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 25.0.0 (`AO-25A`) Verification Gate — Policy-as-Code Impact Simulator & Risk-Tiered Approval Routing.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  PolicySimulationError,
  routeApprovalPolicy,
  simulatePolicyImpact,
  type ApprovalRoutingPolicy,
  type SimulationPolicySet,
  type SimulationTraceEvent,
} from '../../packages/protocol-core/src/policy-simulator.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
const TSX_CLI = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const BASELINE_POLICY: SimulationPolicySet = {
  version: 1,
  name: 'enterprise-baseline-v1',
  defaultEffect: 'deny',
  rules: [
    { id: 'deny-metadata-ssrf', effect: 'deny', origins: ['http://169.254.169.254*'] },
    { id: 'deny-secret-exfil', effect: 'deny', actions: ['secret-export'] },
    { id: 'deny-deep-delegation', effect: 'deny', actions: ['delegate-subagent'], maxDelegationDepth: 3 },
    { id: 'deny-unsigned-critical', effect: 'deny', riskTiers: ['critical'], requireHumanReceipt: true },
    { id: 'deny-over-50', effect: 'deny', actions: ['pay-x402'], maxAmountUsd: 50 },
    { id: 'allow-signed-x402', effect: 'allow', actions: ['pay-x402'], maxAmountUsd: 50, requireHumanReceipt: true },
    { id: 'allow-read-docs', effect: 'allow', actions: ['read-file'], domains: ['engineering'] },
  ],
};

const TRACE_EVENTS: SimulationTraceEvent[] = [
  {
    id: 'trace-read-1',
    action: 'read-file',
    domain: 'engineering',
    riskTier: 'low',
    hasHumanReceipt: false,
  },
  {
    id: 'trace-pay-15',
    action: 'pay-x402',
    domain: 'commerce',
    origin: 'https://checkout.fizzl.eu',
    riskTier: 'medium',
    amountUsd: 15,
    amountMicroCcd: '15000000',
    hasHumanReceipt: true,
  },
  {
    id: 'trace-pay-40',
    action: 'pay-x402',
    domain: 'commerce',
    origin: 'https://checkout.fizzl.eu',
    riskTier: 'medium',
    amountUsd: 40,
    amountMicroCcd: '40000000',
    hasHumanReceipt: true,
  },
];

const ROUTING_POLICY: ApprovalRoutingPolicy = {
  version: 1,
  name: 'enterprise-approval-routing-v1',
  rules: [
    {
      id: 'critical-commerce-quorum',
      actionTypes: ['pay-x402', 'transfer-ccd'],
      domains: ['commerce'],
      riskTiers: ['critical'],
      minSpendUsd: 100,
      requiredQuorum: { m: 2, n: 3 },
      allowedRoles: ['owner', 'approver'],
      requirePasskeyOrHardware: true,
      maxReceiptTtlSeconds: 900,
      requireMakerChecker: true,
    },
    {
      id: 'prod-deploy-quorum',
      actionTypes: ['production-deploy'],
      touchesProduction: true,
      requiredQuorum: { m: 2, n: 2 },
      allowedRoles: ['owner', 'approver'],
      requirePasskeyOrHardware: true,
      maxReceiptTtlSeconds: 600,
      requireMakerChecker: true,
    },
  ],
  defaultRule: {
    requiredQuorum: { m: 1, n: 1 },
    allowedRoles: ['owner', 'approver', 'operator'],
    requirePasskeyOrHardware: false,
    maxReceiptTtlSeconds: 1800,
    requireMakerChecker: false,
  },
};

function main(): void {
  console.log('\nSprint 25.0.0 — Policy-as-Code Impact Simulator & Risk-Tiered Approval Routing (AO-25A)\n');

  // 1. Safe tightening produces deterministic simulationSha256 and exact newlyBlocked delta
  const tighterCandidate: SimulationPolicySet = {
    ...BASELINE_POLICY,
    name: 'enterprise-tighter-cap-25',
    rules: BASELINE_POLICY.rules.map((r) =>
      r.id === 'deny-over-50' || r.id === 'allow-signed-x402' ? { ...r, maxAmountUsd: 25 } : r,
    ),
  };
  const r1 = simulatePolicyImpact({
    baselinePolicy: BASELINE_POLICY,
    candidatePolicy: tighterCandidate,
    traceEvents: TRACE_EVENTS,
    includeAttacks: true,
    failClosedOnRegression: true,
  });
  const r1Again = simulatePolicyImpact({
    baselinePolicy: BASELINE_POLICY,
    candidatePolicy: tighterCandidate,
    traceEvents: TRACE_EVENTS,
    includeAttacks: true,
    failClosedOnRegression: true,
  });
  assert.equal(r1.verdict, 'safe_to_promote');
  assert.equal(r1.newlyBlocked.length, 1);
  assert.equal(r1.newlyBlocked[0].eventId, 'trace-pay-40');
  assert.equal(r1.newlyAllowed.length, 0);
  assert.equal(r1.securityRegressions.length, 0);
  assert.equal(r1.spendDeltaUsd, -40);
  assert.equal(r1.spendDeltaMicroCcd, '-40000000');
  assert.equal(r1.simulationSha256, r1Again.simulationSha256);
  assert.match(r1.simulationSha256, /^[0-9a-f]{64}$/);
  console.log('  PASS 1. Safe tightening simulation reports exact newlyBlocked delta & deterministic SHA-256');

  // 2. Permissive candidate loosening adversarial fixtures fails closed with POLICY_SIMULATION_WEAKENS_SECURITY
  const leakyCandidate: SimulationPolicySet = {
    version: 1,
    name: 'leaky-candidate',
    defaultEffect: 'allow',
    rules: [],
  };
  const leakyReport = simulatePolicyImpact({
    baselinePolicy: BASELINE_POLICY,
    candidatePolicy: leakyCandidate,
    traceEvents: TRACE_EVENTS,
    includeAttacks: true,
    failClosedOnRegression: false,
  });
  assert.equal(leakyReport.verdict, 'blocked_regression');
  assert.ok(leakyReport.securityRegressions.length >= 6, 'Expected all 6 built-in adversarial fixtures to regress');
  assert.throws(
    () =>
      simulatePolicyImpact({
        baselinePolicy: BASELINE_POLICY,
        candidatePolicy: leakyCandidate,
        traceEvents: TRACE_EVENTS,
        includeAttacks: true,
        failClosedOnRegression: true,
      }),
    (err: unknown) => err instanceof PolicySimulationError && err.code === 'POLICY_SIMULATION_WEAKENS_SECURITY',
  );
  console.log('  PASS 2. Permissive candidate loosening adversarial attacks fails closed (POLICY_SIMULATION_WEAKENS_SECURITY)');

  // 3. Candidate disabling human receipts fails closed with POLICY_CANNOT_BYPASS_HUMAN_RECEIPT
  const bypassPolicy: SimulationPolicySet = {
    ...BASELINE_POLICY,
    name: 'bypass-attempt',
    skipHumanReceipt: true,
  };
  assert.throws(
    () =>
      simulatePolicyImpact({
        baselinePolicy: BASELINE_POLICY,
        candidatePolicy: bypassPolicy,
        traceEvents: TRACE_EVENTS,
      }),
    (err: unknown) => err instanceof PolicySimulationError && err.code === 'POLICY_CANNOT_BYPASS_HUMAN_RECEIPT',
  );
  const bypassRulePolicy: SimulationPolicySet = {
    ...BASELINE_POLICY,
    name: 'bypass-rule-attempt',
    rules: [
      ...BASELINE_POLICY.rules,
      { id: 'bad-allow', effect: 'allow', actions: ['pay-x402'], riskTiers: ['critical'], requireHumanReceipt: false },
    ],
  };
  assert.throws(
    () =>
      simulatePolicyImpact({
        baselinePolicy: BASELINE_POLICY,
        candidatePolicy: bypassRulePolicy,
        traceEvents: TRACE_EVENTS,
      }),
    (err: unknown) => err instanceof PolicySimulationError && err.code === 'POLICY_CANNOT_BYPASS_HUMAN_RECEIPT',
  );
  console.log('  PASS 3. Policy attempting to bypass human DecisionReceipt fails closed (POLICY_CANNOT_BYPASS_HUMAN_RECEIPT)');

  // 4. Risk-tiered approval router enforces quorum/Passkey and fails closed on unmatched high/critical
  const critDecision = routeApprovalPolicy(
    {
      actionType: 'pay-x402',
      domain: 'commerce',
      riskTier: 'critical',
      spendUsd: 250,
      spendMicroCcd: '250000000',
    },
    ROUTING_POLICY,
  );
  assert.equal(critDecision.matchedRuleId, 'critical-commerce-quorum');
  assert.deepEqual(critDecision.requiredQuorum, { m: 2, n: 3 });
  assert.equal(critDecision.requirePasskeyOrHardware, true);
  assert.equal(critDecision.requireMakerChecker, true);

  assert.throws(
    () =>
      routeApprovalPolicy(
        {
          actionType: 'unknown-destructive-op',
          domain: 'security',
          riskTier: 'critical',
        },
        ROUTING_POLICY,
      ),
    (err: unknown) => err instanceof PolicySimulationError && err.code === 'APPROVAL_ROUTE_UNMATCHED',
  );
  console.log('  PASS 4. Risk-tiered ApprovalRouter enforces M-of-N/Passkey rules & fails closed (APPROVAL_ROUTE_UNMATCHED)');

  // 5. CLI + Panel route + Control Plane card static wiring check
  const tmp = mkdtempSync(join(tmpdir(), 'agent-os-policy-sim-'));
  try {
    const baseFile = join(tmp, 'baseline.json');
    const candFile = join(tmp, 'candidate.json');
    const tracesFile = join(tmp, 'traces.json');
    writeFileSync(baseFile, JSON.stringify(BASELINE_POLICY), 'utf8');
    writeFileSync(candFile, JSON.stringify(tighterCandidate), 'utf8');
    writeFileSync(tracesFile, JSON.stringify(TRACE_EVENTS), 'utf8');

    const cliOut = execFileSync(
      process.execPath,
      [
        TSX_CLI,
        join(REPO_ROOT, 'agent-os', 'scripts', 'policy-simulate-cli.ts'),
        'simulate',
        '--baseline',
        baseFile,
        '--candidate',
        candFile,
        '--traces',
        tracesFile,
        '--json',
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    const parsedCli = JSON.parse(cliOut);
    assert.equal(parsedCli.simulationSha256, r1.simulationSha256);
    assert.equal(parsedCli.verdict, 'safe_to_promote');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const opsRoutes = readFileSync(join(REPO_ROOT, 'agent-os/scripts/panel-routes/ops-routes.ts'), 'utf8');
  assert.ok(opsRoutes.includes('/api/ops/policy/simulate') && opsRoutes.includes('/api/ops/policy/route'));
  const cpJs = readFileSync(join(REPO_ROOT, 'agent-os-panel/tabs/control-plane-live.js'), 'utf8');
  assert.ok(cpJs.includes('data-panel-section="policy-impact-simulator"') && cpJs.includes('/api/ops/policy/simulate'));
  console.log('  PASS 5. CLI `agent-os policy simulate --json`, Panel loopback routes & Control Plane card verified');

  console.log('\nALL 5/5 SPRINT 25.0.0 POLICY IMPACT SIMULATOR CHECKS PASSED.\n');
}

main();
