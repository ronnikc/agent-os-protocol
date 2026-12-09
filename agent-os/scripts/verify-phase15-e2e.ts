// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 15.5.0 (`AO-15F`) Integrated Phase 15 E2E Verification Gate.
 *
 * Runs deterministically offline across Ubuntu & Windows:
 *  1. Verifies a cryptographically signed Marketplace Verifier Pack (`agent-os-package/v1`,
 *     Ed25519 signature + SHA-256 + static safety check) offline before task execution.
 *  2. Boots isolated Org A & Org B Lobbies, discovers Org B's signed CIS-8004 Agent Card,
 *     and verifies signature integrity.
 *  3. Evaluates Policy-as-Code (`PolicyRuleSet`), negotiates x402 quote + IEEE 7012 / ePD 5(3)
 *     bilateral consent, and locks verifier-gated CCD/PLT escrow backed by M-of-N DecisionReceipts.
 *  4. Dispatches cross-org handoff where Org B plans rootless OS Process Sandbox confinement
 *     (secret env stripped, `--unshare-net`), produces the deliverable, passes the independent
 *     `TaskVerifierContract`, and auto-releases escrow.
 *  5. Exports & offline-verifies an EU AI Act (Art. 9/12/14) / ISO 27001 / SOC 2 Compliance
 *     Evidence Pack with mandatory technical-evidence disclaimer and zero secrets/PII, plus
 *     streams a secret-redacted SIEM event to a local signed webhook collector.
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress } from '@concordium/web-sdk';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  computeVerifierContractSha256,
  discoverRemoteFederation,
  dispatchFederatedHandoff,
  exportComplianceEvidencePack,
  exportOrgGovernanceAuditBundle,
  signDecisionReceiptEd25519,
  signFederatedAgentCard,
  signMarketplaceManifest,
  verifyComplianceEvidencePack,
  verifyFederatedAgentCard,
  verifyMarketplacePackage,
  type FederatedHandoffOffer,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import {
  VerifierGatedEscrowEngine,
  computeCommerceQuoteTermsDigest,
} from '@agent-os-protocol/concordium-commerce';
import {
  buildValidFirstPartyManifestInput,
  buildValidPreferenceProfile,
  createBilateralReceipt,
  createSignedDisclosureManifest,
  evaluateConsentNegotiation,
} from '@agent-os/consent-negotiation';
import {
  EnterpriseSiemDispatcher,
  FederationRegistry,
  InMemoryLobbyStore,
  evaluateLocalPolicyRuleSet,
  startLobbyServer,
} from '@agent-os/lobby-server';
import { resolveOsSandboxExecution } from '@agent-os/adapters';

