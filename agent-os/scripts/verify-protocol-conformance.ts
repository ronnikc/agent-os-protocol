// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 20.0.0 Verification — Open Protocol v1.0 Spec & Independent Conformance Suite (`AO-20A`).
 *
 * Verifies:
 *   1. All 4 normative RFC specs under `spec/v1/*.md` and all 6 Draft 2020-12 JSON Schemas
 *      under `spec/v1/schemas/*.schema.json` exist and are structurally valid.
 *   2. All positive & negative vectors in `spec/v1/vectors/conformance-vectors-v1.json` pass
 *      through `@agent-os-protocol/conformance` with deterministic SHA-256 report digest.
 *   3. Compiled `@agent-os-protocol/conformance` (`packages/conformance/dist/index.js` & `dist/cli.js`)
 *      imports and runs cleanly in plain Node ESM outside `tsx` and passes `npm pack --dry-run`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CONFORMANCE_REPORT_SCHEMA,
  loadSpecSchemas,
  REQUIRED_SPEC_V1_SCHEMAS,
  runProtocolConformanceSuite,
} from '../../packages/conformance/src/index.js';

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Sprint 20.0.0 — Open Protocol v1.0 Conformance Suite Verification\n');

  const repoRoot = resolve(process.cwd());
  const specDir = join(repoRoot, 'spec', 'v1');
  const conformanceDir = join(repoRoot, 'packages', 'conformance');

  // 1. All 4 RFC specs + 6 Draft 2020-12 JSON Schemas present & valid
  await check('1. All 4 Open Protocol v1.0 RFC specs and 6 Draft 2020-12 JSON Schemas present', () => {
    for (const md of [
      'canonical-json-and-digests.md',
      'decision-receipt-v1.md',
      'audit-and-compliance-v1.md',
      'verifier-and-marketplace-v1.md',
    ]) {
      const p = join(specDir, md);
      assert.equal(existsSync(p), true, `Missing normative spec: spec/v1/${md}`);
      assert.ok(readFileSync(p, 'utf8').length > 400, `Spec spec/v1/${md} is unexpectedly short`);
    }

    const schemas = loadSpecSchemas(specDir);
    for (const name of REQUIRED_SPEC_V1_SCHEMAS) {
      const schema = schemas.get(name);
      assert.ok(schema, `Missing required schema: ${name}`);
      assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
    }
    assert.equal(schemas.size, 6);
  });

  // 2. Execute all positive & negative golden vectors via runProtocolConformanceSuite
  await check('2. All positive & negative golden vectors pass with deterministic SHA-256 report', async () => {
    const report1 = await runProtocolConformanceSuite({ specDir });
    const report2 = await runProtocolConformanceSuite({ specDir });

    assert.equal(report1.schema, CONFORMANCE_REPORT_SCHEMA);
    assert.equal(report1.specVersion, '1.0.0');
    assert.equal(report1.ok, true, `Conformance failures: ${JSON.stringify(report1.results.filter((r) => !r.passed))}`);
    assert.ok(report1.totalVectors >= 16, `Expected >= 16 golden vectors, got ${report1.totalVectors}`);
    assert.equal(report1.failed, 0);
    assert.equal(report1.passed, report1.totalVectors);
    assert.equal(report1.reportSha256, report2.reportSha256, 'Report SHA-256 must be deterministic');

    const positiveCount = report1.results.filter((r) => r.expectValid).length;
    const negativeCount = report1.results.filter((r) => !r.expectValid).length;
    assert.ok(positiveCount >= 8, `Expected >= 8 positive vectors, got ${positiveCount}`);
    assert.ok(negativeCount >= 8, `Expected >= 8 negative vectors, got ${negativeCount}`);
  });

  // 3. Compiled @agent-os-protocol/conformance ESM import, CLI execution & npm pack --dry-run
  await check('3. Compiled @agent-os-protocol/conformance runs in plain Node ESM, CLI & npm pack --dry-run', () => {
    const distIndex = join(conformanceDir, 'dist', 'index.js');
    const distDts = join(conformanceDir, 'dist', 'index.d.ts');
    const distCli = join(conformanceDir, 'dist', 'cli.js');
    assert.equal(existsSync(distIndex), true, 'packages/conformance/dist/index.js missing');
    assert.equal(existsSync(distDts), true, 'packages/conformance/dist/index.d.ts missing');
    assert.equal(existsSync(distCli), true, 'packages/conformance/dist/cli.js missing');

    // Plain Node ESM import outside tsx
    const esmProbe = `
      import { runProtocolConformanceSuite } from ${JSON.stringify(pathToFileURL(distIndex).href)};
      const rep = await runProtocolConformanceSuite({ specDir: ${JSON.stringify(specDir)} });
      if (!rep.ok || rep.failed !== 0) process.exit(2);
      console.log(rep.reportSha256);
    `;
    const esmOut = execFileSync(process.execPath, ['--input-type=module', '-e', esmProbe], {
      encoding: 'utf8',
    }).trim();
    assert.match(esmOut, /^[a-f0-9]{64}$/);

    // Compiled CLI `--json` execution
    const cliOut = execFileSync(process.execPath, [distCli, '--spec-dir', specDir, '--json'], {
      encoding: 'utf8',
    });
    const cliJson = JSON.parse(cliOut) as { ok: boolean; failed: number; reportSha256: string };
    assert.equal(cliJson.ok, true);
    assert.equal(cliJson.failed, 0);
    assert.equal(cliJson.reportSha256, esmOut);

    // npm pack --dry-run
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const packOut = execFileSync(npmCmd, ['pack', '--dry-run', '--json'], {
      cwd: conformanceDir,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    const packInfo = JSON.parse(packOut) as Array<{ name: string; files: Array<{ path: string }> }>;
    assert.equal(packInfo[0].name, '@agent-os-protocol/conformance');
    const packedPaths = new Set(packInfo[0].files.map((f) => f.path));
    assert.equal(packedPaths.has('dist/index.js'), true);
    assert.equal(packedPaths.has('dist/index.d.ts'), true);
    assert.equal(packedPaths.has('dist/cli.js'), true);
  });

  console.log(`\nALL ${passed}/${passed} SPRINT 20.0.0 OPEN PROTOCOL CONFORMANCE CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('verify-protocol-conformance failed:', err);
  process.exit(1);
});
