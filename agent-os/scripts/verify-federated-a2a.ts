// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 15.0.0 (`AO-15A`) Verification Gate — Federated Cross-Org A2A Discovery
 * & Verifiable Handoffs across Two Isolated Lobby Instances (Org A <-> Org B).
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeVerifierContractSha256,
  discoverRemoteFederation,
  dispatchFederatedHandoff,
  signDecisionReceiptEd25519,
  signFederatedAgentCard,
  validateFederationEndpointUrl,
  verifyFederatedAgentCard,
  type FederatedHandoffOffer,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import { AccountAddress } from '@concordium/web-sdk';
import { computeCommerceQuoteTermsDigest } from '@agent-os-protocol/concordium-commerce';
import {
  buildValidFirstPartyManifestInput,
  buildValidPreferenceProfile,
  createBilateralReceipt,
  createSignedDisclosureManifest,
  evaluateConsentNegotiation,
} from '@agent-os/consent-negotiation';
import {
  FederationRegistry,
  InMemoryLobbyStore,
  startLobbyServer,
} from '@agent-os/lobby-server';

async function run(): Promise<void> {
  // ── Check 1: SSRF guard blocks non-HTTPS, private IPs, metadata endpoints, and unopted loopback ──
  assert.equal(validateFederationEndpointUrl('https://partner-lobby.example/handoff').ok, true);
  assert.equal(validateFederationEndpointUrl('http://127.0.0.1:4730/handoff', { allowLoopback: true }).ok, true);
  assert.equal(validateFederationEndpointUrl('http://127.0.0.1:4730/handoff').ok, false, 'Loopback blocked without opt-in');
  assert.equal(validateFederationEndpointUrl('http://partner-lobby.example/handoff').ok, false, 'Plain HTTP blocked');
  assert.equal(validateFederationEndpointUrl('https://169.254.169.254/latest/meta-data').ok, false, 'Cloud metadata IP blocked');
  assert.equal(validateFederationEndpointUrl('https://10.0.0.42/handoff').ok, false, 'Private RFC1918 IP blocked');
  assert.equal(validateFederationEndpointUrl('https://internal.service.local/handoff').ok, false, '.local blocked');
  console.log('  [PASS] Check 1: Cross-org federation SSRF guard enforces HTTPS-only & blocks private/metadata IPs');

  // Boot two isolated Lobby Servers: Org A (Buyer) and Org B (Seller)
  const sellerKey = generateKeyPairSync('ed25519');
  const buyerKey = generateKeyPairSync('ed25519');
  const sellerDid = 'did:ccd:mainnet:org-b-security-specialist';

  const manifestKeys = generateKeyPairSync('ed25519');
  const disclosureManifest = createSignedDisclosureManifest(buildValidFirstPartyManifestInput());
  const sellerPayTo = AccountAddress.fromBuffer(new Uint8Array(32).fill(7).buffer).address;

  const sellerRegistry = new FederationRegistry({
    orgId: 'org-b-security-lab',
    lobbyId: 'lobby-org-b',
    displayName: 'Org B Security Specialists',
    handoffUrl: '', // populated after listen
    onExecuteHandoff: async (offer) => {
      const artifactBody = JSON.stringify({ offerId: offer.offerId, findings: 0, status: 'clean' });
      const artifactSha256 = createHash('sha256').update(artifactBody).digest('hex');
      return {
        artifactSummary: 'Independent OWASP audit completed cleanly (0 critical findings).',
        artifactSha256,
        verificationVerdict: {
          verdictId: `verd_${randomUUID().slice(0, 8)}`,
          taskId: offer.offerId,
          verifierId: offer.verifierContract.id,
          kind: offer.verifierContract.kind,
          passed: true,
          artifactSha256,
          summary: 'Agreed security verifier passed.',
          executedAt: new Date().toISOString(),
          durationMs: 42,
        },
      };
    },
  });

  const orgAStore = new InMemoryLobbyStore(join(tmpdir(), `agent-os-15a-orga-${randomUUID()}.json`), true);
  const orgBStore = new InMemoryLobbyStore(join(tmpdir(), `agent-os-15a-orgb-${randomUUID()}.json`), true);
  const orgAServer = await startLobbyServer({ port: 0, store: orgAStore, autoDefaultLobby: false });
  const orgBServer = await startLobbyServer({
    port: 0,
    store: orgBStore,
    autoDefaultLobby: false,
    federationRegistry: sellerRegistry,
  });

  try {
    const orgBOrigin = `http://127.0.0.1:${orgBServer.port}`;
    const handoffUrl = `${orgBOrigin}/api/v1/agent-lobby/federation/handoff`;
    sellerRegistry.setHandoffUrl(handoffUrl);

    const signedCard = signFederatedAgentCard(
      {
        orgId: 'org-b-security-lab',
        lobbyId: 'lobby-org-b',
        agentDid: sellerDid,
        displayName: 'Org B Smart Contract Auditor',
        capabilities: ['security-audit', 'owasp-review'],
        protocols: ['a2a', 'mcp'],
        x402Pricing: { asset: 'CCD', amount: '25000000', recipient: sellerPayTo, network: 'ccd:testnet' },
        consentDisclosure: {
          regime: 'eu-epd-gdpr',
          ieee7012Term: 'SD-BASE',
          disclosureHash: disclosureManifest.disclosureHash,
        },
        handoffEndpoint: handoffUrl,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
      { privateKey: sellerKey.privateKey, publicKey: sellerKey.publicKey, alg: 'ed25519' },
    );
    sellerRegistry.registerAgentCard(signedCard);

    // ── Check 2: Org A discovers Org B's signed Agent Card & verifies signature + revocation ──
    const disc = await discoverRemoteFederation(orgBOrigin, { allowLoopback: true });
    assert.equal(disc.ok, true, 'Org A discovers Org B federation document');
    if (!disc.ok) throw new Error('expected discovery');
    assert.equal(disc.document.agents.length, 1);

    const cardCheck = await verifyFederatedAgentCard(disc.document.agents[0]);
    assert.equal(cardCheck.valid, true, 'Signed Agent Card verifies cleanly');

    // Forged Agent Card must fail closed
    const forgedCard = { ...disc.document.agents[0], displayName: 'Tampered Auditor' };
    const forgedCheck = await verifyFederatedAgentCard(forgedCard);
    assert.equal(forgedCheck.valid, false, 'Tampered Agent Card must fail closed');

    // Revoked DID must fail closed
    const revokedCheck = await verifyFederatedAgentCard(disc.document.agents[0], {
      isRevoked: (did) => did === sellerDid,
    });
    assert.equal(revokedCheck.valid, false);
    assert.equal(revokedCheck.code, 'AGENT_REVOKED');
    console.log('  [PASS] Check 2: Signed Agent Card discovery, tamper rejection & revocation guard');

    // ── Check 3: Pre-task x402 + IEEE 7012 negotiation + Buyer DecisionReceipt + Verifiable Handoff ──
    const quoteTermsDigest = computeCommerceQuoteTermsDigest(
      {
        scheme: 'exact',
        network: 'ccd:testnet',
        payTo: sellerPayTo,
        asset: 'CCD',
        amount: '25000000',
        maxTimeoutSeconds: 300,
        extra: {},
      },
      { resource: handoffUrl },
    );

    const profile = buildValidPreferenceProfile();
    const consentEval = evaluateConsentNegotiation({
      manifest: disclosureManifest,
      profile,
    });
    const bilateralReceipt = createBilateralReceipt({
      manifest: disclosureManifest,
      evaluation: consentEval,
      principalId: 'did:ccd:org-a-owner',
      agentDid: sellerDid,
      actorType: 'delegated-agent',
      siteCmpKeyPair: manifestKeys,
      userOrAgentKeyPair: buyerKey,
    });
    const consentReceiptHash = createHash('sha256').update(JSON.stringify(bilateralReceipt)).digest('hex');

    const verifierContract: TaskVerifierContract = {
      id: 'org-b-audit-verifier',
      kind: 'json-schema',
      description: 'Audit report JSON contains findings and status',
      targetPath: 'audit-report.json',
      requiredKeys: ['findings', 'status'],
      required: true,
    };
    const verifierContractSha256 = computeVerifierContractSha256(verifierContract);

    const offerId = `fed_${randomUUID().slice(0, 8)}`;
    const buyerReceipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: offerId,
        lobby_id: 'lobby-org-a',
        decision: 'approved',
        agent_id: sellerDid,
        terms_digest: quoteTermsDigest,
        decided_by: 'did:ccd:org-a-owner',
        decided_at: new Date().toISOString(),
      }),
      { privateKey: buyerKey.privateKey, publicKey: buyerKey.publicKey, signerId: 'did:ccd:org-a-owner' },
    );

    const validOffer: FederatedHandoffOffer = {
      offerId,
      buyerOrgId: 'org-a-product',
      sellerOrgId: 'org-b-security-lab',
      sellerAgentDid: sellerDid,
      taskTitle: 'Audit release smart contract',
      taskDescription: 'Return verified OWASP audit artifact.',
      quoteTermsDigest,
      consentReceiptHash,
      verifierContract,
      verifierContractSha256,
      buyerDecisionReceipts: [buyerReceipt],
      createdAt: new Date().toISOString(),
    };

    const handoffRes = await dispatchFederatedHandoff(validOffer, handoffUrl, { allowLoopback: true });
    assert.equal(handoffRes.ok, true, `Expected valid cross-org handoff to succeed: ${JSON.stringify(handoffRes)}`);
    if (handoffRes.ok) {
      assert.equal(handoffRes.result.status, 'completed');
      assert.equal(handoffRes.result.verificationVerdict?.passed, true);
      assert.equal(handoffRes.result.verifierContractSha256, verifierContractSha256);
    }
    console.log('  [PASS] Check 3: Cross-org x402 + IEEE 7012 negotiation & verifiable handoff completed (Org A <-> Org B)');

    // ── Check 4: Fail-closed boundary checks (secret leak 400, verifier mismatch 409, tampered receipt 403) ──
    const leakyOffer = {
      ...validOffer,
      offerId: 'fed_leaky',
      taskDescription: 'Use api key sk-ant-supersecret1234567890abcdef',
    };
    const leakyRes = await dispatchFederatedHandoff(leakyOffer, handoffUrl, { allowLoopback: true });
    assert.equal(leakyRes.ok, false);
    if (!leakyRes.ok) assert.equal(leakyRes.code, 'SECRET_MATERIAL_FORBIDDEN');

    const badVerifierOffer: FederatedHandoffOffer = {
      ...validOffer,
      offerId: 'fed_bad_verifier',
      verifierContractSha256: '0'.repeat(64),
    };
    const badVerifierRes = await dispatchFederatedHandoff(badVerifierOffer, handoffUrl, { allowLoopback: true });
    assert.equal(badVerifierRes.ok, false);
    if (!badVerifierRes.ok) {
      assert.equal(badVerifierRes.status, 409);
      assert.equal(badVerifierRes.code, 'VERIFIER_CONTRACT_MISMATCH');
    }

    const tamperedReceiptOffer: FederatedHandoffOffer = {
      ...validOffer,
      offerId: 'fed_bad_rcpt',
      buyerDecisionReceipts: [{ ...buyerReceipt, signature: 'A'.repeat(86) }],
    };
    const badRcptRes = await dispatchFederatedHandoff(tamperedReceiptOffer, handoffUrl, { allowLoopback: true });
    assert.equal(badRcptRes.ok, false);
    if (!badRcptRes.ok) {
      assert.equal(badRcptRes.status, 403);
      assert.equal(badRcptRes.code, 'INVALID_BUYER_RECEIPT');
    }
    console.log('  [PASS] Check 4: Fail-closed cross-org guards (secret leak 400, verifier mismatch 409, tampered receipt 403)');

    console.log('\nPASS: verify-federated-a2a (4/4 checks passed)');
  } finally {
    await Promise.all([orgAServer.close(), orgBServer.close()]);
  }
}

run().catch((err) => {
  console.error('FAIL: verify-federated-a2a', err);
  process.exit(1);
});
