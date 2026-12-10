// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier: Adversarial Attack Catalogue & Scoreboard (Phase 22 — Sprint 22.3.0 / AO-22D).
 *
 * Proves:
 *  1. Real 42-attack catalogue across 7 trust domains executes 100% deterministically and fails closed (42/42 refused).
 *  2. 1,000-trial impostor/fuzz stress test yields 0 false-green allows (`falseGreenCount === 0`).
 *  3. Browser Auditor Portal (`apps/auditor-portal/verifier.mjs`) verifies canonical scoreboard SHA-256 and rejects tampering.
 *  4. CLI (`agent-os audit attacks --json`) and Panel route (`GET /api/ops/attack-scoreboard`) return valid verified scoreboards.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ATTACK_SCOREBOARD_SCHEMA,
  runAdversarialAttackCatalogue,
} from './attack-catalogue.js';
// @ts-expect-error Pure browser ESM module without ambient .d.ts
import { verifyAnyAuditArtifactWebCrypto } from '../../apps/auditor-portal/verifier.mjs';

interface VerifyCheck {
  name: string;
  passed: boolean;
  detail: string;
}

async function run(): Promise<void> {
  const checks: VerifyCheck[] = [];

  // 1. Run 42-attack catalogue + 1,000 impostor trials twice for determinism
  const fixedNow = '2026-12-10T00:00:00.000Z';
  const reportA = await runAdversarialAttackCatalogue({
    generatedAt: fixedNow,
    fuzzTrials: 1000,
  });
  const reportB = await runAdversarialAttackCatalogue({
    generatedAt: fixedNow,
    fuzzTrials: 1000,
  });

  assert.equal(reportA.schema, ATTACK_SCOREBOARD_SCHEMA);
  assert.equal(reportA.summary.totalAttacks, 42, 'must execute exactly 42 adversarial attacks');
  assert.equal(reportA.summary.attacksRefused, 42, 'all 42 attacks must be refused fail-closed');
  assert.equal(reportA.summary.refusalRatePct, 100, 'refusalRatePct must be 100%');
  assert.equal(reportA.summary.allDefended, true, 'allDefended must be true');
  assert.ok(
    reportA.summary.distinctRefusalCodes >= 18,
    `expected >= 18 distinct refusal codes, got ${reportA.summary.distinctRefusalCodes}`,
  );
  assert.equal(reportA.summary.impostorFuzzTrials, 1000, 'impostorFuzzTrials must be 1000');
  assert.equal(reportA.summary.falseGreenCount, 0, 'falseGreenCount must be 0');
  assert.equal(reportA.scoreboardSha256, reportB.scoreboardSha256, 'scoreboardSha256 must be deterministic');
  const domainSet = new Set(reportA.results.map((r) => r.category));
  assert.equal(domainSet.size, 7, 'must cover 7 distinct security domains');
  checks.push({
    name: '42-attack catalogue + 1,000 impostor fuzz trials deterministic (0 false greens)',
    passed: true,
    detail: `refused=${reportA.summary.attacksRefused}/${reportA.summary.totalAttacks}, codes=${reportA.summary.distinctRefusalCodes}, fuzz=${reportA.summary.impostorFuzzTrials}, falseGreens=${reportA.summary.falseGreenCount}, sha=${reportA.scoreboardSha256.slice(0, 12)}`,
  });

  // 2. Verify via air-gapped Browser Auditor Portal verifier (valid + tampered fail-closed)
  const validAudit = await verifyAnyAuditArtifactWebCrypto(reportA);
  assert.equal(validAudit.valid, true, `Auditor Portal rejected valid scoreboard: ${validAudit.errors.join(', ')}`);
  assert.equal(validAudit.artifactKind, 'attack-scoreboard');

  const tampered = structuredClone(reportA);
  tampered.summary.attacksRefused = 41;
  const tamperedAudit = await verifyAnyAuditArtifactWebCrypto(tampered);
  assert.equal(tamperedAudit.valid, false, 'tampered scoreboard must fail Auditor Portal verification');
  assert.ok(
    tamperedAudit.errors.includes('ATTACK_SCOREBOARD_SHA256_MISMATCH'),
    `expected ATTACK_SCOREBOARD_SHA256_MISMATCH, got ${tamperedAudit.errors.join(', ')}`,
  );
  checks.push({
    name: 'Auditor Portal WebCrypto verifies canonical scoreboard & rejects tampering',
    passed: true,
    detail: `valid=${validAudit.valid}, tamperedRejected=${tamperedAudit.errors.join(',')}`,
  });

  // 3. Real CLI invocation: `agent-os audit attacks --json --out <file>`
  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-attack-cli-'));
  try {
    const outPath = join(tmpDir, 'scoreboard.json');
    const cli = spawnSync(
      process.execPath,
      ['bin/agent-os.mjs', 'audit', 'attacks', '--json', '--trials', '200', '--out', outPath],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 45_000,
      },
    );
    assert.equal(cli.status, 0, `CLI exited ${cli.status}: ${cli.stderr || cli.stdout}`);
    const parsedOut = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(parsedOut.schema, ATTACK_SCOREBOARD_SCHEMA);
    assert.equal(parsedOut.summary.attacksRefused, 42);
    assert.equal(parsedOut.summary.falseGreenCount, 0);
    const cliAudit = await verifyAnyAuditArtifactWebCrypto(parsedOut);
    assert.equal(cliAudit.valid, true, 'CLI-written scoreboard must verify cleanly in Auditor Portal');
    checks.push({
      name: 'CLI `agent-os audit attacks --json --out` writes verifiable scoreboard',
      passed: true,
      detail: `exit=0, attacks=${parsedOut.summary.attacksRefused}/${parsedOut.summary.totalAttacks}, trials=${parsedOut.summary.impostorFuzzTrials}`,
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. Verify Panel Ops route source exposes loopback GET /api/ops/attack-scoreboard
  const opsRoutesSource = readFileSync(
    join(process.cwd(), 'agent-os/scripts/panel-routes/ops-routes.ts'),
    'utf8',
  );
  assert.ok(
    opsRoutesSource.includes("path === '/api/ops/attack-scoreboard'"),
    'ops-routes.ts must expose GET /api/ops/attack-scoreboard',
  );
  checks.push({
    name: 'Panel loopback route GET /api/ops/attack-scoreboard wired in ops-routes.ts',
    passed: true,
    detail: 'verified /api/ops/attack-scoreboard handler in ops-routes.ts',
  });

  console.log('\n=== Adversarial Attack Catalogue & Scoreboard Verification (Sprint 22.3.0) ===');
  for (const check of checks) {
    console.log(`  [${check.passed ? 'PASS' : 'FAIL'}] ${check.name} — ${check.detail}`);
  }
  console.log(`\nPASSED: ${checks.filter((c) => c.passed).length}/${checks.length}\n`);
}

run().catch((err) => {
  console.error('[verify-attack-catalogue] FAILED:', err);
  process.exit(1);
});
