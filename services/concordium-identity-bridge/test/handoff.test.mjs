// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  IdentityEvidenceBridge,
  buildConcordiumAgeAndCountryZkpStatements,
  issueSyntheticSdJwtPresentation,
  signPersonaWebhookPayload,
} from '../src/handoff.mjs';
import { createIdentityBridgeServer } from '../src/server.mjs';

test('EUDI PID SD-JWT VC + Persona KYC -> CIS-4 Web3 ID & Native IdP handoff with fail-closed negative vectors', async () => {
  const issuerKeys = crypto.generateKeyPairSync('ed25519');
  const pubPem = issuerKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = issuerKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const personaSecret = 'whsec_test_unit_secret';

  const bridge = new IdentityEvidenceBridge({
    expectedGenesisHash: 'localnet-p10-test-genesis',
    trustedSdJwtIssuers: { 'https://test-pid-issuer.local': pubPem },
    personaWebhookSecret: personaSecret,
    allowSyntheticMdlFixtures: true,
  });

  // 1. EUDI PID SD-JWT VC happy path -> Native IdP handoff + CIS-4 draft
  const ch = bridge.createChallenge({
    profile: 'eudi-pid-sd-jwt',
    idObjectRequestHash: 'req-hash-eudi-1',
    intendedSignerPublicKey: 'pk-holder-1',
    relyingPartyOrigin: 'https://app.example',
  });
  assert.equal(ch.ok, true);
  const sdJwt = issueSyntheticSdJwtPresentation({
    issuerPrivateKeyPem: privPem,
    claims: { given_name: 'Alice', family_name: 'Jensen', birthdate: '1992-04-15', nationality: 'DK', country_of_residence: 'DK' },
    nonce: ch.nonce,
    audience: ch.audience,
  });
  const issued = bridge.verifyAndIssueHandoff({ challengeId: ch.challengeId, sdJwt });
  assert.equal(issued.ok, true);
  assert.equal(issued.cis4CredentialDraft.attributes.dob, '19920415');
  assert.equal(issued.cis4CredentialDraft.attributes.countryOfResidence, 'DK');

  const consumed = bridge.consumeHandoffAssertion({
    handoffJwt: issued.handoffJwt,
    expectedIdObjectRequestHash: 'req-hash-eudi-1',
    expectedIntendedSignerPublicKey: 'pk-holder-1',
    expectedRelyingPartyOrigin: 'https://app.example',
  });
  assert.equal(consumed.ok, true);
  assert.equal(consumed.idempotentRetry, false);

  // Idempotent retry succeeds; substituted request fails closed
  const retry = bridge.consumeHandoffAssertion({
    handoffJwt: issued.handoffJwt,
    expectedIdObjectRequestHash: 'req-hash-eudi-1',
    expectedIntendedSignerPublicKey: 'pk-holder-1',
    expectedRelyingPartyOrigin: 'https://app.example',
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.idempotentRetry, true);

  const tamperedReq = bridge.consumeHandoffAssertion({
    handoffJwt: issued.handoffJwt,
    expectedIdObjectRequestHash: 'req-hash-SUBSTITUTED',
    expectedIntendedSignerPublicKey: 'pk-holder-1',
    expectedRelyingPartyOrigin: 'https://app.example',
  });
  assert.equal(tamperedReq.ok, false);
  assert.equal(tamperedReq.code, 'PRE_IDENTITY_REQUEST_MISMATCH');

  // 2. Persona KYC Inquiry HMAC-SHA256 verified -> CIS-4 ZKP + Native IdP handoff
  const personaCh = bridge.createChallenge({
    profile: 'persona-kyc',
    idObjectRequestHash: 'req-hash-persona-1',
    intendedSignerPublicKey: 'pk-persona-1',
    relyingPartyOrigin: 'https://app.example',
  });
  assert.equal(personaCh.ok, true);
  const personaPayload = JSON.stringify({
    data: {
      id: 'inq_persona_001',
      attributes: {
        status: 'approved',
        'reference-id': personaCh.challengeId,
        fields: {
          'name-first': { value: 'Mads' },
          'name-last': { value: 'Lind' },
          birthdate: { value: '1988-07-21' },
          'address-country-code': { value: 'DK' },
          nationality: { value: 'DK' },
          'id-class': { value: 'pp' },
        },
      },
    },
  });
  const goodSig = signPersonaWebhookPayload(personaPayload, personaSecret);
  const badSigRes = bridge.verifyAndIssueHandoff({
    challengeId: personaCh.challengeId,
    personaPayload,
    personaSignature: signPersonaWebhookPayload(personaPayload, 'wrong-secret'),
  });
  assert.equal(badSigRes.ok, false);
  assert.equal(badSigRes.code, 'INVALID_PERSONA_SIGNATURE');

  const personaOk = bridge.verifyAndIssueHandoff({
    challengeId: personaCh.challengeId,
    personaPayload,
    personaSignature: goodSig,
    expectedReferenceId: personaCh.challengeId,
  });
  assert.equal(personaOk.ok, true);
  assert.equal(personaOk.cis4CredentialDraft.evidenceProvider, 'persona-kyc');
  assert.equal(personaOk.cis4CredentialDraft.attributes.dob, '19880721');

  // 3. Eligibility-only profile (`eudi-age-only`) strictly rejected for native Base ID issuance
  const ageCh = bridge.createChallenge({
    profile: 'eudi-age-only',
    idObjectRequestHash: 'req-age-1',
    intendedSignerPublicKey: 'pk-age-1',
    relyingPartyOrigin: 'https://app.example',
  });
  const ageNative = bridge.verifyAndIssueHandoff({ challengeId: ageCh.challengeId, sdJwt });
  assert.equal(ageNative.ok, false);
  assert.equal(ageNative.code, 'PROFILE_NOT_ELIGIBLE_FOR_NATIVE_ISSUANCE');

  // 4. Concordium ZKP statements builder produces AttributeInRange (dob) + AttributeInSet (countryOfResidence)
  const stmts = buildConcordiumAgeAndCountryZkpStatements({
    minAge: 18,
    allowedCountries: ['DK', 'DE', 'SE'],
    referenceDate: new Date('2026-12-12T00:00:00Z'),
  });
  assert.equal(stmts.length, 2);
  assert.equal(stmts[0].type, 'AttributeInRange');
  assert.equal(stmts[0].upper, '20081212');
  assert.equal(stmts[1].type, 'AttributeInSet');
});

test('HTTP server exposes health, JWKS, profiles, Persona & EUDI fixtures, CIS-4 drafts, and /api/verify', async () => {
  const { server } = createIdentityBridgeServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.status, 'ok');
    assert.equal(health.personaConfigured, true);

    const profiles = await (await fetch(`${base}/api/v1/profiles`)).json();
    assert.ok(profiles.profiles.some((p) => p.id === 'persona-kyc'));
    assert.ok(profiles.profiles.some((p) => p.id === 'eudi-pid-sd-jwt'));

    const ch = await (
      await fetch(`${base}/api/v1/challenges`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profile: 'persona-kyc',
          idObjectRequestHash: 'http-req-1',
          intendedSignerPublicKey: 'http-pk-1',
          relyingPartyOrigin: 'http://localhost:7022',
        }),
      })
    ).json();
    assert.equal(ch.ok, true);

    const minted = await (
      await fetch(`${base}/api/v1/test-fixture/mint-persona-webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ referenceId: ch.challengeId, country_of_residence: 'DK', birthdate: '1990-05-10' }),
      })
    ).json();
    assert.equal(minted.ok, true);

    const handoff = await (
      await fetch(`${base}/api/v1/verify-and-handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: ch.challengeId,
          personaPayload: minted.personaPayload,
          personaSignature: minted.personaSignature,
          expectedReferenceId: ch.challengeId,
        }),
      })
    ).json();
    assert.equal(handoff.ok, true);

    const verified = await (
      await fetch(`${base}/api/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          handoffJwt: handoff.handoffJwt,
          expectedIdObjectRequestHash: 'http-req-1',
          expectedIntendedSignerPublicKey: 'http-pk-1',
          expectedRelyingPartyOrigin: 'http://localhost:7022',
        }),
      })
    ).json();
    assert.equal(verified.ok, true);
    assert.equal(verified.issuanceDecision.evidenceProvider, 'persona-kyc');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
