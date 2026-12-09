// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Phase 4 Sprint 4.3.0 — End-to-End Live Showcase:
//   Unites EUDI PID SD-JWT VC + Trust-Inherited Derived Passkeys (@agent-os/identity-derived),
//   ePD 5(3) / GDPR / IEEE 7012 / CCPA-GPC negotiation (@agent-os/consent-negotiation),
//   and x402 PLT memo-hash pay-for-access (@agent-os-protocol/concordium-commerce).

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  DerivedPasskeyRegistry,
  PresentationSessionManager,
  createEudiPidAdapter,
  createTestWebAuthnResponse,
  issueTestSdJwtVc,
} from '@agent-os/identity-derived';
import {
  ConsentNegotiationSessionStore,
  buildValidFirstPartyManifestInput,
  buildValidPreferenceProfile,
  createBilateralReceipt,
  createSignedDisclosureManifest,
  evaluateConsentNegotiation,
  verifyBilateralReceipt,
  type RevocationSignal,
} from '@agent-os/consent-negotiation';
import { AccountAddress } from '@concordium/web-sdk';
import {
  buildSpendStatement,
  hashPaymentReceipt,
  validatePaymentReceipt,
  type PaymentReceipt,
} from '@agent-os-protocol/concordium-commerce';
import { startPhase4SandboxServer } from './server.js';

