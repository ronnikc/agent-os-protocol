// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import assert from 'node:assert/strict';
import { generateKeyPairSync, type JsonWebKey } from 'node:crypto';
import {
  CONCORDIUM_MAINNET_GENESIS_PREFIX,
  CONCORDIUM_TESTNET_GENESIS_PREFIX,
  PresentationSessionManager,
  assertNoPiiInVerdict,
  createConcordiumIdpAdapter,
  createEudiAgeAdapter,
  createEudiPidAdapter,
  createMdlWalletAdapter,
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
}
