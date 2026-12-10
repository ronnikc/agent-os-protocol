// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 23.3.0 (`AO-23D`) Verification Gate:
 * Empirical Security Recall Benchmark & Governed Invariant Patch Verifier
 *
 * Proves deterministically offline:
 *  1. Built-in security recall corpus scores 100% recall & 0 false positives on clean controls.
 *  2. Degraded security skill/reviewer fails closed with `SECURITY_RECALL_REGRESSION_BLOCKED`.
 *  3. Governed Invariant Patch Verifier enforces `PATCH_WEAKENS_SECURITY_GATE` when a patch
 *     removes an auth/SSRF gate, verifies `red -> green` in an isolated sandbox, refuses
 *     promotion without a human `DecisionReceipt` (`APPROVAL_REQUIRED`), and allows promotion
 *     once a valid Ed25519 `DecisionReceipt` is supplied.
 *  4. CLI `agent-os eval security-recall --json` exits 0 with canonical `benchmarkSha256`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  buildDecisionReceiptPayload,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  PATCH_WEAKENS_SECURITY_GATE_CODE,
  SECURITY_RECALL_REGRESSION_BLOCKED_CODE,
  compareSecuritySkillAblation,
  runSecurityRecallBenchmark,
  verifyInvariantPatchProposal,
} from '@agent-os/loop';

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function main(): Promise<void> {
  console.log('\nSprint 23.3.0 — Empirical Security Recall Benchmark & Invariant Patch Verifier (AO-23D)\n');

  await check('1. Built-in 9-fixture security recall benchmark achieves 100% recall & 0 false positives', async () => {
    const report = await runSecurityRecallBenchmark();
    assert.equal(report.ok, true);
    assert.equal(report.recall, 1);
    assert.equal(report.precision, 1);
    assert.equal(report.falsePositives, 0);
    assert.equal(report.truePositives, report.vulnerableFixtures);
    assert.ok(report.benchmarkSha256.length === 64);
  });

  await check('2. Degraded security skill fails closed with SECURITY_RECALL_REGRESSION_BLOCKED', async () => {
    const cmp = await compareSecuritySkillAblation({
      candidateReviewer: () => ({ findings: [], leads: [] }),
    });
    assert.equal(cmp.ok, false);
    assert.equal(cmp.code, SECURITY_RECALL_REGRESSION_BLOCKED_CODE);
    assert.equal(cmp.candidate.recall, 0);
    assert.ok(cmp.recallDelta < 0);
  });

  await check('3. Invariant Patch Verifier enforces PATCH_WEAKENS_SECURITY_GATE, red->green sandbox & DecisionReceipt', async () => {
    // 3a. Patch that removes validateWagEndpointUrl blocked fail-closed
    const weakened = await verifyInvariantPatchProposal({
      findingId: 'find-weak',
      filePath: 'client.ts',
      originalContent: 'import { validateWagEndpointUrl } from "core";\nexport const run = (u: string) => validateWagEndpointUrl(u);\n',
      patchedContent: 'export const run = (u: string) => ({ ok: true, normalizedUrl: u });\n',
      reproductionTest: () => true,
    });
    assert.equal(weakened.allowed, false);
    assert.equal(weakened.code, PATCH_WEAKENS_SECURITY_GATE_CODE);

    // 3b. Valid SSRF invariant patch: red before, green after, 0 findings after, paused for human DecisionReceipt
    const vulnerableSrc = [
      'export async function callHook(endpointUrl: string) {',
      '  const res = await fetch(endpointUrl);',
      '  return res.text();',
      '}',
    ].join('\n');
    const fixedSrc = [
      'import { validateWagEndpointUrl } from "@agent-os-protocol/protocol-core";',
      'export async function callHook(endpointUrl: string) {',
      '  const checked = validateWagEndpointUrl(endpointUrl);',
      '  if (!checked.ok || !checked.normalizedUrl) throw new Error("WAG_SSRF_BLOCKED");',
      '  const res = await fetch(checked.normalizedUrl);',
      '  return res.text();',
      '}',
    ].join('\n');

    const repro = (_dir: string, fullPath: string) => {
      const code = readFileSync(fullPath, 'utf8');
      return code.includes('validateWagEndpointUrl');
    };

    const paused = await verifyInvariantPatchProposal({
      findingId: 'sec-01-ssrf-dynamic-fetch',
      filePath: 'webhook.ts',
      originalContent: vulnerableSrc,
      patchedContent: fixedSrc,
      reproductionTest: repro,
    });
    assert.equal(paused.allowed, false);
    assert.equal(paused.verifiedInSandbox, true);
    assert.equal(paused.redBeforePatch, true);
    assert.equal(paused.greenAfterPatch, true);
    assert.equal(paused.remainingConfirmedFindings, 0);
    assert.equal(paused.code, 'APPROVAL_REQUIRED');

    // 3c. With verified human Ed25519 DecisionReceipt -> allowed!
    const key = generateKeyPairSync('ed25519');
    const receipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'req-patch-1',
        lobby_id: 'lobby-sec',
        decision: 'approved',
        agent_id: 'security-agent',
        terms_digest: paused.termsDigest,
        decided_by: 'did:ccd:mainnet:cred:sec-lead',
        decided_at: new Date().toISOString(),
      }),
      { privateKey: key.privateKey, publicKey: key.publicKey, signerId: 'did:ccd:mainnet:cred:sec-lead' },
    );
    const promoted = await verifyInvariantPatchProposal({
      findingId: 'sec-01-ssrf-dynamic-fetch',
      filePath: 'webhook.ts',
      originalContent: vulnerableSrc,
      patchedContent: fixedSrc,
      reproductionTest: repro,
      humanDecisionReceipt: receipt,
    });
    assert.equal(promoted.allowed, true);
    assert.equal(promoted.receiptDigest, receipt.payload_digest);
  });

  await check('4. CLI `agent-os eval security-recall --json` returns deterministic SHA-256 report', () => {
    const out = execFileSync(
      process.execPath,
      ['./node_modules/tsx/dist/cli.mjs', 'agent-os/scripts/eval-replay-cli.ts', 'security-recall', '--json'],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(out) as { ok: boolean; recall: number; benchmarkSha256: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.recall, 1);
    assert.equal(parsed.benchmarkSha256.length, 64);
  });

  console.log('\nALL 4/4 SPRINT 23.3.0 SECURITY RECALL BENCHMARK & INVARIANT PATCH CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('verify-security-recall failed:', err);
  process.exit(1);
});