async function main() {
  console.log('phase4-cmp-showcase — End-to-End Compliant Agentic Web Walkthrough\n');

  const userKeys = crypto.generateKeyPairSync('ed25519');
  const siteKeys = crypto.generateKeyPairSync('ed25519');
  const publisherOrigin = 'https://news.example';
  const manifestV1 = createSignedDisclosureManifest(buildValidFirstPartyManifestInput());
  const revocations: RevocationSignal[] = [];
  const store = new ConsentNegotiationSessionStore({
    outbox: {
      dispatch(sig) {
        revocations.push(sig);
      },
    },
  });

  // Scenario 1: EU visitor/agent auto-rejects non-essential tracking (ePD 5(3) fail-closed)
  const euRejectEval = evaluateConsentNegotiation({
    manifest: manifestV1,
    profile: { ...buildValidPreferenceProfile(), defaultAction: 'reject-all' },
    regime: 'eu-opt-in',
  });
  assert.equal(euRejectEval.outcome, 'auto-reject');
  assert.equal(euRejectEval.requiresHumanApproval, false);
  const euRejectReceipt = createBilateralReceipt({
    evaluation: euRejectEval,
    manifest: manifestV1,
    principalId: 'did:ccd:testnet:eu-visitor',
    actorType: 'delegated-agent',
    userOrAgentKeyPair: userKeys,
    siteCmpKeyPair: siteKeys,
  });
  store.recordAgreement(euRejectReceipt);
  assert.equal(
    store.isPurposeAllowed({
      principalId: 'did:ccd:testnet:eu-visitor',
      controllerOrigin: publisherOrigin,
      purpose: 'first-party-analytics',
      currentDisclosureHash: manifestV1.disclosureHash,
    }),
    false
  );
  console.log('  ✓ Scenario 1: EU visitor auto-reject enforces fail-closed tracking gate');

  // Scenario 2: US visitor sends Sec-GPC: 1 + CCPA Do-Not-Sell-or-Share
  const usManifestInput = buildValidFirstPartyManifestInput();
  usManifestInput.purposes = [
    usManifestInput.purposes[0],
    {
      id: 'data-sale-sharing',
      legalBasis: 'opt-out-permitted',
      description: 'Audience segment sharing with named commercial advertising partners.',
      dataCollected: ['hashed-session-id'],
      terminalStorageItems: [{ name: '_sale', kind: 'cookie', durationSeconds: 86400, strictlyNecessary: false }],
      namedRecipients: [{ id: 'adx-1', name: 'AdExchange Corp', role: 'third-party-recipient', country: 'US' }],
      retentionDays: 60,
      involvesSaleOrSharing: true,
    },
  ];
  const usManifest = createSignedDisclosureManifest(usManifestInput);
  const usEval = evaluateConsentNegotiation({
    manifest: usManifest,
    profile: buildValidPreferenceProfile(),
    regime: 'us-opt-out',
  });
  assert.equal(usEval.outcome, 'auto-opt-out');
  assert.equal(usEval.gpcActive, true);
  assert.equal(
    usEval.purposeDecisions.find((d) => d.purpose === 'data-sale-sharing')?.decision,
    'opt-out'
  );
  console.log('  ✓ Scenario 2: US Sec-GPC: 1 + CCPA opt-out honored automatically without override');

  // Scenario 3: EUDI PID SD-JWT VC -> Derived Passkey (national_authority) -> IEEE 7012 MyTerms + Coarse Interests
  const issuerKeys = crypto.generateKeyPairSync('ed25519');
  const issuerJwk = issuerKeys.publicKey.export({ format: 'jwk' }) as crypto.JsonWebKey;
  const holderEc = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const holderEcJwk = holderEc.publicKey.export({ format: 'jwk' }) as crypto.JsonWebKey;
  const sessions = new PresentationSessionManager({
    adapters: [
      createEudiPidAdapter({
        trustedIssuers: [
          {
            issuerId: 'https://pid-issuer.eu.example',
            country: 'DK',
            publicKeys: [issuerJwk],
            allowedVcts: ['urn:eudi:pid:1'],
          },
        ],
        environment: 'sandbox',
      }),
    ],
  });
  const req = sessions.createRequest({
    walletId: 'eudi-pid',
    tenant: 'news-example',
    origin: publisherOrigin,
    purpose: 'derived_passkey_enrollment',
    policyVersion: manifestV1.policyVersion,
    requestedPredicates: ['pid_verified', 'age_over_18', 'eu_resident'],
  });
  const sdJwt = issueTestSdJwtVc({
    issuerId: 'https://pid-issuer.eu.example',
    vct: 'urn:eudi:pid:1',
    issuerPrivateKey: issuerKeys.privateKey,
    issuerAlg: 'EdDSA',
    disclosableClaims: { age_over_18: true, resident_country: 'DK', given_name: 'Alice' },
    disclosedKeys: ['age_over_18', 'resident_country'],
    holderPublicJwk: holderEcJwk,
    holderPrivateKey: holderEc.privateKey,
    holderAlg: 'ES256',
    nonce: req.nonce,
    audience: publisherOrigin,
  });
  const verdict = await sessions.submitPresentation({
    sessionId: req.sessionId,
    origin: publisherOrigin,
    tenant: 'news-example',
    presentation: sdJwt,
  });
  assert.equal(verdict.status, 'verified');
  assert.equal(verdict.trustQuality, 'national_authority');

  const passkeys = new DerivedPasskeyRegistry({ attestationSecret: 'showcase-attestation-secret' });
  const enrollCh = passkeys.beginEnrollment({
    originVerdict: verdict,
    tenant: 'news-example',
    origin: publisherOrigin,
    rpId: 'news.example',
    deviceLabel: 'Demo Browser Passkey',
  });
  const passkeyKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const passkeyJwk = passkeyKeys.publicKey.export({ format: 'jwk' }) as crypto.JsonWebKey;
  const webAuthnAttestation = createTestWebAuthnResponse({
    type: 'webauthn.create',
    challenge: enrollCh.challenge,
    origin: publisherOrigin,
    rpId: 'news.example',
    credentialId: 'pk-alice-device-1',
    privateKey: passkeyKeys.privateKey,
    alg: 'ES256',
    signCount: 1,
  });
  const derivedPasskey = passkeys.completeEnrollment({
    ...webAuthnAttestation,
    challengeId: enrollCh.challengeId,
    origin: publisherOrigin,
    tenant: 'news-example',
    publicKeyJwk: passkeyJwk,
    alg: 'ES256',
    prfSupported: true,
  });
  assert.equal(derivedPasskey.record.trustQuality, 'national_authority');
  assert.equal(passkeys.verifyAttestation(derivedPasskey.attestation).valid, true);

  const myTermsEval = evaluateConsentNegotiation({
    manifest: manifestV1,
    profile: buildValidPreferenceProfile(),
    regime: 'eu-opt-in',
  });
  assert.equal(myTermsEval.outcome, 'bounded-auto-accept');
  assert.equal(myTermsEval.matchedIeee7012Term, 'IEEE-7012:INTENT-PERSONALIZATION');
  const myTermsReceipt = createBilateralReceipt({
    evaluation: myTermsEval,
    manifest: manifestV1,
    principalId: 'did:ccd:testnet:user-alice',
    agentDid: 'did:ccd:testnet:agent-alice-1',
    actorType: 'delegated-agent',
    userOrAgentKeyPair: userKeys,
    siteCmpKeyPair: siteKeys,
  });
  assert.equal(verifyBilateralReceipt(myTermsReceipt).valid, true);
  store.recordAgreement(myTermsReceipt);
  const interests = store.getActiveCoarseInterests({
    principalId: 'did:ccd:testnet:user-alice',
    controllerOrigin: publisherOrigin,
    currentDisclosureHash: manifestV1.disclosureHash,
  });
  assert.deepEqual(interests, ['developer-tools', 'privacy-security', 'european-news']);
  console.log('  ✓ Scenario 3: EUDI PID -> Derived Passkey (national_authority) -> IEEE 7012 MyTerms + non-tracking interests');

  // Scenario 4: Site adds undeclared third-party ad vendor -> fail-closed escalation to human
  const expandedInput = buildValidFirstPartyManifestInput();
  expandedInput.purposes[1].namedRecipients = [
    { id: 'thirdparty-ad-1', name: 'External AdNetwork Ltd', role: 'third-party-recipient', country: 'US' },
  ];
  const expandedManifest = createSignedDisclosureManifest(expandedInput);
  const escalatedEval = evaluateConsentNegotiation({
    manifest: expandedManifest,
    profile: buildValidPreferenceProfile(),
  });
  assert.equal(escalatedEval.outcome, 'escalate-to-human');
  assert.equal(escalatedEval.requiresHumanApproval, true);
  assert.deepEqual(escalatedEval.sharedCoarseInterests, []);
  console.log('  ✓ Scenario 4: Undeclared third-party vendor forces fail-closed human escalation');

  // Scenario 5: x402 PLT Pay-for-Access micropayment stays strictly separate from privacy consent
  const payToAddr = AccountAddress.fromBuffer(Buffer.alloc(32, 7)).address;
  const payerAddr = AccountAddress.fromBuffer(Buffer.alloc(32, 9)).address;
  const testnetCaip2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27' as const;
  const paymentReceipt: PaymentReceipt = {
    version: 1,
    resource: 'https://news.example/articles/agentic-privacy-2026',
    payTo: payToAddr,
    asset: 'EUDemo',
    amount: '250000', // 0.25 EUDemo
    network: testnetCaip2,
    taskId: 'article-read-001',
    issuedAt: new Date().toISOString(),
    nonce: crypto.randomBytes(12).toString('hex'),
  };
  validatePaymentReceipt(paymentReceipt);
  const memoHash = hashPaymentReceipt(paymentReceipt);
  assert.equal(memoHash.length, 64);

  const statement = await buildSpendStatement(payerAddr, [
    {
      timestamp: paymentReceipt.issuedAt,
      txHash: 'a'.repeat(64),
      network: testnetCaip2,
      asset: 'EUDemo',
      amount: '250000',
      payer: payerAddr,
      payTo: payToAddr,
      memoHex: memoHash,
    },
  ]);
  assert.equal(statement.totalsByAsset.EUDemo, '250000');
  // Paying for an article MUST NOT enable tracking for a visitor who rejected consent!
  assert.equal(
    store.isPurposeAllowed({
      principalId: 'did:ccd:testnet:eu-visitor',
      controllerOrigin: publisherOrigin,
      purpose: 'first-party-analytics',
      currentDisclosureHash: manifestV1.disclosureHash,
    }),
    false
  );
  console.log(`  ✓ Scenario 5: x402 PLT pay-for-access settled (memo=${memoHash.slice(0, 12)}...) with strict consent isolation`);

  // Scenario 6: Instant human withdrawal flips gate & broadcasts revocation outbox
  const withdrawal = await store.withdrawAgreement({
    receiptId: myTermsReceipt.payload.receiptId,
    principalId: 'did:ccd:testnet:user-alice',
    actorType: 'human',
    reason: 'human-clicked-withdraw',
  });
  assert.equal(withdrawal.ok, true);
  assert.equal(revocations.length, 1);
  assert.equal(
    store.isPurposeAllowed({
      principalId: 'did:ccd:testnet:user-alice',
      controllerOrigin: publisherOrigin,
      purpose: 'first-party-analytics',
      currentDisclosureHash: manifestV1.disclosureHash,
    }),
    false
  );
  assert.deepEqual(
    store.getActiveCoarseInterests({
      principalId: 'did:ccd:testnet:user-alice',
      controllerOrigin: publisherOrigin,
      currentDisclosureHash: manifestV1.disclosureHash,
    }),
    []
  );
  console.log('  ✓ Scenario 6: Instant withdrawal flips tracking gate, strips interests, and dispatches revocation outbox');

  // Scenario 7: Live HTTP interactive browser sandbox server end-to-end check
  const sandbox = await startPhase4SandboxServer({ port: 0 });
  try {
    const htmlRes = await fetch(`${sandbox.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Nordic News Cooperative/);

    const manifestRes = await fetch(`${sandbox.url}/.well-known/aesirx-disclosure-manifest.json`);
    assert.equal(manifestRes.status, 200);
    const liveManifest = (await manifestRes.json()) as { disclosureHash: string };
    assert.ok(liveManifest.disclosureHash.length === 64);

    const negRes = await fetch(`${sandbox.url}/api/negotiate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-GPC': '1' },
      body: JSON.stringify({ regime: 'eu-opt-in', defaultAction: 'negotiate-within-bounds', gpc: true }),
    });
    const negState = (await negRes.json()) as {
      trackingGate: { firstPartyAnalyticsAllowed: boolean };
      receiptVerified: boolean;
    };
    assert.equal(negState.receiptVerified, true);
    assert.equal(negState.trackingGate.firstPartyAnalyticsAllowed, true);

    const toggleRes = await fetch(`${sandbox.url}/api/toggle-ad-vendor`, { method: 'POST' });
    const afterToggle = (await toggleRes.json()) as {
      trackingGate: { firstPartyAnalyticsAllowed: boolean };
    };
    // Rotating manifest invalidates prior consent fail-closed immediately
    assert.equal(afterToggle.trackingGate.firstPartyAnalyticsAllowed, false);

    const payRes = await fetch(`${sandbox.url}/api/pay-x402`, { method: 'POST' });
    const afterPay = (await payRes.json()) as {
      lastPayment: { memoHash: string };
      trackingGate: { firstPartyAnalyticsAllowed: boolean };
    };
    assert.equal(afterPay.lastPayment.memoHash.length, 64);
    assert.equal(afterPay.trackingGate.firstPartyAnalyticsAllowed, false);
  } finally {
    await sandbox.close();
  }
  console.log('  ✓ Scenario 7: Interactive HTTP browser sandbox server verified end-to-end');

  console.log('\n7 passed, 0 failed');
  console.log('phase4-cmp-showcase: all scenarios passed ✓');
}

main().catch((err) => {
  console.error('phase4-cmp-showcase failed:', err);
  process.exit(1);
});
