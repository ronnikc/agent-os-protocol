#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Runnable Google A2A <-> Agent OS AgentPassport v2 Gateway Starter Kit (Phase 30 / AO-30C)

import { generateKeyPairSync } from 'node:crypto';
import {
  A2aGovernedClient,
  AgentOsGovernanceBridge,
  GovernedA2aGatewayServer,
} from '@agent-os-protocol/governance-bridge';
import {
  computeRequestTermsDigest,
  issueAgentPassport,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';

async function main() {
  const issuer = generateKeyPairSync('ed25519');
  const operator = generateKeyPairSync('ed25519');
  const operatorPubPem = operator.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const issuerPubPem = issuer.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const passport = await issueAgentPassport({
    payload: {
      schema: 'agent-os-passport/v2',
      passportId: 'pass-a2a-demo-01',
      agentDid: 'did:ccd:mainnet:a2a-specialist-01',
      displayName: 'Governed A2A Deploy Specialist',
      rootHumanAnchor: 'did:ccd:mainnet:owner-01',
      rootHumanAnchorKind: 'concordium-account',
      issuerDid: 'did:ccd:mainnet:issuer-01',
      delegationCeiling: {
        allowedActions: ['deploy.preview', 'status.read'],
        allowedOrigins: ['https://api.example.com'],
        maxDailySpendUsd: 25,
        maxDelegationDepth: 2,
      },
      trackRecord: {
        attestationsMerkleRoot: 'a'.repeat(64),
        verifiedTaskCount: 12,
        refusalCount: 0,
        zeroIncidentStreak: 12,
        deliveryScorePct: 100,
      },
      revocationPointer: 'https://lobby.agent-os-protocol.com/revocations/pass-a2a-demo-01',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    },
    issuerPrivateKey: issuer.privateKey,
    issuerPublicKey: issuer.publicKey,
  });

  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-a2a-demo',
    lobbyId: 'lobby-a2a-demo',
    agentId: 'a2a-specialist-01',
    trustedPublicKeys: [operatorPubPem],
  });

  const gateway = new GovernedA2aGatewayServer({
    bridge,
    passport,
    name: 'Agent OS Governed A2A Gateway',
    description: 'Verifiable A2A specialist gated by Open Protocol v2.0 DecisionReceipts',
    skills: [
      { id: 'status.read', name: 'Read Status', description: 'Read-only health probe', mutating: false },
      { id: 'deploy.preview', name: 'Deploy Preview', description: 'Mutating preview deployment', mutating: true },
    ],
    executeTask: ({ skillId, input }) => ({ ok: true, skillId, input }),
  });

  const { port } = await gateway.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const client = new A2aGovernedClient({
      allowLoopbackHttp: true,
      passportVerifyOptions: { trustedIssuerPublicKeyPems: [issuerPubPem] },
    });

    const disc = await client.discoverAndVerify(baseUrl);
    console.log('1. Discovered & verified A2A Agent Card:', { ok: disc.ok, name: disc.ok ? disc.card.name : null });

    const unsigned = await client.sendTask(baseUrl, { skillId: 'deploy.preview', input: { env: 'staging' } });
    console.log('2. Unsigned mutating task refused fail-closed:', unsigned.error);

    const termsDigest = computeRequestTermsDigest({
      title: 'A2A task deploy.preview',
      category: 'a2a_task',
      terms: { skillId: 'deploy.preview', input: { env: 'staging' } },
    });
    const receipt = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: 'req-a2a-01',
        decision: 'approved',
        decided_at: new Date().toISOString(),
        terms_digest: termsDigest,
        actor_id: 'did:ccd:mainnet:owner-01',
        workspace: 'a2a-demo',
      },
      { signerId: 'did:ccd:mainnet:owner-01', privateKey: operator.privateKey, publicKey: operator.publicKey },
    );
    const signed = await client.sendTask(baseUrl, {
      skillId: 'deploy.preview',
      input: { env: 'staging' },
      decisionReceipt: receipt,
    });
    console.log('3. Signed mutating task succeeded:', signed.result);
  } finally {
    await gateway.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
