// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Integrated Phase 19 End-to-End Verification Gate (`AO-19F`).
 *
 * Proves the complete Phase 19 (`v2.7.0`) stack end-to-end offline:
 *   1. Sprint 19.0.0 — Time-Travel Trace Debugger + Step-N Fork + Unified USD/CCD FinOps Cost Ledger CSV/JSON
 *   2. Sprint 19.1.0 — GitHub HMAC Connector + Slack/Discord Approval Cards (403 fail-closed) + Zero-PII /metrics
 *   3. Sprint 19.2.0 — Zero-Knowledge E2EE Multi-Device Sync (4 namespaces, OCC 409, SYNC_SCOPE_FORBIDDEN)
 *   4. Sprint 19.3.0 — Live Hosted Signed Marketplace Registry (did:ccd: gate, offline verify, revocation block)
 *   5. Sprint 19.4.0 — Multi-Facilitator Failover Router (REQUIRES_RESIGN_FOR_FEE_PAYER) + Concordium PLL Transport
 */

import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { AccountAddress } from '@concordium/web-sdk';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  E2eeSyncClient,
  ExecutionGovernancePipeline,
  ExecutionTraceDebugger,
  signDecisionReceiptEd25519,
  signMarketplaceManifest,
  SYNC_SCOPE_FORBIDDEN_CODE,
  SyncScopeForbiddenError,
  UnifiedFinOpsCostLedger,
  verifyMarketplacePackageWithRevocation,
} from '@agent-os-protocol/protocol-core';
import {
  FacilitatorRouter,
  InMemoryPllEscrowTransport,
  PROTOCOL_LEVEL_ESCROW_MODE,
  REQUIRES_RESIGN_FOR_FEE_PAYER_CODE,
} from '@agent-os-protocol/concordium-commerce';
import {
  AgentOsMetricsRegistry,
  createPipelineMetricsSink,
  E2eeSyncBlobStore,
  GitHubGovernanceConnector,
  InMemoryLobbyStore,
  LiveMarketplaceRegistry,
  PROMETHEUS_CONTENT_TYPE,
  PUBLISHER_IDENTITY_REQUIRED_CODE,
  startLobbyServer,
} from '@agent-os/lobby-server';
import {
  handleInteractiveApprovalCallback,
  renderDiscordApprovalCard,
  renderSlackApprovalCard,
} from '../../packages/slack-relay/src/approval-cards.js';

const BUYER_ADDR = '3kBx2h5Y2veb4hZgAJWPrr8GvQjmryqxTaBpAiMrUDsHWixw2a';
const SELLER_ADDR = '4fUk1a1rjx5y8p2vK9mN3qR7sT6uW2xY4zA5bC6dE7fG8hJ9kL';
const ARB_1_ADDR = '3mNp4qR5sT6uV7wX8yZ9aB1cD2eF3gH4jK5mN6pQ7rS8tU9vWx';
const ARB_2_ADDR = '4nPq5rS6tU7vW8xY9zA1bC2dE3fG4hJ5kL6mN7pQ8rS9tU1vWy';
const FEE_PAYER_FIZZL = '3kBx2h5Y2veb4hZgAJWPrr8GvQjmhCVRmGMggfeEscNF6x3n4b';

