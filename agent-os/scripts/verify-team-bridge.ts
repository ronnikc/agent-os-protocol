// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 14.1.0 (`AO-14B`) Verification Gate — Shared Team Rooms, Cross-Machine
 * Workstation Bridges (Zero-Secret Isolation & Zero Implicit Remote Execution),
 * Distributed File Leases, Shared Goal Blackboards & Org-Wide Governance Audit Exports.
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
  verifyGovernanceAuditBundle,
  type CapabilityRefusalRecord,
  type LobbyRequest,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import { InMemoryLobbyStore, startLobbyServer } from '@agent-os/lobby-server';
import { WorkstationBridgeClient } from '@agent-os-protocol/lobby-client';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';

async function run(): Promise<void> {
  const storePath = join(tmpdir(), `agent-os-14b-${randomUUID()}.json`);
  const store = new InMemoryLobbyStore(storePath, true);
  const sampleRefusal: CapabilityRefusalRecord = {
    refusalId: `ref_${randomUUID().slice(0, 8)}`,
    agentId: 'agent-remote-1',
    action: 'write_file',
    resource: 'packages/protocol-core/src/schema.ts',
    reasonCode: 'PATH_SCOPE_DENIED',
    reason: 'Path outside collaborator workspace scope',
    recordedAt: new Date().toISOString(),
  };

  const server = await startLobbyServer({
    port: 0,
    store,
    autoDefaultLobby: false,
    orgAuditEvidenceProvider: () => ({ capabilityRefusals: [sampleRefusal] }),
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  try {
    const lobbyId = `team-room-${randomUUID().slice(0, 8)}`;
    const aliceId = 'did:ccd:alice-laptop';
    const bobId = 'did:ccd:bob-workstation';
    const nowIso = new Date().toISOString();

    await store.createLobby({
      lobby_id: lobbyId,
      org_id: 'org-distributed-team',
      name: 'Cross-Machine Engineering Room',
      status: 'active',
      visibility: 'private',
      join_policy: 'allowlisted',
      allowlist: [aliceId, bobId],
      created_by: aliceId,
      connected_agent_ids: [],
      message_seq: 0,
      created_at: nowIso,
      updated_at: nowIso,
    });
    await store.addMember({
      id: `mem_${randomUUID()}`,
      lobby_id: lobbyId,
      identity_ref: aliceId,
      role: 'owner',
      status: 'active',
    });
    await store.addMember({
      id: `mem_${randomUUID()}`,
      lobby_id: lobbyId,
      identity_ref: bobId,
      role: 'approver',
      status: 'active',
    });

    const aliceToken = issueSessionToken(aliceId, lobbyId);
    const bobToken = issueSessionToken(bobId, lobbyId);
    const aliceClient = new WorkstationBridgeClient({ baseUrl, lobbyId, bearerToken: aliceToken });
    const bobClient = new WorkstationBridgeClient({ baseUrl, lobbyId, bearerToken: bobToken });

    // ── Check 1: Zero-secret workstation registration & isolation guard ──
    const leakyReg = await aliceClient.registerWorkstation({
      node_id: 'bridge_leaky',
      display_name: 'Leaky Node',
      local_models: ['unsloth/qwen2.5-coder'],
      // @ts-expect-error intentional secret leak test
      api_key: 'sk-ant-secretvalue1234567890abcdef',
    });
    assert.equal(leakyReg.status, 400, 'Bridge registration containing secret fields must fail closed (400)');
    assert.equal(leakyReg.data.code, 'SECRET_MATERIAL_FORBIDDEN');

    const aliceNodeRes = await aliceClient.registerWorkstation({
      node_id: 'bridge_alice_win',
      display_name: 'Alice Local Workstation (Unsloth)',
      platform: 'windows',
      local_models: ['unsloth/qwen2.5-coder-7b'],
      room_ids: ['general', 'release-eng'],
    });
    assert.equal(aliceNodeRes.status, 201);
    assert.equal(aliceNodeRes.data.node.allow_remote_execution, false, 'Remote execution MUST default to false');

    const bobNodeRes = await bobClient.registerWorkstation({
      node_id: 'bridge_bob_mac',
      display_name: 'Bob Mac Studio (Ollama)',
      platform: 'macos',
      local_models: ['ollama/llama3.3'],
      room_ids: ['general', 'release-eng'],
    });
    assert.equal(bobNodeRes.status, 201);
    assert.equal(bobNodeRes.data.node.allow_remote_execution, false);

    const nodes = await aliceClient.listWorkstations();
    assert.equal(nodes.status, 200);
    assert.equal(nodes.data.nodes.length, 2, 'Both isolated workstations registered in shared room');
    console.log('  [PASS] Check 1: Dual workstation bridge registration & zero-secret isolation guard (400)');

    // ── Check 2: Remote execution blocked by default + local owner approval & verifier gate ──
    const directExecAttempt = await bobClient.proposeHandoff('bridge_alice_win', {
      title: 'Run migration script immediately',
      room_id: 'release-eng',
      execute_immediately: true,
    });
    assert.equal(directExecAttempt.status, 403, 'Direct remote execution must fail closed (403)');
    assert.equal(directExecAttempt.data.code, 'REMOTE_EXECUTION_DISABLED');

    const queuedProposal = await bobClient.proposeHandoff('bridge_alice_win', {
      title: 'Apply verified schema patch on Alice workspace',
      description: 'Update migration index after local unit tests pass.',
      room_id: 'release-eng',
      target_files: ['packages/protocol-core/src/schema.ts'],
      require_verifier: true,
    });
    assert.equal(queuedProposal.status, 201);
    assert.equal(queuedProposal.data.proposal.status, 'awaiting_local_approval');
    const proposalId = queuedProposal.data.proposal.proposal_id;

    // Bob cannot approve a proposal targeting Alice's workstation
    const bobSelfApprove = await bobClient.decideProposalLocally('bridge_alice_win', proposalId, {
      decision: 'approve',
    });
    assert.equal(bobSelfApprove.status, 403, 'Remote collaborator cannot approve on another member workstation');
    assert.equal(bobSelfApprove.data.code, 'NOT_WORKSTATION_OWNER');

    // Alice cannot approve without passing TaskVerifierContract verdict when require_verifier=true
    const aliceNoVerdict = await aliceClient.decideProposalLocally('bridge_alice_win', proposalId, {
      decision: 'approve',
    });
    assert.equal(aliceNoVerdict.status, 409, 'Verifier-gated handoff must require passing verdict');
    assert.equal(aliceNoVerdict.data.code, 'VERIFICATION_REQUIRED');

    const passingVerdict: VerificationVerdict = {
      verdictId: `verd_${randomUUID().slice(0, 8)}`,
      taskId: proposalId,
      verifierId: 'schema-check',
      kind: 'command',
      passed: true,
      artifactSha256: 'a'.repeat(64),
      summary: 'Schema unit tests passed cleanly on Alice workstation',
      durationMs: 142,
      executedAt: new Date().toISOString(),
    };
    const aliceApprove = await aliceClient.decideProposalLocally('bridge_alice_win', proposalId, {
      decision: 'approve',
      notes: 'Reviewed diff and verified locally',
      verifier_verdict: passingVerdict,
    });
    assert.equal(aliceApprove.status, 200);
    assert.equal(aliceApprove.data.proposal.status, 'locally_approved');
    console.log('  [PASS] Check 2: AGENT_OS_ALLOW_REMOTE_EXECUTION=0 block (403), owner-only gate & verifier gate (409 -> 200)');

    // ── Check 3: Distributed File Lease conflict arbitration & shared Goal Blackboard concurrency ──
    const leaseA = await aliceClient.acquireFileLease({
      agent_id: 'alice-coder-1',
      task_id: 'task-schema-1',
      scopes: ['packages/protocol-core/src/schema.ts'],
      ttl_ms: 60_000,
    });
    assert.equal(leaseA.status, 201);

    const conflictingLeaseB = await bobClient.acquireFileLease({
      agent_id: 'bob-coder-1',
      task_id: 'task-schema-2',
      scopes: ['packages/protocol-core/src/schema.ts'],
    });
    assert.equal(conflictingLeaseB.status, 409, 'Overlapping file lease from collaborator must conflict (409)');
    assert.equal(conflictingLeaseB.data.code, 'FILE_LEASE_CONFLICT');
    assert.equal(conflictingLeaseB.data.conflicts[0].heldBy, 'alice-coder-1');

    const releaseA = await aliceClient.releaseFileLease(leaseA.data.lease.leaseId);
    assert.equal(releaseA.status, 200);
    assert.equal(releaseA.data.released, true);

    const acquiredB = await bobClient.acquireFileLease({
      agent_id: 'bob-coder-1',
      task_id: 'task-schema-2',
      scopes: ['packages/protocol-core/src/schema.ts'],
    });
    assert.equal(acquiredB.status, 201, 'Collaborator acquires lease cleanly after release');

    // Shared Goal Blackboard with optimistic concurrency (409 on stale revision)
    const boardRes = await aliceClient.createBlackboard({
      title: 'v2.2.0 Cross-Machine Release Goal',
      plan_steps: ['Schema update', 'Verify E2E'],
      constraints: ['Zero secrets over bridge'],
    });
    assert.equal(boardRes.status, 201);
    const goalId = boardRes.data.blackboard.goalId;

    const bobUpdate1 = await bobClient.updateBlackboard(goalId, {
      expected_revision: 1,
      patch: { decisions: ['Schema verified by Alice workstation'] },
    });
    assert.equal(bobUpdate1.status, 200);
    assert.equal(bobUpdate1.data.blackboard.revision, 2);

    const staleUpdate = await aliceClient.updateBlackboard(goalId, {
      expected_revision: 1,
      patch: { decisions: ['Stale overwrite'] },
    });
    assert.equal(staleUpdate.status, 409, 'Stale blackboard revision must fail closed (409)');
    console.log('  [PASS] Check 3: Distributed File Lease conflict arbitration (409 -> release -> acquire) & Goal Blackboard OCC');

    // ── Check 4: Org-Wide Governance Audit Bundle Export & Offline Verification ──
    const edKey = generateKeyPairSync('ed25519');
    const esKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const reqId = `req_audit_${randomUUID().slice(0, 8)}`;
    const reqItem: LobbyRequest = {
      request_id: reqId,
      agent_id: 'agent-team-1',
      agent_display_name: 'Release Agent',
      category: 'merge_readiness',
      title: 'Merge cross-machine PR',
      description: '2-of-2 signed approval',
      status: 'approved',
      context: { lobby_id: lobbyId },
      created_at: nowIso,
      updated_at: nowIso,
    };
    const digest = computeRequestTermsDigest(reqItem);
    const r1 = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: reqId,
        lobby_id: lobbyId,
        decision: 'approved',
        agent_id: reqItem.agent_id,
        terms_digest: digest,
        decided_by: aliceId,
        decided_at: nowIso,
      }),
      { privateKey: edKey.privateKey, publicKey: edKey.publicKey, signerId: aliceId },
    );
    const r2 = signDecisionReceiptEs256(
      buildDecisionReceiptPayload({
        request_id: reqId,
        lobby_id: lobbyId,
        decision: 'approved',
        agent_id: reqItem.agent_id,
        terms_digest: digest,
        decided_by: bobId,
        decided_at: nowIso,
      }),
      { privateKey: esKey.privateKey, publicKey: esKey.publicKey, signerId: bobId },
    );
    reqItem.terms_digest = digest;
    reqItem.decision_receipt = r2;
    reqItem.decision_receipts = [r1, r2];
    await store.createLobbyRequest(reqItem);

    const exportRes = await aliceClient.exportOrgAuditBundle();
    assert.equal(exportRes.status, 200);
    const bundle = exportRes.data.bundle;
    assert.equal(bundle.orgId, 'org-distributed-team');
    assert.equal(bundle.decisionReceipts.length, 2, 'Both M-of-N quorum receipts included in org audit export');
    assert.ok((bundle.verificationVerdicts?.length ?? 0) >= 1, 'Verifier verdicts included');
    assert.ok((bundle.capabilityRefusals?.length ?? 0) >= 1, 'Capability refusal records included');
    assert.ok((bundle.bridgeHandoffs?.length ?? 0) >= 1, 'Cross-machine bridge handoff traces included');

    const verified = verifyGovernanceAuditBundle(bundle);
    assert.equal(verified.valid, true, `Org audit bundle must verify cleanly offline: ${verified.errors.join('; ')}`);
    assert.equal(verified.stats.verifiedReceipts, 2);
    console.log('  [PASS] Check 4: Org-wide .agent-os-audit.json export & offline cryptographic verification');

    console.log('\nPASS: verify-team-bridge (4/4 checks passed)');
  } finally {
    await server.close();
  }
}

run().catch((err) => {
  console.error('FAIL: verify-team-bridge', err);
  process.exit(1);
});