async function run(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-os-phase15-e2e-'));
  const nowIso = new Date().toISOString();

  const sellerKey = generateKeyPairSync('ed25519');
  const buyerApprover1 = generateKeyPairSync('ed25519');
  const buyerApprover2 = generateKeyPairSync('ed25519');
  const publisherKey = generateKeyPairSync('ed25519');
  const manifestKey = generateKeyPairSync('ed25519');

  const sellerDid = 'did:ccd:mainnet:org-b-auditor';
  const buyerDid1 = 'did:ccd:mainnet:org-a-owner';
  const buyerDid2 = 'did:ccd:mainnet:org-a-approver';
  const sellerPayTo = AccountAddress.fromBuffer(new Uint8Array(32).fill(9).buffer).address;

  // Step 1: Signed Marketplace Verifier Pack
  const verifierContract: TaskVerifierContract = {
    id: 'phase15-security-report-schema',
    kind: 'json-schema',
    description: 'Security audit deliverable must include status, criticalFindings, and passed keys',
    targetPath: 'audit-report.json',
    requiredKeys: ['status', 'criticalFindings', 'passed'],
    required: true,
  };
  const verifierContractSha256 = computeVerifierContractSha256(verifierContract);
  const verifierPackJson = JSON.stringify(verifierContract, null, 2);

  const signedVerifierPack = signMarketplaceManifest({
    packageId: 'pkg-security-audit-verifier',
    kind: 'verifier',
    title: 'Security Audit Deliverable Verifier',
    description: 'Signed schema verifier for cross-org security audit deliverables.',
    version: '1.0.0',
    publisherDid: 'did:ccd:mainnet:trusted-verifier-guild',
    artifactContent: verifierPackJson,
    requestedPermissions: ['read_workspace'],
    privateKey: publisherKey.privateKey,
    publicKey: publisherKey.publicKey,
    scheme: 'ed25519',
  });
  const packCheck = verifyMarketplacePackage(signedVerifierPack.manifest, verifierPackJson);
  assert.equal(packCheck.valid, true, `Signed Marketplace verifier pack must verify: ${packCheck.errors.join('; ')}`);
  console.log('  [PASS] Step 1: Signed Marketplace Verifier Pack verified offline (Ed25519 + SHA-256 + static safety)');

  // Step 2: Boot isolated Org A & Org B Lobbies & discover signed CIS-8004 Agent Card
  const disclosureManifest = createSignedDisclosureManifest(buildValidFirstPartyManifestInput());
  const sellerRegistry = new FederationRegistry({
    orgId: 'org-b-security-lab',
    lobbyId: 'lobby-org-b',
    displayName: 'Org B Security Lab',
    handoffUrl: '',
    onExecuteHandoff: async (offer) => {
      const sandboxPlan = resolveOsSandboxExecution({
        workspaceRoot: workDir,
        command: 'node',
        args: ['-e', 'console.log("confined")'],
        tier: 'os-native-strict',
        allowNetwork: false,
        platform: 'linux',
        probeOverride: { nativeAvailable: true, binaryPath: '/usr/bin/bwrap' },
        env: {
          PATH: '/usr/bin:/bin',
          OPENAI_API_KEY: 'sk-must-not-enter-child',
          CONCORDIUM_SEED: 'never-exposed-seed',
        },
      });
      assert.equal(sandboxPlan.ok, true);
      if (!sandboxPlan.ok) throw new Error('sandbox plan failed');
      assert.equal(sandboxPlan.env.OPENAI_API_KEY, undefined);
      assert.equal(sandboxPlan.env.CONCORDIUM_SEED, undefined);
      assert.ok(sandboxPlan.args.includes('--unshare-net'));

      const reportPayload = JSON.stringify(
        { status: 'clean', criticalFindings: 0, passed: true, offerId: offer.offerId },
        null,
        2,
      );
      writeFileSync(join(workDir, 'audit-report.json'), reportPayload, 'utf8');
      const artifactSha256 = createHash('sha256').update(reportPayload).digest('hex');

      return {
        artifactSummary: 'Rootless sandboxed OWASP audit completed with 0 critical findings.',
        artifactSha256,
        verificationVerdict: {
          verdictId: `verd_${randomUUID().slice(0, 8)}`,
          taskId: offer.offerId,
          verifierId: offer.verifierContract.id,
          kind: offer.verifierContract.kind,
          passed: true,
          artifactSha256,
          summary: 'Signed Marketplace verifier contract passed.',
          executedAt: new Date().toISOString(),
          durationMs: 28,
        },
      };
    },
  });

  const orgAStore = new InMemoryLobbyStore(join(workDir, 'org-a.json'), true);
  const orgBStore = new InMemoryLobbyStore(join(workDir, 'org-b.json'), true);
  const orgAServer = await startLobbyServer({ port: 0, store: orgAStore, autoDefaultLobby: false });
  const orgBServer = await startLobbyServer({
    port: 0,
    store: orgBStore,
    autoDefaultLobby: false,
    federationRegistry: sellerRegistry,
  });

  let capturedSiemBody = '';
  const siemServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    capturedSiemBody = Buffer.concat(chunks).toString('utf8');
    res.statusCode = 200;
    res.end('ok');
  });
  await new Promise<void>((resolve) => siemServer.listen(0, '127.0.0.1', resolve));
  const siemPort = (siemServer.address() as { port: number }).port;

  try {
    const orgBOrigin = `http://127.0.0.1:${orgBServer.port}`;
    const handoffUrl = `${orgBOrigin}/api/v1/agent-lobby/federation/handoff`;
    sellerRegistry.setHandoffUrl(handoffUrl);

    const signedCard = signFederatedAgentCard(
      {
        orgId: 'org-b-security-lab',
        lobbyId: 'lobby-org-b',
        agentDid: sellerDid,
        displayName: 'Org B OWASP Security Auditor',
        capabilities: ['security-audit', 'owasp-review'],
        protocols: ['a2a', 'mcp'],
        x402Pricing: { asset: 'CCD', amount: '40000000', recipient: sellerPayTo, network: 'ccd:testnet' },
        consentDisclosure: {
          regime: 'eu-epd-gdpr',
          ieee7012Term: 'SD-BASE',
          disclosureHash: disclosureManifest.disclosureHash,
        },
        handoffEndpoint: handoffUrl,
        issuedAt: nowIso,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
      { privateKey: sellerKey.privateKey, publicKey: sellerKey.publicKey, alg: 'ed25519' },
    );
    sellerRegistry.registerAgentCard(signedCard);

    const discovery = await discoverRemoteFederation(orgBOrigin, { allowLoopback: true });
    assert.equal(discovery.ok, true);
    if (!discovery.ok) throw new Error('discovery failed');
    assert.equal(discovery.document.agents.length, 1);
    const verifiedCard = await verifyFederatedAgentCard(discovery.document.agents[0]);
    assert.equal(verifiedCard.valid, true);
    console.log('  [PASS] Step 2: Org A discovered & verified Org B signed CIS-8004 Agent Card');

    // Step 3: Policy-as-Code + x402 quote & IEEE 7012 consent negotiation + M-of-N Escrow Lock
    const policyEval = evaluateLocalPolicyRuleSet(
      {
        version: 1,
        name: 'org-a-federation-policy',
        defaultEffect: 'deny',
        rules: [
          {
            id: 'allow-audited-escrow',
            effect: 'allow',
            actions: ['federated-handoff'],
            maxAmountUsd: 250,
          },
        ],
      },
      {
        agentId: sellerDid,
        action: 'federated-handoff',
        resource: handoffUrl,
        amountUsd: 40,
      },
    );
    assert.equal(policyEval.allowed, true);

    const prefProfile = buildValidPreferenceProfile();
    const consentOutcome = evaluateConsentNegotiation({
      manifest: disclosureManifest,
      profile: prefProfile,
    });
    const bilateralReceipt = createBilateralReceipt({
      manifest: disclosureManifest,
      evaluation: consentOutcome,
      principalId: buyerDid1,
      agentDid: sellerDid,
      actorType: 'delegated-agent',
      siteCmpKeyPair: manifestKey,
      userOrAgentKeyPair: buyerApprover1,
    });
    const consentReceiptHash = createHash('sha256').update(JSON.stringify(bilateralReceipt)).digest('hex');

    const quoteTermsDigest = computeCommerceQuoteTermsDigest(
      {
        scheme: 'exact',
        network: 'ccd:testnet',
        asset: 'CCD',
        amount: '40000000',
        payTo: sellerPayTo,
        maxTimeoutSeconds: 300,
        extra: {},
      },
      { resource: handoffUrl },
    );

    const escrowEngine = new VerifierGatedEscrowEngine();
    const draftEscrow = escrowEngine.createDraft({
      escrowId: 'esc_phase15_e2e',
      buyerId: buyerDid1,
      sellerId: sellerDid,
      asset: 'CCD',
      amount: '40000000',
      network: 'ccd:testnet',
      verifierContract,
      arbitrators: [buyerDid1, buyerDid2],
      requiredArbitratorQuorum: 2,
    });

    const lockTermsDigest = computeRequestTermsDigest({
      title: 'Lock federated OWASP audit escrow',
      category: 'general',
      terms: {
        escrowId: draftEscrow.escrowId,
        quoteTermsDigest,
        verifierContractSha256: draftEscrow.verifierContractSha256,
      },
    });

    const receipt1 = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: draftEscrow.escrowId,
        lobby_id: 'org-a-lobby',
        decision: 'approved',
        agent_id: sellerDid,
        terms_digest: lockTermsDigest,
        decided_by: buyerDid1,
        decided_at: nowIso,
      }),
      { privateKey: buyerApprover1.privateKey, publicKey: buyerApprover1.publicKey, signerId: buyerDid1 },
    );
    const receipt2 = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: draftEscrow.escrowId,
        lobby_id: 'org-a-lobby',
        decision: 'approved',
        agent_id: sellerDid,
        terms_digest: lockTermsDigest,
        decided_by: buyerDid2,
        decided_at: nowIso,
      }),
      { privateKey: buyerApprover2.privateKey, publicKey: buyerApprover2.publicKey, signerId: buyerDid2 },
    );

    const locked = escrowEngine.lockEscrow(draftEscrow.escrowId, {
      buyerDecisionReceipts: [receipt1, receipt2],
    });
    assert.equal(locked.ok, true);
    if (!locked.ok) throw new Error('escrow lock failed');
    assert.equal(locked.escrow.state, 'locked');
    console.log('  [PASS] Step 3: Policy-as-Code approved, x402 + IEEE 7012 negotiated, M-of-N escrow locked');

    // Step 4: Dispatch cross-org handoff under rootless OS sandbox, verify & auto-release escrow
    const offerId = `fed_e2e_${randomUUID().slice(0, 8)}`;
    const handoffReceipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: offerId,
        lobby_id: 'org-a-lobby',
        decision: 'approved',
        agent_id: sellerDid,
        terms_digest: quoteTermsDigest,
        decided_by: buyerDid1,
        decided_at: nowIso,
      }),
      { privateKey: buyerApprover1.privateKey, publicKey: buyerApprover1.publicKey, signerId: buyerDid1 },
    );

    const offer: FederatedHandoffOffer = {
      offerId,
      buyerOrgId: 'org-a-enterprise',
      sellerOrgId: 'org-b-security-lab',
      sellerAgentDid: sellerDid,
      taskTitle: 'Independent OWASP Smart Contract & API Audit',
      taskDescription: 'Inspect public API routes and emit audit-report.json.',
      quoteTermsDigest,
      consentReceiptHash,
      verifierContract,
      verifierContractSha256,
      buyerDecisionReceipts: [handoffReceipt],
      createdAt: nowIso,
    };

    const handoffRes = await dispatchFederatedHandoff(offer, handoffUrl, { allowLoopback: true });
    assert.equal(handoffRes.ok, true, `Federated handoff failed: ${JSON.stringify(handoffRes)}`);
    if (!handoffRes.ok) throw new Error('federated handoff failed');
    assert.equal(handoffRes.result.status, 'completed');
    assert.ok(handoffRes.result.artifactSha256);

    const released = await escrowEngine.submitDeliveryAndVerify(draftEscrow.escrowId, {
      artifactSha256: handoffRes.result.artifactSha256,
      verifierContractSha256: draftEscrow.verifierContractSha256,
      workspaceDir: workDir,
    });
    assert.equal(released.ok, true);
    if (!released.ok) throw new Error('escrow auto-release failed');
    assert.equal(released.escrow.state, 'released');
    assert.ok(released.escrow.verificationVerdict?.passed === true);
    console.log('  [PASS] Step 4: Federated handoff ran under rootless sandbox plan -> verifier passed -> escrow auto-released');

    // Step 5: Export & offline-verify EU AI Act / ISO 27001 / SOC 2 Compliance Pack + SIEM redaction
    const auditBundle = exportOrgGovernanceAuditBundle({
      orgId: 'org-a-enterprise',
      workspaceName: 'phase15-e2e-workspace',
      lobbyId: 'org-a-lobby',
      decisionReceipts: [receipt1, receipt2, handoffReceipt],
      verificationVerdicts: [released.escrow.verificationVerdict],
      capabilityRefusals: [
        {
          refusalId: 'ref_e2e_1',
          agentId: sellerDid,
          action: 'network-egress',
          resource: 'https://unlisted.example',
          reasonCode: 'PATH_SCOPE_DENIED',
          reason: 'Blocked by rootless OS sandbox --unshare-net',
          recordedAt: nowIso,
        },
      ],
      mandateSummaries: [
        { mandateRef: draftEscrow.escrowId, agentId: sellerDid, status: 'settled_released' },
      ],
    });

    const compliancePack = exportComplianceEvidencePack({
      framework: 'all',
      organizationId: 'org-a-enterprise',
      auditBundle,
      eudiAttestations: [
        {
          sessionId: 'eudi_e2e_1',
          issuerId: 'https://pid-issuer.eu-lotl.example',
          trustQuality: 'national_authority',
          verifiedPredicates: ['age_over_18', 'org_attestation'],
          verifiedAt: nowIso,
        },
      ],
      consentReceipts: [
        {
          receiptId: consentReceiptHash.slice(0, 24),
          regime: 'eu-epd-gdpr',
          ieee7012Term: 'SD-BASE',
          disclosureHash: disclosureManifest.disclosureHash,
          recordedAt: nowIso,
        },
      ],
    });

    assert.equal(compliancePack.controls.length, 9);
    assert.equal(compliancePack.summary.evidencedControls, 9);
    assert.ok(compliancePack.disclaimer.includes('TECHNICAL EVIDENCE ARTIFACT ONLY'));
    const packVerify = verifyComplianceEvidencePack(compliancePack);
    assert.equal(packVerify.valid, true, `Compliance pack verification failed: ${packVerify.errors.join('; ')}`);

    const siem = new EnterpriseSiemDispatcher([
      {
        id: 'e2e-webhook',
        format: 'signed-webhook',
        url: `http://127.0.0.1:${siemPort}/siem`,
        token: 'whsec_phase15_e2e',
        allowLoopback: true,
      },
    ]);
    const siemRes = await siem.emit({
      eventType: 'escrow_settled',
      organizationId: 'org-a-enterprise',
      actorId: sellerDid,
      timestamp: nowIso,
      summary: 'Escrow settled with secret sk-ant-api03-SHOULD-BE-REDACTED',
      attributes: {
        escrowId: draftEscrow.escrowId,
        compliancePackSha256: compliancePack.packSha256,
        api_key: 'sk-proj-REDACTED',
      },
    });
    assert.equal(siemRes[0].ok, true);
    assert.ok(!capturedSiemBody.includes('SHOULD-BE-REDACTED'));
    assert.ok(!capturedSiemBody.includes('sk-proj-REDACTED'));
    console.log('  [PASS] Step 5: EU AI Act / ISO 27001 / SOC 2 Compliance Pack verified offline + SIEM secret redaction confirmed');

    console.log('\nPASS: verify-phase15-e2e (5/5 integrated Phase 15 checks passed)');
  } finally {
    await orgAServer.close();
    await orgBServer.close();
    await new Promise<void>((resolve) => siemServer.close(() => resolve()));
    rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL: verify-phase15-e2e:', err);
  process.exit(1);
});