const SAMPLE_SKILL_MD = `---
schema_version: "1.1.0"
name: "phase19-e2e-skill"
title: "Phase 19 E2E Governance Skill"
description: "Verified deterministic governance skill for Phase 19 E2E validation."
category: "Governance"
tags: ["phase-19", "governance"]
triggers: ["verify"]
---

# Phase 19 E2E Governance Skill

## Purpose
Verifies end-to-end Phase 19 governance primitives deterministically.

## Workflow
1. Capture trace frames and FinOps ledger records.
2. Verify cryptographic receipts fail-closed.
3. Enforce zero-knowledge sync and signed marketplace trust boundaries.
`;

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Phase 19 Integrated E2E Gate (Sprint 19.5.0 / AO-19F)\n');

  const metrics = new AgentOsMetricsRegistry();
  const syncBlobStore = new E2eeSyncBlobStore();
  const verifiedPubDid = `did:ccd:mainnet:${AccountAddress.fromBuffer(new Uint8Array(32).fill(0x4d).buffer).address}`;
  const verifiedPubToken = issueSessionToken(verifiedPubDid, 'seller-studio');
  const marketplaceRegistry = new LiveMarketplaceRegistry({
    verifyPublisherIdentity: ({ publisherDid }) => publisherDid === verifiedPubDid,
  });
  const webhookSecret = 'whsec_phase19_e2e_secret';

  const lobby = await startLobbyServer({
    port: 0,
    store: new InMemoryLobbyStore(),
    metricsRegistry: metrics,
    syncBlobStore,
    marketplaceRegistry,
    githubWebhookSecret: webhookSecret,
  });
  const baseUrl = `http://127.0.0.1:${lobby.port}`;

  try {
    // 1. Sprint 19.0.0: Time-Travel Trace Debugger + Step-N Fork + Unified Cost Ledger
    await check('1. Sprint 19.0.0 — Trace capture, Step-N fork & Unified USD/CCD FinOps Cost Ledger', async () => {
      const traceDebugger = new ExecutionTraceDebugger();
      const pipeline = new ExecutionGovernancePipeline({
        organizationId: 'org-p19',
        lobbyId: 'lobby-p19',
        agentId: 'ops-agent',
        policyRuleSet: {
          version: 1,
          name: 'p19-allow-read',
          defaultEffect: 'deny',
          rules: [{ id: 'allow-read', effect: 'allow', actions: ['repo.inspect', 'metrics.check'], resourcePrefixes: ['workspace:'] }],
        },
        sink: {
          onTrace: (t) => {
            traceDebugger.createPipelineSink({
              sessionId: 'sess-p19-e2e',
              organizationId: 'org-p19',
              lobbyId: 'lobby-p19',
              agentId: 'ops-agent',
            }).onTrace?.(t);
            createPipelineMetricsSink(metrics).onTrace?.(t);
          },
        },
      });

      const r1 = await pipeline.execute({
        callerKind: 'local-tool',
        action: 'repo.inspect',
        resource: 'workspace:README.md',
        terms: { step: 0 },
        execute: () => ({ ok: true }),
      });
      const r2 = await pipeline.execute({
        callerKind: 'local-tool',
        action: 'metrics.check',
        resource: 'workspace:metrics',
        terms: { step: 1 },
        execute: () => ({ ok: true }),
      });
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);

      const forked = traceDebugger.forkSessionAtStep('sess-p19-e2e', 1, { targetMode: 'eval-fixture' });
      assert.equal(forked.forkedAtStep, 1);
      assert.equal(forked.preservedFrames.length, 2);

      const ledger = new UnifiedFinOpsCostLedger();
      ledger.record({
        organizationId: 'org-p19',
        lobbyId: 'lobby-p19',
        agentId: 'ops-agent',
        category: 'llm_inference',
        modelOrAsset: 'claude-sonnet-4',
        inputTokens: 1200,
        outputTokens: 400,
        usdCost: 0.012,
      });
      ledger.record({
        organizationId: 'org-p19',
        lobbyId: 'lobby-p19',
        agentId: 'ops-agent',
        category: 'facilitator_sponsored',
        modelOrAsset: 'EURR',
        pltTokenId: 'EURR',
        pltAtomicCost: '2500000',
        sponsoredSavingsUsd: 0.04,
      });
      const report = ledger.exportJson({ organizationId: 'org-p19' });
      assert.equal(report.summary.totalEntries, 2);
      assert.equal(report.summary.totalPltByTokenId.EURR, '2500000');
      const csv = ledger.exportCsv({ organizationId: 'org-p19' });
      assert.ok(csv.includes('claude-sonnet-4') && csv.includes('2500000'));
    });

    // 2. Sprint 19.1.0: GitHub/Slack/Discord Connectors + Zero-PII Prometheus /metrics
    await check('2. Sprint 19.1.0 — GitHub/Slack/Discord fail-closed 403 & zero-PII /metrics', async () => {
      const ghBody = JSON.stringify({
        action: 'created',
        repository: { full_name: 'ronnikc/agent-os-protocol' },
        issue: { number: 500, title: 'Phase 19 Release' },
        comment: { body: '/agent-os approve req-p19-500', user: { login: 'ronnikc' } },
      });
      const sig = `sha256=${createHmac('sha256', webhookSecret).update(ghBody).digest('hex')}`;
      const ghResp = await fetch(`${baseUrl}/api/v1/connectors/github/webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GitHub-Event': 'issue_comment',
          'X-GitHub-Delivery': 'p19-e2e-deliv-1',
          'X-Hub-Signature-256': sig,
        },
        body: ghBody,
      });
      assert.equal(ghResp.status, 403);
      const ghJson = (await ghResp.json()) as { code: string; signingLinks: { termsDigest: string } };
      assert.equal(ghJson.code, 'CRYPTOGRAPHIC_RECEIPT_REQUIRED');

      const cardReq = {
        requestId: 'req-p19-500',
        action: 'release.approve',
        resource: 'github:ronnikc/agent-os-protocol#500',
        termsDigest: ghJson.signingLinks.termsDigest,
        riskTier: 'high' as const,
        spendSummary: '$0.00',
        agentId: 'release-agent',
      };
      const slackCard = renderSlackApprovalCard(cardReq);
      const discordCard = renderDiscordApprovalCard(cardReq);
      assert.ok(JSON.stringify(slackCard.blocks).includes(cardReq.termsDigest));
      assert.ok(JSON.stringify(discordCard.embeds).includes(cardReq.termsDigest));

      const unsignedCb = handleInteractiveApprovalCallback({
        platform: 'slack',
        actionId: 'approve',
        requestId: 'req-p19-500',
        expectedTermsDigest: cardReq.termsDigest,
        decisionReceipt: null,
      });
      assert.equal(unsignedCb.status, 403);
      assert.equal(unsignedCb.code, 'CRYPTOGRAPHIC_RECEIPT_REQUIRED');

      // Also verify direct connector triage works
      const connector = new GitHubGovernanceConnector({ webhookSecret, metrics });
      const prBody = JSON.stringify({
        action: 'opened',
        number: 501,
        repository: { full_name: 'ronnikc/agent-os-protocol' },
        pull_request: { number: 501, title: 'Clean PR', body: 'Read-only triage', user: { login: 'dev' } },
      });
      const prRes = await connector.handleWebhook({
        event: 'pull_request',
        deliveryId: 'p19-e2e-pr-501',
        signature256: `sha256=${createHmac('sha256', webhookSecret).update(prBody).digest('hex')}`,
        rawBody: prBody,
      });
      assert.equal(prRes.status, 200);

      // Scrape /metrics and confirm zero PII / zero secrets
      const metricsResp = await fetch(`${baseUrl}/metrics`);
      assert.equal(metricsResp.status, 200);
      assert.equal(metricsResp.headers.get('content-type'), PROMETHEUS_CONTENT_TYPE);
      const metricsText = await metricsResp.text();
      assert.ok(metricsText.includes('agent_os_pipeline_executions_total'));
      assert.ok(metricsText.includes('agent_os_capability_refusals_total'));
      assert.equal(metricsText.includes(webhookSecret), false);
      assert.equal(metricsText.includes('ronnikc/agent-os-protocol'), false);
    });

    // 3. Sprint 19.2.0: Zero-Knowledge E2EE Multi-Device Sync
    await check('3. Sprint 19.2.0 — E2EE Multi-Device Sync round-trip, server blindness & SYNC_SCOPE_FORBIDDEN', async () => {
      const ownerDid = 'did:ccd:mainnet:cred:p19-sync-owner';
      const secret = 'p19-passkey-prf-32-byte-secret-material-xyz';
      const salt = 'p19-recovery-salt-unique';
      const devA = new E2eeSyncClient({ baseUrl, ownerDid, rootSecret: secret, salt, deviceId: 'dev-a' });
      const devB = new E2eeSyncClient({ baseUrl, ownerDid, rootSecret: secret, salt, deviceId: 'dev-b' });

      const pushed = await devA.pushNamespace('living-memory', { entries: [{ note: 'P19_ZERO_KNOWLEDGE_SENTINEL' }] }, 0);
      assert.equal(pushed.ok, true);
      assert.equal(JSON.stringify(syncBlobStore.rawDump()).includes('P19_ZERO_KNOWLEDGE_SENTINEL'), false);

      const pulled = await devB.pullNamespace<{ entries: Array<{ note: string }> }>('living-memory');
      assert.equal(pulled.ok, true);
      if (pulled.ok) assert.equal(pulled.payload.entries[0].note, 'P19_ZERO_KNOWLEDGE_SENTINEL');

      // Source/vault leak blocked before encryption
      await assert.rejects(
        () => devA.pushNamespace('living-memory', { file: '.env.production' }, 1),
        (err: unknown) => err instanceof SyncScopeForbiddenError && err.code === SYNC_SCOPE_FORBIDDEN_CODE,
      );
    });

    // 4. Sprint 19.3.0: Live Signed Marketplace Registry
    await check('4. Sprint 19.3.0 — Verified did:ccd: Marketplace publish, offline verify & revocation block', async () => {
      const pubKp = generateKeyPairSync('ed25519');
      const { manifest } = signMarketplaceManifest({
        packageId: 'phase19-e2e-skill',
        kind: 'skill',
        title: 'Phase 19 E2E Governance Skill',
        description: 'End-to-end verified skill',
        version: '1.0.0',
        publisherDid: verifiedPubDid,
        artifactContent: SAMPLE_SKILL_MD,
        privateKey: pubKp.privateKey,
      });

      // Anonymous publish blocked fail-closed (401 unauthenticated on HTTP + 403 non-did:ccd: on registry)
      const blockedPub = await fetch(`${baseUrl}/api/v1/marketplace/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          publisherDid: 'did:key:anonymous',
          manifest: { ...manifest, publisherDid: 'did:key:anonymous' },
          artifactContent: SAMPLE_SKILL_MD,
        }),
      });
      assert.equal(blockedPub.status, 401);
      const directAnon = await marketplaceRegistry.publish({
        publisherDid: 'did:key:anonymous',
        manifest: { ...manifest, publisherDid: 'did:key:anonymous' },
        artifactContent: SAMPLE_SKILL_MD,
      });
      assert.equal(directAnon.status, 403);
      assert.equal(directAnon.code, PUBLISHER_IDENTITY_REQUIRED_CODE);

      // Verified authenticated `did:ccd:` publish succeeds
      const okPub = await fetch(`${baseUrl}/api/v1/marketplace/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${verifiedPubToken}`,
          'X-Agent-OS-Publisher-Did': verifiedPubDid,
        },
        body: JSON.stringify({ manifest, artifactContent: SAMPLE_SKILL_MD }),
      });
      assert.equal(okPub.status, 201);

      // Open search + offline verify
      const pkgResp = await fetch(`${baseUrl}/api/v1/marketplace/packages/phase19-e2e-skill`);
      const pkgJson = (await pkgResp.json()) as { package: { manifest: typeof manifest; artifactContent: string } };
      const revResp = await fetch(`${baseUrl}/api/v1/marketplace/revocations`);
      const revJson = (await revResp.json()) as { revocationList: any };
      const offlineOk = verifyMarketplacePackageWithRevocation(
        pkgJson.package.manifest,
        pkgJson.package.artifactContent,
        revJson.revocationList,
      );
      assert.equal(offlineOk.valid, true);

      // Revoke publisher -> offline check fails closed with PUBLISHER_REVOKED
      marketplaceRegistry.revokePublisher(verifiedPubDid);
      const revAfter = (await (await fetch(`${baseUrl}/api/v1/marketplace/revocations`)).json()) as { revocationList: any };
      const offlineRevoked = verifyMarketplacePackageWithRevocation(
        pkgJson.package.manifest,
        pkgJson.package.artifactContent,
        revAfter.revocationList,
      );
      assert.equal(offlineRevoked.valid, false);
      assert.equal(offlineRevoked.code, 'PUBLISHER_REVOKED');
    });

    // 5. Sprint 19.4.0: Multi-Facilitator Failover Router + Concordium PLL Transport
    await check('5. Sprint 19.4.0 — Multi-Facilitator HTTP-200 failover + Concordium PLL lock & release', async () => {
      const router = new FacilitatorRouter({
        allowLoopback: true,
        chain: [
          { id: 'fizzl-mainnet-sponsored', presetId: 'fizzl-mainnet-sponsored', baseUrl: 'https://checkout.fizzl.eu', feePayer: FEE_PAYER_FIZZL },
          { id: 'self-hosted', presetId: 'self-hosted', baseUrl: 'http://127.0.0.1:4999', feePayer: undefined },
        ],
      });

      const noResign = await router.routeSettlement({
        payload: { feePayer: FEE_PAYER_FIZZL },
        signedForFeePayer: FEE_PAYER_FIZZL,
        settleWithTarget: async () => ({ httpStatus: 200, success: false, errorReason: 'facilitator_daily_limit' }),
      });
      assert.equal(noResign.ok, false);
      assert.equal(noResign.code, REQUIRES_RESIGN_FOR_FEE_PAYER_CODE);

      const withResign = await router.routeSettlement({
        payload: { feePayer: FEE_PAYER_FIZZL },
        signedForFeePayer: FEE_PAYER_FIZZL,
        resignForFeePayer: async (ctx) => ({ payload: { feePayer: ctx.nextFeePayer }, signedForFeePayer: ctx.nextFeePayer }),
        settleWithTarget: async (target) =>
          target.id === 'fizzl-mainnet-sponsored'
            ? { httpStatus: 200, success: false, errorReason: 'facilitator_daily_limit' }
            : { httpStatus: 200, success: true, txHash: 'ccd_tx_p19_self_hosted' },
      });
      assert.equal(withResign.ok, true);

      const pll = new InMemoryPllEscrowTransport({ autoFinalize: true });
      assert.equal(pll.mode, PROTOCOL_LEVEL_ESCROW_MODE);
      const verifierSha = createHash('sha256').update('p19-verifier').digest('hex');
      const receiptSha = createHash('sha256').update('p19-receipt').digest('hex');
      const artifactSha = createHash('sha256').update('p19-artifact').digest('hex');

      const lock = await pll.prepareLock({
        commitmentInput: {
          escrowId: 'escrow-p19-e2e',
          network: 'ccd:testnet',
          buyerAddress: BUYER_ADDR,
          sellerAddress: SELLER_ADDR,
          assetKind: 'PLT',
          amount: '1000000',
          tokenId: 'EURR',
          verifierContractSha256: verifierSha,
          buyerDecisionReceiptDigest: receiptSha,
          arbitrators: [ARB_1_ADDR, ARB_2_ADDR],
          arbitratorQuorumM: 2,
          expiresAtUnix: Math.floor(Date.now() / 1000) + 3600,
        },
      });
      const fin = await pll.verifyLockFinality('escrow-p19-e2e', lock.commitment.commitmentHex);
      assert.equal(fin.finalized, true);

      const rel = await pll.releaseWithVerdict({
        escrowId: 'escrow-p19-e2e',
        commitmentHex: lock.commitment.commitmentHex,
        verifierContractSha256: verifierSha,
        verdict: {
          verdictId: 'verd-p19-1',
          taskId: 'escrow-p19-e2e',
          verifierId: 'p19-verifier',
          kind: 'json-schema',
          passed: true,
          artifactSha256: artifactSha,
          summary: 'Passed',
          executedAt: new Date().toISOString(),
          durationMs: 7,
        },
      });
      assert.equal(rel.ok, true);
      assert.equal(rel.state, 'released');

      // Also verify Ed25519 decision receipt helper remains interoperable
      const kp = generateKeyPairSync('ed25519');
      const td = computeRequestTermsDigest({ title: 'P19 Check', category: 'general', terms: { ok: true } });
      const rec = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'p19-req',
          lobby_id: 'lobby-p19',
          decision: 'approved',
          agent_id: 'ops-agent',
          terms_digest: td,
          decided_by: verifiedPubDid,
          decided_at: new Date().toISOString(),
        }),
        { privateKey: kp.privateKey, publicKey: kp.publicKey, signerId: verifiedPubDid },
      );
      assert.ok(rec.payload_digest.length === 64);
    });
  } finally {
    lobby.httpServer.closeAllConnections?.();
    await lobby.close();
  }

  console.log(`\nALL ${passed}/${passed} PHASE 19 INTEGRATED E2E CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('verify-phase19-e2e failed:', err);
  process.exit(1);
});
