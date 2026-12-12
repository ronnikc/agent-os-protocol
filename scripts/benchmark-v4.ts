// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Reproducible v4 Governance, Hybrid PQ & SmartDispatch-120 Benchmark Suite (`AO-30E`).
 * Run via: `npm run benchmark-v4`
 */

import { generateKeyPairSync } from 'node:crypto';
import {
  auditAgentRoster,
  computeRequestTermsDigest,
  routeTaskAcrossRoster,
  signDecisionReceiptEd25519,
  SwarmSessionRuntime,
  verifyDecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import { createMlDsa65Provider, generateMlDsa65KeyPair } from '@agent-os-protocol/pq-crypto';

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
}

export async function runV4BenchmarkSuite() {
  const root = process.cwd();
  const edKeys = generateKeyPairSync('ed25519');
  const edPubPem = edKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  // 1. Ed25519 DecisionReceipt sign + verify (200 iterations)
  const termsDigest = computeRequestTermsDigest({
    title: 'Benchmark payment',
    category: 'payment',
    terms: { amount: '100', currency: 'EUR' },
  });
  const edSamples: number[] = [];
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now();
    const r = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: `bench-${i}`,
        decision: 'approved',
        decided_at: '2026-12-12T12:00:00.000Z',
        terms_digest: termsDigest,
        actor_id: 'did:ccd:mainnet:bench',
        workspace: 'bench',
      },
      { signerId: 'did:ccd:mainnet:bench', privateKey: edKeys.privateKey, publicKey: edKeys.publicKey },
    );
    const v = verifyDecisionReceipt(r, { trustedPublicKeys: [edPubPem], expectedTermsDigest: termsDigest });
    if (!v.valid) throw new Error('Ed25519 benchmark verify failed');
    edSamples.push(performance.now() - t0);
  }

  // 2. Hybrid NIST FIPS-204 ML-DSA-65 sign + verify (20 iterations)
  const mlDsa = createMlDsa65Provider();
  const pqKp = generateMlDsa65KeyPair();
  const msg = Buffer.from(`agent-os-bench-v4:${termsDigest}`, 'utf8');
  const pqSignSamples: number[] = [];
  const pqVerifySamples: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const sig = await mlDsa.sign(msg, pqKp.secretKey);
    const t1 = performance.now();
    const ok = await mlDsa.verify(msg, sig, pqKp.publicKey);
    const t2 = performance.now();
    if (!ok) throw new Error('ML-DSA-65 benchmark verify failed');
    pqSignSamples.push(t1 - t0);
    pqVerifySamples.push(t2 - t1);
  }

  // 3. SmartDispatch-120 routing across all 120 specialists
  const roster = auditAgentRoster({ rootDir: root });
  const dispatchSamples: number[] = [];
  for (const agent of roster.agents) {
    const prompt = `Execute ${agent.title}: ${agent.scope}`;
    const t0 = performance.now();
    routeTaskAcrossRoster(prompt, roster.agents, 3);
    dispatchSamples.push(performance.now() - t0);
  }

  // 4. SwarmSessionRuntime 3-wave 4-node DAG orchestration overhead
  const tSwarm0 = performance.now();
  const rt = new SwarmSessionRuntime({
    sessionId: 'bench-swarm-01',
    goal: 'Benchmark 4-node DAG',
    rootHumanDid: 'did:ccd:mainnet:bench',
    rootAllowedActions: ['repo.read', 'repo.write'],
    totalBudgetUsd: 5.0,
    signer: { id: 'bench', privateKey: edKeys.privateKey, publicKey: edKeys.publicKey },
    nodes: [
      { nodeId: 'n1', agentSlug: 'planning', taskPrompt: 'plan', dependsOn: [], allowedActions: ['repo.read'], maxSpendUsd: 1 },
      { nodeId: 'n2', agentSlug: 'backend', taskPrompt: 'api', dependsOn: ['n1'], allowedActions: ['repo.write'], maxSpendUsd: 1 },
      { nodeId: 'n3', agentSlug: 'frontend', taskPrompt: 'ui', dependsOn: ['n1'], allowedActions: ['repo.write'], maxSpendUsd: 1 },
      { nodeId: 'n4', agentSlug: 'security', taskPrompt: 'audit', dependsOn: ['n2', 'n3'], allowedActions: ['repo.read'], maxSpendUsd: 1 },
    ],
  });
  await rt.run(async () => ({ summary: 'ok', actualSpendUsd: 0.01, passed: true }));
  const swarmTotalMs = performance.now() - tSwarm0;

  return {
    nodeVersion: process.version,
    platform: process.platform,
    rosterSize: roster.agentCount,
    ed25519SignAndVerifyP95Ms: Number(p95(edSamples).toFixed(3)),
    mlDsa65SignP95Ms: Number(p95(pqSignSamples).toFixed(3)),
    mlDsa65VerifyP95Ms: Number(p95(pqVerifySamples).toFixed(3)),
    smartDispatch120P95Ms: Number(p95(dispatchSamples).toFixed(3)),
    swarm4NodeDagTotalMs: Number(swarmTotalMs.toFixed(3)),
  };
}

if (process.argv[1]?.endsWith('benchmark-v4.ts')) {
  runV4BenchmarkSuite()
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
    })
    .catch((err) => {
      console.error('[benchmark-v4] FAILED:', err);
      process.exit(1);
    });
}
