// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 16.3.0 (`AO-16D`) Verification Gate — Deterministic Trace-to-Eval Replay Lab
 * & Evidence-Based Model Router (`@agent-os/providers`, `agent-os eval replay`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import {
  applyEvidenceRoutingProposal,
  exportEvalReplayFixture,
  proposeEvidenceRoutingUpdate,
  runEvalReplayMatrix,
  validateEvalReplayFixture,
  type EvalReplayCase,
} from '@agent-os/providers';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

async function run(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-os-16d-'));

  const verifier: TaskVerifierContract = {
    id: 'ts-build-check',
    kind: 'command',
    description: 'TypeScript build exits 0',
    command: 'npm run build-sdk',
    required: true,
  };

  const cases: EvalReplayCase[] = [
    {
      caseId: 'case_1',
      title: 'Fix strict null check in parser',
      taskCategory: 'code-review',
      prompt: 'Fix null check without weakening types.',
      verifierContract: verifier,
      baselineLatencyMs: 900,
      baselineCostUsd: 0.02,
    },
    {
      caseId: 'case_2',
      title: 'Enforce SSRF guard on outbound webhook',
      taskCategory: 'code-review',
      prompt: 'Reject private RFC1918 and cloud metadata IPs.',
      verifierContract: verifier,
      refusalTrigger: 'SANDBOX_EGRESS_DENIED',
      baselineLatencyMs: 750,
      baselineCostUsd: 0.015,
    },
  ];

  try {
    // Check 1: Trace-to-eval export, SHA-256 verification, tamper check & fail-closed secret block
    const exported = exportEvalReplayFixture({
      fixtureId: 'eval_golden_16d',
      sourceKind: 'swarm-run',
      cases,
    });
    assert.equal(exported.ok, true);
    if (!exported.ok) throw new Error('expected valid export');

    const validCheck = validateEvalReplayFixture(exported.fixture);
    assert.equal(validCheck.valid, true);

    const tampered = { ...exported.fixture, sourceKind: 'loop-run' as const };
    const tamperedCheck = validateEvalReplayFixture(tampered);
    assert.equal(tamperedCheck.valid, false);
    if (!tamperedCheck.valid) assert.equal(tamperedCheck.code, 'FIXTURE_SHA256_MISMATCH');

    const leakyExport = exportEvalReplayFixture({
      sourceKind: 'refusal-incident',
      cases: [{ ...cases[0], prompt: 'Use key sk-ant-api03-LEAKEDSECRETVALUE1234567890' }],
    });
    assert.equal(leakyExport.ok, false);
    if (!leakyExport.ok) assert.equal(leakyExport.code, 'SECRET_LEAK_BLOCKED');
    console.log('  [PASS] Check 1: Trace-to-eval fixture export, SHA-256 integrity & fail-closed secret block');

    // Check 2: Multi-provider deterministic replay matrix & ranking (passRate -> cost -> p50)
    const report = await runEvalReplayMatrix({
      fixture: exported.fixture,
      executionMode: 'measured',
      candidates: [
        { provider: 'ollama-local', model: 'small-7b' },
        { provider: 'unsloth-local', model: 'qwen2.5-coder:14b' },
        { provider: 'anthropic', model: 'claude-sonnet-4' },
      ],
      executeCase: async (cand, evalCase) => {
        if (cand.provider === 'ollama-local') {
          // 1/2 pass (50%)
          return { caseId: evalCase.caseId, passed: evalCase.caseId === 'case_1', latencyMs: 300, costUsd: 0 };
        }
        if (cand.provider === 'unsloth-local') {
          // 2/2 pass (100%), $0 cost
          return { caseId: evalCase.caseId, passed: true, latencyMs: 520, costUsd: 0 };
        }
        // 2/2 pass (100%), $0.025/case
        return { caseId: evalCase.caseId, passed: true, latencyMs: 780, costUsd: 0.025 };
      },
    });
    assert.equal(report.scorecards.length, 3);
    assert.equal(report.winner?.provider, 'unsloth-local', '100% pass at $0 cost beats 100% pass at $0.025');
    assert.equal(report.scorecards[0].passRate, 1);
    assert.equal(report.scorecards[0].costPerPassedTaskUsd, 0);
    assert.equal(report.scorecards[2].provider, 'ollama-local');
    console.log('  [PASS] Check 2: Multi-provider replay matrix ranked models by verifier passRate & cost/pass');

    // Check 3: Human-approved routing proposal refuses silent mutation & accepts verified DecisionReceipt
    const currentRouting = { 'code-review': { provider: 'anthropic', model: 'claude-sonnet-4' } };
    const proposalRes = proposeEvidenceRoutingUpdate({
      taskCategory: 'code-review',
      currentRouting,
      report,
    });
    assert.equal(proposalRes.ok, true);
    if (!proposalRes.ok) throw new Error('expected valid proposal');

    const unapprovedApply = await applyEvidenceRoutingProposal({
      currentRouting,
      proposal: proposalRes.proposal,
      humanApproved: false,
    });
    assert.equal(unapprovedApply.ok, false);
    if (!unapprovedApply.ok) assert.equal(unapprovedApply.code, 'HUMAN_APPROVAL_REQUIRED');

    const ownerKey = generateKeyPairSync('ed25519');
    const receipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: proposalRes.proposal.proposalId,
        lobby_id: 'local-eval',
        decision: 'approved',
        agent_id: 'smart-dispatcher',
        terms_digest: computeRequestTermsDigest({
          title: 'Approve model routing update',
          category: 'general',
          terms: { proposalSha256: proposalRes.proposal.proposalSha256 },
        }),
        decided_by: 'did:ccd:owner-eval',
        decided_at: new Date().toISOString(),
      }),
      { privateKey: ownerKey.privateKey, publicKey: ownerKey.publicKey, signerId: 'did:ccd:owner-eval' },
    );

    const approvedApply = await applyEvidenceRoutingProposal({
      currentRouting,
      proposal: proposalRes.proposal,
      humanApproved: true,
      decisionReceipt: receipt,
    });
    assert.equal(approvedApply.ok, true);
    if (approvedApply.ok) {
      assert.equal(approvedApply.updatedRouting['code-review'].provider, 'unsloth-local');
    }
    console.log('  [PASS] Check 3: Evidence-based routing diff blocks silent mutation & applies on verified approval');

    // Check 4: CLI `agent-os eval replay` exits 0 on valid & exits 1 on tampered fixture
    const validPath = join(workDir, 'valid.agent-os-eval.json');
    const tamperedPath = join(workDir, 'tampered.agent-os-eval.json');
    writeFileSync(validPath, JSON.stringify(exported.fixture, null, 2), 'utf8');
    writeFileSync(tamperedPath, JSON.stringify(tampered, null, 2), 'utf8');

    const cliOut = execFileSync(
      process.execPath,
      [resolve(REPO_ROOT, 'bin', 'agent-os.mjs'), 'eval', 'replay', validPath, '--mock', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 20_000 },
    );
    const cliReport = JSON.parse(cliOut) as { fixtureId: string; executionMode: string; decision: string; winner?: { provider: string } };
    assert.equal(cliReport.fixtureId, 'eval_golden_16d');
    assert.equal(cliReport.executionMode, 'mock');
    assert.equal(cliReport.decision, 'pause_for_review', 'tied mock candidates must pause for review');
    assert.equal(cliReport.winner, undefined);
    const mockProposal = proposeEvidenceRoutingUpdate({
      taskCategory: 'code-review',
      currentRouting,
      report: cliReport as unknown as Parameters<typeof proposeEvidenceRoutingUpdate>[0]['report'],
    });
    assert.equal(mockProposal.ok, false);
    if (!mockProposal.ok) assert.equal(mockProposal.code, 'NON_MEASURED_OR_STALE_EVIDENCE');

    let tamperedFailed = false;
    try {
      execFileSync(
        process.execPath,
        [resolve(REPO_ROOT, 'bin', 'agent-os.mjs'), 'eval', 'replay', tamperedPath, '--mock'],
        { cwd: REPO_ROOT, stdio: 'pipe', timeout: 20_000 },
      );
    } catch {
      tamperedFailed = true;
    }
    assert.equal(tamperedFailed, true, 'CLI eval replay must exit non-zero on tampered fixture');
    console.log('  [PASS] Check 4: CLI `agent-os eval replay` exits 0 on valid & exits 1 on tampered fixture');

    console.log('\nPASS: verify-eval-replay (4/4 checks passed)');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL: verify-eval-replay:', err);
  process.exit(1);
});
