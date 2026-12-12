// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * End-to-End Verification Gate: Phase 26 — Hybrid Post-Quantum Cryptography & Open Protocol v1.2
 * (`AO-26A` through `AO-26F`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runProtocolV12AdditiveSuite } from '@agent-os-protocol/conformance';
import {
  createMlDsa65Provider,
  createMlKem768Provider,
  createSlhDsaSha2_128sProvider,
} from '@agent-os-protocol/pq-crypto';
import {
  generateHybridKemKeyPair,
  openWithHybridKem,
  sealWithHybridKem,
} from '@agent-os-protocol/protocol-core';
import { getRuntimeVersion } from './runtime-version.js';

async function run(): Promise<void> {
  const root = process.cwd();

  // 1. Open Protocol v1.2 conformance suite (real FIPS-203/204/205 vectors)
  const v12Report = await runProtocolV12AdditiveSuite({
    specV12Dir: resolve(root, 'spec/v1.2'),
    pqProviders: {
      'ML-DSA-65': createMlDsa65Provider(),
      'SLH-DSA-SHA2-128s': createSlhDsaSha2_128sProvider(),
    },
    productionMode: true,
  });
  assert.equal(v12Report.ok, true, `v1.2 conformance failed: ${JSON.stringify(v12Report.results.filter((r) => !r.passed))}`);

  // 2. Hybrid KEM sanity check
  const mlKem = createMlKem768Provider();
  const kp = generateHybridKemKeyPair(mlKem);
  const env = sealWithHybridKem({ plaintext: 'phase-26-e2e', recipient: kp.publicBundle, mlKem, context: 'e2e' });
  const opened = openWithHybridKem({ envelope: env, recipientKeyPair: kp, mlKem, expectedContext: 'e2e' });
  assert.equal(opened.ok, true);
  if (opened.ok) assert.equal(opened.plaintext.toString('utf8'), 'phase-26-e2e');

  // 3. Dynamic runtime version helper matches root package.json (R26-08)
  const rootPkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string };
  assert.equal(getRuntimeVersion(), rootPkg.version, 'getRuntimeVersion() must match root package.json version');

  // 4. Required Phase 26 artifacts & polyglot companions exist
  const requiredPaths = [
    'spec/v1.2/README.md',
    'spec/v1.2/hybrid-pqc-signatures.md',
    'spec/v1.2/hybrid-pqc-kem-and-transport.md',
    'spec/v1.2/concordium-pq-interoperability.md',
    'spec/v1.2/vectors/conformance-vectors-v1.2.json',
    'packages/pq-crypto/package.json',
    'deploy/enterprise/tls-pqc-ingress.conf',
    'sdks/go/agentosbridge-pq/go.mod',
    'sdks/go/agentosbridge-pq/pq.go',
    'sdks/go/agentosbridge-pq/pq_test.go',
    'sdks/rust/agent-os-protocol-pq/Cargo.toml',
    'sdks/rust/agent-os-protocol-pq/src/lib.rs',
    'sdks/python/agent_os_bridge/agent_os_bridge/pq.py',
    'docs/post-quantum-hybrid-governance.md',
    'docs/phase-26/release-evidence.md',
  ];
  for (const rel of requiredPaths) {
    assert.equal(existsSync(resolve(root, rel)), true, `Missing required Phase 26 artifact: ${rel}`);
  }

  // 5. `/try/#pqc` interactive playground tab present
  const tryHtml = readFileSync(resolve(root, 'apps/website/try/index.html'), 'utf8');
  assert.ok(tryHtml.includes('id="try-pane-pqc"'), '/try/index.html must include #try-pane-pqc tab');
  assert.ok(tryHtml.includes('PQ_DOWNGRADE_REJECTED'), '/try/#pqc must expose PQ_DOWNGRADE_REJECTED');
  assert.ok(tryHtml.includes('ONCHAIN_PII_REJECTED'), '/try/#pqc must expose ONCHAIN_PII_REJECTED');

  // 6. `agent-os doctor --pqc --json` succeeds live
  const doctorOut = execFileSync(
    process.execPath,
    [resolve(root, 'bin/agent-os.mjs'), 'doctor', '--pqc', '--json'],
    { encoding: 'utf8', cwd: root },
  );
  const doctor = JSON.parse(doctorOut) as { ok: boolean };
  assert.equal(doctor.ok, true, 'agent-os doctor --pqc --json must return ok: true');

  console.log('\n=== Phase 26 End-to-End Verification (AO-26A..AO-26F) ===');
  console.log(`  [PASS] Open Protocol v1.2 conformance (${v12Report.passed}/${v12Report.totalVectors} real FIPS-203/204/205 vectors)`);
  console.log(`  [PASS] Hybrid KEM (x25519-mlkem768-v1) + Dynamic getRuntimeVersion() == ${getRuntimeVersion()}`);
  console.log(`  [PASS] All ${requiredPaths.length} polyglot SDKs, specs, TLS ingress & docs verified`);
  console.log(`  [PASS] /try/#pqc playground & agent-os doctor --pqc --json verified\n`);
}

run().catch((err) => {
  console.error('[verify-phase26-e2e] FAILED:', err);
  process.exit(1);
});
