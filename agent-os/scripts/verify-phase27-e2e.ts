// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * End-to-End Verification Gate: Phase 27 (`AO-27A`–`AO-27F`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
// @ts-expect-error Pure browser ESM bundle without ambient .d.ts
import { verifyAnyAuditArtifactWebCrypto } from '../../apps/auditor-portal/verifier.mjs';

async function run(): Promise<void> {
  const root = process.cwd();

  // 1. Verify bundled zero-CDN browser FIPS-204/205 verifier against real Open Protocol v1.2 golden vector
  const vectorsDoc = JSON.parse(
    readFileSync(resolve(root, 'spec/v1.2/vectors/conformance-vectors-v1.2.json'), 'utf8'),
  ) as { vectors: Array<{ id: string; input: { receipt?: unknown } }> };
  const goldenHybridReceipt = vectorsDoc.vectors.find((v) => v.id === 'v12-pos-hybrid-receipt-mldsa65')?.input.receipt;
  const tamperedHybridReceipt = vectorsDoc.vectors.find((v) => v.id === 'v12-neg-tampered-mldsa65-sig')?.input.receipt;
  assert.ok(goldenHybridReceipt && tamperedHybridReceipt);

  const validRes = await verifyAnyAuditArtifactWebCrypto(goldenHybridReceipt);
  assert.equal(validRes.valid, true, `Browser verifier rejected golden FIPS-204 vector: ${validRes.errors.join(', ')}`);
  assert.equal(validRes.summary.pqCryptoVerified, true);

  const tamperedRes = await verifyAnyAuditArtifactWebCrypto(tamperedHybridReceipt);
  assert.equal(tamperedRes.valid, false, 'Browser verifier MUST reject 1-bit tampered real ML-DSA-65 signature');
  assert.ok(tamperedRes.errors.includes('PQ_COSIGNATURE_INVALID'));

  // 2. Verify `@agent-os-protocol/conformance` CLI `--v1.2 --json` mode
  const cliOut = execFileSync(
    process.execPath,
    [resolve(root, 'packages/conformance/dist/cli.js'), '--v1.2', '--json'],
    { encoding: 'utf8', cwd: root },
  );
  const report = JSON.parse(cliOut) as { ok: boolean; specVersion: string; passed: number; totalVectors: number };
  assert.equal(report.ok, true);
  assert.equal(report.specVersion, '1.2.0');
  assert.equal(report.passed, report.totalVectors);

  // 3. Verify all required Phase 27 deliverables & browser bundles exist
  const required = [
    'packages/governance-bridge/src/approval-channels.ts',
    'packages/governance-bridge/src/framework-adapters.ts',
    'sdks/python/agent_os_bridge/agent_os_bridge/adapters.py',
    'packages/concordium-commerce/src/governed-x402-pipeline.ts',
    'packages/protocol-core/src/execution-attestation.ts',
    'packages/protocol-core/src/kill-switch.ts',
    'spec/v1.2/execution-attestation.md',
    'spec/v1.2/schemas/execution-attestation.schema.json',
    'apps/auditor-portal/pq-browser-verifier.mjs',
    'apps/website/try/pq-browser-verifier.mjs',
    'docs/phase-27/release-evidence.md',
  ];
  for (const rel of required) {
    assert.equal(existsSync(resolve(root, rel)), true, `Missing Phase 27 artifact: ${rel}`);
  }

  console.log('\n=== Phase 27 End-to-End Verification (AO-27A..AO-27F) ===');
  console.log('  [PASS] Zero-CDN Browser Auditor Portal verified real NIST FIPS-204 ML-DSA-65 golden vector & rejected 1-bit tamper');
  console.log(`  [PASS] @agent-os-protocol/conformance CLI --v1.2 passed (${report.passed}/${report.totalVectors} vectors)`);
  console.log(`  [PASS] All ${required.length} Phase 27 deliverables verified\n`);
}

run().catch((err) => {
  console.error('[verify-phase27-e2e] FAILED:', err);
  process.exit(1);
});
