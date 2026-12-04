// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  ConsentNegotiationSessionStore,
  buildValidFirstPartyManifestInput,
  buildValidPreferenceProfile,
  createBilateralReceipt,
  createSignedDisclosureManifest,
  evaluateConsentNegotiation,
  runComplianceVectorSuite,
  verifyBilateralReceipt,
  type RevocationSignal,
} from '@agent-os/consent-negotiation';

async function main() {
  console.log('verify-consent — Phase 4 ePD 5(3) / GDPR / IEEE 7012 / CCPA-GPC compliance & engine checks\n');

  // Sprint 4.0.0: 16 contract compliance vectors
  const vectors = runComplianceVectorSuite();
  for (const v of vectors) {
    console.log(`  ✓ ${v.id}: ${v.description}`);
  }

  let engineChecks = 0;
  const runCheck = async (label: string, fn: () => void | Promise<void>) => {
    await fn();
    engineChecks += 1;
    console.log(`  ✓ ${label}`);
  };

  const userKeys = crypto.generateKeyPairSync('ed25519');
  const siteKeys = crypto.generateKeyPairSync('ed25519');

  await runCheck('E4-01: reject-all executes auto-reject with zero human prompt and zero coarse interests', () => {
    const manifest = createSignedDisclosureManifest(buildValidFirstPartyManifestInput());
    const profile = { ...buildValidPreferenceProfile(), defaultAction: 'reject-all' as const };
    const evalRes = evaluateConsentNegotiation({ manifest, profile });
    assert.equal(evalRes.outcome, 'auto-reject');
    assert.equal(evalRes.requiresHumanApproval, false);
    assert.deepEqual(evalRes.sharedCoarseInterests, []);
  });

  await runCheck('E4-02: IEEE 7012 INTENT-PERSONALIZATION match yields bounded-auto-accept + coarse interests', () => {
    const manifest = createSignedDisclosureManifest(buildValidFirstPartyManifestInput());
    const profile = buildValidPreferenceProfile();
    const evalRes = evaluateConsentNegotiation({ manifest, profile });
    assert.equal(evalRes.outcome, 'bounded-auto-accept');
    assert.equal(evalRes.matchedIeee7012Term, 'IEEE-7012:INTENT-PERSONALIZATION');
    assert.equal(evalRes.requiresHumanApproval, false);
    assert.deepEqual(evalRes.sharedCoarseInterests, ['developer-tools', 'privacy-security', 'european-news']);
  });

  await runCheck('E4-03: adding an unlisted third-party vendor forces fail-closed escalate-to-human', () => {
    const input = buildValidFirstPartyManifestInput();
    input.purposes[1].namedRecipients = [
      { id: 'adtech-1', name: 'TrackCorp International Ltd', role: 'third-party-recipient', country: 'US' },
    ];
    const manifest = createSignedDisclosureManifest(input);
    const evalRes = evaluateConsentNegotiation({ manifest, profile: buildValidPreferenceProfile() });
    assert.equal(evalRes.outcome, 'escalate-to-human');
    assert.equal(evalRes.requiresHumanApproval, true);
    assert.deepEqual(evalRes.sharedCoarseInterests, []);
  });

  await runCheck('E4-04: US Sec-GPC: 1 + CCPA Do-Not-Sell-or-Share yields auto-opt-out without override', () => {
    const input = buildValidFirstPartyManifestInput();
    input.purposes = [
      input.purposes[0],
      {
        id: 'data-sale-sharing',
        legalBasis: 'opt-out-permitted',
        description: 'Audience data sharing with named commercial advertising partners.',
        dataCollected: ['hashed-session-id'],
        terminalStorageItems: [{ name: '_sale', kind: 'cookie', durationSeconds: 86400, strictlyNecessary: false }],
        namedRecipients: [{ id: 'broker-1', name: 'Acme Data Exchange Inc', role: 'third-party-recipient', country: 'US' }],
        retentionDays: 60,
        involvesSaleOrSharing: true,
      },
    ];
    const manifest = createSignedDisclosureManifest(input);
    const evalRes = evaluateConsentNegotiation({
      manifest,
      profile: buildValidPreferenceProfile(),
      regime: 'us-opt-out',
    });
    assert.equal(evalRes.outcome, 'auto-opt-out');
    assert.equal(evalRes.gpcActive, true);
    const saleDecision = evalRes.purposeDecisions.find((d) => d.purpose === 'data-sale-sharing');
    assert.equal(saleDecision?.decision, 'opt-out');
  });

  await runCheck('E4-05: bilateral signed receipt verifies cleanly and rejects tampering', () => {
    const manifest = createSignedDisclosureManifest(buildValidFirstPartyManifestInput());
    const evalRes = evaluateConsentNegotiation({ manifest, profile: buildValidPreferenceProfile() });
    const receipt = createBilateralReceipt({
      evaluation: evalRes,
      manifest,
      principalId: 'did:ccd:testnet:user-alice',
      agentDid: 'did:ccd:testnet:agent-1',
      actorType: 'delegated-agent',
      userOrAgentKeyPair: userKeys,
      siteCmpKeyPair: siteKeys,
    });
    assert.equal(verifyBilateralReceipt(receipt).valid, true);

    const tampered = { ...receipt, payload: { ...receipt.payload, policyVersion: 'tampered' } };
    assert.equal(verifyBilateralReceipt(tampered).valid, false);
  });

  await runCheck('E4-06: disclosureHash drift invalidates consent & withdrawal dispatches idempotent revocation outbox', async () => {
    const dispatched: RevocationSignal[] = [];
    const store = new ConsentNegotiationSessionStore({
      outbox: {
        dispatch(sig) {
          dispatched.push(sig);
        },
      },
    });
    const manifestV1 = createSignedDisclosureManifest(buildValidFirstPartyManifestInput());
    const evalRes = evaluateConsentNegotiation({ manifest: manifestV1, profile: buildValidPreferenceProfile() });
    const receipt = createBilateralReceipt({
      evaluation: evalRes,
      manifest: manifestV1,
      principalId: 'did:ccd:testnet:user-alice',
      actorType: 'delegated-agent',
      userOrAgentKeyPair: userKeys,
      siteCmpKeyPair: siteKeys,
    });
    store.recordAgreement(receipt);

    assert.equal(
      store.isPurposeAllowed({
        principalId: 'did:ccd:testnet:user-alice',
        controllerOrigin: 'https://news.example',
        purpose: 'first-party-analytics',
        currentDisclosureHash: manifestV1.disclosureHash,
      }),
      true
    );
    assert.equal(
      store.getActiveCoarseInterests({
        principalId: 'did:ccd:testnet:user-alice',
        controllerOrigin: 'https://news.example',
        currentDisclosureHash: manifestV1.disclosureHash,
      }).length,
      3
    );

    // Site changes policyVersion -> disclosureHash changes -> tracking automatically blocked!
    const manifestV2 = createSignedDisclosureManifest({
      ...buildValidFirstPartyManifestInput(),
      policyVersion: '2026-12-v2',
    });
    assert.equal(
      store.isPurposeAllowed({
        principalId: 'did:ccd:testnet:user-alice',
        controllerOrigin: 'https://news.example',
        purpose: 'first-party-analytics',
        currentDisclosureHash: manifestV2.disclosureHash,
      }),
      false
    );

    // Instant withdrawal flips gate and dispatches once (idempotent on retry)
    const w1 = await store.withdrawAgreement({
      receiptId: receipt.payload.receiptId,
      principalId: 'did:ccd:testnet:user-alice',
      actorType: 'human',
    });
    const w2 = await store.withdrawAgreement({
      receiptId: receipt.payload.receiptId,
      principalId: 'did:ccd:testnet:user-alice',
      actorType: 'human',
    });
    assert.equal(w1.alreadyRevoked, false);
    assert.equal(w2.alreadyRevoked, true);
    assert.equal(dispatched.length, 1);
    assert.equal(
      store.isPurposeAllowed({
        principalId: 'did:ccd:testnet:user-alice',
        controllerOrigin: 'https://news.example',
        purpose: 'first-party-analytics',
        currentDisclosureHash: manifestV1.disclosureHash,
      }),
      false
    );
    assert.deepEqual(
      store.getActiveCoarseInterests({
        principalId: 'did:ccd:testnet:user-alice',
        controllerOrigin: 'https://news.example',
        currentDisclosureHash: manifestV1.disclosureHash,
      }),
      []
    );
  });

  const total = vectors.length + engineChecks;
  console.log(`\n${total} passed, 0 failed`);
  console.log('verify-consent: all checks passed ✓');
}

main().catch((err) => {
  console.error('verify-consent failed:', err);
  process.exit(1);
});
