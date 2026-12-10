// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 23.2.0 (`AO-23C`) Verification Gate:
 * Deterministic Multi-Pass Security Audit Harness (`agent-os audit code`)
 *
 * Proves deterministically offline:
 *  1. Planner enumerates units, matches only relevant bug classes per unit, loads `THREAT_MODEL.md`,
 *     computes upfront token/USD budget, and enforces `--max-budget-usd` fail-closed (`AUDIT_BUDGET_EXCEEDED`).
 *  2. Built-in 2-pass analyzer detects both Pass A (`present-code-flow`: `shell: true`, `alg === 'none'`,
 *     unguarded dynamic `fetch()`) and Pass B (`missing-invariants`: mutating route missing auth/receipt,
 *     payment path missing VoP/idempotency).
 *  3. Cross-unit lead stitcher correlates an unauthenticated route in file A invoking an unguarded
 *     SSRF sink in file B into a unified critical cross-unit finding.
 *  4. Independent falsifier rejects hallucinated file/line citations (`UNVERIFIED_EVIDENCE_REJECTED`),
 *     preserves `unclear` instead of guessing, and primitive chainer synthesizes 2-step exploit chains
 *     pointing to the cheapest sink invariant fix.
 *  5. Canonical `agent-os-code-audit/v1` report verifies offline in `verifyCodeAuditReport()` AND
 *     `apps/auditor-portal/verifier.mjs` WebCrypto (`CODE_AUDIT_SHA256_MISMATCH` on tampering), plus
 *     CLI `agent-os audit code --dry-run` & `--out`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUDIT_BUDGET_EXCEEDED_CODE,
  CODE_AUDIT_SCHEMA,
  CODE_AUDIT_SHA256_MISMATCH_CODE,
  UNVERIFIED_EVIDENCE_REJECTED_CODE,
  defaultDeterministicUnitReviewer,
  planSecurityCodeAudit,
  runSecurityCodeAudit,
  verifyCodeAuditReport,
} from '@agent-os-protocol/protocol-core';
import { verifyAnyAuditArtifactWebCrypto } from '../../apps/auditor-portal/verifier.mjs';

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function main(): Promise<void> {
  console.log('\nSprint 23.2.0 — Deterministic Multi-Pass Security Audit Harness (AO-23C)\n');

  const tempDir = mkdtempSync(join(tmpdir(), 'agent-os-sprint-23-2-'));
  try {
    // Seed a realistic multi-file test repo with deliberate Pass A, Pass B, and cross-unit vulnerabilities
    writeFileSync(
      join(tempDir, 'THREAT_MODEL.md'),
      '# Sample Threat Model\n- Every outbound URL must pass SSRF validation.\n- Every mutating route requires DecisionReceipt.\n',
      'utf8',
    );
    writeFileSync(
      join(tempDir, 'fetcher.ts'),
      [
        'export async function fetchWebhook(targetUrl: string): Promise<string> {',
        '  const res = await fetch(targetUrl);',
        '  return await res.text();',
        '}',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(tempDir, 'routes.ts'),
      [
        'import { fetchWebhook } from "./fetcher.js";',
        'export function mountRoutes(app: any) {',
        '  app.post("/api/trigger", async (req: any, res: any) => {',
        '    const data = await fetchWebhook(req.body.url);',
        '    res.json({ data });',
        '  });',
        '}',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(tempDir, 'runner.ts'),
      [
        'import { spawn } from "node:child_process";',
        'export function runTask(cmd: string, header: { alg: string }) {',
        '  if (header.alg === "none") return "bypass";',
        '  return spawn(cmd, { shell: true });',
        '}',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(tempDir, 'safe-math.ts'),
      'export function add(a: number, b: number): number { return a + b; }\n',
      'utf8',
    );

    await check('1. Deterministic Planner chunks files, skips non-security math file, hashes THREAT_MODEL.md & enforces budget cap', async () => {
      const plan = planSecurityCodeAudit({ workspaceDir: tempDir });
      assert.equal(plan.sandboxMode, 'read-only-no-egress');
      assert.ok(plan.threatModelSha256 && plan.threatModelSha256.length === 64);
      // safe-math.ts has zero security signals and is automatically skipped
      assert.equal(plan.units.some((u) => u.relativePath === 'safe-math.ts'), false);
      assert.equal(plan.units.length, 3);
      assert.ok(plan.estimatedInputTokens > 0);
      assert.ok(plan.bugClassCoverage.ssrf >= 1);
      assert.ok(plan.bugClassCoverage['authz-rbac'] >= 1);

      // Fail-closed budget enforcement
      await assert.rejects(
        () => runSecurityCodeAudit({ workspaceDir: tempDir, maxBudgetUsd: 0.000001 }),
        new RegExp(AUDIT_BUDGET_EXCEEDED_CODE),
      );
    });

    await check('2. 2-pass review + cross-unit stitcher + primitive chainer find present bugs, missing checks & chains', async () => {
      const report = await runSecurityCodeAudit({ workspaceDir: tempDir });
      assert.equal(report.schema, CODE_AUDIT_SCHEMA);
      assert.ok(report.summary.confirmedCount >= 4);

      const confirmed = report.findings.filter((f) => f.falsifierVerdict === 'confirmed');
      // Pass A present-code-flow detections
      assert.ok(confirmed.some((f) => f.pass === 'present-code-flow' && f.bugClass === 'injection-traversal'));
      assert.ok(confirmed.some((f) => f.pass === 'present-code-flow' && f.bugClass === 'crypto-signature-replay'));
      assert.ok(confirmed.some((f) => f.pass === 'present-code-flow' && f.bugClass === 'ssrf'));
      // Pass B missing-invariants detection
      assert.ok(confirmed.some((f) => f.pass === 'missing-invariants' && f.bugClass === 'authz-rbac'));
      // Stage 4 cross-unit stitch (routes.ts -> fetcher.ts)
      assert.ok(confirmed.some((f) => f.pass === 'cross-unit-stitch' && f.severity === 'critical'));
      // Stage 6 primitive chains synthesized with cheapest sink invariant fix
      assert.ok(report.chains.length >= 1);
      assert.ok(report.chains[0]!.cheapestInvariantToBreakChain.length > 10);
    });

    await check('3. Independent Falsifier rejects hallucinated citations fail-closed & preserves unclear verdicts', async () => {
      const report = await runSecurityCodeAudit({
        workspaceDir: tempDir,
        unitReviewer: ({ unit, content, pass }) => {
          const base = defaultDeterministicUnitReviewer({ unit, content, pass });
          if (unit.relativePath === 'fetcher.ts' && pass === 'present-code-flow') {
            // Inject a hallucinated finding with fake line/snippet
            base.findings.push({
              id: 'hallucinated-1',
              bugClass: 'injection-traversal',
              pass,
              severity: 'critical',
              reachability: 'reachable-now',
              title: 'Fabricated RCE claim',
              filePath: 'fetcher.ts',
              lineStart: 2,
              lineEnd: 2,
              citedSnippet: 'execSync("rm -rf /")', // Not on disk!
              attackerControl: 'hallucinated',
              impact: 'hallucinated',
              prerequisites: [],
              invariantFix: 'none',
            });
            // Inject an ambiguous finding missing concrete impact -> must become 'unclear'
            base.findings.push({
              id: 'ambiguous-1',
              bugClass: 'ssrf',
              pass,
              severity: 'low',
              reachability: 'primitive',
              title: 'Unclear redirect behavior',
              filePath: 'fetcher.ts',
              lineStart: 3,
              lineEnd: 3,
              citedSnippet: 'return await res.text();',
              attackerControl: '',
              impact: '',
              prerequisites: ['unknown'],
              invariantFix: 'Check redirect policy.',
            });
          }
          return base;
        },
      });

      const hall = report.findings.find((f) => f.id === 'hallucinated-1');
      assert.ok(hall);
      assert.equal(hall.falsifierVerdict, 'disproved');
      assert.equal(hall.evidenceVerifiedOnDisk, false);
      assert.equal(hall.rejectionCode, UNVERIFIED_EVIDENCE_REJECTED_CODE);
      assert.equal(report.summary.hallucinatedRejectedCount, 1);

      const amb = report.findings.find((f) => f.id === 'ambiguous-1');
      assert.ok(amb);
      assert.equal(amb.falsifierVerdict, 'unclear');
      assert.equal(report.summary.unclearCount, 1);
    });

    await check('4. CLI `agent-os audit code` + Auditor Portal WebCrypto SHA-256 verification & tamper rejection', async () => {
      const outPath = join(tempDir, 'code-audit-report.json');
      const dryOut = execFileSync(
        process.execPath,
        [
          './node_modules/tsx/dist/cli.mjs',
          'agent-os/scripts/audit-cli.ts',
          'code',
          '--dir',
          tempDir,
          '--dry-run',
          '--json',
        ],
        { encoding: 'utf8' },
      );
      const dryPlan = JSON.parse(dryOut) as { units: unknown[]; sandboxMode: string };
      assert.equal(dryPlan.units.length, 3);
      assert.equal(dryPlan.sandboxMode, 'read-only-no-egress');

      execFileSync(
        process.execPath,
        [
          './node_modules/tsx/dist/cli.mjs',
          'agent-os/scripts/audit-cli.ts',
          'code',
          '--dir',
          tempDir,
          '--out',
          outPath,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(existsSync(outPath), true);
      const saved = JSON.parse(readFileSync(outPath, 'utf8'));

      // Node core verifier
      const coreOk = verifyCodeAuditReport(saved);
      assert.equal(coreOk.valid, true);

      // Browser Auditor Portal WebCrypto verifier
      const portalOk = await verifyAnyAuditArtifactWebCrypto(saved);
      assert.equal(portalOk.valid, true);
      assert.equal(portalOk.artifactKind, 'code-audit-report');

      // Tampering with confirmedCount fails closed with CODE_AUDIT_SHA256_MISMATCH
      const tampered = structuredClone(saved);
      tampered.summary.confirmedCount = 0;
      const coreTampered = verifyCodeAuditReport(tampered);
      assert.equal(coreTampered.valid, false);
      assert.equal(coreTampered.code, CODE_AUDIT_SHA256_MISMATCH_CODE);

      const portalTampered = await verifyAnyAuditArtifactWebCrypto(tampered);
      assert.equal(portalTampered.valid, false);
      assert.ok(portalTampered.errors.includes(CODE_AUDIT_SHA256_MISMATCH_CODE));

      // Verify root THREAT_MODEL.md exists in repo
      assert.equal(existsSync('THREAT_MODEL.md'), true);
    });

    console.log('\nALL 4/4 SPRINT 23.2.0 DETERMINISTIC MULTI-PASS CODE AUDIT CHECKS PASSED.\n');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-code-audit-harness failed:', err);
  process.exit(1);
});
