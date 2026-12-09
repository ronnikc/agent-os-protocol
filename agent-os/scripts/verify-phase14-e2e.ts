// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 14.5.0 (`AO-14F`) Integrated Phase 14 E2E Gate — Deterministic Offline Proof
 * across Ubuntu & Windows:
 *   1. Multi-user Org Invite Join + RBAC (`viewer`/`operator` blocked 403) + 2-of-2 M-of-N
 *      `DecisionReceipt` Quorum (Ed25519 + ES256)
 *   2. Cross-Machine Workstation Bridge (`AGENT_OS_ALLOW_REMOTE_EXECUTION=0`, owner-only local
 *      approval + verifier gate) + Distributed File Lease conflict arbitration (409)
 *   3. Live EUDI Wallet OID4VP (`dc+sd-jwt` + KB-JWT + Status List, zero raw PID) ->
 *      Derived Passkey (`national_authority`) -> scoped `AgentDelegationGrant`
 *   4. Always-On Background Agent SQLite WAL restart resume, `TaskVerifierContract` completion
 *      gate, `spendCapUsd` hard stop & Pause-All kill switch
 *   5. Local-First Voice drafting + fail-closed `403 VOICE_CANNOT_SIGN` on approval commit +
 *      Org-wide `.agent-os-audit.json` offline cryptographic verification
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
  verifyGovernanceAuditBundle,
  type CapabilityRefusalRecord,
  type LobbyRequest,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import {
  AgentDelegationManager,
  DerivedPasskeyRegistry,
  EudiOid4vpVerifier,
  createTestWebAuthnResponse,
  hashRequestBody,
  issueTestSdJwtVc,
  signAgentActionProof,
} from '@agent-os/identity-derived';
import { draftTaskFromVoiceTranscript } from '@agent-os/adapters';
import {
  BackgroundAgentRunner,
  InMemoryLobbyStore,
  startLobbyServer,
} from '@agent-os/lobby-server';
import { WorkstationBridgeClient } from '@agent-os-protocol/lobby-client';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

async function reqJson(
  baseUrl: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : {} };
}

