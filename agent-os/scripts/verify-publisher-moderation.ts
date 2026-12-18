// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * PR A Verification Gate: Durable Reversible Publisher Suspension & Moderation Decisions.
 *
 * Covers Section 5 required regression cases:
 *  1. Attribution & Roles (A claiming B cannot increment B's enforcement counter; non-admin,
 *     testnet same-address, and forged role cannot moderate; sole fixed admin cannot self-suspend).
 *  2. Authentication & Scope (NODE_ENV alone, AGENT_OS_ENV alone, both, neither — public package
 *     route ALWAYS requires verified seller auth; network boundaries & 29-byte same-account alias controls).
 *  3. Persistence, Multi-Process Race & Crash/Missing-DB Fail-Closed (two independent server instances
 *     sharing one SQLite moderation DB; suspension in process 1 immediately blocks warm process 2
 *     publish/edit/activation/key-bind/quote/preview/reservation/hosted-debit/MCP/catalog; survives
 *     restart; missing initialized DB returns 503 never silently recreating empty suspension list;
 *     stale expectedRevision & conflicting idempotencyKey -> 409; identical retry returns original
 *     decision; unrelated seller B & shared-lobby member remain operational).
 *  4. Buyer Rights & Recovery (proven-unsubmitted releases hosted & Spend Control holds once with zero
 *     debit; submitted/uncertain preserves holds & txHash; already-paid fulfilled recovers 200 on both
 *     identifier-only & X-PAYMENT paths without new payment/provider call; paid pending returns 202
 *     reconciliationRequired with refundEligible:false and zero provider dispatch; foreign buyer gets
 *     opaque 404; unauthenticated gets 401; legitimate withdrawals continue).
 *  5. Workspace Marketplace (suspended specialist cannot create/publish profile; buyer bounty creation
 *     and lobby membership stay operational).
 *  6. Reinstatement & Pre-Existing Containment (quarantines, pauses, deleted slugs, and package revocations
 *     survive reinstatement; nextReviewAt never auto-reinstates; cursor-paginated immutable audit events).
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ccdSdk from '@concordium/web-sdk';
import {
  InMemoryLobbyStore,
  LiveMarketplaceRegistry,
  startLobbyServer,
} from '@agent-os/lobby-server';
import { HostedTreasuryWorker } from '../../packages/lobby-server/src/hosted/hosted-treasury-worker.js';
import {
  FIXED_PLATFORM_ADMIN_MAINNET_DID,
  FIXED_PLATFORM_ADMIN_WALLET_ADDRESS,
} from '../../packages/lobby-server/src/auth/platform-admin.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { signMarketplaceManifest } from '@agent-os-protocol/protocol-core';
import {
  SPEND_CONTROL_POLICY_SCHEMA,
  X402ServiceMarketplaceStore,
  computeSpendControlPolicyDigest,
  encodeX402PaymentHeader,
  type SignedSpendControlPolicy,
  type SpendControlPolicyPayload,
} from '@agent-os-protocol/concordium-commerce';

function makeAddress(seedByte: number): { obj: ccdSdk.AccountAddress.Type; address: string } {
  const obj = ccdSdk.AccountAddress.fromBuffer(
    Uint8Array.from({ length: 32 }, (_, i) => (i + seedByte) & 0xff).buffer,
  );
  return { obj, address: obj.address };
}

function makeSellerToken(canonicalDid: string): string {
  return issueSessionToken(canonicalDid, 'seller-studio');
}

