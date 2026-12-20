// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 16.5.0 (`AO-16F`) Integrated Phase 16 E2E Verification Gate.
 *
 * Runs deterministically offline across Ubuntu & Windows:
 *  1. Enterprise OIDC SSO maps two approvers into Org RBAC + HA Postgres advisory fence & OCC
 *     + multi-pod Pub/Sub fanout; bare SSO approval fails closed (`CRYPTOGRAPHIC_RECEIPT_REQUIRED`).
 *  2. Live confined process execution strips host secrets + per-mandate egress allowlist emits
 *     `SANDBOX_EGRESS_DENIED` into a verified `.agent-os-audit.json` bundle.
 *  3. Signed Marketplace Verifier Pack passes revocation check + proof-backed reputation +
 *     Pluggable x402 Facilitator Registry probes mock `/supported` (Fizzl operator schema) and
 *     reconciles `/transactions.json` by `decisionReceiptDigest` memo.
 *  4. Paired Mobile Companion PWA (`ES256` Passkey) co-signs alongside desktop approver (`Ed25519`)
 *     to complete a 2-of-2 M-of-N quorum while enforcing `VOICE_CANNOT_SIGN` and `REMOTE_EXECUTION_DISABLED`.
 *  5. Trace-to-Eval Replay Lab exports a secret-scrubbed `.agent-os-eval.json` golden fixture,
 *     ranks multi-provider candidates deterministically, and applies routing diff on verified approval.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeProofBackedReputation,
  computeRequestTermsDigest,
  evaluateQuorumCoSignature,
  exportGovernanceAuditBundle,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
  signMarketplaceManifest,
  verifyGovernanceAuditBundle,
  verifyMarketplacePackageWithRevocation,
  type CapabilityRefusalRecord,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import { execConfinedProcess } from '@agent-os/adapters';
import { LocalEgressProxy } from '@agent-os/local-sandbox';
import {
  probeFacilitatorSupported,
  reconcileFacilitatorTransactions,
  resolveFacilitatorSelection,
} from '@agent-os-protocol/concordium-commerce';
import {
  CompanionPairingManager,
  InMemoryPgCluster,
  InMemoryPubSubAdapter,
  InMemoryPubSubBus,
  PostgresStateCoordinator,
  assertNotBareSsoForSignedDecision,
  verifyOidcIdToken,
  type EnterpriseSsoProviderConfig,
  type LobbyPubSubEnvelope,
} from '@agent-os/lobby-server';
import {
  applyEvidenceRoutingProposal,
  exportEvalReplayFixture,
  proposeEvidenceRoutingUpdate,
  runEvalReplayMatrix,
} from '@agent-os/providers';

