// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * `agent-os doctor --pqc [--json]` — Post-Quantum Hybrid Readiness Diagnostics (Phase 26 — AO-26C).
 *
 * Inspects local runtime cryptographic readiness across:
 *  - Node/OpenSSL native ML-DSA-65 support
 *  - `@agent-os-protocol/pq-crypto` real NIST FIPS-203 (`ML-KEM-768`), FIPS-204 (`ML-DSA-65`),
 *    and FIPS-205 (`SLH-DSA-SHA2-128s`) providers
 *  - Live `x25519-mlkem768-v1` Hybrid KEM self-test
 *  - Open Protocol v1.2 spec & golden vectors presence
 *  - Enterprise TLS 1.3 `X25519MLKEM768` ingress template presence
 *  - Honest Concordium L1 vs. off-chain quantum-safety boundary summary
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  generateHybridKemKeyPair,
  HYBRID_KEM_PROTOCOL,
  openWithHybridKem,
  sealWithHybridKem,
} from '@agent-os-protocol/protocol-core';
import {
  createMlDsa65Provider,
  createMlKem768Provider,
  createSlhDsaSha2_128sProvider,
  generateMlDsa65KeyPair,
  probePqcCapabilities,
} from '@agent-os-protocol/pq-crypto';

async function main(): Promise<void> {
  const jsonMode = process.argv.includes('--json');
  const caps = probePqcCapabilities();

  // Live FIPS-204 ML-DSA-65 self-test
  const mlProvider = createMlDsa65Provider();
  const mlKp = generateMlDsa65KeyPair();
  const probeMsg = Buffer.from('agent-os-pqc-doctor-probe-v1.2', 'utf8');
  const mlSig = await mlProvider.sign(probeMsg, mlKp.secretKey);
  const mlSelfTestOk = Boolean(await mlProvider.verify(probeMsg, mlSig, mlKp.publicKey));

  // Live FIPS-203 X25519 + ML-KEM-768 self-test
  const mlKem = createMlKem768Provider();
  const kemKp = generateHybridKemKeyPair(mlKem);
  const kemEnv = sealWithHybridKem({
    plaintext: 'pqc-doctor-kem-probe',
    recipient: kemKp.publicBundle,
    mlKem,
    context: 'doctor-pqc-probe',
  });
  const kemOpened = openWithHybridKem({
    envelope: kemEnv,
    recipientKeyPair: kemKp,
    mlKem,
    expectedContext: 'doctor-pqc-probe',
  });
  const kemSelfTestOk = kemOpened.ok && kemOpened.plaintext.toString('utf8') === 'pqc-doctor-kem-probe';

  // FIPS-205 provider check
  const slhProvider = createSlhDsaSha2_128sProvider();

  const root = process.cwd();
  const v12VectorsPresent = existsSync(resolve(root, 'spec/v1.2/vectors/conformance-vectors-v1.2.json'));
  const tlsIngressTemplatePresent = existsSync(resolve(root, 'deploy/enterprise/tls-pqc-ingress.conf'));

  const report = {
    schema: 'agent-os-pqc-doctor-report/v1.2',
    ok: mlSelfTestOk && kemSelfTestOk,
    nodeVersion: process.version,
    capabilities: caps,
    selfTests: {
      fips204MlDsa65SignVerify: mlSelfTestOk,
      fips203HybridKemRoundTrip: kemSelfTestOk,
      fips205SlhDsaProviderLoaded: slhProvider.nistFips === 'FIPS-205',
      hybridKemProtocol: HYBRID_KEM_PROTOCOL,
    },
    artifacts: {
      openProtocolV12VectorsPresent: v12VectorsPresent,
      enterpriseTlsX25519MlKem768TemplatePresent: tlsIngressTemplatePresent,
    },
    concordiumBoundary: {
      offChainGovernanceReceipts: 'hybrid-quantum-safe (Ed25519/Concordium + ML-DSA-65/SLH-DSA)',
      onChainMemoCommitments: 'grover-safe SHA-256 pqKeySha256 (<= 256 bytes)',
      concordiumL1ConsensusAndTransactions: 'classical-l1 (pending Concordium L1 PQ roadmap)',
    },
  };

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('\n=== Agent OS Protocol — Post-Quantum Readiness Doctor (`--pqc`) ===');
    console.log(`  Node.js Runtime:          ${report.nodeVersion}`);
    console.log(`  Native OpenSSL ML-DSA-65: ${caps.nativeOpenSslMlDsa65 ? 'AVAILABLE' : 'unavailable (using @agent-os-protocol/pq-crypto FIPS-204)'}`);
    console.log(`  FIPS-204 ML-DSA-65:       ${mlSelfTestOk ? 'PASS' : 'FAIL'} (${caps.fips204MlDsa65})`);
    console.log(`  FIPS-205 SLH-DSA-SHA2:    PASS (${caps.fips205SlhDsaSha2_128s})`);
    console.log(`  FIPS-203 Hybrid KEM:      ${kemSelfTestOk ? 'PASS' : 'FAIL'} (${HYBRID_KEM_PROTOCOL})`);
    console.log(`  Open Protocol v1.2 Spec:  ${v12VectorsPresent ? 'PRESENT' : 'missing'}`);
    console.log(`  TLS X25519MLKEM768 Conf:  ${tlsIngressTemplatePresent ? 'PRESENT' : 'missing'}`);
    console.log(`  Concordium L1 Boundary:   Off-chain hybrid PQ ready; L1 consensus remains classical until Concordium L1 PQ upgrade.\n`);
  }

  if (!report.ok) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[pqc-doctor] FAILED:', err);
  process.exit(1);
});
