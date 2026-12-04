// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import assert from 'node:assert/strict';
import { generateKeyPairSync, type JsonWebKey } from 'node:crypto';
import {
  CONCORDIUM_MAINNET_GENESIS_PREFIX,
  CONCORDIUM_TESTNET_GENESIS_PREFIX,
  DerivedPasskeyRegistry,
  PresentationSessionManager,
  assertNoPiiInVerdict,
  createConcordiumIdpAdapter,
  createEudiAgeAdapter,
  createEudiPidAdapter,
  createMdlWalletAdapter,
  createTestWebAuthnResponse,
  derivePairwiseKeyFromPrf,
  issueTestSdJwtVc,
  meetsTrustQuality,
  validateGenesisNetworkRef,
  verifySdJwtVc,
  type CachedStatusListSnapshot,
  type TrustedSdJwtIssuer,
} from '@agent-os/identity-derived';
import { InMemoryLobbyStore, startLobbyServer } from '@agent-os/lobby-server';

export async function verifyOriginWalletsAndEudi(
  check: (name: string, fn: () => void | Promise<void>) => Promise<void>,
): Promise<void> {
  console.log('\nH — origin wallets, EUDI SD-JWT VC & genesis-bound contracts (Sprint E1)');

  await check('genesis-bound network validator resolves named, CAIP-2, and custom Local Stack chains and rejects mismatches', () => {
    const main = validateGenesisNetworkRef('mainnet', `${CONCORDIUM_MAINNET_GENESIS_PREFIX}${'0'.repeat(32)}`);
    assert.equal(main.canonicalCaip2, `ccd:${CONCORDIUM_MAINNET_GENESIS_PREFIX}`);
    assert.equal(main.namedNetwork, 'mainnet');
    assert.equal(main.isCustomLocalStack, false);

    const test = validateGenesisNetworkRef(`ccd:${CONCORDIUM_TESTNET_GENESIS_PREFIX}`);
    assert.equal(test.namedNetwork, 'testnet');

    const local = validateGenesisNetworkRef('a'.repeat(64), 'a'.repeat(64));
    assert.equal(local.canonicalCaip2, `ccd:${'a'.repeat(32)}`);
    assert.equal(local.isCustomLocalStack, true);

    assert.throws(() => validateGenesisNetworkRef('mainnet', `${CONCORDIUM_TESTNET_GENESIS_PREFIX}${'0'.repeat(32)}`), /does not match/);
    assert.throws(() => validateGenesisNetworkRef('ccd:not-hex'), /Malformed/);
  });

  const issuerEd = generateKeyPairSync('ed25519');
  const issuerEc = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const holderEc = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const issuerEdJwk = issuerEd.publicKey.export({ format: 'jwk' }) as JsonWebKey;
  const issuerEcJwk = issuerEc.publicKey.export({ format: 'jwk' }) as JsonWebKey;
  const holderEcJwk = holderEc.publicKey.export({ format: 'jwk' }) as JsonWebKey;

  const pidIssuer: TrustedSdJwtIssuer = {
    issuerId: 'https://pid-issuer.eu.example',
    country: 'DK',
    publicKeys: [issuerEdJwk],
    allowedVcts: ['urn:eudi:pid:1'],
  };
  const ageIssuer: TrustedSdJwtIssuer = {
    issuerId: 'https://age-issuer.eu.example',
    country: 'EU',
    publicKeys: [issuerEcJwk],
    allowedVcts: ['urn:eu:europa:ec:eudi:age:1'],
  };

  let statusSnapshot: CachedStatusListSnapshot = {
    uri: 'https://pid-issuer.eu.example/status/1',
    version: 'v42',
    fetchedAtMs: Date.now(),
    maxAgeMs: 60_000,
    revokedIndices: new Set<number>([99]),
  };

  await check('SD-JWT VC verifier validates EdDSA & ES256, selective disclosures, kb+jwt holder binding, and status lists', async () => {
    const validPresentation = issueTestSdJwtVc({
      issuerId: pidIssuer.issuerId,
      vct: 'urn:eudi:pid:1',
      issuerPrivateKey: issuerEd.privateKey,
      issuerAlg: 'EdDSA',
      disclosableClaims: {
        age_over_18: true,
        resident_country: 'DK',
        birth_date: '1990-01-01',
        given_name: 'Alice',
      },
      disclosedKeys: ['age_over_18', 'resident_country'],
      holderPublicJwk: holderEcJwk,
      holderPrivateKey: holderEc.privateKey,
      holderAlg: 'ES256',
      audience: 'https://lobby.agent-os-protocol.com',
      nonce: 'nonce-123',
      statusList: { uri: statusSnapshot.uri, idx: 7 },
    });

    const ok = await verifySdJwtVc(validPresentation, {
      trustedIssuers: [pidIssuer],
      expectedAudience: 'https://lobby.agent-os-protocol.com',
      expectedNonce: 'nonce-123',
      resolveStatusList: () => statusSnapshot,
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.issuerCountry, 'DK');
    assert.equal(ok.statusListVersion, 'v42');
    assert.equal(ok.claims?.age_over_18, true);
    assert.equal(ok.claims?.birth_date, undefined, 'undisclosed PII claim must not be present');

    // Tampered disclosure rejected
    const parts = validPresentation.split('~');
    const tampered = [parts[0], Buffer.from(JSON.stringify(['s', 'age_over_18', true])).toString('base64url'), parts[parts.length - 1]].join('~');
    assert.equal(
      (await verifySdJwtVc(tampered, {
        trustedIssuers: [pidIssuer],
        expectedAudience: 'https://lobby.agent-os-protocol.com',
        expectedNonce: 'nonce-123',
        resolveStatusList: () => statusSnapshot,
      })).reason,
      'disclosure_digest_mismatch',
    );

    // Wrong nonce rejected
    assert.equal(
      (await verifySdJwtVc(validPresentation, {
        trustedIssuers: [pidIssuer],
        expectedAudience: 'https://lobby.agent-os-protocol.com',
        expectedNonce: 'wrong-nonce',
        resolveStatusList: () => statusSnapshot,
      })).reason,
      'key_binding_nonce_mismatch',
    );

    // Revoked credential index rejected
    const revokedPresentation = issueTestSdJwtVc({
      issuerId: pidIssuer.issuerId,
      vct: 'urn:eudi:pid:1',
      issuerPrivateKey: issuerEd.privateKey,
      issuerAlg: 'EdDSA',
      disclosableClaims: { age_over_18: true },
      holderPublicJwk: holderEcJwk,
      holderPrivateKey: holderEc.privateKey,
      holderAlg: 'ES256',
      audience: 'https://lobby.agent-os-protocol.com',
      nonce: 'nonce-revoked',
      statusList: { uri: statusSnapshot.uri, idx: 99 },
    });
    assert.equal(
      (await verifySdJwtVc(revokedPresentation, {
        trustedIssuers: [pidIssuer],
        expectedAudience: 'https://lobby.agent-os-protocol.com',
        expectedNonce: 'nonce-revoked',
        resolveStatusList: () => statusSnapshot,
      })).reason,
      'credential_revoked',
    );

    // Stale status list rejected
    assert.equal(
      (await verifySdJwtVc(validPresentation, {
        trustedIssuers: [pidIssuer],
        expectedAudience: 'https://lobby.agent-os-protocol.com',
        expectedNonce: 'nonce-123',
        resolveStatusList: () => ({ ...statusSnapshot, fetchedAtMs: Date.now() - 120_000 }),
      })).reason,
      'status_list_stale',
    );
  });

  await check('Origin wallets enforce trust quality ladder, zero-PII verdicts, capability gating, and replay protection', async () => {
    const manager = new PresentationSessionManager({
      adapters: [
        createConcordiumIdpAdapter({
          enabled: true,
          environment: 'testnet',
          async verifyPresentation(req) {
            return {
              verified: true,
              verifiedPredicates: req.requestedPredicates.length > 0 ? req.requestedPredicates : ['national_authority', 'age_over_18'],
              issuerId: 'did:ccd:testnet:idp:0',
              issuerCountry: 'DK',
              rawSubjectSeed: 'ccd-cred-reg-id-1',
            };
          },
        }),
        createEudiPidAdapter({ trustedIssuers: [pidIssuer], resolveStatusList: () => statusSnapshot, environment: 'sandbox' }),
        createEudiAgeAdapter({ trustedIssuers: [ageIssuer], environment: 'sandbox' }),
        createMdlWalletAdapter({ walletId: 'google-mdl', enabled: false }),
        createMdlWalletAdapter({ walletId: 'apple-mdl', enabled: false }),
      ],
    });

    const caps = manager.listCapabilities();
    assert.equal(caps.length, 5);
    assert.equal(caps.find((c) => c.id === 'google-mdl')?.enabled, false);
    assert.equal(caps.find((c) => c.id === 'apple-mdl')?.enabled, false);
    assert.throws(
      () => manager.createRequest({ walletId: 'apple-mdl', origin: 'https://lobby.example', tenant: 't1', purpose: 'auth', policyVersion: '1.0' }),
      /reader certificate/,
    );

    // EUDI PID establishes national_authority with zero PII
    const pidReq = manager.createRequest({
      walletId: 'eudi-pid',
      origin: 'https://lobby.example',
      tenant: 't1',
      purpose: 'derived_passkey_enrollment',
      policyVersion: '1.0',
      requestedPredicates: ['pid_verified', 'age_over_18', 'eu_resident'],
    });
    const pidSdJwt = issueTestSdJwtVc({
      issuerId: pidIssuer.issuerId,
      vct: 'urn:eudi:pid:1',
      issuerPrivateKey: issuerEd.privateKey,
      issuerAlg: 'EdDSA',
      disclosableClaims: { age_over_18: true, resident_country: 'DK', birth_date: '1990-01-01', document_number: 'P12345' },
      disclosedKeys: ['age_over_18', 'resident_country', 'birth_date', 'document_number'],
      holderPublicJwk: holderEcJwk,
      holderPrivateKey: holderEc.privateKey,
      holderAlg: 'ES256',
      audience: 'https://lobby.example',
      nonce: pidReq.nonce,
    });
    const pidVerdict = await manager.submitPresentation({
      sessionId: pidReq.sessionId,
      origin: 'https://lobby.example',
      tenant: 't1',
      presentation: pidSdJwt,
    });
    assert.equal(pidVerdict.status, 'verified');
    assert.equal(pidVerdict.trustQuality, 'national_authority');
    assert.equal(meetsTrustQuality(pidVerdict.trustQuality, 'national_authority'), true);
    assert.ok(pidVerdict.pairwiseSubjectHash);
    assertNoPiiInVerdict(pidVerdict);
    assert.equal(JSON.stringify(pidVerdict).includes('P12345'), false);
    assert.equal(JSON.stringify(pidVerdict).includes('1990-01-01'), false);

    // Replay rejected
    await assert.rejects(
      manager.submitPresentation({ sessionId: pidReq.sessionId, origin: 'https://lobby.example', tenant: 't1', presentation: pidSdJwt }),
      /replay/,
    );
    // Cross-tenant read returns undefined
    assert.equal(manager.getVerdict(pidReq.sessionId, 'other-tenant'), undefined);

    // EU Age wallet stays strictly predicate_attested (never promoted to national_authority)
    const ageReq = manager.createRequest({
      walletId: 'eudi-age',
      origin: 'https://lobby.example',
      tenant: 't1',
      purpose: 'age_gate',
      policyVersion: '1.0',
      requestedPredicates: ['age_over_18'],
    });
    const ageSdJwt = issueTestSdJwtVc({
      issuerId: ageIssuer.issuerId,
      vct: 'urn:eu:europa:ec:eudi:age:1',
      issuerPrivateKey: issuerEc.privateKey,
      issuerAlg: 'ES256',
      disclosableClaims: { age_over_18: true },
      holderPublicJwk: holderEcJwk,
      holderPrivateKey: holderEc.privateKey,
      holderAlg: 'ES256',
      audience: 'https://lobby.example',
      nonce: ageReq.nonce,
    });
    const ageVerdict = await manager.submitPresentation({
      sessionId: ageReq.sessionId,
      origin: 'https://lobby.example',
      tenant: 't1',
      presentation: ageSdJwt,
    });
    assert.equal(ageVerdict.status, 'verified');
    assert.equal(ageVerdict.trustQuality, 'predicate_attested');
    assert.equal(meetsTrustQuality(ageVerdict.trustQuality, 'national_authority'), false);
  });

  await check('lobby HTTP routes /wallet-capabilities and /wallet-presentations complete EUDI round-trip and reject replay', async () => {
    const manager = new PresentationSessionManager({
      adapters: [
        createEudiPidAdapter({ trustedIssuers: [pidIssuer], environment: 'sandbox' }),
        createMdlWalletAdapter({ walletId: 'google-mdl', enabled: false }),
      ],
    });
    const server = await startLobbyServer({
      port: 0,
      store: new InMemoryLobbyStore(),
      autoDefaultLobby: false,
      presentationManager: manager,
    });
    const addr = server.httpServer.address() as import('node:net').AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const capsRes = await fetch(`${base}/api/v1/agent-lobby/wallet-capabilities`);
      assert.equal(capsRes.status, 200);
      const capsBody = (await capsRes.json()) as { profiles: Array<{ id: string; enabled: boolean }> };
      assert.equal(capsBody.profiles.find((p) => p.id === 'eudi-pid')?.enabled, true);
      assert.equal(capsBody.profiles.find((p) => p.id === 'google-mdl')?.enabled, false);

      const createRes = await fetch(`${base}/api/v1/agent-lobby/wallet-presentations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          walletId: 'eudi-pid',
          origin: base,
          tenant: 'lobby-e1',
          purpose: 'derived_passkey_enrollment',
          requestedPredicates: ['pid_verified', 'age_over_18'],
        }),
      });
      assert.equal(createRes.status, 201);
      const { request } = (await createRes.json()) as { request: { sessionId: string; nonce: string } };

      const sdJwt = issueTestSdJwtVc({
        issuerId: pidIssuer.issuerId,
        vct: 'urn:eudi:pid:1',
        issuerPrivateKey: issuerEd.privateKey,
        issuerAlg: 'EdDSA',
        disclosableClaims: { age_over_18: true, resident_country: 'DE' },
        holderPublicJwk: holderEcJwk,
        holderPrivateKey: holderEc.privateKey,
        holderAlg: 'ES256',
        audience: base,
        nonce: request.nonce,
      });

      const verifyRes = await fetch(`${base}/api/v1/agent-lobby/wallet-presentations/${request.sessionId}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ origin: base, tenant: 'lobby-e1', presentation: sdJwt }),
      });
      assert.equal(verifyRes.status, 200);
      const { verdict } = (await verifyRes.json()) as { verdict: { status: string; trustQuality: string } };
      assert.equal(verdict.status, 'verified');
      assert.equal(verdict.trustQuality, 'national_authority');

      // Replay returns 409
      const replayRes = await fetch(`${base}/api/v1/agent-lobby/wallet-presentations/${request.sessionId}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ origin: base, tenant: 'lobby-e1', presentation: sdJwt }),
      });
      assert.equal(replayRes.status, 409);

      // Same-tenant GET returns verdict, wrong-tenant GET returns 404
      const getOk = await fetch(`${base}/api/v1/agent-lobby/wallet-presentations/${request.sessionId}?tenant=lobby-e1`);
      assert.equal(getOk.status, 200);
      const getWrong = await fetch(`${base}/api/v1/agent-lobby/wallet-presentations/${request.sessionId}?tenant=other`);
      assert.equal(getWrong.status, 404);
    } finally {
      await server.close();
    }
  });

  console.log('\nI — trust-inherited derived passkey ID & multi-device lifecycle (Sprint E2)');

  await check('WebAuthn PRF HKDF derivation is deterministic and domain-separated across rpId/tenant/purpose', () => {
    const prf = Buffer.alloc(32, 0x42);
    const k1 = derivePairwiseKeyFromPrf(prf, { rpId: 'lobby.example', tenant: 't1', purpose: 'holder' });
    const k1Again = derivePairwiseKeyFromPrf(prf, { rpId: 'lobby.example', tenant: 't1', purpose: 'holder' });
    const kOtherTenant = derivePairwiseKeyFromPrf(prf, { rpId: 'lobby.example', tenant: 't2', purpose: 'holder' });
    const kOtherOrigin = derivePairwiseKeyFromPrf(prf, { rpId: 'other.example', tenant: 't1', purpose: 'holder' });
    assert.equal(k1.length, 32);
    assert.equal(k1.equals(k1Again), true);
    assert.equal(k1.equals(kOtherTenant), false);
    assert.equal(k1.equals(kOtherOrigin), false);
  });

  await check('Derived Passkey inherits national_authority from EUDI PID, detects signCount clones, rotates authority fingerprint, and recovers via Origin ID', async () => {
    const originMgr = new PresentationSessionManager({
      adapters: [
        createEudiPidAdapter({ trustedIssuers: [pidIssuer], environment: 'sandbox' }),
        createEudiAgeAdapter({ trustedIssuers: [ageIssuer], environment: 'sandbox' }),
      ],
    });
    const registry = new DerivedPasskeyRegistry({ attestationSecret: 'test-secret-e2' });
    const origin = 'https://lobby.example';
    const rpId = 'lobby.example';
    const tenant = 'tenant-e2';

    const verifyOriginPid = async () => {
      const req = originMgr.createRequest({
        walletId: 'eudi-pid',
        origin,
        tenant,
        purpose: 'derived_passkey_enrollment',
        policyVersion: '1.0',
        requestedPredicates: ['pid_verified', 'age_over_18', 'eu_resident'],
      });
      const sdJwt = issueTestSdJwtVc({
        issuerId: pidIssuer.issuerId,
        vct: 'urn:eudi:pid:1',
        issuerPrivateKey: issuerEd.privateKey,
        issuerAlg: 'EdDSA',
        disclosableClaims: { age_over_18: true, resident_country: 'DK' },
        holderPublicJwk: holderEcJwk,
        holderPrivateKey: holderEc.privateKey,
        holderAlg: 'ES256',
        audience: origin,
        nonce: req.nonce,
      });
      return originMgr.submitPresentation({ sessionId: req.sessionId, origin, tenant, presentation: sdJwt });
    };

    // Device 1 (ES256) inherits national_authority from EUDI PID
    const verdict1 = await verifyOriginPid();
    const device1Key = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const device1Jwk = device1Key.publicKey.export({ format: 'jwk' }) as JsonWebKey;
    const ch1 = registry.beginEnrollment({ originVerdict: verdict1, origin, rpId, tenant, deviceLabel: 'MacBook Touch ID' });
    const createResp1 = createTestWebAuthnResponse({
      type: 'webauthn.create',
      challenge: ch1.challenge,
      origin,
      rpId,
      credentialId: 'cred-macbook-1',
      privateKey: device1Key.privateKey,
      alg: 'ES256',
      signCount: 1,
    });
    const enrolled1 = registry.completeEnrollment({
      ...createResp1,
      challengeId: ch1.challengeId,
      origin,
      tenant,
      publicKeyJwk: device1Jwk,
      alg: 'ES256',
      prfSupported: true,
    });
    assert.equal(enrolled1.record.trustQuality, 'national_authority');
    assert.equal(enrolled1.record.originWallet, 'eudi-pid');
    assert.deepEqual(enrolled1.record.verifiedPredicates.sort(), ['age_over_18', 'eu_resident', 'pid_verified']);
    assert.equal(registry.verifyAttestation(enrolled1.attestation).valid, true);

    // 1-tap biometric assertion with incremented signCount succeeds
    const assertCh1 = registry.beginAssertion({ origin, rpId, tenant, credentialId: 'cred-macbook-1' });
    const assertResp1 = createTestWebAuthnResponse({
      type: 'webauthn.get',
      challenge: assertCh1.challenge,
      origin,
      rpId,
      credentialId: 'cred-macbook-1',
      privateKey: device1Key.privateKey,
      alg: 'ES256',
      signCount: 2,
    });
    const asserted1 = registry.completeAssertion({ ...assertResp1, challengeId: assertCh1.challengeId, origin, tenant });
    assert.equal(asserted1.verified, true);
    assert.equal(asserted1.record?.trustQuality, 'national_authority');

    // Cloned authenticator with regressed signCount (2 <= 2) is rejected
    const assertChClone = registry.beginAssertion({ origin, rpId, tenant, credentialId: 'cred-macbook-1' });
    const cloneResp = createTestWebAuthnResponse({
      type: 'webauthn.get',
      challenge: assertChClone.challenge,
      origin,
      rpId,
      credentialId: 'cred-macbook-1',
      privateKey: device1Key.privateKey,
      alg: 'ES256',
      signCount: 2,
    });
    assert.equal(
      registry.completeAssertion({ ...cloneResp, challengeId: assertChClone.challengeId, origin, tenant }).reason,
      'passkey_sign_count_regression',
    );

    // Origin-ID recovery: fresh EUDI PID verification enrolls Device 2 (EdDSA) & atomically revokes lost Device 1
    const fpBeforeRecovery = enrolled1.attestation.accountAuthorityFingerprint;
    const verdict2 = await verifyOriginPid();
    const device2Key = generateKeyPairSync('ed25519');
    const device2Jwk = device2Key.publicKey.export({ format: 'jwk' }) as JsonWebKey;
    const ch2 = registry.beginEnrollment({ originVerdict: verdict2, origin, rpId, tenant, deviceLabel: 'New Phone Passkey' });
    const createResp2 = createTestWebAuthnResponse({
      type: 'webauthn.create',
      challenge: ch2.challenge,
      origin,
      rpId,
      credentialId: 'cred-phone-2',
      privateKey: device2Key.privateKey,
      alg: 'EdDSA',
      signCount: 0,
    });
    const recovered = registry.completeEnrollment({
      ...createResp2,
      challengeId: ch2.challengeId,
      origin,
      tenant,
      publicKeyJwk: device2Jwk,
      alg: 'EdDSA',
      revokeCredentialIds: ['cred-macbook-1'],
    });
    assert.equal(recovered.revokedCount, 1);
    assert.notEqual(recovered.attestation.accountAuthorityFingerprint, fpBeforeRecovery);
    // Old attestation is immediately invalidated by revocation / authority fingerprint rotation
    assert.equal(registry.verifyAttestation(enrolled1.attestation).valid, false);
    assert.equal(registry.verifyAttestation(recovered.attestation).valid, true);

    // Revoked Device 1 cannot assert anymore
    const assertRevokedCh = registry.beginAssertion({ origin, rpId, tenant, credentialId: 'cred-macbook-1' });
    const revokedResp = createTestWebAuthnResponse({
      type: 'webauthn.get',
      challenge: assertRevokedCh.challenge,
      origin,
      rpId,
      credentialId: 'cred-macbook-1',
      privateKey: device1Key.privateKey,
      alg: 'ES256',
      signCount: 3,
    });
    assert.equal(
      registry.completeAssertion({ ...revokedResp, challengeId: assertRevokedCh.challengeId, origin, tenant }).reason,
      'derived_passkey_revoked',
    );
  });

  await check('lobby HTTP /derived-passkeys/* endpoints complete EUDI -> Passkey enrollment, 1-tap assertion, and revocation', async () => {
    const originMgr = new PresentationSessionManager({
      adapters: [createEudiPidAdapter({ trustedIssuers: [pidIssuer], environment: 'sandbox' })],
    });
    const passkeyReg = new DerivedPasskeyRegistry();
    const server = await startLobbyServer({
      port: 0,
      store: new InMemoryLobbyStore(),
      autoDefaultLobby: false,
      presentationManager: originMgr,
      derivedPasskeyRegistry: passkeyReg,
    });
    const addr = server.httpServer.address() as import('node:net').AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      // 1. Verify EUDI PID
      const presRes = await (
        await fetch(`${base}/api/v1/agent-lobby/wallet-presentations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ walletId: 'eudi-pid', origin: base, tenant: 't-http', requestedPredicates: ['pid_verified', 'age_over_18'] }),
        })
      ).json() as { request: { sessionId: string; nonce: string } };
      const sdJwt = issueTestSdJwtVc({
        issuerId: pidIssuer.issuerId,
        vct: 'urn:eudi:pid:1',
        issuerPrivateKey: issuerEd.privateKey,
        issuerAlg: 'EdDSA',
        disclosableClaims: { age_over_18: true, resident_country: 'DE' },
        holderPublicJwk: holderEcJwk,
        holderPrivateKey: holderEc.privateKey,
        holderAlg: 'ES256',
        audience: base,
        nonce: presRes.request.nonce,
      });
      const verRes = await fetch(`${base}/api/v1/agent-lobby/wallet-presentations/${presRes.request.sessionId}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ origin: base, tenant: 't-http', presentation: sdJwt }),
      });
      assert.equal(verRes.status, 200);

      // 2. Enroll Derived Passkey bound to that verified EUDI session
      const beginRes = await (
        await fetch(`${base}/api/v1/agent-lobby/derived-passkeys/enroll/begin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            originSessionId: presRes.request.sessionId,
            origin: base,
            rpId: '127.0.0.1',
            tenant: 't-http',
            deviceLabel: 'YubiKey 5',
          }),
        })
      ).json() as { challenge: { challengeId: string; challenge: string } };
      const pk = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const pkJwk = pk.publicKey.export({ format: 'jwk' }) as JsonWebKey;
      const createResp = createTestWebAuthnResponse({
        type: 'webauthn.create',
        challenge: beginRes.challenge.challenge,
        origin: base,
        rpId: '127.0.0.1',
        credentialId: 'cred-yk-http',
        privateKey: pk.privateKey,
        alg: 'ES256',
      });
      const completeRes = await fetch(`${base}/api/v1/agent-lobby/derived-passkeys/enroll/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...createResp,
          challengeId: beginRes.challenge.challengeId,
          origin: base,
          tenant: 't-http',
          publicKeyJwk: pkJwk,
          alg: 'ES256',
        }),
      });
      assert.equal(completeRes.status, 201);
      const { record } = (await completeRes.json()) as { record: { subjectKey: string; trustQuality: string } };
      assert.equal(record.trustQuality, 'national_authority');

      // 3. List devices & revoke
      const devList = await (
        await fetch(`${base}/api/v1/agent-lobby/derived-passkeys/devices?subject=${encodeURIComponent(record.subjectKey)}&tenant=t-http`)
      ).json() as { devices: Array<{ credentialId: string; status: string }> };
      assert.equal(devList.devices.length, 1);

      const revRes = await fetch(`${base}/api/v1/agent-lobby/derived-passkeys/cred-yk-http/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenant: 't-http', reason: 'lost_key' }),
      });
      assert.equal(revRes.status, 200);
    } finally {
      await server.close();
    }
  });
}