async function run(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-os-phase14-e2e-'));
  const store = new InMemoryLobbyStore(join(workDir, 'lobby-store.json'), true);

  // Configure live EUDI OID4VP verifier with pinned EU LOTL issuer & Status List
  const issuerKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const holderKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const issuerId = 'https://eudi-lotl.eu.example';
  const statusListUri = 'https://status.eudi-lotl.eu.example/pid';
  const clientId = 'https://lobby.agent-os-protocol.com';

  const eudiVerifier = new EudiOid4vpVerifier({
    clientId,
    responseUri: `${clientId}/api/eudi/oid4vp/callback`,
    trustedIssuers: [
      {
        issuerId,
        country: 'DK',
        publicKeys: [issuerKeys.publicKey.export({ format: 'jwk' })],
        allowedVcts: ['urn:eudi:pid:1'],
      },
    ],
    strictRevocation: true,
    resolveStatusList: (uri) =>
      uri === statusListUri
        ? { uri, version: 'v14', fetchedAtMs: Date.now(), maxAgeMs: 60_000, revokedIndices: new Set([404]) }
        : undefined,
  });

  const passkeyRegistry = new DerivedPasskeyRegistry();
  const delegationManager = new AgentDelegationManager({ passkeyRegistry });

  const refusalEvidence: CapabilityRefusalRecord = {
    refusalId: `ref_e2e_${randomUUID().slice(0, 6)}`,
    agentId: 'agent-bg-1',
    action: 'write_file',
    resource: '/etc/shadow',
    reasonCode: 'PATH_SCOPE_DENIED',
    reason: 'Blocked outside workspace scope',
    recordedAt: new Date().toISOString(),
  };

  const server = await startLobbyServer({
    port: 0,
    store,
    autoDefaultLobby: false,
    eudiOid4vpVerifier: eudiVerifier,
    derivedPasskeyRegistry: passkeyRegistry,
    agentDelegationManager: delegationManager,
    orgAuditEvidenceProvider: () => ({ capabilityRefusals: [refusalEvidence] }),
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  try {
    const lobbyId = `e2e-org-${randomUUID().slice(0, 6)}`;
    const ownerId = 'did:ccd:owner-e2e';
    const approverId = 'did:ccd:approver-e2e';
    const viewerId = 'did:ccd:viewer-e2e';
    const nowIso = new Date().toISOString();

    await store.createLobby({
      lobby_id: lobbyId,
      org_id: 'org-phase14-e2e',
      name: 'Phase 14 Integrated Org Swarm',
      status: 'active',
      visibility: 'private',
      join_policy: 'allowlisted',
      allowlist: [ownerId],
      created_by: ownerId,
      connected_agent_ids: [],
      message_seq: 0,
      created_at: nowIso,
      updated_at: nowIso,
    });
    await store.addMember({
      id: `mem_${randomUUID()}`,
      lobby_id: lobbyId,
      identity_ref: ownerId,
      role: 'owner',
      status: 'active',
    });

    const ownerToken = issueSessionToken(ownerId, lobbyId);
    const approverToken = issueSessionToken(approverId, lobbyId);
    const viewerToken = issueSessionToken(viewerId, lobbyId);

    // ── Stage 1: Multi-user Org Invite Join + RBAC + 2-of-2 M-of-N DecisionReceipt Quorum ──
    const invA = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/invites`, ownerToken, { role: 'approver' });
    const invV = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/invites`, ownerToken, { role: 'viewer' });
    assert.equal(invA.status, 201);
    assert.equal(invV.status, 201);

    assert.equal((await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/join-invite`, approverToken, { invite_token: invA.data.invite_token })).status, 200);
    assert.equal((await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/join-invite`, viewerToken, { invite_token: invV.data.invite_token })).status, 200);

    assert.equal(
      (await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/org/quorum-policy`, ownerToken, {
        enabled: true,
        requiredSignatures: 2,
        categories: ['merge_readiness'],
      })).status,
      200,
    );

    const reqId = `req_e2e_${randomUUID().slice(0, 6)}`;
    const reqObj: LobbyRequest = {
      request_id: reqId,
      agent_id: 'agent-release',
      agent_display_name: 'Release Agent',
      category: 'merge_readiness',
      title: 'Promote v2.2.0 Release',
      description: 'Requires 2-of-2 human co-signatures',
      status: 'pending',
      context: { lobby_id: lobbyId },
      created_at: nowIso,
      updated_at: nowIso,
    };
    const termsDigest = computeRequestTermsDigest(reqObj);
    reqObj.terms_digest = termsDigest;
    await store.createLobbyRequest(reqObj);

    // Viewer blocked (403)
    const vBlocked = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${reqId}/decide`, viewerToken, { decision: 'approved' });
    assert.equal(vBlocked.status, 403);

    // Voice-originated approval blocked (403 VOICE_CANNOT_SIGN)
    const voiceBlocked = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${reqId}/decide`, ownerToken, {
      decision: 'approved',
      inputSource: 'voice',
    });
    assert.equal(voiceBlocked.status, 403);
    assert.equal(voiceBlocked.data.code, 'VOICE_CANNOT_SIGN');

    // 2-of-2 distinct cryptographic co-signatures (Ed25519 + ES256)
    const edKey = generateKeyPairSync('ed25519');
    const esKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const rcpt1 = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: reqId,
        lobby_id: lobbyId,
        decision: 'approved',
        agent_id: reqObj.agent_id,
        terms_digest: termsDigest,
        decided_by: approverId,
        decided_at: new Date().toISOString(),
      }),
      { privateKey: edKey.privateKey, publicKey: edKey.publicKey, signerId: approverId },
    );
    const rcpt2 = signDecisionReceiptEs256(
      buildDecisionReceiptPayload({
        request_id: reqId,
        lobby_id: lobbyId,
        decision: 'approved',
        agent_id: reqObj.agent_id,
        terms_digest: termsDigest,
        decided_by: ownerId,
        decided_at: new Date().toISOString(),
      }),
      { privateKey: esKey.privateKey, publicKey: esKey.publicKey, signerId: ownerId },
    );

    const cosign1 = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${reqId}/decide`, approverToken, {
      decision: 'approved',
      expected_terms_digest: termsDigest,
      decision_receipt: rcpt1,
    });
    assert.equal(cosign1.status, 202);
    const cosign2 = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${reqId}/decide`, ownerToken, {
      decision: 'approved',
      expected_terms_digest: termsDigest,
      decision_receipt: rcpt2,
    });
    assert.equal(cosign2.status, 200);
    assert.equal(cosign2.data.request.status, 'approved');
    console.log('  [PASS] Stage 1: Multi-user invite join, RBAC (403), VOICE_CANNOT_SIGN (403) & 2-of-2 M-of-N quorum (202 -> 200)');

    // ── Stage 2: Cross-Machine Workstation Bridge + Distributed File Leases ──
    const ownerBridge = new WorkstationBridgeClient({ baseUrl, lobbyId, bearerToken: ownerToken });
    const approverBridge = new WorkstationBridgeClient({ baseUrl, lobbyId, bearerToken: approverToken });

    assert.equal((await ownerBridge.registerWorkstation({ node_id: 'node_owner', display_name: 'Owner Desktop', platform: 'windows', local_models: ['unsloth/qwen2.5'] })).status, 201);
    assert.equal((await approverBridge.registerWorkstation({ node_id: 'node_approver', display_name: 'Approver Mac', platform: 'macos', local_models: ['ollama/llama3.3'] })).status, 201);

    assert.equal((await approverBridge.proposeHandoff('node_owner', { title: 'Remote exec', execute_immediately: true })).status, 403);
    const prop = await approverBridge.proposeHandoff('node_owner', { title: 'Verified patch', require_verifier: true });
    assert.equal(prop.status, 201);
    const verdict: VerificationVerdict = {
      verdictId: `verd_${randomUUID().slice(0, 6)}`,
      taskId: prop.data.proposal.proposal_id,
      verifierId: 'e2e-check',
      kind: 'file-exists',
      passed: true,
      artifactSha256: 'b'.repeat(64),
      summary: 'Verified patch artifact',
      durationMs: 12,
      executedAt: new Date().toISOString(),
    };
    assert.equal((await ownerBridge.decideProposalLocally('node_owner', prop.data.proposal.proposal_id, { decision: 'approve', verifier_verdict: verdict })).status, 200);

    const lease1 = await ownerBridge.acquireFileLease({ agent_id: 'owner-agent', task_id: 't1', scopes: ['src/core.ts'] });
    assert.equal(lease1.status, 201);
    assert.equal((await approverBridge.acquireFileLease({ agent_id: 'approver-agent', task_id: 't2', scopes: ['src/core.ts'] })).status, 409);
    console.log('  [PASS] Stage 2: Cross-machine bridge (REMOTE_EXECUTION_DISABLED 403 + local verifier gate) & File Lease conflict (409)');

    // ── Stage 3: Live EUDI Wallet OID4VP -> Derived Passkey -> AgentDelegationGrant ──
    const eudiReq = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/request', undefined, {
      origin: 'https://app.agent-os-protocol.com',
      tenant: lobbyId,
      requestedPredicates: ['age_over_18', 'issuing_country'],
    });
    assert.equal(eudiReq.status, 201);
    const vpToken = issueTestSdJwtVc({
      issuerId,
      issuerPrivateKey: issuerKeys.privateKey,
      issuerAlg: 'ES256',
      vct: 'urn:eudi:pid:1',
      disclosableClaims: { age_over_18: true, issuing_country: 'DK', given_name: 'PrivateNameShouldVanish' },
      holderPublicJwk: holderKeys.publicKey.export({ format: 'jwk' }),
      holderPrivateKey: holderKeys.privateKey,
      holderAlg: 'ES256',
      nonce: eudiReq.data.nonce,
      audience: clientId,
      statusList: { uri: statusListUri, idx: 1 },
    });
    const eudiCb = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/callback', undefined, {
      sessionId: eudiReq.data.sessionId,
      vp_token: vpToken,
    });
    assert.equal(eudiCb.status, 200);
    assert.ok(!JSON.stringify(eudiCb.data).includes('PrivateNameShouldVanish'), 'Zero raw PII persisted');

    const passkeyBegin = await reqJson(baseUrl, 'POST', '/api/eudi/oid4vp/bridge-passkey', undefined, {
      sessionId: eudiReq.data.sessionId,
      origin: 'https://app.agent-os-protocol.com',
      rpId: 'app.agent-os-protocol.com',
      tenant: lobbyId,
    });
    assert.equal(passkeyBegin.status, 201);
    const pkKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const credId = `cred_e2e_${randomUUID().slice(0, 6)}`;
    const wa = createTestWebAuthnResponse({
      challenge: passkeyBegin.data.challenge.challenge,
      origin: 'https://app.agent-os-protocol.com',
      rpId: 'app.agent-os-protocol.com',
      credentialId: credId,
      type: 'webauthn.create',
      privateKey: pkKeys.privateKey,
      alg: 'ES256',
    });
    const pkComplete = await reqJson(baseUrl, 'POST', '/api/v1/agent-lobby/derived-passkeys/enroll/complete', undefined, {
      challengeId: passkeyBegin.data.challenge.challengeId,
      origin: 'https://app.agent-os-protocol.com',
      tenant: lobbyId,
      credentialId: credId,
      publicKeyJwk: pkKeys.publicKey.export({ format: 'jwk' }),
      alg: 'ES256',
      clientDataJSON: wa.clientDataJSON,
      authenticatorData: wa.authenticatorData,
      signature: wa.signature,
    });
    assert.equal(pkComplete.status, 201);
    const agentKey = generateKeyPairSync('ed25519');
    const grant = delegationManager.issueFromDerivedPasskey({
      attestation: pkComplete.data.attestation,
      agentDid: 'did:ccd:agent-e2e-1',
      agentHolderPublicJwk: agentKey.publicKey.export({ format: 'jwk' }),
      agentHolderAlg: 'EdDSA',
      allowedResources: ['https://api.agent-os-protocol.com/release'],
      allowedActions: ['request-human-approval'],
      purpose: 'phase14-e2e',
      policyVersion: '2026-01',
    });
    const proof = signAgentActionProof(
      {
        grantId: grant.grantId,
        agentDid: grant.agentDid,
        resource: 'https://api.agent-os-protocol.com/release',
        action: 'request-human-approval',
        purpose: 'phase14-e2e',
        policyVersion: '2026-01',
        nonce: randomUUID(),
        requestDigest: hashRequestBody('{}'),
      },
      agentKey.privateKey,
      'EdDSA',
    );
    assert.equal((await delegationManager.verifyAgentAction(proof, lobbyId)).authorized, true);
    console.log('  [PASS] Stage 3: Live EUDI OID4VP (zero raw PID) -> Derived Passkey (national_authority) -> AgentDelegationGrant');

    // ── Stage 4: Always-On Background Agent SQLite WAL Resume, Verifier Gate & Spend Cap ──
    const bgDb = join(workDir, 'bg.sqlite');
    let bg = new BackgroundAgentRunner(bgDb);
    const bgArtifact = join(workDir, 'done.txt');
    const bgJob = bg.createJob({
      name: 'E2E Nightly Verifier',
      targetAgent: 'qa',
      promptTemplate: 'Verify build',
      trigger: { kind: 'cron', expression: '0 2 * * *' },
      maxToolTurns: 4,
      spendCapUsd: 0.4,
      allowedTools: ['read_file'],
      cooldownMs: 0,
      verifierContract: { id: 'done-file', kind: 'file-exists', description: 'done.txt exists', targetPath: 'done.txt', required: true },
    });
    const fired = bg.evaluateCronTick(new Date('2026-12-08T02:00:00Z'));
    assert.equal(fired.length, 1);
    assert.equal(bg.recordStepCheckpoint(fired[0].runId, { checkpointStep: 1, toolName: 'read_file', costUsdDelta: 0.2 }).ok, true);
    bg.close();
    bg = new BackgroundAgentRunner(bgDb);
    assert.equal(bg.listInterruptedRuns().length, 1, 'Background run resumes from SQLite WAL');
    writeFileSync(bgArtifact, 'ok', 'utf8');
    assert.equal(bg.completeRun(fired[0].runId, { workspaceRoot: workDir }).ok, true);
    const secondRun = bg.startRun(bgJob.jobId, 'manual');
    assert.equal(secondRun.ok, true);
    if (secondRun.ok) {
      const capped = bg.recordStepCheckpoint(secondRun.run.runId, { checkpointStep: 1, toolName: 'read_file', costUsdDelta: 0.5 });
      assert.equal(capped.ok, false);
    }
    bg.close();
    console.log('  [PASS] Stage 4: Background agent WAL resume, TaskVerifierContract gate & spendCapUsd hard stop');

    // ── Stage 5: Voice safe drafting + Org-Wide Governance Audit Bundle Offline Verification ──
    const voiceDraft = draftTaskFromVoiceTranscript('Draft a task to review Phase 14 release notes');
    assert.equal(voiceDraft.intent, 'draft_task');
    assert.equal(voiceDraft.canSign, false);

    const auditExport = await ownerBridge.exportOrgAuditBundle();
    assert.equal(auditExport.status, 200);
    const verifiedAudit = verifyGovernanceAuditBundle(auditExport.data.bundle);
    assert.equal(verifiedAudit.valid, true, `Org audit bundle invalid: ${verifiedAudit.errors.join('; ')}`);
    assert.equal(verifiedAudit.stats.verifiedReceipts, 2);
    assert.ok((auditExport.data.bundle.bridgeHandoffs?.length ?? 0) >= 1);
    assert.ok((auditExport.data.bundle.verificationVerdicts?.length ?? 0) >= 1);
    assert.ok((auditExport.data.bundle.capabilityRefusals?.length ?? 0) >= 1);
    console.log('  [PASS] Stage 5: Safe voice drafting & org-wide .agent-os-audit.json offline verification (2 M-of-N receipts + verdicts + refusals + bridge traces)');

    console.log('\nPASS: verify-phase14-e2e (5/5 stages passed)');
  } finally {
    await server.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL: verify-phase14-e2e', err);
  process.exit(1);
});