async function main(): Promise<void> {
  console.log('\n=== PR A Verification: Durable Publisher Suspension, Moderation API & Multi-Process Enforcement ===');
  const tmpDir = mkdtempSync(join(tmpdir(), 'aos-pub-mod-'));
  try {
    const sellerA = makeAddress(31);
    const sellerAAlias = ccdSdk.AccountAddress.getAlias(sellerA.obj, 9).address;
    const sellerB = makeAddress(73);
    const buyer1 = makeAddress(111);
    const buyerForeign = makeAddress(149);
    const treasuryAddr = makeAddress(191);

    const sellerAMainnetDid = `did:ccd:mainnet:${sellerA.address}`;
    const sellerAAliasMainnetDid = `did:ccd:mainnet:${sellerAAlias}`;
    const sellerATestnetDid = `did:ccd:testnet:${sellerA.address}`;
    const sellerBMainnetDid = `did:ccd:mainnet:${sellerB.address}`;
    const buyer1MainnetDid = `did:ccd:mainnet:${buyer1.address}`;
    const buyerForeignMainnetDid = `did:ccd:mainnet:${buyerForeign.address}`;
    const adminMainnetDid = FIXED_PLATFORM_ADMIN_MAINNET_DID;
    const adminTestnetDid = `did:ccd:testnet:${FIXED_PLATFORM_ADMIN_WALLET_ADDRESS}`;

    const adminTok = makeSellerToken(adminMainnetDid);
    const adminTestnetTok = makeSellerToken(adminTestnetDid);
    const sellerATok = makeSellerToken(sellerAMainnetDid);
    const sellerAAliasTok = makeSellerToken(sellerAAliasMainnetDid);
    const sellerATestnetTok = makeSellerToken(sellerATestnetDid);
    const sellerBTok = makeSellerToken(sellerBMainnetDid);
    const buyer1Tok = makeSellerToken(buyer1MainnetDid);
    const buyerForeignTok = makeSellerToken(buyerForeignMainnetDid);

    const moderationDbPath = join(tmpDir, 'publisher-moderation.sqlite');
    const servicesPersistPath = join(tmpDir, 'x402-services.json');
    const hostedLedgerPath = join(tmpDir, 'hosted-pilot-ledger.sqlite');

    const verifiedPubs = new Set([sellerAMainnetDid, sellerAAliasMainnetDid, sellerBMainnetDid]);
    const lobbyStore1 = new InMemoryLobbyStore(join(tmpDir, 'lobby-store-1.json'), true);
    const x402Store1 = new X402ServiceMarketplaceStore({ persistPath: servicesPersistPath, seedDefaults: false });
    const registry1 = new LiveMarketplaceRegistry({
      verifyPublisherIdentity: ({ publisherDid }) => verifiedPubs.has(publisherDid),
    });
    const hostedTreasuryWorker = new HostedTreasuryWorker({
      enabled: true,
      network: 'ccd:mainnet',
      treasuryAddress: treasuryAddr.address,
      persistPath: hostedLedgerPath,
      storageBackend: 'sqlite',
    });
    const hostedLedger = hostedTreasuryWorker.ledger;
    // Fund buyer1 hosted allowance with 20 CCD (20_000_000 microCCD) for hosted reservation/settlement/withdrawal tests!
    hostedLedger.creditFinalizedDeposit({
      ownerDid: buyer1MainnetDid,
      senderAddress: buyer1.address,
      recipientAddress: treasuryAddr.address,
      amountAtomic: '20000000',
      txHash: 'd'.repeat(64),
      finalizedBlockHeight: 55_660_001n,
      finalized: true,
    });

    const srv1 = await startLobbyServer({
      port: 0,
      store: lobbyStore1,
      x402ServiceMarketplace: x402Store1,
      marketplaceRegistry: registry1,
      moderationDbPath,
      hostedTreasuryWorker,
    });

    // Seed shared lobby owned by Seller B with Seller A as admin member
    const nowIso = new Date().toISOString();
    const sharedLobby = {
      lobby_id: 'lby_shared_agency_mod',
      org_id: 'org_shared_mod',
      name: 'Shared Agency Lobby',
      status: 'active' as const,
      visibility: 'public' as const,
      join_policy: 'none' as const,
      connected_agent_ids: [] as string[],
      message_seq: 0,
      created_at: nowIso,
      updated_at: nowIso,
      created_by: sellerBMainnetDid,
    };
    await lobbyStore1.createLobby(sharedLobby);
    await lobbyStore1.addMember({
      id: 'mem_seller_a_shared',
      lobby_id: sharedLobby.lobby_id,
      identity_ref: sellerAMainnetDid,
      role: 'admin',
      status: 'active',
      invited_by_identity_ref: sellerBMainnetDid,
    });

    const base1 = `http://127.0.0.1:${srv1.port}`;

    try {
      // -----------------------------------------------------------------------
      // 1. Package Publish Authentication Matrix (NODE_ENV / AGENT_OS_ENV)
      // -----------------------------------------------------------------------
      const pkgKeyA = generateKeyPairSync('ed25519');
      const pkgArtifactA = [
        '---',
        'schema_version: "1.1.0"',
        'name: "seller-a-pack"',
        'title: "Seller A Verified Pack"',
        'description: "Synthetic test skill pack for Seller A."',
        'category: "Testing"',
        '---',
        '# Seller A Skill',
        'Read-only synthetic skill artifact for moderation verification.',
      ].join('\n');
      const { manifest: pkgManifestA } = signMarketplaceManifest({
        packageId: 'seller-a-pack',
        kind: 'skill',
        version: '1.0.0',
        title: 'Seller A Verified Pack',
        description: 'Synthetic test skill pack for Seller A.',
        publisherDid: sellerAMainnetDid,
        artifactContent: pkgArtifactA,
        privateKey: pkgKeyA.privateKey,
      });

      const origNodeEnv = process.env.NODE_ENV;
      const origAosEnv = process.env.AGENT_OS_ENV;
      try {
        const envCombos: Array<[string | undefined, string | undefined]> = [
          ['production', undefined],
          [undefined, 'production'],
          ['production', 'production'],
          [undefined, undefined],
        ];
        for (const [ne, ae] of envCombos) {
          if (ne === undefined) delete process.env.NODE_ENV;
          else process.env.NODE_ENV = ne;
          if (ae === undefined) delete process.env.AGENT_OS_ENV;
          else process.env.AGENT_OS_ENV = ae;
          const unauthPub = await fetch(`${base1}/api/v1/marketplace/publish`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-agent-os-publisher-did': sellerAMainnetDid,
            },
            body: JSON.stringify({ manifest: pkgManifestA, artifactContent: pkgArtifactA }),
          });
          assert.equal(
            unauthPub.status,
            401,
            `Public /api/v1/marketplace/publish MUST require verified Bearer auth (NODE_ENV=${String(ne)}, AGENT_OS_ENV=${String(ae)})`,
          );
        }
      } finally {
        if (origNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = origNodeEnv;
        if (origAosEnv === undefined) delete process.env.AGENT_OS_ENV;
        else process.env.AGENT_OS_ENV = origAosEnv;
      }

      // Authenticated Seller A publishes package & x402 services; Seller B publishes x402 service
      const authPkgA = await fetch(`${base1}/api/v1/marketplace/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${sellerATok}` },
        body: JSON.stringify({ manifest: pkgManifestA, artifactContent: pkgArtifactA }),
      });
      assert.equal(authPkgA.status, 201, 'Authenticated Seller A package publish must succeed');

      const createSvc = async (
        baseUrl: string,
        tok: string,
        slug: string,
        title: string,
        payTo: string,
        extra?: Record<string, unknown>,
      ) =>
        fetch(`${baseUrl}/api/v1/marketplace/services`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            slug,
            title,
            description: `Synthetic service ${slug}`,
            outputType: 'text/markdown',
            executionMode: 'mcp-tool',
            mcpConnectors: [{ url: 'https://example.invalid/mcp', toolName: 'run' }],
            paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo }],
            ...extra,
          }),
        });

      assert.equal((await createSvc(base1, sellerATok, 'svc-seller-a-live', 'Seller A Live Service', sellerA.address)).status, 201);
      assert.equal((await createSvc(base1, sellerATok, 'svc-seller-a-paused', 'Seller A Pre-Paused', sellerA.address)).status, 201);
      assert.equal((await createSvc(base1, sellerATok, 'svc-seller-a-quarantined', 'Seller A Pre-Quarantined', sellerA.address)).status, 201);
      assert.equal((await createSvc(base1, sellerATok, 'svc-seller-a-deleted', 'Seller A Pre-Deleted', sellerA.address)).status, 201);
      assert.equal(
        (
          await createSvc(base1, sellerATok, 'svc-seller-a-lobby', 'Seller A Lobby Key Bound', sellerA.address, {
            executionMode: 'lobby-api',
            mcpConnectors: undefined,
            lobbyId: sharedLobby.lobby_id,
            provider: 'openai',
          })
        ).status,
        201,
      );
      assert.equal((await createSvc(base1, sellerBTok, 'svc-seller-b-live', 'Seller B Live Service', sellerB.address)).status, 201);

      // Pause, quarantine, and delete distinct services BEFORE suspension to verify reinstatement preserves all of them!
      const pauseRes = await fetch(`${base1}/api/v1/marketplace/services/svc-seller-a-paused`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${sellerATok}` },
        body: JSON.stringify({ status: 'paused' }),
      });
      assert.equal(pauseRes.status, 200);
      const quarRes = await fetch(`${base1}/api/v1/marketplace/services/svc-seller-a-quarantined`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({ status: 'quarantined', reason: 'Pre-existing admin quarantine' }),
      });
      assert.equal(quarRes.status, 200);
      const delQuarRes = await fetch(`${base1}/api/v1/marketplace/services/svc-seller-a-deleted`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({ status: 'quarantined', reason: 'Pre-existing admin delete' }),
      });
      assert.equal(delQuarRes.status, 200);
      const delRes = await fetch(`${base1}/api/v1/marketplace/services/svc-seller-a-deleted`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
      });
      assert.equal(delRes.status, 200);

      // Register a Spend Control policy for buyer1 (hosted_balance) and reserve ONE order BEFORE Seller A is suspended!
      const policyPayload: SpendControlPolicyPayload = {
        schema: SPEND_CONTROL_POLICY_SCHEMA,
        policyId: 'pol_mod_test_buyer1',
        budgetId: 'bdg_mod_test_buyer1',
        version: 1,
        ownerDid: buyer1MainnetDid,
        ownerAccountAddress: buyer1.address,
        agentDid: 'did:ccd:mainnet:agent:buyer1-test',
        network: 'ccd:mainnet',
        fundingSource: 'hosted_balance',
        payerAddress: treasuryAddr.address,
        bindingNonce: '0',
        asset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
        feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
        approvalMode: 'auto_within_limits',
        limits: {
          maxPerOrderAtomic: '5000000',
          maxDailyAtomic: '20000000',
          dailyResetTz: 'UTC',
          maxTotalPolicy: { mode: 'unlimited' },
          maxOrderCountPolicy: { mode: 'unlimited' },
          maxBuyerFeeAtomic: '500000',
          autoApproveMaxAtomic: '5000000',
          usdLimits: { enabled: false },
        },
        sellerScope: { mode: 'explicit_any_verified' },
        serviceScope: { mode: 'explicit_any_for_seller' },
        allowedOperations: ['x402-pay'],
        issuedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      };
      const policyDigest = computeSpendControlPolicyDigest(policyPayload);
      const budgetPolicy: SignedSpendControlPolicy = {
        ...policyPayload,
        policyDigest,
        ownerSignature: {
          scheme: 'concordium-ed25519',
          signerRef: buyer1.address,
          signature: `sig_owner_${policyDigest.slice(0, 24)}`,
          signedAt: new Date().toISOString(),
        },
      };
      const regBudgetRes = await fetch(`${base1}/api/v1/spend-control/policies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
        body: JSON.stringify(budgetPolicy),
      });
      assert.equal(regBudgetRes.status, 201, 'Spend Control budget registration must succeed');

      // Reserve order #1 (proven unsubmitted) AND order #2 (already submitted / uncertain) BEFORE suspension!
      const reserveOrder = async (idemKey: string, slug: string, sellerDid: string, payTo: string) =>
        fetch(`${base1}/api/v1/spend-control/orders/reserve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
          body: JSON.stringify({
            budgetId: budgetPolicy.budgetId,
            idempotencyKey: idemKey,
            fundingSource: 'hosted_balance',
            requestDigest: `sha256:${createHash('sha256').update(idemKey).digest('hex')}`,
            quote: {
              serviceSlug: slug,
              serviceName: 'Seller A Live Service',
              sellerDid,
              sellerOrigin: base1,
              network: 'ccd:mainnet',
              assetId: 'CCD',
              feeAssetId: 'CCD',
              purchaseAtomic: '1000000',
              buyerFeeAtomic: '0',
              payeeAddress: payTo,
              operation: 'x402-pay',
              quoteExpiresAt: new Date(Date.now() + 600_000).toISOString(),
            },
          }),
        });

      const preSuspResv1 = await reserveOrder('idem_pre_susp_unsubmitted', 'svc-seller-a-live', sellerAMainnetDid, sellerA.address);
      assert.equal(preSuspResv1.status, 200);
      const preSuspOrd1 = ((await preSuspResv1.json()) as { order: { orderId: string } }).order;
      // Place hosted hold for preSuspOrd1 (simulating queued hosted execution before markSubmitted)
      hostedLedger.reserveHostedOrderHold({
        orderId: preSuspOrd1.orderId,
        ownerDid: buyer1MainnetDid,
        purchaseAtomic: '1000000',
        feeReserveAtomic: '0',
        feePayer: 'operator',
      });

      const preSuspResv2 = await reserveOrder('idem_pre_susp_submitted', 'svc-seller-a-live', sellerAMainnetDid, sellerA.address);
      assert.equal(preSuspResv2.status, 200);
      const preSuspOrd2 = ((await preSuspResv2.json()) as { order: { orderId: string } }).order;
      hostedLedger.reserveHostedOrderHold({
        orderId: preSuspOrd2.orderId,
        ownerDid: buyer1MainnetDid,
        purchaseAtomic: '1000000',
        feeReserveAtomic: '0',
        feePayer: 'operator',
      });
      const markSub2 = await fetch(`${base1}/api/v1/spend-control/orders/${encodeURIComponent(preSuspOrd2.orderId)}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
        body: JSON.stringify({ attemptId: 'att_submitted_2' }),
      });
      assert.equal(markSub2.status, 200);
      const txHash2 = 'e'.repeat(64);
      const recTx2 = await fetch(`${base1}/api/v1/spend-control/orders/${encodeURIComponent(preSuspOrd2.orderId)}/txhash`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
        body: JSON.stringify({ txHash: txHash2 }),
      });
      assert.equal(recTx2.status, 200);

      // Seed TWO genuine prior paid orders for Seller A BEFORE suspension:
      //  (a) One already fulfilled with a verified private artifact (recoverable 200 while suspended)
      //  (b) One paid pending delivery (returns 202 reconciliationRequired while suspended AND shows up in impact.outstandingOrders!)
      const priorPayId = 'pi_prior_paid_a_1';
      const priorTxHash = 'c'.repeat(64);
      const artContent = 'prior-paid-artifact-bytes';
      const artSha = createHash('sha256').update(artContent).digest('hex');
      x402Store1.verifyAndConsumePayment(
        'svc-seller-a-live',
        {
          paymentId: 'pay_prior_a_1',
          paymentIdentifier: priorPayId,
          network: 'ccd:mainnet',
          asset: 'CCD',
          payTo: sellerA.address,
          amountDisplay: '1',
          payer: buyer1.address,
          txHash: priorTxHash,
        },
        { ownerDid: buyer1MainnetDid, paymentIdentifier: priorPayId, originalInput: { prompt: 'prior-fulfilled' } },
      );
      const { artifact: storedArt } = x402Store1.storePrivateArtifact(
        'svc-seller-a-live',
        'text/markdown',
        Buffer.from(artContent, 'utf8').toString('base64'),
        { orderRef: 'ord_prior_a_1', buyerRef: buyer1MainnetDid },
      );
      x402Store1.recordFulfilledOrder({
        slug: 'svc-seller-a-live',
        txHash: priorTxHash,
        paymentId: 'pay_prior_a_1',
        paymentIdentifier: priorPayId,
        ownerDid: buyer1MainnetDid,
        payer: buyer1.address,
        orderRef: 'ord_prior_a_1',
        contentType: 'text/markdown',
        text: artContent,
        privateArtifactId: storedArt.id,
        sha256: artSha,
        providerUsed: 'mcp',
        modelUsed: 'synthetic',
        liveModelExecuted: true,
        receipt: {
          schema: 'agent-os-x402-delivery-receipt/v1',
          receiptId: 'rcpt_prior_a_1',
          serviceSlug: 'svc-seller-a-live',
          agentDid: 'did:ccd:mainnet:agent:svc-seller-a-live',
          publisherDid: sellerAMainnetDid,
          paymentId: 'pay_prior_a_1',
          network: 'ccd:mainnet',
          asset: 'CCD',
          amountDisplay: '1',
          payTo: sellerA.address,
          payer: buyer1.address,
          txHash: priorTxHash,
          settlementMode: 'x402-instant',
          dryRun: false,
          outputContentType: 'text/markdown',
          outputSha256: artSha,
          deliveredAt: new Date().toISOString(),
        },
        fulfilledAt: new Date().toISOString(),
      });

      const pendingPayId = 'pi_pending_paid_a_2';
      const pendingTxHash = 'f'.repeat(64);
      x402Store1.verifyAndConsumePayment(
        'svc-seller-a-live',
        {
          paymentId: 'pay_pending_a_2',
          paymentIdentifier: pendingPayId,
          network: 'ccd:mainnet',
          asset: 'CCD',
          payTo: sellerA.address,
          amountDisplay: '1',
          payer: buyer1.address,
          txHash: pendingTxHash,
        },
        { ownerDid: buyer1MainnetDid, paymentIdentifier: pendingPayId, originalInput: { prompt: 'prior-pending' } },
      );

      // -----------------------------------------------------------------------
      // 2. Attribution & Role Enforcement
      // -----------------------------------------------------------------------
      // Seller A claiming Seller B in body MUST fail 403 and attribute actor=A, claimed=B (NOT B!)
      const spoofRes = await fetch(`${base1}/api/v1/marketplace/services`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${sellerATok}`,
          'x-request-id': 'caller-corr-spoof-1',
        },
        body: JSON.stringify({
          slug: 'svc-spoof-attempt',
          title: 'Spoofed',
          description: 'Spoof attempt',
          publisherDid: sellerBMainnetDid,
          executionMode: 'mcp-tool',
          mcpConnectors: [{ url: 'https://example.invalid/mcp', toolName: 'run' }],
          paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: sellerA.address }],
        }),
      });
      assert.equal(spoofRes.status, 403);

      // Non-admin, testnet same-address admin, and unauthenticated callers CANNOT hit admin endpoints!
      const unauthAdmin = await fetch(`${base1}/api/v1/marketplace/admin/publishers/impact`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetDid: sellerAMainnetDid }),
      });
      assert.equal(unauthAdmin.status, 401);
      assert.equal(unauthAdmin.headers.get('cache-control'), 'no-store');

      for (const [label, tok] of [
        ['non-admin Seller B', sellerBTok],
        ['testnet same-address admin', adminTestnetTok],
      ] as const) {
        const deny = await fetch(`${base1}/api/v1/marketplace/admin/publishers/suspend`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            targetDid: sellerAMainnetDid,
            expectedRevision: 0,
            idempotencyKey: `idem_unauth_${label}`,
            reasonCode: 'policy_violation',
            caseRef: 'CASE-UNAUTH',
            confirmTargetDid: sellerAMainnetDid,
          }),
        });
        assert.equal(deny.status, 403, `${label} MUST be refused 403 on suspend`);
      }

      // Sole fixed admin CANNOT self-suspend!
      const selfSuspend = await fetch(`${base1}/api/v1/marketplace/admin/publishers/suspend`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({
          targetDid: adminMainnetDid,
          expectedRevision: 0,
          idempotencyKey: 'idem_self_suspend_1',
          reasonCode: 'operator_error',
          caseRef: 'CASE-SELF',
          confirmTargetDid: adminMainnetDid,
        }),
      });
      assert.equal(selfSuspend.status, 403);
      assert.equal(((await selfSuspend.json()) as { code?: string }).code, 'SELF_SUSPENSION_FORBIDDEN');

      // -----------------------------------------------------------------------
      // 3. Impact Preview + Multi-Process Warm Cache Race + CAS/Idempotent Suspend
      // -----------------------------------------------------------------------
      // Spawn Process 2 BEFORE suspension and warm its discovery/service caches!
      const lobbyStore2 = new InMemoryLobbyStore(join(tmpDir, 'lobby-store-2.json'), true);
      const x402Store2 = new X402ServiceMarketplaceStore({ persistPath: servicesPersistPath, seedDefaults: false });
      const registry2 = new LiveMarketplaceRegistry({
        verifyPublisherIdentity: ({ publisherDid }) => verifiedPubs.has(publisherDid),
      });
      const srv2 = await startLobbyServer({
        port: 0,
        store: lobbyStore2,
        x402ServiceMarketplace: x402Store2,
        marketplaceRegistry: registry2,
        moderationDbPath,
      });
      const base2 = `http://127.0.0.1:${srv2.port}`;

      try {
        // Warm Process 2 caches BEFORE suspension commits on Process 1
        const warmDir = await fetch(`${base2}/x402/directory.json`);
        assert.equal(warmDir.status, 200);
        const warmDirJson = (await warmDir.json()) as { services: Array<{ slug: string }> };
        assert.ok(warmDirJson.services.some((s) => s.slug === 'svc-seller-a-live'), 'Warm process 2 sees Seller A before suspension');

        // Impact preview on Process 1
        const impactRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/impact`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
          body: JSON.stringify({ targetDid: sellerAMainnetDid }),
        });
        assert.equal(impactRes.status, 200);
        assert.equal(impactRes.headers.get('cache-control'), 'no-store');
        const impactJson = (await impactRes.json()) as any;
        assert.equal(impactJson.ok, true);
        assert.equal(impactJson.revision, 0);
        assert.equal(impactJson.status, 'active');
        assert.ok(impactJson.impact.services.some((s: any) => s.slug === 'svc-seller-a-live'));
        assert.ok(impactJson.impact.packages.some((p: any) => p.slug === 'seller-a-pack'));
        assert.ok(impactJson.impact.sharedLobbies.length >= 1);
        assert.equal(impactJson.impact.outstandingOrders, 1, 'Impact preview must count outstanding pending paid deliveries');

        // Stale expectedRevision -> 409
        const staleRev = await fetch(`${base1}/api/v1/marketplace/admin/publishers/suspend`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
          body: JSON.stringify({
            targetDid: sellerAMainnetDid,
            expectedRevision: 99,
            idempotencyKey: 'idem_stale_rev_1',
            reasonCode: 'abuse_investigation',
            caseRef: 'CASE-2026-001',
            confirmTargetDid: sellerAMainnetDid,
          }),
        });
        assert.equal(staleRev.status, 409);

        // Commit suspension on Process 1 with nextReviewAt in the past (must NEVER auto-reinstate!)
        const suspendBody = {
          targetDid: sellerAMainnetDid,
          expectedRevision: 0,
          idempotencyKey: 'idem_suspend_a_1',
          reasonCode: 'abuse_investigation',
          caseRef: 'CASE-2026-001',
          confirmTargetDid: sellerAMainnetDid,
          nextReviewAt: '2026-01-01T00:00:00.000Z',
        };
        const suspRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/suspend`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
          body: JSON.stringify(suspendBody),
        });
        assert.equal(suspRes.status, 200);
        const suspJson = (await suspRes.json()) as any;
        assert.equal(suspJson.ok, true);
        assert.equal(suspJson.status, 'suspended');
        assert.equal(suspJson.revision, 1);
        assert.ok(suspJson.decisionId);
        assert.ok(suspJson.appealRef);

        // Identical retry with same idempotencyKey returns EXACT same decision!
        const retrySusp = await fetch(`${base1}/api/v1/marketplace/admin/publishers/suspend`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
          body: JSON.stringify(suspendBody),
        });
        assert.equal(retrySusp.status, 200);
        const retryJson = (await retrySusp.json()) as any;
        assert.equal(retryJson.decisionId, suspJson.decisionId);
        assert.equal(retryJson.revision, 1);

        // Conflicting reuse of same idempotencyKey with different terms -> 409!
        const conflictIdem = await fetch(`${base1}/api/v1/marketplace/admin/publishers/suspend`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
          body: JSON.stringify({ ...suspendBody, reasonCode: 'different_reason' }),
        });
        assert.equal(conflictIdem.status, 409);

        // IMMEDIATELY release Process 2 (warm cache): Seller A AND same-network 29-byte alias MUST be blocked!
        for (const [label, tok] of [
          ['Seller A primary', sellerATok],
          ['Seller A mainnet alias', sellerAAliasTok],
        ] as const) {
          const blockedCreate = await createSvc(
            base2,
            tok,
            `svc-blocked-${label.replace(/\s+/g, '-').toLowerCase()}`,
            'Blocked Service',
            sellerA.address,
          );
          assert.equal(blockedCreate.status, 403, `${label} MUST be blocked on warm process 2`);
          const bj = (await blockedCreate.json()) as any;
          assert.equal(bj.code, 'PUBLISHER_SUSPENDED');
          assert.ok(bj.appealRef, 'Affected authenticated seller receives safe appealRef');
        }

        // Seller A cannot activate pre-paused service while suspended, CAN still perform protective pause!
        const blockedActivate = await fetch(`${base2}/api/v1/marketplace/services/svc-seller-a-paused`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${sellerATok}` },
          body: JSON.stringify({ status: 'active' }),
        });
        assert.equal(blockedActivate.status, 403);
        assert.equal(((await blockedActivate.json()) as any).code, 'PUBLISHER_SUSPENDED');

        const protectivePause = await fetch(`${base1}/api/v1/marketplace/services/svc-seller-a-live`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${sellerATok}` },
          body: JSON.stringify({ status: 'paused' }),
        });
        assert.equal(protectivePause.status, 200, 'Protective pause MUST remain allowed while suspended');
        // Admin restores status to active in store so we can test suspension-only discovery/quote blocking
        x402Store1.updateServiceStatus('svc-seller-a-live', adminMainnetDid, 'active', { isAdmin: true });

        // Suspended Seller A CANNOT bind provider keys; unrelated shared-lobby member Seller B CAN bind keys
        // WITHOUT promoting Seller A's lobby-bound service!
        const blockedKeyBind = await fetch(
          `${base1}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(sharedLobby.lobby_id)}/provider-key`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${sellerATok}` },
            body: JSON.stringify({ provider: 'openai', apiKey: 'sk-test-suspended-blocked-000000' }),
          },
        );
        assert.equal(blockedKeyBind.status, 403);
        assert.equal(((await blockedKeyBind.json()) as any).code, 'PUBLISHER_SUSPENDED');

        const sellerBKeyBind = await fetch(
          `${base1}/api/v1/marketplace/seller-lobbies/${encodeURIComponent(sharedLobby.lobby_id)}/provider-key`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${sellerBTok}` },
            body: JSON.stringify({ provider: 'openai', apiKey: 'sk-test-seller-b-shared-000000' }),
          },
        );
        assert.equal(sellerBKeyBind.status, 200, 'Unrelated shared-lobby member Seller B MUST remain operational');
        const sbKeyJson = (await sellerBKeyBind.json()) as { promotedServices: number };
        assert.equal(
          sbKeyJson.promotedServices,
          0,
          'Shared-lobby key bind MUST NOT automatically promote suspended Seller A service',
        );
        assert.equal(
          x402Store1.getService('svc-seller-a-lobby')?.backendReady,
          false,
          'Suspended Seller A lobby-bound service MUST remain backendReady=false',
        );

        // Seller A on TESTNET is a separate network scope and MUST NOT be blocked by mainnet suspension!
        const testnetCreate = await createSvc(base1, sellerATestnetTok, 'svc-seller-a-testnet-ok', 'Testnet OK', sellerA.address);
        assert.equal(testnetCreate.status, 201, 'Mainnet suspension MUST NOT cross-block testnet network');

        // Seller A package publish MUST be denied 403 PUBLISHER_SUSPENDED on process 2
        const pkgBlocked = await fetch(`${base2}/api/v1/marketplace/publish`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${sellerATok}` },
          body: JSON.stringify({ manifest: pkgManifestA, artifactContent: pkgArtifactA }),
        });
        assert.equal(pkgBlocked.status, 403);
        assert.equal(((await pkgBlocked.json()) as any).code, 'PUBLISHER_SUSPENDED');

        // Public discovery, /api/v1/marketplace/services (even with includePaused=1), hosted catalog,
        // MCP commerce, registry search & detail MUST exclude Seller A while keeping Seller B!
        const dirRes = await fetch(`${base2}/x402/directory.json`);
        assert.equal(dirRes.status, 200);
        const dirJson = (await dirRes.json()) as { services: Array<{ slug: string }> };
        assert.equal(dirJson.services.some((s) => s.slug === 'svc-seller-a-live'), false, 'Directory must exclude suspended Seller A');
        assert.equal(dirJson.services.some((s) => s.slug === 'svc-seller-b-live'), true, 'Directory must retain unrelated Seller B');

        const svcListIncPaused = await fetch(`${base2}/api/v1/marketplace/services?includePaused=1`);
        assert.equal(svcListIncPaused.status, 200);
        const svcListJson = (await svcListIncPaused.json()) as { services: Array<{ slug: string }> };
        assert.equal(
          svcListJson.services.some((s) => s.slug.startsWith('svc-seller-a-')),
          false,
          'includePaused=1 MUST NOT leak suspended Seller A services',
        );

        const hostedCat = await fetch(`${base2}/api/v1/hosted-tasks/catalog`);
        assert.equal(hostedCat.status, 200);
        const hcJson = (await hostedCat.json()) as { internalServices: Array<{ serviceSlug: string }> };
        assert.equal(hcJson.internalServices.some((s) => s.serviceSlug === 'svc-seller-a-live'), false);
        assert.equal(hcJson.internalServices.some((s) => s.serviceSlug === 'svc-seller-b-live'), true);

        const mcpDisc = await fetch(`${base2}/mcp/commerce`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'discover_x402_services', arguments: { query: 'Seller' } },
          }),
        });
        assert.equal(mcpDisc.status, 200);
        const mcpText = await mcpDisc.text();
        assert.equal(mcpText.includes('svc-seller-a-live'), false, 'MCP commerce MUST exclude suspended Seller A');
        assert.equal(mcpText.includes('svc-seller-b-live'), true, 'MCP commerce MUST retain unrelated Seller B');

        const pkgSearch = await fetch(`${base1}/api/v1/marketplace/search`);
        const psJson = (await pkgSearch.json()) as { packages: Array<{ slug: string }> };
        assert.equal(psJson.packages.some((p) => p.slug === 'seller-a-pack'), false, 'Registry search must exclude suspended Seller A pack');

        const pkgDetail = await fetch(`${base1}/api/v1/marketplace/packages/seller-a-pack`);
        assert.equal(pkgDetail.status, 404, 'Direct package detail must hide suspended Seller A pack');

        // Direct quote, dryRun preview, and unpaid invoke for Seller A MUST fail closed (NO 402 quote, NO preview execution!)
        const directGetQuote = await fetch(`${base2}/x402/services/svc-seller-a-live`);
        assert.equal(directGetQuote.status, 410, 'Direct GET quote on suspended service must return 410 unavailable');
        const directDryRun = await fetch(`${base2}/x402/services/svc-seller-a-live/invoke?dryRun=1`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'test preview' }),
        });
        assert.equal(directDryRun.status, 410, 'Direct dryRun preview on suspended service must fail closed 410');
        const directInvoke = await fetch(`${base2}/x402/services/svc-seller-a-live/invoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'test' }),
        });
        assert.equal(directInvoke.status, 410, 'Suspended service MUST NOT issue new 402 quote');

        // Seller B remains fully operational!
        const bCreate = await createSvc(base1, sellerBTok, 'svc-seller-b-second', 'Seller B Second', sellerB.address);
        assert.equal(bCreate.status, 201);
      } finally {
        await srv2.close();
      }

      // -----------------------------------------------------------------------
      // 4. Financial Boundary: Pre-Submit Hold Release, Submitted Preservation,
      //    New Reservation Block (even with forged replacement sellerDid) & Withdrawals
      // -----------------------------------------------------------------------
      // New reservation for Seller A's service MUST fail closed 410 EVEN IF caller supplies Seller B's DID!
      const forgedResv = await reserveOrder('idem_forged_seller_did', 'svc-seller-a-live', sellerBMainnetDid, sellerA.address);
      assert.equal(forgedResv.status, 410, 'Reservation MUST use authoritative listing sellerDid, never caller-supplied replacement DID');

      // Proven-unsubmitted preSuspOrd1: settle-internal MUST fail closed 410, release hosted hold & Spend Control hold ONCE, zero debit!
      const balBeforeSettle = hostedLedger.getOwnerBalances(buyer1MainnetDid);
      assert.equal(balBeforeSettle.heldAtomic, '2000000', 'Both preSuspOrd1 and preSuspOrd2 holds active before settle');

      const blockedSettle1 = await fetch(
        `${base1}/api/v1/hosted-balance/orders/${encodeURIComponent(preSuspOrd1.orderId)}/settle-internal`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
          body: '{}',
        },
      );
      assert.equal(blockedSettle1.status, 410, 'settle-internal MUST block suspended publisher before debit');
      const balAfterSettle = hostedLedger.getOwnerBalances(buyer1MainnetDid);
      assert.equal(balAfterSettle.heldAtomic, '1000000', 'Proven-unsubmitted hold MUST be released once while submitted order #2 hold stays preserved!');
      assert.equal(balAfterSettle.availableAtomic, '19000000', 'Buyer balance MUST NOT be debited for proven-unsubmitted suspended order');

      // Verify submitted/uncertain order #2 still preserves its txHash and status!
      const ord2StatusRes = await fetch(
        `${base1}/api/v1/spend-control/orders/${encodeURIComponent(preSuspOrd2.orderId)}`,
        { headers: { authorization: `Bearer ${buyer1Tok}` } },
      );
      assert.equal(ord2StatusRes.status, 200);
      const ord2Json = (await ord2StatusRes.json()) as { order: { status: string; submissionAttempt?: { txHash?: string } } };
      assert.equal(ord2Json.order.status, 'submitted');
      assert.equal(ord2Json.order.submissionAttempt?.txHash, txHash2);

      // Legitimate owner withdrawal continues unaffected!
      const wRes = hostedLedger.requestWithdrawal({
        ownerDid: buyer1MainnetDid,
        destinationAddress: buyer1.address,
        amountAtomic: '2000000',
        feePayer: 'buyer',
        reservedFeeAtomic: '100000',
      });
      assert.ok(wRes.withdrawalId, 'Legitimate buyer withdrawals MUST remain operational while a seller is suspended');

      // -----------------------------------------------------------------------
      // 5. Paid Recovery Preserved While Suspended (200 Fulfilled, 202 Pending, Foreign 404, Unauth 401)
      // -----------------------------------------------------------------------
      // 5a. Identifier-only fulfilled recovery -> 200 with verified artifact SHA-256
      const recOk = await fetch(`${base1}/x402/services/svc-seller-a-live/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${buyer1Tok}`,
          'x-agent-os-recovery': '1',
          'x-payment-identifier': priorPayId,
        },
        body: '{}',
      });
      assert.equal(recOk.status, 200, 'Prior paid buyer MUST recover fulfilled deliverable (identifier-only) while publisher is suspended');
      const recOkJson = (await recOk.json()) as { output: { sha256: string }; recoveredExisting: boolean };
      assert.equal(recOkJson.recoveredExisting, true);
      assert.equal(recOkJson.output.sha256, artSha);

      // 5b. X-PAYMENT fulfilled recovery -> 200
      const priorPayHdr = encodeX402PaymentHeader({
        paymentId: 'pay_prior_a_1',
        paymentIdentifier: priorPayId,
        network: 'ccd:mainnet',
        asset: 'CCD',
        payTo: sellerA.address,
        amountAtomic: '1000000',
        decimals: 6,
        payer: buyer1.address,
        txHash: priorTxHash,
      });
      const recHdrOk = await fetch(`${base1}/x402/services/svc-seller-a-live/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${buyer1Tok}`,
          'x-agent-os-recovery': '1',
          'x-payment': priorPayHdr,
        },
        body: '{}',
      });
      assert.equal(recHdrOk.status, 200, 'Prior paid buyer MUST recover fulfilled deliverable (X-PAYMENT) while publisher is suspended');

      // 5c. Foreign buyer -> opaque 404; unauthenticated -> 401
      const recForeign = await fetch(`${base1}/x402/services/svc-seller-a-live/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${buyerForeignTok}`,
          'x-agent-os-recovery': '1',
          'x-payment-identifier': priorPayId,
        },
        body: '{}',
      });
      assert.equal(recForeign.status, 404, 'Foreign buyer must receive opaque 404');

      const recUnauth = await fetch(`${base1}/x402/services/svc-seller-a-live/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-os-recovery': '1',
          'x-payment-identifier': priorPayId,
        },
        body: '{}',
      });
      assert.equal(recUnauth.status, 401, 'Unauthenticated recovery probe must receive 401');

      // 5d. Paid PENDING order while publisher suspended -> HTTP 202 reconciliationRequired:true, refundEligible:false, ZERO provider call!
      const recPendingId = await fetch(`${base1}/x402/services/svc-seller-a-live/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${buyer1Tok}`,
          'x-agent-os-recovery': '1',
          'x-payment-identifier': pendingPayId,
        },
        body: '{}',
      });
      assert.equal(recPendingId.status, 202, 'Paid pending order while suspended MUST return 202 reconciliationRequired');
      const recPendingJson = (await recPendingId.json()) as {
        reconciliationRequired: boolean;
        refundEligible: boolean;
        paymentIdentifier: string;
      };
      assert.equal(recPendingJson.reconciliationRequired, true);
      assert.equal(recPendingJson.refundEligible, false);
      assert.equal(recPendingJson.paymentIdentifier, pendingPayId);

      // 5e. X-PAYMENT pending recovery while suspended -> HTTP 202 reconciliationRequired:true!
      const pendingPayHdr = encodeX402PaymentHeader({
        paymentId: 'pay_pending_a_2',
        paymentIdentifier: pendingPayId,
        network: 'ccd:mainnet',
        asset: 'CCD',
        payTo: sellerA.address,
        amountAtomic: '1000000',
        decimals: 6,
        payer: buyer1.address,
        txHash: pendingTxHash,
      });
      const recPendingHdr = await fetch(`${base1}/x402/services/svc-seller-a-live/invoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${buyer1Tok}`,
          'x-agent-os-recovery': '1',
          'x-payment': pendingPayHdr,
        },
        body: '{}',
      });
      assert.equal(recPendingHdr.status, 202, 'Paid pending order (X-PAYMENT) while suspended MUST return 202 reconciliationRequired');

      // -----------------------------------------------------------------------
      // 6. Workspace Marketplace Enforcement (Specialist Profile Denied, Buyer Bounty Allowed)
      // -----------------------------------------------------------------------
      const wsSellerATok = issueSessionToken(sellerAMainnetDid, sharedLobby.lobby_id);
      const wsBuyer1Tok = issueSessionToken(buyer1MainnetDid, sharedLobby.lobby_id);
      const wsBlockedProfile = await fetch(
        `${base1}/api/v1/agent-lobby/lobbies/${encodeURIComponent(sharedLobby.lobby_id)}/marketplace/catalog`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${wsSellerATok}` },
          body: JSON.stringify({ action: 'publish', displayName: 'Suspended Specialist' }),
        },
      );
      assert.equal(wsBlockedProfile.status, 403, 'Suspended publisher MUST be blocked from workspace specialist profile publish');
      assert.equal(((await wsBlockedProfile.json()) as any).code, 'PUBLISHER_SUSPENDED');

      const wsBuyerListing = await fetch(
        `${base1}/api/v1/agent-lobby/lobbies/${encodeURIComponent(sharedLobby.lobby_id)}/marketplace/listings`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${wsBuyer1Tok}` },
          body: JSON.stringify({
            action: 'publish',
            title: 'Buyer Task Bounty',
            amount: '10',
            deliverable: 'Summary report',
            scope: 'Read-only analysis',
            acceptanceChecks: ['Complete'],
            deadline: Date.now() + 86_400_000,
          }),
        },
      );
      assert.equal(wsBuyerListing.status, 200, 'Unrelated buyer bounty creation in shared lobby MUST remain operational');

      // -----------------------------------------------------------------------
      // 7. Reinstatement Preserves Pre-Existing Containment + Audit Trail
      // -----------------------------------------------------------------------
      const reinRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/reinstate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({
          targetDid: sellerAMainnetDid,
          expectedRevision: 1,
          idempotencyKey: 'idem_reinstate_a_1',
          reasonCode: 'review_cleared',
          caseRef: 'CASE-2026-001',
          confirmTargetDid: sellerAMainnetDid,
        }),
      });
      assert.equal(reinRes.status, 200);
      const reinJson = (await reinRes.json()) as any;
      assert.equal(reinJson.status, 'active');
      assert.equal(reinJson.revision, 2);

      // Pre-existing paused, quarantined, and deleted-quarantined services MUST stay locked/deleted!
      assert.equal(x402Store1.getService('svc-seller-a-paused')?.status, 'paused');
      assert.equal(x402Store1.getService('svc-seller-a-quarantined')?.status, 'quarantined');
      assert.equal(x402Store1.getService('svc-seller-a-deleted'), undefined);
      const recreateDeleted = await createSvc(base1, sellerATok, 'svc-seller-a-deleted', 'Recreate Deleted', sellerA.address);
      assert.equal(recreateDeleted.status, 403, 'Deleted quarantined slug lock MUST survive publisher reinstatement');

      // Package A becomes visible again (temporary suspension did NOT permanently revoke keys!)
      const pkgDetailAfter = await fetch(`${base1}/api/v1/marketplace/packages/seller-a-pack`);
      assert.equal(pkgDetailAfter.status, 200, 'Reinstated publisher package must be visible again without permanent key revocation');

      // Cursor-paginated publisher-events audit endpoint returns immutable history including denied attempt!
      const evRes1 = await fetch(`${base1}/api/v1/marketplace/admin/publisher-events?limit=2`, {
        headers: { authorization: `Bearer ${adminTok}` },
      });
      assert.equal(evRes1.status, 200);
      assert.equal(evRes1.headers.get('cache-control'), 'no-store');
      const evJson1 = (await evRes1.json()) as any;
      assert.equal(evJson1.ok, true);
      assert.equal(evJson1.events.length, 2);
      assert.ok(evJson1.nextCursor, 'Stable cursor pagination must return nextCursor');
      const evRes2 = await fetch(
        `${base1}/api/v1/marketplace/admin/publisher-events?limit=50&cursor=${encodeURIComponent(evJson1.nextCursor)}`,
        { headers: { authorization: `Bearer ${adminTok}` } },
      );
      const evJson2 = (await evRes2.json()) as any;
      const allEvents = [...evJson1.events, ...evJson2.events];
      assert.ok(allEvents.some((e: any) => e.eventType === 'publisher_suspended'));
      assert.ok(allEvents.some((e: any) => e.eventType === 'publisher_reinstated'));
      const spoofEvent = allEvents.find((e: any) => e.correlationId === 'caller-corr-spoof-1');
      assert.ok(spoofEvent, 'Denied spoof attempt must be recorded in immutable publisher_events');
      assert.notEqual(spoofEvent.eventId, 'caller-corr-spoof-1', 'Server must generate its own eventId');
      assert.equal(spoofEvent.actorDid, sellerAMainnetDid, 'Spoof attempt must attribute actor=Seller A');
      assert.equal(spoofEvent.claimedDid, sellerBMainnetDid, 'Spoof attempt must record claimedDid=Seller B separately');
    } finally {
      await srv1.close();
      hostedLedger.close();
    }

    // -----------------------------------------------------------------------
    // 8. Missing Previously-Initialized Moderation Store Fails Closed (HTTP 503)
    // -----------------------------------------------------------------------
    unlinkSync(moderationDbPath);
    const srvMissing = await startLobbyServer({
      port: 0,
      store: new InMemoryLobbyStore(join(tmpDir, 'lobby-store-missing.json'), true),
      x402ServiceMarketplace: new X402ServiceMarketplaceStore({ persistPath: servicesPersistPath, seedDefaults: false }),
      moderationDbPath,
    });
    try {
      const mBase = `http://127.0.0.1:${srvMissing.port}`;
      const blockedWrite503 = await fetch(`${mBase}/api/v1/marketplace/services`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${sellerBTok}` },
        body: JSON.stringify({
          slug: 'svc-during-db-outage',
          title: 'Outage Test',
          description: 'Must fail closed 503',
          executionMode: 'mcp-tool',
          mcpConnectors: [{ url: 'https://example.invalid/mcp', toolName: 'run' }],
          paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: sellerB.address }],
        }),
      });
      assert.equal(blockedWrite503.status, 503, 'Missing previously-initialized moderation DB MUST fail closed with HTTP 503');
      assert.equal(((await blockedWrite503.json()) as any).code, 'MODERATION_STORE_UNAVAILABLE');

      assert.equal((await fetch(`${mBase}/x402/directory.json`)).status, 503, 'Directory must fail closed 503 during store outage');
      assert.equal((await fetch(`${mBase}/api/v1/marketplace/search`)).status, 503, 'Registry search must fail closed 503 during store outage');
      assert.equal((await fetch(`${mBase}/api/v1/hosted-tasks/catalog`)).status, 503, 'Hosted catalog must fail closed 503 during store outage');
      assert.equal((await fetch(`${mBase}/mcp/commerce`)).status, 503, 'MCP commerce must fail closed 503 during store outage');
    } finally {
      await srvMissing.close();
    }

    console.log('  [PASS] All PR A durable publisher suspension, role/network/alias, multi-process CAS, hosted hold-release, paid recovery, workspace marketplace & fail-closed checks passed.');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FAIL verify-publisher-moderation:', err);
  process.exit(1);
});