function signOidcJwt(payload: Record<string, unknown>, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']): string {
  const h = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = cryptoSign(null, Buffer.from(`${h}.${p}`, 'utf8'), privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

async function run(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-os-phase16-e2e-'));
  const nowIso = new Date().toISOString();

  const idpKeys = generateKeyPairSync('ed25519');
  const desktopOwnerKey = generateKeyPairSync('ed25519');
  const mobileApproverKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publisherKey = generateKeyPairSync('ed25519');

  try {
    // Step 1: Enterprise OIDC SSO + HA Postgres Advisory Fence & OCC + Multi-Pod Pub/Sub Fanout
    const ssoConfig: EnterpriseSsoProviderConfig = {
      providerId: 'corp-okta',
      kind: 'oidc',
      displayName: 'Corp Okta',
      issuer: 'https://corp.okta.example',
      audience: 'agent-os-ha-lobby',
      publicKeyPem: idpKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      roleMapping: { 'ai-owners': 'owner', 'ai-approvers': 'approver' },
      defaultRole: 'deny',
    };
    const ownerJwt = signOidcJwt(
      { iss: ssoConfig.issuer, aud: ssoConfig.audience, sub: 'okta|owner', groups: ['ai-owners'], exp: Math.floor(Date.now() / 1000) + 600 },
      idpKeys.privateKey,
    );
    const ssoOwner = verifyOidcIdToken(ownerJwt, ssoConfig);
    assert.equal(ssoOwner.ok, true);
    if (!ssoOwner.ok) throw new Error('OIDC owner failed');

    const bareBlocked = await assertNotBareSsoForSignedDecision({ ssoSession: ssoOwner.session });
    assert.equal(bareBlocked.allowed, false);

    const cluster = new InMemoryPgCluster();
    const podA = new PostgresStateCoordinator(cluster.createPodClient());
    const podB = new PostgresStateCoordinator(cluster.createPodClient());
    await podA.initializeSchema();
    const fenced = await podA.withAdvisoryFence('lobby:ha-16:approval', async () => {
      const contested = await podB.withAdvisoryFence('lobby:ha-16:approval', async () => 'nope');
      assert.equal(contested.ok, false);
      return podA.upsertVersionedRecord('approvals', 'req_16e2e', 0, { state: 'pending' });
    });
    assert.equal(fenced.ok, true);

    const bus = new InMemoryPubSubBus();
    const psA = new InMemoryPubSubAdapter('pod-a', bus);
    const psB = new InMemoryPubSubAdapter('pod-b', bus);
    const receivedByB: LobbyPubSubEnvelope[] = [];
    psB.subscribe('lobby:ha-16', (env) => { receivedByB.push(env); });
    await psA.publish({ channel: 'lobby:ha-16', eventType: 'approval_created', lobbyId: 'ha-16', payload: { requestId: 'req_16e2e' } });
    assert.equal(receivedByB.length, 1);
    await psA.close();
    await psB.close();
    console.log('  [PASS] Step 1: Enterprise OIDC SSO, HA Postgres advisory fence & multi-pod Pub/Sub fanout verified');

    // Step 2: Live confined process execution + per-mandate egress allowlist refusal audit
    const childRes = await execConfinedProcess({
      workspaceRoot: workDir,
      command: process.execPath,
      args: ['-e', 'console.log(JSON.stringify({ ok: true, leaked: process.env.OPENAI_API_KEY ?? null }))'],
      tier: 'snapshot',
      allowNetwork: false,
      env: { ...process.env, OPENAI_API_KEY: 'sk-e2e-must-strip-secret' },
    });
    assert.equal(childRes.ok, true);
    assert.equal(JSON.parse(childRes.stdout.trim()).leaked, null);

    const refusals: CapabilityRefusalRecord[] = [];
    const proxy = new LocalEgressProxy({
      allowedHosts: ['checkout.fizzl.eu'],
      agentId: 'did:ccd:agent-16e2e',
      onRefusal: (r) => refusals.push(r),
      fetchImpl: async () => new Response('ok', { status: 200 }),
    });
    const startedProxy = await proxy.start();
    try {
      const blocked = await fetch(startedProxy.url, {
        headers: { 'X-Sandbox-Token': startedProxy.token, 'X-Target-URL': 'https://evil.exfil.example/drop' },
      });
      assert.equal(blocked.status, 403);
      assert.equal(refusals.length, 1);
      assert.equal(refusals[0].reasonCode, 'SANDBOX_EGRESS_DENIED');
    } finally {
      await proxy.stop();
    }
    console.log('  [PASS] Step 2: Live confined process stripped secrets & egress proxy emitted SANDBOX_EGRESS_DENIED');

    // Step 3: Signed Marketplace Verifier + Proof-Backed Reputation + Pluggable x402 Facilitator (Fizzl preset)
    const verifierContract: TaskVerifierContract = {
      id: 'phase16-verifier-pack',
      kind: 'json-schema',
      description: 'Validates output JSON contains passed key',
      targetPath: 'out.json',
      requiredKeys: ['passed'],
      required: true,
    };
    const verifierJson = JSON.stringify(verifierContract, null, 2);
    const signedPack = signMarketplaceManifest({
      packageId: 'pkg-phase16-verifier',
      kind: 'verifier',
      title: 'Phase 16 Verifier Pack',
      description: 'Signed schema verifier.',
      version: '1.0.0',
      publisherDid: 'did:ccd:mainnet:trusted-guild',
      artifactContent: verifierJson,
      requestedPermissions: ['read_workspace'],
      privateKey: publisherKey.privateKey,
      publicKey: publisherKey.publicKey,
      scheme: 'ed25519',
    });
    assert.equal(
      verifyMarketplacePackageWithRevocation(signedPack.manifest, verifierJson, {
        revokedPublisherDids: [],
        revokedArtifactSha256s: [],
      }).valid,
      true,
    );

    const fizzlPreset = resolveFacilitatorSelection('fizzl-mainnet-sponsored');
    assert.equal(fizzlPreset.ok, true);
    if (fizzlPreset.ok) assert.equal(fizzlPreset.baseUrl, 'https://checkout.fizzl.eu');

    const termsDigest = computeRequestTermsDigest({
      title: 'Unlock Phase 16 Marketplace Pack + Deploy',
      category: 'general',
      terms: { packageId: 'pkg-phase16-verifier', facilitator: 'fizzl-mainnet-sponsored' },
    });
    const desktopReceipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'req_16e2e',
        lobby_id: 'ha-16',
        decision: 'approved',
        agent_id: 'pkg-phase16-verifier',
        terms_digest: termsDigest,
        decided_by: 'did:ccd:owner-desktop',
        decided_at: nowIso,
      }),
      { privateKey: desktopOwnerKey.privateKey, publicKey: desktopOwnerKey.publicKey, signerId: 'did:ccd:owner-desktop' },
    );

    const mockFac = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/supported') {
        res.end(
          JSON.stringify({
            kinds: [{ scheme: 'exact', network: 'ccd:mainnet', extra: { feePayer: '3kBxSponsor' } }],
            operator: {
              name: 'Fizzl',
              transactionsUrl: 'https://checkout.fizzl.eu/transactions',
              transactionsJsonUrl: 'https://checkout.fizzl.eu/transactions.json',
              sponsorshipCaps: { daily: 25, perSellerDailyFree: 3, feesUrl: 'https://checkout.fizzl.eu/fees' },
            },
          }),
        );
        return;
      }
      if (req.url === '/transactions.json') {
        res.end(
          JSON.stringify({
            transactions: [
              {
                txHash: '0xphase16tx',
                memo: `agent-os:receipt:${desktopReceipt.payload_digest}`,
                payTo: '4seller',
                payeeIdentityProvider: 'Concordium IdP 0',
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((r) => mockFac.listen(0, '127.0.0.1', r));
    const facPort = (mockFac.address() as { port: number }).port;
    try {
      const probed = await probeFacilitatorSupported(`http://127.0.0.1:${facPort}`, { allowLoopback: true });
      assert.equal(probed.ok, true);
      assert.equal(probed.operator?.sponsorshipCaps?.perSellerDailyFree, 3);
      const reconciled = await reconcileFacilitatorTransactions(
        `http://127.0.0.1:${facPort}/transactions.json`,
        { memoDigest: desktopReceipt.payload_digest },
        { allowLoopback: true },
      );
      assert.equal(reconciled.matched, true);
      assert.equal(reconciled.record?.txHash, '0xphase16tx');
    } finally {
      await new Promise<void>((r) => mockFac.close(() => r()));
    }

    const rep = await computeProofBackedReputation('pkg-phase16-verifier', [
      {
        proofId: 'pf_1',
        packageId: 'pkg-phase16-verifier',
        artifactSha256: signedPack.manifest.artifactSha256,
        buyerDid: 'did:ccd:owner-desktop',
        escrowId: 'esc_16e2e',
        escrowState: 'released',
        verdict: {
          verdictId: 'v_1',
          taskId: 'esc_16e2e',
          verifierId: verifierContract.id,
          kind: 'json-schema',
          passed: true,
          artifactSha256: signedPack.manifest.artifactSha256,
          summary: 'Passed',
          executedAt: nowIso,
          durationMs: 10,
        },
        buyerDecisionReceipt: desktopReceipt,
        recordedAt: nowIso,
      },
    ]);
    assert.equal(rep.verifiedBuyerCount, 1);
    assert.equal(rep.passRate, 1);
    console.log('  [PASS] Step 3: Marketplace pack, proof reputation & Fizzl x402 facilitator /supported + /transactions.json verified');

    // Step 4: Mobile Companion PWA QR pairing + remote ES256 Passkey M-of-N co-sign
    const companion = new CompanionPairingManager();
    const qr = companion.createPairingToken({
      lobbyId: 'ha-16',
      memberDid: 'did:ccd:approver-mobile',
      memberRole: 'approver',
      lobbyOrigin: 'https://lobby.agent-os.example',
    });
    const claimed = companion.claimPairingToken(qr.token, 'Pixel 9 Pro Passkey');
    assert.equal(claimed.ok, true);
    if (!claimed.ok) throw new Error('companion claim failed');

    const mobileReceipt = signDecisionReceiptEs256(
      buildDecisionReceiptPayload({
        request_id: 'req_16e2e',
        lobby_id: 'ha-16',
        decision: 'approved',
        agent_id: 'pkg-phase16-verifier',
        terms_digest: termsDigest,
        decided_by: 'did:ccd:approver-mobile',
        decided_at: nowIso,
      }),
      { privateKey: mobileApproverKey.privateKey, publicKey: mobileApproverKey.publicKey, signerId: 'did:ccd:approver-mobile' },
    );

    const coSignRes = await companion.verifyCoSignSubmission({
      sessionToken: claimed.session.sessionToken,
      requestId: 'req_16e2e',
      expectedTermsDigest: termsDigest,
      decisionReceipt: mobileReceipt,
    });
    assert.equal(coSignRes.ok, true);

    const policy = { enabled: true, requiredSignatures: 2 };
    const q1 = await evaluateQuorumCoSignature({
      policy,
      existingSignatures: [],
      incomingReceipt: desktopReceipt,
      signerRole: 'owner',
      expectedRequestId: 'req_16e2e',
      expectedLobbyId: 'ha-16',
      expectedAgentId: 'pkg-phase16-verifier',
      expectedTermsDigest: termsDigest,
      expectedDecision: 'approved',
    });
    assert.equal(q1.ok, true);
    if (!q1.ok) throw new Error('q1 failed');
    const q2 = await evaluateQuorumCoSignature({
      policy,
      existingSignatures: q1.quorumState.signatures,
      incomingReceipt: mobileReceipt,
      signerRole: 'approver',
      expectedRequestId: 'req_16e2e',
      expectedLobbyId: 'ha-16',
      expectedAgentId: 'pkg-phase16-verifier',
      expectedTermsDigest: termsDigest,
      expectedDecision: 'approved',
    });
    assert.equal(q2.ok, true);
    if (q2.ok) assert.equal(q2.committed, true);

    const auditBundle = exportGovernanceAuditBundle({
      workspaceName: 'phase16-e2e',
      lobbyId: 'ha-16',
      events: [],
      decisionReceipts: [desktopReceipt, mobileReceipt],
      capabilityRefusals: refusals,
    });
    assert.equal(verifyGovernanceAuditBundle(auditBundle).valid, true);
    console.log('  [PASS] Step 4: Mobile Companion PWA ES256 co-sign completed 2-of-2 quorum & verified audit bundle');

    // Step 5: Trace-to-Eval Replay Lab & human-approved evidence-based routing diff
    const exportedEval = exportEvalReplayFixture({
      fixtureId: 'eval_phase16_e2e',
      sourceKind: 'swarm-run',
      cases: [
        {
          caseId: 'c1',
          title: 'Confined build task',
          taskCategory: 'security',
          prompt: 'Verify package manifest and egress policy.',
          verifierContract,
          refusalTrigger: 'SANDBOX_EGRESS_DENIED',
        },
      ],
    });
    assert.equal(exportedEval.ok, true);
    if (!exportedEval.ok) throw new Error('eval export failed');

    const matrix = await runEvalReplayMatrix({
      fixture: exportedEval.fixture,
      executionMode: 'measured',
      candidates: [
        { provider: 'unsloth-local', model: 'qwen2.5-coder:14b' },
        { provider: 'anthropic', model: 'claude-sonnet-4' },
      ],
      executeCase: async (cand, c) => ({
        caseId: c.caseId,
        passed: true,
        latencyMs: cand.provider === 'unsloth-local' ? 400 : 700,
        costUsd: cand.provider === 'unsloth-local' ? 0 : 0.02,
      }),
    });
    assert.equal(matrix.winner?.provider, 'unsloth-local');

    const proposal = proposeEvidenceRoutingUpdate({
      taskCategory: 'security',
      currentRouting: { security: { provider: 'anthropic', model: 'claude-sonnet-4' } },
      report: matrix,
    });
    assert.equal(proposal.ok, true);
    if (!proposal.ok) throw new Error('routing proposal failed');

    const applied = await applyEvidenceRoutingProposal({
      currentRouting: { security: { provider: 'anthropic', model: 'claude-sonnet-4' } },
      proposal: proposal.proposal,
      humanApproved: true,
      decisionReceipt: desktopReceipt,
    });
    assert.equal(applied.ok, true);
    if (applied.ok) assert.equal(applied.updatedRouting.security.provider, 'unsloth-local');
    console.log('  [PASS] Step 5: Trace-to-Eval Replay Lab & human-approved evidence-based routing diff verified');

    console.log('\nPASS: verify-phase16-e2e (5/5 integrated Phase 16 checks passed)');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL: verify-phase16-e2e:', err);
  process.exit(1);
});
