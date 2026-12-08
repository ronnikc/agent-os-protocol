// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 14.2.0 (`AO-14C`) Verification Gate — Live EUDI Wallet OpenID4VP (`dc+sd-jwt`)
 * Verifier, Trusted Issuer Registry & Status List Revocation, Zero Raw PID Persistence,
 * and 1-Click EUDI -> Derived Passkey (`national_authority`) -> AgentDelegationGrant Bridge.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentDelegationManager,
  DerivedPasskeyRegistry,
  EudiOid4vpVerifier,
  createTestWebAuthnResponse,
  issueTestSdJwtVc,
  signAgentActionProof,
  hashRequestBody,
  type CachedStatusListSnapshot,
  type TrustedSdJwtIssuer,
} from '@agent-os/identity-derived';
import { InMemoryLobbyStore, startLobbyServer } from '@agent-os/lobby-server';

async function reqJson(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

async function run(): Promise<void> {
  // Generate realistic EU LOTL trusted issuer keypair, untrusted rogue issuer keypair, and holder wallet keypair
  const trustedIssuerKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rogueIssuerKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const holderWalletKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  const trustedIssuerPubJwk = trustedIssuerKeys.publicKey.export({ format: 'jwk' });
  const holderPubJwk = holderWalletKeys.publicKey.export({ format: 'jwk' });

  const issuerId = 'https://pid-issuer.eu-lotl.example';
  const statusListUri = 'https://status.eu-lotl.example/lists/pid-2026';
  const clientId = 'https://verifier.agent-os-protocol.com';

  const trustedIssuer: TrustedSdJwtIssuer = {
    issuerId,
    country: 'DK',
    publicKeys: [trustedIssuerPubJwk],
    allowedVcts: ['urn:eudi:pid:1', 'urn:eu:europa:ec:eudi:age:1'],
  };

  let statusListAvailable = true;
  const revokedIndices = new Set<number>([99]);

  const verifier = new EudiOid4vpVerifier({
    clientId,
    responseUri: `${clientId}/api/eudi/oid4vp/callback`,
    trustedIssuers: [trustedIssuer],
    strictRevocation: true,
    resolveStatusList: (uri): CachedStatusListSnapshot | undefined => {
      if (!statusListAvailable || uri !== statusListUri) return undefined;
      return {
        uri,
        version: 'lotl-2026-04-rev1',
        fetchedAtMs: Date.now(),
        maxAgeMs: 60_000,
        revokedIndices,
      };
    },
  });

  const passkeyRegistry = new DerivedPasskeyRegistry();
  const delegationManager = new AgentDelegationManager({ passkeyRegistry });

  const store = new InMemoryLobbyStore(join(tmpdir(), `agent-os-14c-${randomUUID()}.json`), true);
  const server = await startLobbyServer({
    port: 0,
    store,
    autoDefaultLobby: false,
    eudiOid4vpVerifier: verifier,
    derivedPasskeyRegistry: passkeyRegistry,
    agentDelegationManager: delegationManager,
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  try {
    // ── Check 1: Minimal-disclosure guard blocks raw PII requests (400 RAW_PII_REQUEST_FORBIDDEN) ──
    const piiReq = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/request', {
      requestedPredicates: ['age_over_18', 'personal_administrative_number', 'birth_date'],
    });
    assert.equal(piiReq.status, 400, 'Requesting raw national ID PII claims must fail closed (400)');
    assert.equal(piiReq.data.code, 'RAW_PII_REQUEST_FORBIDDEN');
    console.log('  [PASS] Check 1: Minimal-disclosure guard rejects raw PII claims (400 RAW_PII_REQUEST_FORBIDDEN)');

    // ── Check 2: Full live OID4VP flow (request -> dc+sd-jwt + KB-JWT callback -> zero raw PID stored) ──
    const reqRes = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/request', {
      origin: 'https://app.agent-os-protocol.com',
      tenant: 'org-eu-demo',
      purpose: 'eudi-human-verification',
      requestedPredicates: ['age_over_18', 'issuing_country', 'org_attestation'],
    });
    assert.equal(reqRes.status, 201);
    assert.ok(reqRes.data.openid4vpUri.startsWith('openid4vp://?'), 'Returns valid openid4vp:// deep-link URI');
    const { sessionId, state, nonce } = reqRes.data;

    // Issue a real RFC 9901 dc+sd-jwt + KB-JWT containing both minimal predicates and raw PII (which MUST be discarded)
    const validVpToken = issueTestSdJwtVc({
      issuerId,
      issuerPrivateKey: trustedIssuerKeys.privateKey,
      issuerAlg: 'ES256',
      vct: 'urn:eudi:pid:1',
      disclosableClaims: {
        age_over_18: true,
        issuing_country: 'DK',
        org_attestation: 'R Digital ApS',
        given_name: 'Alice',
        family_name: 'Sovereign',
        birth_date: '1990-05-14',
      },
      holderPublicJwk: holderPubJwk,
      holderPrivateKey: holderWalletKeys.privateKey,
      holderAlg: 'ES256',
      nonce,
      audience: clientId,
      statusList: { uri: statusListUri, idx: 7 },
    });

    const cbRes = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/callback', {
      state,
      vp_token: validVpToken,
    });
    assert.equal(cbRes.status, 200, `Expected 200 from valid EUDI callback, got ${cbRes.status}: ${JSON.stringify(cbRes.data)}`);
    assert.equal(cbRes.data.attestation.trustQuality, 'national_authority');
    assert.deepEqual(cbRes.data.attestation.verifiedPredicates, ['age_over_18', 'issuing_country:DK', 'org_attestation']);

    // Assert zero raw PII persisted in status endpoint
    const statusRes = await reqJson(baseUrl, 'GET', `/api/eudi/oid4vp/status/${encodeURIComponent(sessionId)}`);
    assert.equal(statusRes.status, 200);
    const serialized = JSON.stringify(statusRes.data);
    assert.ok(!serialized.includes('Alice'), 'Raw given_name must never be persisted');
    assert.ok(!serialized.includes('1990-05-14'), 'Raw birth_date must never be persisted');
    assert.ok(!serialized.includes('vp_token'), 'Raw vp_token must be discarded immediately');
    console.log('  [PASS] Check 2: OpenID4VP dc+sd-jwt + KB-JWT verified with zero raw PID persisted');

    // ── Check 3: Fail-closed security checks (replay 409, untrusted issuer 403, revoked 403, status list down 403) ──
    const replayRes = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/callback', {
      sessionId,
      vp_token: validVpToken,
    });
    assert.equal(replayRes.status, 409, 'Replaying a consumed nonce must fail closed (409)');
    assert.equal(replayRes.data.code, 'NONCE_REPLAYED');

    // Untrusted issuer
    const reqUntrusted = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/request', {
      requestedPredicates: ['age_over_18'],
    });
    const rogueToken = issueTestSdJwtVc({
      issuerId: 'https://rogue-issuer.evil.example',
      issuerPrivateKey: rogueIssuerKeys.privateKey,
      issuerAlg: 'ES256',
      vct: 'urn:eudi:pid:1',
      disclosableClaims: { age_over_18: true },
      holderPublicJwk: holderPubJwk,
      holderPrivateKey: holderWalletKeys.privateKey,
      holderAlg: 'ES256',
      nonce: reqUntrusted.data.nonce,
      audience: clientId,
    });
    const untrustedCb = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/callback', {
      sessionId: reqUntrusted.data.sessionId,
      vp_token: rogueToken,
    });
    assert.equal(untrustedCb.status, 403, 'Untrusted issuer must fail closed (403)');
    assert.equal(untrustedCb.data.code, 'UNTRUSTED_ISSUER');

    // Revoked Status List index (99)
    const reqRevoked = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/request', {
      requestedPredicates: ['age_over_18'],
    });
    const revokedToken = issueTestSdJwtVc({
      issuerId,
      issuerPrivateKey: trustedIssuerKeys.privateKey,
      issuerAlg: 'ES256',
      vct: 'urn:eudi:pid:1',
      disclosableClaims: { age_over_18: true },
      holderPublicJwk: holderPubJwk,
      holderPrivateKey: holderWalletKeys.privateKey,
      holderAlg: 'ES256',
      nonce: reqRevoked.data.nonce,
      audience: clientId,
      statusList: { uri: statusListUri, idx: 99 },
    });
    const revokedCb = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/callback', {
      sessionId: reqRevoked.data.sessionId,
      vp_token: revokedToken,
    });
    assert.equal(revokedCb.status, 403, 'Revoked Status List index must fail closed (403)');
    assert.equal(revokedCb.data.code, 'CREDENTIAL_REVOKED');

    // Unreachable Status List under strictRevocation: true
    statusListAvailable = false;
    const reqDown = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/request', {
      requestedPredicates: ['age_over_18'],
    });
    const downToken = issueTestSdJwtVc({
      issuerId,
      issuerPrivateKey: trustedIssuerKeys.privateKey,
      issuerAlg: 'ES256',
      vct: 'urn:eudi:pid:1',
      disclosableClaims: { age_over_18: true },
      holderPublicJwk: holderPubJwk,
      holderPrivateKey: holderWalletKeys.privateKey,
      holderAlg: 'ES256',
      nonce: reqDown.data.nonce,
      audience: clientId,
      statusList: { uri: statusListUri, idx: 7 },
    });
    const downCb = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/callback', {
      sessionId: reqDown.data.sessionId,
      vp_token: downToken,
    });
    assert.equal(downCb.status, 403, 'Unreachable Status List must fail closed (403)');
    assert.equal(downCb.data.code, 'STATUS_LIST_UNAVAILABLE');
    statusListAvailable = true;
    console.log('  [PASS] Check 3: Fail-closed checks for nonce replay (409), untrusted issuer (403), revoked (403) & unreachable Status List (403)');

    // ── Check 4: 1-Click EUDI -> Derived Passkey (national_authority) -> AgentDelegationGrant Bridge ──
    const bridgeBegin = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/bridge-passkey', {
      sessionId,
      origin: 'https://app.agent-os-protocol.com',
      rpId: 'app.agent-os-protocol.com',
      tenant: 'org-eu-demo',
      deviceLabel: 'Work Laptop Passkey',
    });
    assert.equal(bridgeBegin.status, 201);
    assert.equal(bridgeBegin.data.trustQuality, 'national_authority');

    const passkeyKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const credentialId = `cred_${randomUUID().slice(0, 8)}`;
    const webauthn = createTestWebAuthnResponse({
      challenge: bridgeBegin.data.challenge.challenge,
      origin: 'https://app.agent-os-protocol.com',
      rpId: 'app.agent-os-protocol.com',
      credentialId,
      type: 'webauthn.create',
      privateKey: passkeyKeys.privateKey,
      alg: 'ES256',
    });
    const enrolled = await reqJson(baseUrl, 'POST', '/api/v1/agent-lobby/derived-passkeys/enroll/complete', {
      challengeId: bridgeBegin.data.challenge.challengeId,
      origin: 'https://app.agent-os-protocol.com',
      tenant: 'org-eu-demo',
      credentialId,
      publicKeyJwk: passkeyKeys.publicKey.export({ format: 'jwk' }),
      alg: 'ES256',
      clientDataJSON: webauthn.clientDataJSON,
      authenticatorData: webauthn.authenticatorData,
      signature: webauthn.signature,
    });
    assert.equal(enrolled.status, 201, `Passkey enrollment failed: ${JSON.stringify(enrolled.data)}`);
    assert.equal(enrolled.data.attestation.trustQuality, 'national_authority');

    // Issue a scoped AgentDelegationGrant backed by this EUDI-derived passkey attestation
    const agentKeys = generateKeyPairSync('ed25519');
    const grant = delegationManager.issueFromDerivedPasskey({
      attestation: enrolled.data.attestation,
      agentDid: 'did:ccd:agent-eu-worker-1',
      agentHolderPublicJwk: agentKeys.publicKey.export({ format: 'jwk' }),
      agentHolderAlg: 'EdDSA',
      allowedResources: ['https://api.agent-os-protocol.com/deploy'],
      allowedActions: ['request-human-approval', 'pay-x402'],
      purpose: 'eudi-verified-agent-ops',
      policyVersion: '2026-01',
      spendingCap: { asset: 'EUR', maxAmount: '50.00' },
    });
    assert.equal(grant.trustQuality, 'national_authority');
    assert.ok(grant.verifiedPredicates.includes('age_over_18'));

    const actionProof = signAgentActionProof(
      {
        grantId: grant.grantId,
        agentDid: grant.agentDid,
        resource: 'https://api.agent-os-protocol.com/deploy',
        action: 'request-human-approval',
        purpose: 'eudi-verified-agent-ops',
        policyVersion: '2026-01',
        nonce: randomUUID(),
        requestDigest: hashRequestBody('{"release":"v2.2.0"}'),
      },
      agentKeys.privateKey,
      'EdDSA',
    );
    const verifyAction = await delegationManager.verifyAgentAction(actionProof, 'org-eu-demo');
    assert.equal(verifyAction.authorized, true, `Agent action should be authorized: ${verifyAction.reason}`);
    console.log('  [PASS] Check 4: 1-click EUDI -> Derived Passkey (national_authority) -> AgentDelegationGrant bridge verified');

    console.log('\nPASS: verify-eudi-oid4vp (4/4 checks passed)');
  } finally {
    await server.close();
  }
}

run().catch((err) => {
  console.error('FAIL: verify-eudi-oid4vp', err);
  process.exit(1);
});
