// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 16.2.0 (`AO-16C`) Verification Gate — HA Multi-Instance Lobby
 * (`PostgresStateCoordinator` + Advisory-Lock Fencing + OCC + Multi-Pod Pub/Sub Fanout)
 * & Enterprise OIDC / SAML 2.0 SSO -> Org RBAC Bridge (Non-Custodial Signing Enforced).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  InMemoryPgCluster,
  InMemoryPubSubAdapter,
  InMemoryPubSubBus,
  PostgresStateCoordinator,
  assertNotBareSsoForSignedDecision,
  canonicalSamlEnvelopePayload,
  validatePubSubEndpointUrl,
  verifyOidcIdToken,
  verifySamlAssertion,
  type EnterpriseSsoProviderConfig,
  type LobbyPubSubEnvelope,
} from '@agent-os/lobby-server';

function makeSignedOidcJwt(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const sigB64 = cryptoSign(null, signingInput, privateKey).toString('base64url');
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

async function run(): Promise<void> {
  // Check 1: PostgresStateCoordinator advisory-lock fencing & OCC conflict detection
  const cluster = new InMemoryPgCluster();
  const podA = new PostgresStateCoordinator(cluster.createPodClient());
  const podB = new PostgresStateCoordinator(cluster.createPodClient());
  await podA.initializeSchema();

  const fenceRes = await podA.withAdvisoryFence('lobby:org-ha:quorum', async () => {
    // While Pod A holds the advisory lock, Pod B MUST fail closed with FENCE_LOCK_CONTENDED
    const contested = await podB.withAdvisoryFence('lobby:org-ha:quorum', async () => 'should-not-run');
    assert.equal(contested.ok, false);
    if (!contested.ok) assert.equal(contested.code, 'FENCE_LOCK_CONTENDED');

    const v1 = await podA.upsertVersionedRecord('quorum', 'req_1', 0, { approvals: ['owner-a'] });
    assert.equal(v1.ok, true);
    return v1;
  });
  assert.equal(fenceRes.ok, true);

  // After Pod A commits, Pod B can acquire the fence cleanly & stale OCC fails closed
  const staleRes = await podB.upsertVersionedRecord('quorum', 'req_1', 0, { approvals: ['stale'] });
  assert.equal(staleRes.ok, false);
  if (!staleRes.ok) {
    assert.equal(staleRes.code, 'OCC_VERSION_CONFLICT');
    assert.equal(staleRes.currentVersion, 1);
  }
  const v2 = await podB.upsertVersionedRecord('quorum', 'req_1', 1, { approvals: ['owner-a', 'approver-b'] });
  assert.equal(v2.ok, true);
  if (v2.ok) assert.equal(v2.record.version, 2);
  console.log('  [PASS] Check 1: PostgresStateCoordinator enforces pg_try_advisory_xact_lock fencing & OCC conflict detection');

  // Check 2: Two-pod Pub/Sub fanout (no self-echo) + SSRF guard on Upstash URL
  const bus = new InMemoryPubSubBus();
  const subA = new InMemoryPubSubAdapter('pod-eu-1', bus);
  const subB = new InMemoryPubSubAdapter('pod-eu-2', bus);
  const receivedA: LobbyPubSubEnvelope[] = [];
  const receivedB: LobbyPubSubEnvelope[] = [];
  subA.subscribe('lobby:org-ha', (env) => { receivedA.push(env); });
  subB.subscribe('lobby:org-ha', (env) => { receivedB.push(env); });

  await subA.publish({
    channel: 'lobby:org-ha',
    eventType: 'quorum_co_signed',
    lobbyId: 'org-ha',
    payload: { requestId: 'req_1', signatures: 2 },
  });
  assert.equal(receivedA.length, 0, 'Publishing pod must not receive its own echo');
  assert.equal(receivedB.length, 1, 'Peer pod must receive broadcast envelope');
  assert.equal(receivedB[0].originPodId, 'pod-eu-1');
  assert.equal(validatePubSubEndpointUrl('https://169.254.169.254/redis').ok, false);
  assert.equal(validatePubSubEndpointUrl('https://eu-central-1.upstash.io').ok, true);
  await subA.close();
  await subB.close();
  console.log('  [PASS] Check 2: Multi-pod Pub/Sub fanout delivers peer broadcasts cleanly & SSRF guard blocks metadata hosts');

  // Check 3: Enterprise OIDC JWT & SAML 2.0 assertion verification + group -> Org RBAC mapping
  const idpKeys = generateKeyPairSync('ed25519');
  const pubPem = idpKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const oidcCfg: EnterpriseSsoProviderConfig = {
    providerId: 'okta-corp',
    kind: 'oidc',
    displayName: 'Corp Okta',
    issuer: 'https://corp.okta.example/oauth2/default',
    audience: 'agent-os-lobby',
    publicKeyPem: pubPem,
    roleMapping: {
      'agent-os-owners': 'owner',
      'agent-os-approvers': 'approver',
      'agent-os-engineers': 'operator',
    },
    defaultRole: 'deny',
  };

  const validJwt = makeSignedOidcJwt(
    {
      iss: oidcCfg.issuer,
      aud: oidcCfg.audience,
      sub: 'okta|alice',
      email: 'alice@corp.example',
      groups: ['agent-os-engineers', 'agent-os-approvers'],
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    idpKeys.privateKey,
  );
  const oidcOk = verifyOidcIdToken(validJwt, oidcCfg);
  assert.equal(oidcOk.ok, true);
  if (!oidcOk.ok) throw new Error('expected valid OIDC');
  assert.equal(oidcOk.session.mappedOrgRole, 'approver', 'Highest-privilege mapped group wins');
  assert.equal(oidcOk.session.canCryptographicallySign, false);

  // Unmapped group fails closed (403)
  const unmappedJwt = makeSignedOidcJwt(
    {
      iss: oidcCfg.issuer,
      aud: oidcCfg.audience,
      sub: 'okta|contractor',
      groups: ['untrusted-external'],
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    idpKeys.privateKey,
  );
  const unmappedRes = verifyOidcIdToken(unmappedJwt, oidcCfg);
  assert.equal(unmappedRes.ok, false);
  if (!unmappedRes.ok) assert.equal(unmappedRes.code, 'UNMAPPED_SSO_GROUP');

  // SAML 2.0 assertion verification
  const samlCfg: EnterpriseSsoProviderConfig = { ...oidcCfg, providerId: 'entra-saml', kind: 'saml' };
  const samlBody = {
    issuer: samlCfg.issuer,
    audience: samlCfg.audience,
    nameId: 'entra|bob',
    email: 'bob@corp.example',
    groups: ['agent-os-engineers'],
    notOnOrAfter: new Date(Date.now() + 600_000).toISOString(),
  };
  const samlSig = cryptoSign(null, Buffer.from(canonicalSamlEnvelopePayload(samlBody), 'utf8'), idpKeys.privateKey).toString('base64');
  const samlOk = verifySamlAssertion({ ...samlBody, alg: 'EdDSA', signatureBase64: samlSig }, samlCfg);
  assert.equal(samlOk.ok, true);
  if (!samlOk.ok) throw new Error('expected valid SAML');
  assert.equal(samlOk.session.mappedOrgRole, 'operator');
  console.log('  [PASS] Check 3: OIDC & SAML 2.0 SSO verify signatures, map Org RBAC roles & reject unmapped groups');

  // Check 4: Non-custodial guard blocks bare SSO tokens from approving signed actions
  const bareSsoBlocked = await assertNotBareSsoForSignedDecision({ ssoSession: oidcOk.session });
  assert.equal(bareSsoBlocked.allowed, false);
  if (!bareSsoBlocked.allowed) assert.equal(bareSsoBlocked.code, 'CRYPTOGRAPHIC_RECEIPT_REQUIRED');

  const operatorBlocked = await assertNotBareSsoForSignedDecision({ ssoSession: samlOk.session });
  assert.equal(operatorBlocked.allowed, false);
  if (!operatorBlocked.allowed) assert.equal(operatorBlocked.code, 'ROLE_CANNOT_SIGN');

  const approverWallet = generateKeyPairSync('ed25519');
  const realReceipt = signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: 'req_sso_1',
      lobby_id: 'org-ha',
      decision: 'approved',
      agent_id: 'deploy-agent',
      terms_digest: computeRequestTermsDigest({ title: 'Prod deploy', category: 'merge_readiness', terms: { env: 'prod' } }),
      decided_by: 'did:ccd:alice-passkey',
      decided_at: new Date().toISOString(),
    }),
    { privateKey: approverWallet.privateKey, publicKey: approverWallet.publicKey, signerId: 'did:ccd:alice-passkey' },
  );
  const withReceipt = await assertNotBareSsoForSignedDecision({
    ssoSession: oidcOk.session,
    decisionReceipt: realReceipt,
  });
  assert.equal(withReceipt.allowed, true);
  console.log('  [PASS] Check 4: Non-custodial guard blocks bare SSO tokens & allows SSO approver + verified DecisionReceipt');

  console.log('\nPASS: verify-ha-lobby-sso (4/4 checks passed)');
}

run().catch((err) => {
  console.error('FAIL: verify-ha-lobby-sso:', err);
  process.exit(1);
});
