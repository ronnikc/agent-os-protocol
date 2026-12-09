// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 14.0.0 (`AO-14A`) Verification Gate — Multi-User Remote Swarm Lobby,
 * Org RBAC, Signed Invite Tokens, M-of-N DecisionReceipt Quorums & Org FinOps Budgets.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
  type LobbyRequest,
} from '@agent-os-protocol/protocol-core';
import {
  InMemoryLobbyStore,
  startLobbyServer,
} from '@agent-os/lobby-server';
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
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

async function run(): Promise<void> {
  const storePath = join(tmpdir(), `agent-os-14a-${randomUUID()}.json`);
  const store = new InMemoryLobbyStore(storePath, true);
  const server = await startLobbyServer({ port: 0, store, autoDefaultLobby: false });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  try {
    const lobbyId = `org-lobby-${randomUUID().slice(0, 8)}`;
    const ownerId = 'did:ccd:owner-alice';
    const approverId = 'did:ccd:approver-bob';
    const operatorId = 'did:ccd:operator-carol';
    const viewerId = 'did:ccd:viewer-dave';

    await store.createLobby({
      lobby_id: lobbyId,
      org_id: 'org-r-digital',
      name: 'Team Sovereign Swarm',
      status: 'active',
      visibility: 'private',
      join_policy: 'allowlisted',
      allowlist: [ownerId],
      created_by: ownerId,
      connected_agent_ids: [],
      message_seq: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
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
    const operatorToken = issueSessionToken(operatorId, lobbyId);
    const viewerToken = issueSessionToken(viewerId, lobbyId);

    // ── Check 1: Signed single-use invite links, replay protection & revocation ──
    const invApprover = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/invites`, ownerToken, {
      role: 'approver',
      single_use: true,
      label: 'Bob Approver',
    });
    assert.equal(invApprover.status, 201, 'Owner should create approver invite');
    assert.ok(invApprover.data.invite_token?.startsWith('aosinv1.'), 'Signed invite token format');

    const invOperator = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/invites`, ownerToken, {
      role: 'operator',
    });
    assert.equal(invOperator.status, 201);

    const invViewer = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/invites`, ownerToken, {
      role: 'viewer',
    });
    assert.equal(invViewer.status, 201);

    const invToRevoke = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/invites`, ownerToken, {
      role: 'operator',
    });
    assert.equal(invToRevoke.status, 201);

    // Revoke before redemption
    const revRes = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/invites/${invToRevoke.data.invite.invite_id}/revoke`,
      ownerToken,
    );
    assert.equal(revRes.status, 200);
    const revokedJoin = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/join-invite`, undefined, {
      invite_token: invToRevoke.data.invite_token,
      identity_ref: 'did:ccd:revoked-eve',
    });
    assert.equal(revokedJoin.status, 403, 'Revoked invite must fail closed');
    assert.equal(revokedJoin.data.code, 'INVITE_REVOKED');

    // Forged invite token fails closed
    const forgedJoin = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/join-invite`, undefined, {
      invite_token: `${invApprover.data.invite_token}tampered`,
      identity_ref: 'did:ccd:forger',
    });
    assert.equal(forgedJoin.status, 403, 'Forged invite token must fail closed');

    // Legitimate redemptions
    const joinApprover = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/join-invite`, approverToken, {
      invite_token: invApprover.data.invite_token,
    });
    assert.equal(joinApprover.status, 200);
    assert.equal(joinApprover.data.role, 'approver');

    // Single-use replay blocked (409)
    const replayJoin = await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/join-invite`, undefined, {
      invite_token: invApprover.data.invite_token,
      identity_ref: 'did:ccd:second-user',
    });
    assert.equal(replayJoin.status, 409, 'Reusing a single-use invite must fail closed (409)');
    assert.equal(replayJoin.data.code, 'INVITE_ALREADY_USED');

    assert.equal(
      (await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/join-invite`, operatorToken, {
        invite_token: invOperator.data.invite_token,
      })).status,
      200,
    );
    assert.equal(
      (await reqJson(baseUrl, 'POST', `/api/v1/agent-lobby/lobbies/${lobbyId}/join-invite`, viewerToken, {
        invite_token: invViewer.data.invite_token,
      })).status,
      200,
    );

    const orgMembers = await reqJson(baseUrl, 'GET', `/api/v1/agent-lobby/lobbies/${lobbyId}/org/members`, ownerToken);
    assert.equal(orgMembers.status, 200);
    assert.ok(orgMembers.data.members.length >= 4, 'All 4 org members listed');
    assert.ok(orgMembers.data.presence.length >= 3, 'Live presence tracked');
    console.log('  [PASS] Check 1: Signed single-use invite join, replay block (409), revocation (403) & presence');

    // ── Check 2: Org RBAC enforcement & 2-of-2 Quorum Policy configuration ──
    const viewerPolicyAttempt = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/org/quorum-policy`,
      viewerToken,
      { enabled: true, requiredSignatures: 2 },
    );
    assert.equal(viewerPolicyAttempt.status, 403, 'Viewer cannot configure org quorum policy');

    const operatorPolicyAttempt = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/org/quorum-policy`,
      operatorToken,
      { enabled: true, requiredSignatures: 2 },
    );
    assert.equal(operatorPolicyAttempt.status, 403, 'Operator cannot configure org quorum policy');

    const ownerPolicySet = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/org/quorum-policy`,
      ownerToken,
      {
        enabled: true,
        requiredSignatures: 2,
        allowedRoles: ['owner', 'approver'],
        categories: ['commit_approval', 'merge_readiness'],
        label: '2-of-2 Production Governance',
      },
    );
    assert.equal(ownerPolicySet.status, 200);
    assert.equal(ownerPolicySet.data.policy.requiredSignatures, 2);

    // Seed a high-risk approval request
    const requestId = `req_${randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    const requestDraft: LobbyRequest = {
      request_id: requestId,
      agent_id: 'agent-deploy-1',
      agent_display_name: 'Deploy Specialist',
      category: 'merge_readiness',
      title: 'Deploy v2.2.0 to Production',
      description: 'Promote verified build after CI & verifier gate pass.',
      status: 'pending',
      mandate_ref: 'mandate-prod-deploy-01',
      terms: {
        action: 'production_deploy',
        environment: 'prod-eu',
        amount_usd: 250,
      },
      context: { lobby_id: lobbyId },
      created_at: nowIso,
      updated_at: nowIso,
    };
    const termsDigest = computeRequestTermsDigest(requestDraft);
    requestDraft.terms_digest = termsDigest;
    await store.createLobbyRequest(requestDraft);

    // Viewer & Operator blocked from signing approvals
    const viewerDecide = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${requestId}/decide`,
      viewerToken,
      { decision: 'approved' },
    );
    assert.equal(viewerDecide.status, 403, 'Viewer must be blocked from signing');
    assert.equal(viewerDecide.data.code, 'ROLE_CANNOT_SIGN');

    const operatorDecide = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${requestId}/decide`,
      operatorToken,
      { decision: 'approved' },
    );
    assert.equal(operatorDecide.status, 403, 'Operator must be blocked from signing');
    assert.equal(operatorDecide.data.code, 'ROLE_CANNOT_SIGN');
    console.log('  [PASS] Check 2: RBAC blocks viewer/operator from policy edits and signing (403)');

    // ── Check 3: M-of-N Cryptographic Quorum (Ed25519 + ES256, duplicate & stale digest rejection) ──
    const edKey = generateKeyPairSync('ed25519');
    const esKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

    const receipt1Payload = buildDecisionReceiptPayload({
      request_id: requestId,
      lobby_id: lobbyId,
      decision: 'approved',
      agent_id: requestDraft.agent_id,
      mandate_ref: requestDraft.mandate_ref,
      terms_digest: termsDigest,
      decided_by: approverId,
      decided_at: new Date().toISOString(),
    });
    const receipt1 = signDecisionReceiptEd25519(receipt1Payload, {
      privateKey: edKey.privateKey,
      publicKey: edKey.publicKey,
      signerId: approverId,
      metadata: { provider: 'chrome-wallet' },
    });

    // 1st signature -> 202 quorum_pending (1/2)
    const sign1 = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${requestId}/decide`,
      approverToken,
      {
        decision: 'approved',
        decided_by: approverId,
        expected_terms_digest: termsDigest,
        decision_receipt: receipt1,
      },
    );
    assert.equal(sign1.status, 202, '1st of 2 signatures must return 202 quorum_pending');
    assert.equal(sign1.data.quorum_pending, true);
    assert.equal(sign1.data.collected_signatures, 1);
    assert.equal(sign1.data.required_signatures, 2);
    assert.equal(sign1.data.request.status, 'quorum_pending');

    // Request stays visible in /requests/pending for co-signers
    const pendingList = await reqJson(
      baseUrl,
      'GET',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/pending`,
      ownerToken,
    );
    assert.equal(pendingList.status, 200);
    assert.ok(
      pendingList.data.requests.some((r: any) => r.request_id === requestId && r.status === 'quorum_pending'),
      'quorum_pending request must remain visible to co-signers',
    );

    // Duplicate signature from same signer -> 409 DUPLICATE_QUORUM_SIGNER
    const dupSign = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${requestId}/decide`,
      approverToken,
      {
        decision: 'approved',
        decided_by: approverId,
        expected_terms_digest: termsDigest,
        decision_receipt: receipt1,
      },
    );
    assert.equal(dupSign.status, 409, 'Duplicate co-signer must fail closed (409)');
    assert.equal(dupSign.data.code, 'DUPLICATE_QUORUM_SIGNER');

    // Stale terms_digest from 2nd signer -> 409 TERMS_DIGEST_MISMATCH
    const stalePayload = buildDecisionReceiptPayload({
      request_id: requestId,
      lobby_id: lobbyId,
      decision: 'approved',
      agent_id: requestDraft.agent_id,
      mandate_ref: requestDraft.mandate_ref,
      terms_digest: '0'.repeat(64),
      decided_by: ownerId,
      decided_at: new Date().toISOString(),
    });
    const staleReceipt = signDecisionReceiptEs256(stalePayload, {
      privateKey: esKey.privateKey,
      publicKey: esKey.publicKey,
      signerId: ownerId,
    });
    const staleSign = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${requestId}/decide`,
      ownerToken,
      {
        decision: 'approved',
        decided_by: ownerId,
        decision_receipt: staleReceipt,
      },
    );
    assert.equal(staleSign.status, 409, 'Stale terms_digest must fail closed (409)');
    assert.equal(staleSign.data.code, 'TERMS_DIGEST_MISMATCH');

    // Valid 2nd independent co-signer (ES256 Passkey) -> 200 approved (2/2)
    const receipt2Payload = buildDecisionReceiptPayload({
      request_id: requestId,
      lobby_id: lobbyId,
      decision: 'approved',
      agent_id: requestDraft.agent_id,
      mandate_ref: requestDraft.mandate_ref,
      terms_digest: termsDigest,
      decided_by: ownerId,
      decided_at: new Date().toISOString(),
    });
    const receipt2 = signDecisionReceiptEs256(receipt2Payload, {
      privateKey: esKey.privateKey,
      publicKey: esKey.publicKey,
      signerId: ownerId,
      metadata: { provider: 'passkey' },
    });

    const sign2 = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${requestId}/decide`,
      ownerToken,
      {
        decision: 'approved',
        decided_by: ownerId,
        expected_terms_digest: termsDigest,
        decision_receipt: receipt2,
      },
    );
    assert.equal(sign2.status, 200, '2nd independent signature must commit approval (200)');
    assert.equal(sign2.data.quorum_pending, false);
    assert.equal(sign2.data.collected_signatures, 2);
    assert.equal(sign2.data.request.status, 'approved');
    assert.equal(sign2.data.request.decision_receipts.length, 2);

    const receiptFetch = await reqJson(
      baseUrl,
      'GET',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${requestId}/receipt`,
      ownerToken,
    );
    assert.equal(receiptFetch.status, 200);
    assert.equal(receiptFetch.data.decision_receipts.length, 2);
    assert.equal(receiptFetch.data.quorum.status, 'quorum_met');
    console.log('  [PASS] Check 3: 2-of-2 distinct signer quorum (Ed25519 + ES256), duplicate & stale digest rejection');

    // ── Check 4: Org FinOps budget enforcement ──
    const setBudget = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/org/budget`,
      ownerToken,
      { monthly_limit_usd: 100, alert_threshold_pct: 80, hard_stop: true },
    );
    assert.equal(setBudget.status, 200);

    const viewerSpend = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/org/budget/spend`,
      viewerToken,
      { amount_usd: 5 },
    );
    assert.equal(viewerSpend.status, 403, 'Viewer cannot record org spend');

    const okSpend = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/org/budget/spend`,
      operatorToken,
      { amount_usd: 85 },
    );
    assert.equal(okSpend.status, 200);
    assert.equal(okSpend.data.alert_triggered, true, '85% spend triggers alert threshold');

    const overSpend = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/agent-lobby/lobbies/${lobbyId}/org/budget/spend`,
      operatorToken,
      { amount_usd: 20 },
    );
    assert.equal(overSpend.status, 402, 'Exceeding hard-stop org budget must fail closed (402)');
    assert.equal(overSpend.data.code, 'ORG_BUDGET_EXCEEDED');
    console.log('  [PASS] Check 4: Org FinOps budget cap, alert threshold & hard-stop enforcement (402)');

    console.log('\nPASS: verify-multi-user-lobby (4/4 checks passed)');
  } finally {
    await server.close();
  }
}

run().catch((err) => {
  console.error('FAIL: verify-multi-user-lobby', err);
  process.exit(1);
});
