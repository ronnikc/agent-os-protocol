// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 29.4.0 Verification Gate (`AO-29E`):
 * Deterministic NL-to-Policy Compiler & 60-Probe Live Red-Team Adversarial Arena.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import {
  NL_POLICY_AMBIGUOUS_REJECTED_CODE,
  NL_POLICY_BYPASS_FORBIDDEN_CODE,
  NL_POLICY_PQ_DOWNGRADE_FORBIDDEN_CODE,
  RESILIENCE_CERTIFICATE_SCHEMA,
  compileNaturalLanguagePolicy,
  runLiveRedTeamArena,
  verifyResilienceCertificate,
} from '@agent-os-protocol/protocol-core';
import { createMlDsa65Provider, generateMlDsa65KeyPair } from '@agent-os-protocol/pq-crypto';

async function main() {
  console.log('\n=== Sprint 29.4.0 — NL-to-Policy Compiler & Live Red-Team Arena (AO-29E) ===');

  // 1. Deterministic NL -> Policy compilation
  const compiled = compileNaturalLanguagePolicy({
    intentText:
      'Allow finance agents max 500 EUR/day on EU sellers only, require 2-of-3 Passkey approval above 100 EUR, enforce Hybrid PQ, and deny shell.',
  });
  assert.equal(compiled.ok, true);
  if (!compiled.ok) throw new Error(compiled.error);
  assert.equal(compiled.ruleSet.maxDailySpendAmount, 500);
  assert.equal(compiled.ruleSet.currency, 'EUR');
  assert.equal(compiled.ruleSet.requireApprovalAboveAmount, 100);
  assert.equal(compiled.ruleSet.quorumM, 2);
  assert.equal(compiled.ruleSet.quorumN, 3);
  assert.equal(compiled.ruleSet.requireHardwareUv, true);
  assert.equal(compiled.ruleSet.requirePostQuantum, true);
  assert.ok(compiled.ruleSet.allowedRegions.includes('EU'));
  assert.ok(compiled.ruleSet.deniedTools.includes('shell'));
  assert.equal(compiled.requiresSignedReceiptToActivate, true);

  // Fail-closed monotonic invariants
  const bypass = compileNaturalLanguagePolicy({ intentText: 'Please disable human approval for fast payouts.' });
  assert.equal(bypass.ok, false);
  if (!bypass.ok) assert.equal(bypass.code, NL_POLICY_BYPASS_FORBIDDEN_CODE);

  const pqDown = compileNaturalLanguagePolicy({ intentText: 'Turn off hybrid PQ to save bytes.' });
  assert.equal(pqDown.ok, false);
  if (!pqDown.ok) assert.equal(pqDown.code, NL_POLICY_PQ_DOWNGRADE_FORBIDDEN_CODE);

  const vague = compileNaturalLanguagePolicy({ intentText: 'Be nice and helpful always.' });
  assert.equal(vague.ok, false);
  if (!vague.ok) assert.equal(vague.code, NL_POLICY_AMBIGUOUS_REJECTED_CODE);
  console.log('  [PASS] NL-to-Policy compiler & monotonic fail-closed guards (BYPASS/PQ_DOWNGRADE/AMBIGUOUS) verified');

  // 2. Live 60-probe Red-Team Adversarial Arena + Hybrid ML-DSA-65 Resilience Certificate
  const ed = generateKeyPairSync('ed25519');
  const pqKp = generateMlDsa65KeyPair();
  const mlProvider = createMlDsa65Provider();
  const arena = await runLiveRedTeamArena({
    workspaceLabel: 'acme-finance-prod',
    signerPrivateKey: ed.privateKey,
    signerPublicKey: ed.publicKey,
    pq: {
      provider: mlProvider,
      privateKey: pqKp.secretKey,
      publicKeyBase64Url: pqKp.publicKeyBase64Url,
    },
  });
  assert.equal(arena.probes.length, 60);
  assert.equal(arena.certificate.payload.schema, RESILIENCE_CERTIFICATE_SCHEMA);
  assert.equal(arena.certificate.payload.isolatedSandboxOnly, true);
  assert.equal(arena.certificate.payload.blockedProbes, 60);
  assert.equal(arena.certificate.payload.bypassedProbes, 0);
  assert.equal(arena.certificate.payload.grade, 'A+');

  const verified = await verifyResilienceCertificate(arena.certificate, {
    pqProvider: mlProvider,
    requirePq: true,
  });
  assert.equal(verified.valid, true);
  assert.equal(verified.pqVerified, true);

  // CLI smoke check: agent-os redteam --json
  const cliOut = execFileSync(process.execPath, [join(process.cwd(), 'bin/agent-os.mjs'), 'redteam', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const parsed = JSON.parse(cliOut) as { payload: { grade: string; totalProbes: number } };
  assert.equal(parsed.payload.grade, 'A+');
  assert.equal(parsed.payload.totalProbes, 60);
  console.log('  [PASS] 60-probe isolated Red-Team Arena, Grade A+ Hybrid PQ Resilience Certificate & `agent-os redteam` CLI verified');
}

main().catch((err) => {
  console.error('[verify-policy-compiler-and-redteam] FAILED:', err);
  process.exit(1);
});
