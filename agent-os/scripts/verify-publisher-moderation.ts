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
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  PublisherModerationStore,
  buildModerationActionAuthMessage,
} from '../../packages/lobby-server/src/moderation/publisher-moderation-store.js';
import { publishMarketplacePackage } from './marketplace-cli.js';
import { readFileSync, copyFileSync, existsSync, mkdtempSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ccdSdk from '@concordium/web-sdk';
import {
  InMemoryLobbyStore,
  LiveMarketplaceRegistry,
  startLobbyServer,
} from '@agent-os/lobby-server';
import { computeMarketplacePackageTermsDigest } from '../../packages/lobby-server/src/routes/marketplace-registry-routes.js';
import { HostedTreasuryWorker } from '../../packages/lobby-server/src/hosted/hosted-treasury-worker.js';
import { HostedTaskRunner } from '../../packages/lobby-server/src/hosted/hosted-task-runner.js';
import {
  FIXED_PLATFORM_ADMIN_MAINNET_DID,
  FIXED_PLATFORM_ADMIN_WALLET_ADDRESS,
} from '../../packages/lobby-server/src/auth/platform-admin.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  signMarketplaceManifest,
} from '@agent-os-protocol/protocol-core';
import {
  AuthoritativeOrderEngine,
  SPEND_CONTROL_POLICY_SCHEMA,
  X402ServiceMarketplaceStore,
  computeSpendControlPolicyDigest,
  computeX402ServiceTermsDigest,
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

// Local stores only. No seller backend, chain reader or live payment is used.
function reviewModerationBoundaries(dir: string): string[] {
  const failures: string[] = [];
  const seller = makeAddress(31).address;
  const publisherDid = 'did:ccd:mainnet:' + seller;
  const payer = makeAddress(111).address;
  const ownerDid = 'did:ccd:mainnet:' + payer;
  const decision = {
    actorDid: FIXED_PLATFORM_ADMIN_MAINNET_DID, targetDid: publisherDid, confirmTargetDid: publisherDid,
    expectedRevision: 0, idempotencyKey: 'fixture-review-01', caseRef: 'private-case-internal', reasonCode: 'REVIEW',
  };
  for (const damage of ['valid', 'missing', 'zero', 'unrelated', 'missing-table', 'future-version', 'missing-row']) {
    const dbPath = join(dir, 'mod-' + damage + '.sqlite');
    const original = new PublisherModerationStore({ dbPath });
    try {
      assert.equal(original.suspendPublisher(decision).ok, true);
      assert.equal(original.checkPublisher(publisherDid).suspended, true);
    } finally {
      original.close();
    }
    if (damage === 'missing' || damage === 'unrelated') unlinkSync(dbPath);
    if (damage === 'zero') writeFileSync(dbPath, '');
    if (damage === 'missing-row' || damage === 'unrelated' || damage === 'missing-table' || damage === 'future-version') {
      const db = new DatabaseSync(dbPath);
      try {
        if (damage === 'unrelated') db.exec('CREATE TABLE other(id INTEGER)');
        if (damage === 'missing-row') db.exec('DELETE FROM publisher_status');
        if (damage === 'missing-table') db.exec('DROP TABLE publisher_status');
        if (damage === 'future-version') db.exec("UPDATE schema_meta SET value='2' WHERE key='schema_version'");
      } finally {
        db.close();
      }
    }
    const recovered = new PublisherModerationStore({ dbPath });
    try {
      const result = recovered.checkPublisher(publisherDid);
      if (damage === 'valid') {
        assert.equal(result.suspended, true, 'Clean restart lost suspension');
      } else if (!(damage === 'missing-row' && result.suspended) && (recovered.isAvailable() || !result.unavailable)) {
        failures.push('Previously initialized store accepted ' + damage);
      }
    } finally {
      recovered.close();
    }
  }

  // Model the exact ordering: worker A reads active, B commits, A attempts a first claim.
  const dbPath = join(dir, 'mod-two-writers.sqlite');
  const reader = new PublisherModerationStore({ dbPath });
  const writer = new PublisherModerationStore({ dbPath });
  try {
    const opts = { persistPath: join(dir, 'claim.json'), seedDefaults: false, publisherModerationPolicy: reader };
    const merchant = new X402ServiceMarketplaceStore(opts);
    const slug = 'review-claim';
    merchant.publishService({
      publisherDid, mode: 'create', slug, title: 'Local review', description: 'Synthetic fixture',
      outputType: 'text/markdown', executionMode: 'lobby-api', provider: 'openai', backendReady: true, status: 'active',
      paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: seller }],
    });
    const paymentIdentifier = 'pi_synthetic_0001';
    const txHash = 'a'.repeat(64);
    const network = 'ccd:mainnet';
    const lookup = { paymentIdentifier, txHash, network, ownerScope: ownerDid };
    merchant.verifyAndConsumePayment(slug, {
      paymentId: 'pay_synthetic_1', paymentIdentifier, network, asset: 'CCD', payTo: seller,
      amountDisplay: '1', payer, txHash,
    }, { ownerDid, paymentIdentifier, originalInput: { prompt: 'local only' } });
    assert.equal(reader.checkPublisher(publisherDid).suspended, false);
    assert.equal(writer.suspendPublisher(decision).ok, true);
    const current = reader.checkPublisher(publisherDid);
    assert.equal(current.suspended, true);
    if (current.appealRef?.includes(decision.caseRef)) failures.push('Appeal reference contains restricted case reference');
    assert.equal(merchant.listServices({ activeOnly: true }).length, 0);
    const claim = merchant.claimPendingProviderDispatch(slug, lookup, {
      attemptClaimId: 'review-suspended', fallbackOperationKey: 'review-local-only',
    });
    const saved = new X402ServiceMarketplaceStore(opts).getPendingDeliveryByLookup(slug, lookup);
    if (claim.outcome !== 'reconciliation_required' || !saved || saved.providerStatus === 'in_flight') {
      failures.push('Paid request must survive suspension without a new dispatch claim');
    }
    // Suspension ends without relisting. Paid records survive for reconciliation only.
    const relist = {
      ...decision, expectedRevision: 1, idempotencyKey: 'fixture-review-reset',
    };
    assert.equal(writer.reinstatePublisher(relist).ok, true);
    assert.equal(merchant.listServices({ activeOnly: true }).length, 0);
    const held = merchant.claimPendingProviderDispatch(slug, lookup, {
      attemptClaimId: 'review-pending', fallbackOperationKey: 'review-local-only',
    });
    if (held.outcome !== 'reconciliation_required') {
      failures.push('Paid recovery was allowed a new dispatch while the listing still required review');
    }

    // Compare the canonical terms and idempotency of two different relisting decisions.
    const rev = merchant.getService(slug)?.revision ?? 1;
    const authTerms = {
      ...relist, action: 'reinstate' as const, network: 'mainnet' as const,
      nonce: 'fixture-authorization', expiresAt: '2030-01-01T00:00:00.000Z',
    };
    const reviewed = { ...authTerms, approvedOffers: [{ kind: 'service' as const, slug, revision: rev }] };
    const changed = writer.reinstatePublisher(reviewed);
    if (changed.ok) {
      failures.push('A changed offer set was accepted as an identical reinstatement retry');
    }
    // If bulk approval is removed, rejecting the field before any state change is also valid.
    const otherPath = join(dir, 'bulk-decision.sqlite');
    const other = new PublisherModerationStore({ dbPath: otherPath });
    try {
      assert.equal(other.suspendPublisher(decision).ok, true);
      const bulk = other.reinstatePublisher(reviewed);
      if (bulk.ok && other.isOfferApprovedForListing(publisherDid, 'service', slug, rev).allowed &&
          buildModerationActionAuthMessage(authTerms) === buildModerationActionAuthMessage(reviewed)) {
        failures.push('Two distinct approval outcomes share the same admin signing message');
      }
    } finally {
      other.close();
    }

    // Only the approved incarnation of the listing may be visible.
    assert.equal(writer.approveOfferForRelist({
      ...decision, expectedPublisherRevision: 2, kind: 'service', slug,
      offerRevision: rev, idempotencyKey: 'fixture-review-listing',
    }).ok, true);
    assert.equal(merchant.listServices({ activeOnly: true }).length, 1);
    merchant.deleteService(slug, publisherDid);
    merchant.publishService({
      publisherDid, mode: 'create', slug, title: 'New local service', description: 'Changed fixture',
      outputType: 'text/markdown', executionMode: 'lobby-api', provider: 'openai', backendReady: true, status: 'active',
      paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '2', payTo: seller }],
    });
    if (merchant.listServices({ activeOnly: true }).length) {
      failures.push('A new listing inherited the prior listing approval after deletion');
    }
  } finally {
    writer.close();
    reader.close();
  }
  return failures;
}

async function main(): Promise<void> {
  console.log('\n=== PR A Verification: Durable Publisher Suspension, Moderation API & Multi-Process Enforcement ===');
  const tmpDir = mkdtempSync(join(tmpdir(), 'aos-pub-mod-'));
  try {
    const reviewFailures = reviewModerationBoundaries(tmpDir);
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

    // Real Ed25519 keypair + mock AccountInfoSource for fresh fixed-admin wallet actionAuth proofs
    const adminPrivKeyHex = randomBytes(32).toString('hex');
    const adminPubKeyHex = Buffer.from(
      await (await import('@noble/ed25519')).getPublicKeyAsync(Buffer.from(adminPrivKeyHex, 'hex')),
    ).toString('hex');
    const adminSigner = ccdSdk.buildAccountSigner(adminPrivKeyHex);
    const adminAccountInfoSource = {
      getAccountInfo: async (address: string, network: 'mainnet' | 'testnet') => {
        if (network !== 'mainnet' || address !== FIXED_PLATFORM_ADMIN_WALLET_ADDRESS) return null;
        return {
          accountAddress: ccdSdk.AccountAddress.fromBase58(FIXED_PLATFORM_ADMIN_WALLET_ADDRESS),
          accountThreshold: 1,
          accountCredentials: {
            0: {
              value: {
                contents: {
                  credentialPublicKeys: {
                    threshold: 1,
                    keys: { 0: { verifyKey: adminPubKeyHex } },
                  },
                },
              },
            },
          },
        } as any;
      },
    };
    let actionNonceCounter = 0;
    const signAdminActionAuth = async (params: {
      action: 'suspend' | 'reinstate' | 'approve_offer';
      targetDid: string;
      network?: 'mainnet' | 'testnet';
      expectedRevision: number;
      caseRef: string;
      reasonCode: string;
      nextReviewAt?: string | null;
      offerKind?: 'service' | 'package';
      offerSlug?: string;
      offerRevision?: number;
      offerInstanceId?: string;
      offerTermsDigest?: string;
      nonce?: string;
      expiresAt?: string;
    }) => {
      const nonce = params.nonce ?? `mod_nonce_${++actionNonceCounter}_${randomBytes(6).toString('hex')}`;
      const expiresAt = params.expiresAt ?? new Date(Date.now() + 300_000).toISOString();
      const msg = buildModerationActionAuthMessage({
        action: params.action,
        targetDid: params.targetDid,
        network: params.network ?? 'mainnet',
        expectedRevision: params.expectedRevision,
        caseRef: params.caseRef,
        reasonCode: params.reasonCode,
        nextReviewAt: params.nextReviewAt ?? null,
        offerKind: params.offerKind,
        offerSlug: params.offerSlug,
        offerRevision: params.offerRevision,
        offerInstanceId: params.offerInstanceId,
        offerTermsDigest: params.offerTermsDigest,
        nonce,
        expiresAt,
      });
      const signature = await ccdSdk.signMessage(
        ccdSdk.AccountAddress.fromBase58(FIXED_PLATFORM_ADMIN_WALLET_ADDRESS),
        msg,
        adminSigner,
      );
      return { nonce, expiresAt, signature };
    };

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
    const registryPersistPath = join(tmpDir, 'marketplace-registry.json');
    const hostedLedgerPath = join(tmpDir, 'hosted-pilot-ledger.sqlite');

    const verifiedPubs = new Set([sellerAMainnetDid, sellerAAliasMainnetDid, sellerBMainnetDid]);
    const lobbyStore1 = new InMemoryLobbyStore(join(tmpDir, 'lobby-store-1.json'), true);
    const x402Store1 = new X402ServiceMarketplaceStore({ persistPath: servicesPersistPath, seedDefaults: false });
    const registry1 = new LiveMarketplaceRegistry({
      persistPath: registryPersistPath,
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
      accountInfoSource: adminAccountInfoSource,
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

      // Independent local regression: two registry instances share one real persistent store.
      // Publishers are synthetic. No tokens, wallet or external operations are used here.
      {
        const mod = new PublisherModerationStore({ dbPath: join(tmpDir, 'registry-review.sqlite') });
        try {
          const registry = (id: string) => new LiveMarketplaceRegistry({
            persistPath: join(tmpDir, 'review-' + id + '.json'), moderationPolicy: mod,
          });
          const first = { publisherDid: sellerAMainnetDid, manifest: pkgManifestA, artifactContent: pkgArtifactA };
          const slug = pkgManifestA.packageId;
          const regA = registry('ownership');
          assert.equal((await regA.publish(first)).ok, true);
          const contentB = pkgArtifactA.replace('Seller A', 'Seller B');
          const { manifest: signedB } = signMarketplaceManifest({
            packageId: slug, kind: 'skill', version: '1.0.0', title: 'Seller B Verified Pack',
            description: 'Synthetic test skill pack for Seller B.', publisherDid: sellerBMainnetDid,
            artifactContent: contentB, privateKey: generateKeyPairSync('ed25519').privateKey,
          });
          const second = { publisherDid: sellerBMainnetDid, manifest: signedB, artifactContent: contentB };
          assert.equal((await registry('own-control').publish(second)).ok, true, 'B is a valid standalone publisher');
          const collision = await registry('ownership').publish(second);
          const reloaded = registry('ownership').getPackage(slug);
          if (collision.ok || reloaded?.listing.publisherDid !== sellerAMainnetDid ||
              reloaded?.listing.manifest.artifactSha256 !== pkgManifestA.artifactSha256) {
            reviewFailures.push('A second signed publisher replaced an existing package belonging to A');
          }

          const writer = registry('concurrent');
          const worker = registry('concurrent');
          assert.equal((await writer.publish(first)).ok, true);
          // Even a rejected reputation vote must not write an outdated copy of the whole registry.
          const pending = worker.addReputationProof(slug, {
            proofId: 'non-counting-review-fixture', packageId: 'unrelated-pack',
          } as Parameters<LiveMarketplaceRegistry['addReputationProof']>[1]);
          const deletion = writer.unpublishPackage(slug, sellerAMainnetDid, { revokeArtifact: true });
          assert.equal(deletion.ok, true);
          const deletionVisible = () => {
            const fresh = registry('concurrent');
            return !fresh.getPackage(slug, { includeSuspended: true }) &&
              fresh.getRevocationList().revokedArtifactSha256s.includes(pkgManifestA.artifactSha256);
          };
          assert(deletionVisible(), 'Delete and revocation must be committed before pending update resumes');
          await pending;
          if (!deletionVisible()) reviewFailures.push('A stale package reputation update undid deletion or revocation');

          // Fault injection only. Exercise the configured JSON backend after an unreadable snapshot.
          const initial = registry('damage');
          assert.equal((await initial.publish(first)).ok, true);
          const damaged = join(tmpDir, 'review-damage.json');
          writeFileSync(damaged, '{', 'utf8');
          let successAfterDamage = false;
          try { successAfterDamage = (await registry('damage').publish(first)).ok; }
          catch { /* Refusing startup or a write is acceptable. Check the original file below. */ }
          if (successAfterDamage || readFileSync(damaged, 'utf8') !== '{') {
            reviewFailures.push('Cold publication overwrote a damaged package registry');
          }

          const file = (label: string) => join(tmpDir, 'review-' + label + '.json');
          // A signing-key update can coincide with asynchronous reputation verification.
          const rotA = registry('rotation');
          const rotB = registry('rotation');
          const nextKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
          rotB.setActivePublisherKey(sellerAMainnetDid, pkgManifestA.signature.publicKeyPem!);
          const pendingPublish = rotA.publish(first);
          rotB.setActivePublisherKey(sellerAMainnetDid, nextKey);
          const afterRotation = await pendingPublish;
          const staleRetry = await rotB.publish(first);
          assert.equal(staleRetry.code, 'PUBLISHER_KEY_ROTATED_MISMATCH');
          if (afterRotation.ok || registry('rotation').getPackage(slug)) {
            reviewFailures.push('Signing-key rotation did not stop an in-flight stale publication');
          }

          // A verified decision belongs to a specific artifact and publisher.
          const ratings = registry('ratings');
          const ratingsPub = await ratings.publish(first);
          assert.equal(ratingsPub.ok, true);
          assert(ratingsPub.listing);
          const buyerKey = generateKeyPairSync('ed25519');
          const voter = 'did:ccd:mainnet:cred:verified-buyer-1';
          const nowIso = new Date().toISOString();
          const buyerDecisionReceipt = signDecisionReceiptEd25519(buildDecisionReceiptPayload({
            request_id: 'escrow-test-1', lobby_id: 'lobby-marketplace', decision: 'approved',
            agent_id: slug, terms_digest: computeRequestTermsDigest({
              title: 'Verify a synthetic skill', category: 'marketplace',
              terms: { packageId: slug, artifactSha256: pkgManifestA.artifactSha256 },
            }),
            decided_by: voter, decided_at: nowIso,
          }), { privateKey: buyerKey.privateKey, publicKey: buyerKey.publicKey, signerId: voter });
          const rating: Parameters<LiveMarketplaceRegistry['addReputationProof']>[1] = {
            proofId: 'proof-review-1', packageId: slug, artifactSha256: pkgManifestA.artifactSha256,
            buyerDid: voter, escrowId: 'escrow-test-1', escrowState: 'released', buyerDecisionReceipt,
            verdict: {
              verdictId: 'verd_review_1', taskId: 'escrow-test-1', verifierId: 'post-install-deterministic',
              kind: 'json-schema', passed: true, artifactSha256: pkgManifestA.artifactSha256,
              summary: 'Synthetic checks passed', executedAt: nowIso, durationMs: 14,
            },
            recordedAt: nowIso,
          };
          ratings.recordVerifiedPurchase({
            listingId: ratingsPub.listing.listingId,
            publisherDid: sellerAMainnetDid,
            packageId: slug,
            artifactSha256: pkgManifestA.artifactSha256,
            buyerDid: voter,
            escrowId: rating.escrowId,
          });
          assert.equal((await ratings.addReputationProof(slug, rating)).reputation?.verifiedBuyerCount, 1);
          assert.equal(ratings.unpublishPackage(slug, sellerAMainnetDid, { revokeArtifact: true }).ok, true);
          const replacement = await registry('ratings').publish(second);
          if (replacement.ok) {
            const fresh = registry('ratings').getPackage(slug);
            assert(fresh);
            if (fresh.listing.reputation.verifiedBuyerCount !== 0 || fresh.listing.reputation.trustScore !== 0) {
              reviewFailures.push('Recreated package inherited the previous owner rating');
            }
            const oldReview = await ratings.addReputationProof(slug, rating);
            if (oldReview.ok || registry('ratings').getPackage(slug)?.listing.reputation.verifiedBuyerCount !== 0) {
              reviewFailures.push('Reputation API counted or accepted a proof for the prior artifact');
            }
          }

          // Reject a proof about a different artifact through both supported ingestion paths.
          const singlePath = registry('rating-ingest');
          assert.equal((await singlePath.publish(second)).ok, true);
          const wrongArtifact = await singlePath.addReputationProof(slug, rating);
          if (wrongArtifact.ok || registry('rating-ingest').getPackage(slug)?.listing.reputation.verifiedBuyerCount !== 0) {
            reviewFailures.push('A mismatched artifact rating was accepted on an unrelated clean listing');
          }
          const bulk = await registry('rating-bulk').publish({ ...second, reputationProofs: [rating] });
          if (bulk.ok && bulk.listing?.reputation.verifiedBuyerCount !== 0) {
            reviewFailures.push('Publication counted a mismatched artifact rating supplied with a package');
          }

          const sample = (label: string) => JSON.parse(readFileSync(file(label), 'utf8'));
          {
            // Both authors below have valid receipts for this same live listing. The summary
            // must reflect the proofs the registry actually commits, even across two writers.
            const label = 'simultaneous-reviews';
            const start = await registry(label).publish(first);
            assert(start.ok && start.listing);
            const listingId = start.listing.listingId;
            const makeReview = (uid: string) => {
              const pair = generateKeyPairSync('ed25519');
              const buyerDid = 'did:ccd:mainnet:cred:buyer-' + uid;
              const escrowId = 'escrow-' + uid;
              const signedTerms = {
                title: 'Verify a synthetic skill', category: 'marketplace',
                terms: { packageId: slug, artifactSha256: pkgManifestA.artifactSha256,
                  listingId, publisherDid: sellerAMainnetDid },
              };
              return {
                ...rating, listingId, publisherDid: sellerAMainnetDid, signedTerms, buyerDid, escrowId,
                proofId: 'proof-' + uid, verdict: { ...rating.verdict, verdictId: 'verd-' + uid, taskId: escrowId },
                buyerDecisionReceipt: signDecisionReceiptEd25519(buildDecisionReceiptPayload({
                  request_id: escrowId, lobby_id: 'lobby-marketplace', decision: 'approved',
                  agent_id: slug, terms_digest: computeRequestTermsDigest(signedTerms),
                  decided_by: buyerDid, decided_at: nowIso,
                }), { ...pair, signerId: buyerDid }),
              };
            };
            const a = makeReview('alice');
            const b = makeReview('bob');
            const result = await Promise.all([a, b].map(proof =>
              registry(label).publish({ ...first, reputationProofs: [proof] })));
            assert(result.some(r => r.ok), 'At least one matching review must commit');
            const fresh = registry(label).getPackage(slug)?.listing;
            assert(fresh);
            const counted = sample(label).proofsByListingId[fresh.listingId]?.length ?? 0;
            if (counted !== fresh.reputation.verifiedBuyerCount || counted !== result.filter(r => r.ok).length) {
              reviewFailures.push('The displayed rating disagreed with committed reviews after concurrent publishes');
            }
          }

          // An older signed proof is scoped to its original listing, even for identical bytes.
          const repost = signMarketplaceManifest({
            packageId: slug, kind: 'skill', version: '1.0.0', title: 'Synthetic package transfer',
            description: 'Same artifact under a new owner.', publisherDid: sellerBMainnetDid,
            artifactContent: pkgArtifactA, privateKey: generateKeyPairSync('ed25519').privateKey,
          }).manifest;
          const bSame = { publisherDid: sellerBMainnetDid, manifest: repost, artifactContent: pkgArtifactA };
          for (const route of ['single', 'bulk']) {
            const label = 'same-asset-' + route;
            const original = registry(label);
            const published = await original.publish(first);
            assert(published.ok && published.listing);
            original.recordVerifiedPurchase({
              listingId: published.listing.listingId, publisherDid: sellerAMainnetDid, packageId: slug,
              artifactSha256: pkgManifestA.artifactSha256, buyerDid: voter, escrowId: rating.escrowId,
            });
            assert.equal((await original.addReputationProof(slug, rating)).ok, true);
            assert.equal(original.unpublishPackage(slug, sellerAMainnetDid, { revokeArtifact: false }).ok, true);
            const next = registry(label);
            const nextResult = await next.publish(route === 'bulk' ? { ...bSame, reputationProofs: [rating] } : bSame);
            if (!nextResult.ok) {
              // An explicit refusal is safe if the listing has not acquired the rating.
              assert(!registry(label).getPackage(slug)?.listing.reputation.verifiedBuyerCount);
              continue;
            }
            assert.notEqual(nextResult.listing?.listingId, published.listing.listingId);
            if (route === 'single') await next.addReputationProof(slug, rating);
            const listing = registry(label).getPackage(slug)?.listing;
            if (listing && listing.reputation.verifiedBuyerCount !== 0) {
              reviewFailures.push(label + ': previous owner rating transferred across listing IDs');
            }
          }
          {
            const label = 'in-flight-edit';
            const editor = registry(label);
            const original = await editor.publish(first);
            assert(original.ok && original.listing);
            editor.recordVerifiedPurchase({
              listingId: original.listing.listingId, publisherDid: sellerAMainnetDid, packageId: slug,
              artifactSha256: pkgManifestA.artifactSha256, buyerDid: voter, escrowId: rating.escrowId,
            });
            assert.equal((await editor.addReputationProof(slug, rating)).ok, true);
            const update = editor.publish(first);
            const removed = registry(label).unpublishPackage(slug, sellerAMainnetDid, { revokeArtifact: false });
            assert.equal(removed.ok, true);
            await update;
            const listing = registry(label).getPackage(slug)?.listing;
            if (listing && listing.listingId !== original.listing.listingId && listing.reputation.verifiedBuyerCount !== 0) {
              reviewFailures.push(label + ': stale reputation survived a concurrent removal');
            }
          }
          {
            const label = 'first-write-fault';
            const fresh = registry(label);
            const io = fresh as unknown as { writeSentinelAtomic: (sentinel: unknown) => void };
            const real = io.writeSentinelAtomic;
            assert.equal(typeof real, 'function', 'Adapt the injected I/O fault if storage changes');
            io.writeSentinelAtomic = () => { throw new Error('Synthetic initialization failure'); };
            let response: Awaited<ReturnType<typeof fresh.publish>>;
            try {
              response = await fresh.publish(first);
            } finally {
              io.writeSentinelAtomic = real;
            }
            assert.equal(response.status, 503, 'Fault seam must exercise failed first persistence');
            let visible = false;
            try { visible = Boolean(registry(label).getPackage(slug)); } catch (err) { assert.match(String(err), /MARKETPLACE_REGISTRY_UNAVAILABLE/); }
            if (visible) reviewFailures.push(label + ': 503 publication visible on cold restart');
          }
          // Only damage temporary files. A validated restore or explicit fail-closed response is safe.
          for (const fault of ['no-store-id', 'altered-artifact', 'missing-proofs', 'missing-sentinel']) {
            const source = registry(fault);
            const faultPub = await source.publish(first);
            assert.equal(faultPub.ok, true);
            assert(faultPub.listing);
            source.recordVerifiedPurchase({
              listingId: faultPub.listing.listingId, publisherDid: sellerAMainnetDid, packageId: slug,
              artifactSha256: pkgManifestA.artifactSha256, buyerDid: voter, escrowId: rating.escrowId,
            });
            assert.equal((await source.addReputationProof(slug, rating)).ok, true);
            const snap = sample(fault);
            if (fault === 'no-store-id') delete snap.storeId;
            if (fault === 'altered-artifact') snap.listings[0].artifactContent += '\nmissing original bytes';
            if (fault === 'missing-proofs') delete snap.proofsByListingId;
            if (fault === 'missing-sentinel') unlinkSync(file(fault)+'.initialized');
            writeFileSync(file(fault), JSON.stringify(snap));
            let inconsistent = false;
            try {
              const entry = registry(fault).getPackage(slug);
              if (entry) {
                const active = sample(fault);
                const row = entry.listing;
                const digest = createHash('sha256').update(row.artifactContent, 'utf8').digest('hex');
                const marker = file(fault) + '.initialized';
                const markerId = existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')).storeId : null;
                const voters = active.proofsByListingId?.[row.listingId]?.length ?? 0;
                inconsistent = !markerId || markerId !== active.storeId ||
                  digest !== row.manifest.artifactSha256 || row.reputation.verifiedBuyerCount > voters;
              }
            } catch (err) { assert.match(String(err), /MARKETPLACE_REGISTRY_UNAVAILABLE/); }
            if (inconsistent) reviewFailures.push(fault + ': inconsistent package snapshot served after restart');
          }

          // A review is submitted after a package changes hands. Use the original
          // signed receipt without modifying it. Only the current UI context is new.
          for (const path of ['add', 'publish'] as const) {
            const label = 'delayed-rating-' + path;
            const original = registry(label);
            const start = await original.publish(first);
            assert(start.ok && start.listing);
            assert.equal(original.unpublishPackage(slug, sellerAMainnetDid, { revokeArtifact: false }).ok, true);
            const next = await registry(label).publish(bSame);
            assert(next.ok && next.listing);
            assert.notEqual(next.listing.listingId, start.listing.listingId);
            const currentContext = { ...rating, listingId: next.listing.listingId, publisherDid: sellerBMainnetDid };
            // No receipt preimage or recorded purchase binds this buyer to the replacement.
            const res = path === 'add'
              ? await registry(label).addReputationProof(slug, currentContext)
              : await registry(label).publish({ ...bSame, reputationProofs: [currentContext] });
            const readback = registry(label).getPackage(slug);
            assert(readback);
            if (res.ok || readback.listing.reputation.verifiedBuyerCount !== 0) {
              reviewFailures.push(label + ': unassigned historical receipt counted for a replacement');
            }
          }

          // Retries must preserve the identity and indexes of an already recorded purchase.
          {
            const label = 'purchase-identity';
            const posted = await registry(label).publish(first);
            assert(posted.ok && posted.listing);
            const listingId = posted.listing.listingId;
            const purchase = {
              listingId, publisherDid: sellerAMainnetDid, packageId: slug,
              artifactSha256: pkgManifestA.artifactSha256, escrowId: rating.escrowId, buyerDid: voter,
            };
            registry(label).recordVerifiedPurchase(purchase);
            const accepted = await registry(label).addReputationProof(slug, {
              ...rating, listingId, publisherDid: sellerAMainnetDid,
            });
            assert.equal(accepted.ok, true);
            const attribution = () => sample(label).proofAttributions['escrow:' + rating.escrowId];
            const before = attribution();
            assert.equal(before.proofId, rating.proofId);
            assert(before.receiptDigest);
            registry(label).recordVerifiedPurchase(purchase);
            const retry = attribution();
            if (retry.proofId !== before.proofId || retry.receiptDigest !== before.receiptDigest) {
              reviewFailures.push('Identical purchase retry discarded the escrow-to-review links');
            }
            try {
              registry(label).recordVerifiedPurchase({ ...purchase, buyerDid: 'did:ccd:mainnet:cred:second-buyer' });
            } catch { /* Explicit conflict is permitted. */ }
            if (attribution().buyerDid !== voter) reviewFailures.push('Conflicting purchase changed the recorded buyer');
          }

          // Storage fault only. Fail the final SQLite COMMIT before it runs. An
          // acknowledged failure must not expose a new listing after reopening.
          for (const mode of ['initial', 'update'] as const) {
            const label = 'sqlite-final-commit-' + mode;
            if (mode === 'update') assert.equal((await registry(label).publish(first)).ok, true);
            const prior = registry(label).getPackage(slug)?.listing.revision;
            const writer = registry(label);
            const seam = writer as unknown as { ensureLockDb(): { exec: (sql: string) => unknown } };
            const db = seam.ensureLockDb();
            const exec = db.exec.bind(db);
            let injected = false;
            db.exec = (sql: string) => {
              if (!injected && sql.trim().toUpperCase() === 'COMMIT') {
                injected = true;
                throw new Error('synthetic SQLite COMMIT failure');
              }
              return exec(sql);
            };
            const response = await writer.publish(first);
            assert.equal(injected, true, 'Update the test hook if the commit boundary changes');
            if (response.ok) {
              assert.equal(registry(label).getPackage(slug)?.listing.revision, (prior ?? 0) + 1);
            } else {
              try {
                const observed = registry(label).getPackage(slug)?.listing.revision;
                if (observed !== prior) reviewFailures.push(label + ': failed request exposed a new revision');
              } catch (e) {
                assert.match(String(e), /MARKETPLACE_REGISTRY_UNAVAILABLE/);
              }
            }
          }

          // SQLite COMMIT succeeded. Losing only the derived JSON export should not
          // change the response to a failed publication or strand the committed revision.
          // Simulated storage errors only, confined to this registry's temporary files.
          for (const phase of ['initial', 'update'] as const) {
            const label = 'postcommit-export-' + phase;
            const before = phase === 'initial' ? 0 : 1;
            if (before) assert.equal((await registry(label).publish(first)).ok, true);
            const writer = registry(label);
            const hook = writer as unknown as { writeJsonExportAtomic: (text: string) => void };
            const original = hook.writeJsonExportAtomic;
            assert.equal(typeof original, 'function', 'Adapt export hook when changing storage provider');
            let injected = false;
            hook.writeJsonExportAtomic = () => {
              injected = true;
              throw new Error('Simulated export interruption after SQLite commit');
            };
            const response = await writer.publish(first).finally(() => {
              hook.writeJsonExportAtomic = original;
            });
            assert.equal(injected, true);
            const db = new DatabaseSync(file(label) + '.lock.sqlite', { readOnly: true });
            try {
              const row = db.prepare(
                'SELECT store_id, commit_seq, snapshot_sha256, snapshot_json FROM registry_snapshot WHERE id = 1',
              ).get();
              assert(row && typeof row.snapshot_json === 'string');
              const stored = JSON.parse(row.snapshot_json);
              assert.equal(row.store_id, stored.storeId);
              assert.equal(row.commit_seq, before + 1);
              assert.equal(createHash('sha256').update(row.snapshot_json).digest('hex'), row.snapshot_sha256);
              assert.equal(stored.listings[0].revision, before + 1);
            } finally {
              db.close();
            }
            if (!response.ok || response.listing?.revision !== before + 1) {
              reviewFailures.push(label + ': committed revision reported as HTTP ' + response.status);
            }
            try {
              const fresh = registry(label);
              const restored = fresh.getPackage(slug);
              if (restored?.listing.revision !== before + 1) {
                reviewFailures.push(label + ': cold reader missed the SQLite revision');
              }
              const next = await fresh.publish(first);
              if (!next.ok || next.listing?.revision !== before + 2) {
                reviewFailures.push(label + ': subsequent write failed or used a stale revision');
              }
            } catch (err) {
              assert.match(String(err), /MARKETPLACE_REGISTRY_UNAVAILABLE/);
              reviewFailures.push(label + ': cold registry unavailable with valid committed SQLite snapshot');
            }
          }

          // Additional post-commit recovery controls:
          // 1) Overlapping reader between SQLite COMMIT and JSON export succeeds cleanly (no transient 503).
          // 2) Interrupted export (2 revocations in SQLite, 1 in JSON, pending_export_seq=2) recovers both
          //    revocations via cold reader AND via WAL-consistent SQLite online backup (`createConsistentBackup`),
          //    and advances cleanly by 1 on the next write.
          // 3) Stale JSON-only restore (older JSON commitSeq paired with newer sentinel exportedSeq) fails closed.
          {
            const rev1 = '1'.repeat(64);
            const rev2 = '2'.repeat(64);
            const rev3 = '3'.repeat(64);

            // (1) Overlapping reader strictly between SQLite COMMIT and JSON export
            const overlapLabel = 'postcommit-overlap-reader';
            const rOverlap = registry(overlapLabel);
            rOverlap.revokeArtifactSha256(rev1);
            let overlappingSawBoth = false;
            const overlapHook = rOverlap as unknown as { writeJsonExportAtomic: (text: string) => void };
            const realOverlapExport = overlapHook.writeJsonExportAtomic;
            overlapHook.writeJsonExportAtomic = (text: string) => {
              const midRead = registry(overlapLabel).getRevocationList().revokedArtifactSha256s;
              overlappingSawBoth = midRead.includes(rev1) && midRead.includes(rev2);
              realOverlapExport.call(rOverlap, text);
            };
            try {
              rOverlap.revokeArtifactSha256(rev2);
            } finally {
              overlapHook.writeJsonExportAtomic = realOverlapExport;
            }
            assert.equal(overlappingSawBoth, true, 'Overlapping reader between SQLite COMMIT and export must see both revocations');

            // (2) Abrupt writer exit between SQLite COMMIT and JSON export + online SQLite backup recovery
            const exitLabel = 'postcommit-writer-exit';
            const rExit = registry(exitLabel);
            rExit.revokeArtifactSha256(rev1);
            const exitHook = rExit as unknown as { writeJsonExportAtomic: (text: string) => void };
            const realExitExport = exitHook.writeJsonExportAtomic;
            exitHook.writeJsonExportAtomic = () => {
              throw new Error('Simulated abrupt exit between SQLite COMMIT and JSON export');
            };
            try {
              rExit.revokeArtifactSha256(rev2);
            } finally {
              exitHook.writeJsonExportAtomic = realExitExport;
            }
            // Confirm on-disk JSON is still stale (1 revocation) while SQLite has pendingExportSeq=2 (2 revocations)
            assert.deepEqual(sample(exitLabel).revokedArtifactSha256s, [rev1]);
            assert.equal(rExit.getExportHealth().pendingExportSeq, 2);

            // Online SQLite backup taken during the interrupted state captures BOTH revocations & recovers cleanly!
            const backupDest = file('postcommit-online-backup-restore');
            const backupMeta = rExit.createConsistentBackup(backupDest);
            assert.equal(backupMeta.commitSeq, 2);
            assert.equal(backupMeta.pendingExportSeq, 2);
            const restoredFromOnlineBackup = registry('postcommit-online-backup-restore');
            const restoredRevs = restoredFromOnlineBackup.getRevocationList().revokedArtifactSha256s;
            assert.equal(restoredRevs.includes(rev1) && restoredRevs.includes(rev2), true, 'Online SQLite backup must recover both revocations even if source was interrupted mid-export');
            assert.equal(restoredFromOnlineBackup.getExportHealth().pendingExportSeq, 0, 'Cold recovery must clear pending export');
            // Subsequent write on recovered backup advances generation by exactly 1
            restoredFromOnlineBackup.revokeArtifactSha256(rev3);
            assert.equal(restoredFromOnlineBackup.getExportHealth().commitSeq, 3);

            // Cold reader on the original interrupted store also recovers both revocations & repairs JSON
            const coldRecovered = registry(exitLabel);
            const coldRevs = coldRecovered.getRevocationList().revokedArtifactSha256s;
            assert.equal(coldRevs.includes(rev1) && coldRevs.includes(rev2), true);
            assert.equal(coldRecovered.getExportHealth().pendingExportSeq, 0);

            // (3) Stale JSON-only restore (JSON commitSeq=1 paired with sentinel exportedSeq=3) fails closed!
            const staleJsonPath = file('stale-json-only-restore');
            const freshSnap = JSON.parse(readFileSync(backupDest, 'utf8'));
            freshSnap.commitSeq = 1;
            writeFileSync(staleJsonPath, JSON.stringify(freshSnap, null, 2), 'utf8');
            copyFileSync(`${backupDest}.initialized`, `${staleJsonPath}.initialized`);
            assert.throws(
              () => registry('stale-json-only-restore').getRevocationList(),
              /MARKETPLACE_REGISTRY_UNAVAILABLE/,
              'Stale JSON-only restore with older commitSeq than sentinel exportedSeq must fail closed',
            );
          }

          // Only disposable registries in this suite's temporary directory are used here.
          // Force a complete newer commit before an older writer starts its derived export.
          {
            const label = 'finalizer-order';
            const a = registry(label);
            const b = registry(label);
            const hook = a as unknown as { finalizePendingExportAfterCommit: (pending: unknown) => void };
            const finish = hook.finalizePendingExportAfterCommit;
            assert.equal(typeof finish, 'function', 'Update this seam if the export API changes');
            a.revokeArtifactSha256('1'.repeat(64));
            let entered = false;
            hook.finalizePendingExportAfterCommit = pending => {
              entered = true;
              b.revokeArtifactSha256('3'.repeat(64));
              finish.call(a, pending);
            };
            try {
              a.revokeArtifactSha256('2'.repeat(64));
            } finally {
              hook.finalizePendingExportAfterCommit = finish;
            }
            assert(entered);
            const expected = ['1', '2', '3'].map(v => v.repeat(64));
            const health = a.getExportHealth();
            assert.equal(health.commitSeq, 3);
            try {
              const cold = registry(label);
              assert.deepEqual(cold.getRevocationList().revokedArtifactSha256s, expected);
              const state = cold.getExportHealth();
              assert.equal(state.pendingExportSeq, 0);
              assert.equal(state.exportedSeq, 3);
              assert.equal(sample(label).commitSeq, 3);
              assert.equal(JSON.parse(readFileSync(file(label) + '.initialized', 'utf8')).exportedSeq, 3);
            } catch (err) {
              reviewFailures.push('Delayed export replaced a newer generation: ' + String(err));
            }
          }

          // Insert one concurrent write after SQLite has finished copying but before
          // the source sidecars can be read. The destination must be self-consistent.
          {
            const src = 'backup-overlap-source';
            const dst = 'backup-overlap-destination';
            const a = registry(src);
            const b = registry(src);
            a.revokeArtifactSha256('1'.repeat(64));
            a.revokeArtifactSha256('2'.repeat(64));
            const prototype = DatabaseSync.prototype;
            const exec = prototype.exec;
            let overlapped = false;
            const snapshot = (() => {
              prototype.exec = function (this: DatabaseSync, sql: string) {
                const value = exec.call(this, sql);
                if (!overlapped && /VACUUM\s+INTO/i.test(sql)) {
                  overlapped = true;
                  b.revokeArtifactSha256('3'.repeat(64));
                }
                return value;
              };
              try {
                return a.createConsistentBackup(file(dst));
              } finally {
                prototype.exec = exec;
              }
            })();
            assert(overlapped, 'Update the overlap hook if SQLite backup changes');
            assert.equal(registry(src).getRevocationList().revokedArtifactSha256s.length, 3);
            try {
              const restored = registry(dst);
              const revocations = restored.getRevocationList().revokedArtifactSha256s;
              assert.equal(restored.getExportHealth().commitSeq, snapshot.commitSeq);
              assert([2, 3].includes(snapshot.commitSeq));
              assert.deepEqual(revocations, ['1', '2', '3'].slice(0, snapshot.commitSeq).map(x => x.repeat(64)));
            } catch (err) {
              reviewFailures.push('Backup mixed committed generations: ' + String(err));
            }
          }

          // A backup destination aliasing the disposable source must be refused
          // before modifying any files, even if SQLite would throw later anyway.
          {
            const id = 'backup-source-alias';
            const a = registry(id);
            a.revokeArtifactSha256('1'.repeat(64));
            const source = file(id);
            const snapshotPath = source + '.lock.sqlite';
            const prior = readFileSync(snapshotPath);
            let rejected = false;
            try { a.createConsistentBackup(source); } catch { rejected = true; }
            if (!rejected || !existsSync(snapshotPath) || !readFileSync(snapshotPath).equals(prior)) {
              reviewFailures.push('Backup to source must leave the original SQLite file intact');
            }
          }

          // A matched JSON restore of the same store must continue its generation.
          {
            const src = 'sequence-before-restore';
            const dst = 'sequence-after-restore';
            const r = registry(src);
            r.revokeArtifactSha256('1'.repeat(64));
            r.revokeArtifactSha256('2'.repeat(64));
            for (const ext of ['', '.initialized']) copyFileSync(file(src) + ext, file(dst) + ext);
            const restored = registry(dst);
            assert.equal(restored.getRevocationList().revokedArtifactSha256s.length, 2);
            restored.revokeArtifactSha256('3'.repeat(64));
            if (restored.getExportHealth().commitSeq !== 3 || sample(dst).commitSeq !== 3) {
              reviewFailures.push('Matched JSON restore did not advance generation 2 to 3');
            }
          }

          // A staged backup must survive final publication. The test uses only this
          // suite's disposable directory. Restore the synchronous fs hook before awaiting.
          {
            const { createRequire, syncBuiltinESMExports } = await import('node:module');
            const fsForTest = createRequire(join(tmpDir, 'backup-test.cjs'))('node:fs') as {
              renameSync: (from: string, to: string) => void;
            };
            const origRename = fsForTest.renameSync;
            const variants = ['.initialized', ''] as const;
            for (const [i, suffix] of variants.entries()) {
              const sourceId = 'publication-interrupt-src-' + i;
              const destId = 'publication-interrupt-dst-' + i;
              const src = registry(sourceId);
              const dest = file(destId);
              src.revokeArtifactSha256('1'.repeat(64));
              assert.equal(src.createConsistentBackup(dest).commitSeq, 1);
              assert.deepEqual(registry(destId).getRevocationList().revokedArtifactSha256s, ['1'.repeat(64)]);
              src.revokeArtifactSha256('2'.repeat(64));
              let failed = false;
              let injected = false;
              fsForTest.renameSync = (from, to) => {
                if (to === dest + suffix) {
                  injected = true;
                  throw Object.assign(new Error('Synthetic publication fault'), { code: 'EIO' });
                }
                origRename(from, to);
              };
              try {
                syncBuiltinESMExports();
                src.createConsistentBackup(dest);
              } catch {
                // Refusing an existing destination before mutation is also safe.
                failed = true;
              } finally {
                fsForTest.renameSync = origRename;
                syncBuiltinESMExports();
              }
              try {
                const after = registry(destId);
                const ids = after.getRevocationList().revokedArtifactSha256s;
                const expected = failed ? 1 : 2;
                assert.equal(after.getExportHealth().commitSeq, expected);
                assert.deepEqual(ids, ['1'.repeat(64), '2'.repeat(64)].slice(0, expected));
              } catch (e) {
                reviewFailures.push('Backup replacement ' + i + ' (injected=' + injected + ') lost the last readable generation: ' + String(e));
              }
              assert.equal(registry(sourceId).getRevocationList().revokedArtifactSha256s.length, 2);
            }

            // Force a peer backup of generation 3 to the SAME destination while the
            // generation 2 publisher is between its SQLite and JSON renames.
            const sourceId = 'publication-concurrent-src';
            const destId = 'publication-concurrent-dst';
            const src = registry(sourceId);
            const dest = file(destId);
            src.revokeArtifactSha256('1'.repeat(64));
            src.revokeArtifactSha256('2'.repeat(64));
            let peerEntered = false;
            let completed = 0;
            fsForTest.renameSync = (from, to) => {
              origRename(from, to);
              if (to !== dest + '.lock.sqlite' || peerEntered) return;
              peerEntered = true;
              const peer = registry(sourceId);
              peer.revokeArtifactSha256('3'.repeat(64));
              try {
                peer.createConsistentBackup(dest);
                completed++;
              } catch {
                // A reserved or immutable destination may reject the second writer.
              }
            };
            try {
              syncBuiltinESMExports();
              src.createConsistentBackup(dest);
              completed++;
            } finally {
              fsForTest.renameSync = origRename;
              syncBuiltinESMExports();
            }
            try {
              const restored = registry(destId);
              const ids = restored.getRevocationList().revokedArtifactSha256s;
              const generation = restored.getExportHealth().commitSeq;
              assert.equal(generation, completed === 2 ? 3 : 2);
              assert.deepEqual(ids, ['1', '2', '3'].slice(0, generation).map(x => x.repeat(64)));
            } catch (e) {
              reviewFailures.push('Backup publication overlap (' + completed + ' successful calls) produced an inconsistent destination: ' + String(e));
            }
            assert.equal(registry(sourceId).getRevocationList().revokedArtifactSha256s.length, peerEntered ? 3 : 2);

            // Real child-exit mid-publication control: a child process exits abruptly right
            // after publishing the SQLite file to a fresh destination. Verify the interrupted
            // destination stays distinguishable (reservation present, no completion marker),
            // refuses open & reuse, backup selection ignores it and picks the prior completed
            // gen-1 backup, and a subsequent fresh gen-2 backup completes and becomes latest.
            {
              const childSrcId = 'publication-child-exit-src';
              const childSrc = registry(childSrcId);
              childSrc.revokeArtifactSha256('1'.repeat(64));
              const destGen1 = file('publication-child-exit-gen1');
              assert.equal(childSrc.createConsistentBackup(destGen1).commitSeq, 1);
              assert.equal(LiveMarketplaceRegistry.isCompletedBackup(destGen1), true);
              childSrc.revokeArtifactSha256('2'.repeat(64));

              const destInterrupted = file('publication-child-exit-gen2-interrupted');
              const registryModuleUrl = pathToFileURL(
                resolve('packages/lobby-server/dist/routes/marketplace-registry-routes.js'),
              ).href;
              const childScriptPath = join(tmpDir, 'backup-child-exit.mjs');
              writeFileSync(
                childScriptPath,
                [
                  "import { createRequire, syncBuiltinESMExports } from 'node:module';",
                  "const req = createRequire(import.meta.url);",
                  "const fsCjs = req('node:fs');",
                  "const origRename = fsCjs.renameSync;",
                  `const srcPath = ${JSON.stringify(file(childSrcId))};`,
                  `const dstPath = ${JSON.stringify(destInterrupted)};`,
                  "fsCjs.renameSync = (from, to) => {",
                  "  origRename(from, to);",
                  "  if (to === dstPath + '.lock.sqlite') process.exit(99);",
                  "};",
                  "syncBuiltinESMExports();",
                  `const { LiveMarketplaceRegistry } = await import(${JSON.stringify(registryModuleUrl)});`,
                  "const r = new LiveMarketplaceRegistry({ persistPath: srcPath });",
                  "r.createConsistentBackup(dstPath);",
                ].join('\n'),
                'utf8',
              );
              const childRes = spawnSync(process.execPath, [childScriptPath], {
                encoding: 'utf8',
                timeout: 15_000,
              });
              assert.equal(childRes.status, 99, `Child should exit 99 mid-publication (stderr=${childRes.stderr})`);
              assert.equal(existsSync(`${destInterrupted}.backup-reservation`), true, 'Interrupted backup must retain reservation marker');
              assert.equal(existsSync(`${destInterrupted}.backup-complete`), false, 'Interrupted backup must not carry completion marker');
              assert.equal(LiveMarketplaceRegistry.isCompletedBackup(destInterrupted), false);
              assert.equal(
                LiveMarketplaceRegistry.selectLatestCompletedBackup([destGen1, destInterrupted])?.persistPath,
                destGen1,
                'Backup selection must ignore interrupted destination and keep prior completed gen-1 backup',
              );
              assert.throws(
                () => new LiveMarketplaceRegistry({ persistPath: destInterrupted }).getRevocationList(),
                /MARKETPLACE_REGISTRY_UNAVAILABLE/,
                'Interrupted backup destination must fail closed on read',
              );
              assert.throws(
                () => new LiveMarketplaceRegistry({ persistPath: destInterrupted }).syncFromDisk({ strict: true }),
                /MARKETPLACE_REGISTRY_UNAVAILABLE/,
                'Interrupted backup destination must fail closed on strict syncFromDisk',
              );
              assert.throws(
                () => childSrc.createConsistentBackup(destInterrupted),
                /BACKUP_DESTINATION_CONFLICT/,
                'Interrupted backup destination must refuse reuse',
              );
              // Prior gen-1 backup and source remain 100% readable and intact
              assert.deepEqual(registry('publication-child-exit-gen1').getRevocationList().revokedArtifactSha256s, ['1'.repeat(64)]);
              assert.equal(registry(childSrcId).getRevocationList().revokedArtifactSha256s.length, 2);

              // Fresh gen-2 backup completes cleanly and becomes latest selected backup
              const destGen2 = file('publication-child-exit-gen2-clean');
              assert.equal(childSrc.createConsistentBackup(destGen2).commitSeq, 2);
              assert.equal(LiveMarketplaceRegistry.isCompletedBackup(destGen2), true);
              const latest = LiveMarketplaceRegistry.selectLatestCompletedBackup([destGen1, destInterrupted, destGen2]);
              assert.equal(latest?.persistPath, destGen2);
              // A durable success must be selectable. Use disposable storage and
              // simulate the reservation cleanup failing after final validation.
              const cleanupId = 'publication-final-cleanup';
              const cleanupPath = file(cleanupId);
              const io = createRequire(join(tmpDir, 'backup-cleanup.cjs'))('node:fs') as {
                unlinkSync: (path: string) => void;
              };
              const unlink = io.unlinkSync;
              let cleanupFailed = false;
              let returnedSuccess = false;
              io.unlinkSync = path => {
                if (path === cleanupPath + '.backup-reservation') {
                  cleanupFailed = true;
                  throw Object.assign(new Error('Controlled cleanup failure'), { code: 'EIO' });
                }
                unlink(path);
              };
              try {
                syncBuiltinESMExports();
                childSrc.createConsistentBackup(cleanupPath);
                returnedSuccess = true;
              } catch (err) {
                if (!cleanupFailed) throw err;
              } finally {
                io.unlinkSync = unlink;
                syncBuiltinESMExports();
              }
              const selectable = LiveMarketplaceRegistry.selectLatestCompletedBackup([destGen1, cleanupPath]);
              if (returnedSuccess && selectable?.persistPath !== cleanupPath) {
                reviewFailures.push('A backup reported success but could not be selected after cleanup');
              }

              // The real child above exits after SQLite publication. Repeat at the final
              // marker boundary to check that readers and selection agree about readiness.
              const lateId = 'publication-child-exit-after-marker';
              const latePath = file(lateId);
              const lateScript = readFileSync(childScriptPath, 'utf8')
                .replace(JSON.stringify(destInterrupted), JSON.stringify(latePath))
                .replace("dstPath + '.lock.sqlite'", "dstPath + '.backup-complete'");
              const lateScriptPath = join(tmpDir, 'backup-child-exit-late.mjs');
              writeFileSync(lateScriptPath, lateScript, 'utf8');
              const late = spawnSync(process.execPath, [lateScriptPath], { encoding: 'utf8', timeout: 15_000 });
              assert.equal(late.status, 99, 'Update the publication hook if the marker changes: ' + late.stderr);
              const completed = LiveMarketplaceRegistry.isCompletedBackup(latePath);
              const selected = LiveMarketplaceRegistry.selectLatestCompletedBackup([destGen1, latePath]);
              assert.equal(selected?.persistPath, completed ? latePath : destGen1);
              let opened = false;
              try {
                const lateCopy = registry(lateId);
                lateCopy.syncFromDisk({ strict: true });
                opened = lateCopy.getRevocationList().revokedArtifactSha256s.length === 2;
              } catch (err) {
                assert.match(String(err), /MARKETPLACE_REGISTRY_UNAVAILABLE/);
              }
              if (opened !== completed) {
                reviewFailures.push('Late child exit: strict read disagreed with completion and selection');
              }

              // Each candidate was sound when published. Damage just one component
              // afterwards. Selection must skip it and leave the prior copy intact.
              for (const failure of ['json', 'sentinel', 'database', 'digest', 'generation'] as const) {
                const bad = file('backup-discovery-' + failure);
                childSrc.createConsistentBackup(bad);
                assert.equal(LiveMarketplaceRegistry.isCompletedBackup(bad), true);
                const marker = bad + '.backup-complete';
                if (failure === 'json') writeFileSync(bad, '{', 'utf8');
                if (failure === 'sentinel') writeFileSync(bad + '.initialized', '{}', 'utf8');
                if (failure === 'database') writeFileSync(bad + '.lock.sqlite', 'incomplete SQLite copy', 'utf8');
                if (failure === 'digest' || failure === 'generation') {
                  const meta = JSON.parse(readFileSync(marker, 'utf8'));
                  if (failure === 'digest') meta.snapshotSha256 = 'f'.repeat(64);
                  else meta.commitSeq += 1;
                  writeFileSync(marker, JSON.stringify(meta), 'utf8');
                }
                const pick = LiveMarketplaceRegistry.selectLatestCompletedBackup([destGen1, bad]);
                if (LiveMarketplaceRegistry.isCompletedBackup(bad) ||
                    pick?.persistPath !== destGen1 ||
                    LiveMarketplaceRegistry.selectLatestCompletedBackup([bad]) !== null) {
                  reviewFailures.push('Backup selection trusted a damaged ' + failure + ' component');
                }
              }
              assert.equal(registry(childSrcId).getRevocationList().revokedArtifactSha256s.length, 2);
              assert.equal(registry('publication-child-exit-gen1').getRevocationList().revokedArtifactSha256s.length, 1);
              assert.equal(LiveMarketplaceRegistry.isCompletedBackup(destGen2), true);

              assert.equal(latest?.commitSeq, 2);

              // Verify skipped higher generations are surfaced to operators and expectedStoreId filters foreign stores.
              const damagedJsonPath = file('backup-discovery-json');
              const fallbackPick = LiveMarketplaceRegistry.selectLatestCompletedBackup([destGen1, damagedJsonPath]);
              assert.equal(fallbackPick?.persistPath, destGen1);
              assert.equal(
                fallbackPick?.skippedHigherGenerations.some((s) => s.persistPath === damagedJsonPath && s.manifestCommitSeq === 2),
                true,
                'Operator must see skipped higher-generation damaged backup before restoring older state',
              );
              const foreignStore = registry('backup-foreign-store');
              foreignStore.revokeArtifactSha256('a'.repeat(64));
              foreignStore.revokeArtifactSha256('b'.repeat(64));
              foreignStore.revokeArtifactSha256('c'.repeat(64));
              const foreignDest = file('backup-foreign-store-gen3');
              const foreignMeta = foreignStore.createConsistentBackup(foreignDest);
              assert.equal(foreignMeta.commitSeq, 3);
              assert.equal(
                LiveMarketplaceRegistry.selectLatestCompletedBackup([destGen1, foreignDest]),
                null,
                'Ambiguous multi-store candidate list without expectedStoreId must fail closed',
              );
              const scopedPick = LiveMarketplaceRegistry.selectLatestCompletedBackup([destGen1, foreignDest], {
                expectedStoreId: fallbackPick!.storeId,
              });
              assert.equal(scopedPick?.persistPath, destGen1);
              assert.equal(
                scopedPick?.skippedCandidates.some((s) => s.persistPath === foreignDest && s.reason === 'store_id_mismatch'),
                true,
              );

              // Preserve valid pending SQLite exports without requiring companion JSON.
              const pendingSrc = registry('backup-pending-selector-src');
              pendingSrc.revokeArtifactSha256('4'.repeat(64));
              const pendingGen1 = file('backup-pending-selector-gen1');
              assert.equal(pendingSrc.createConsistentBackup(pendingGen1).commitSeq, 1);
              const pendingHook = pendingSrc as unknown as { writeJsonExportAtomic: (text: string) => void };
              const realPendingExport = pendingHook.writeJsonExportAtomic;
              pendingHook.writeJsonExportAtomic = () => {
                throw new Error('Synthetic pending export interruption');
              };
              try {
                pendingSrc.revokeArtifactSha256('5'.repeat(64));
              } finally {
                pendingHook.writeJsonExportAtomic = realPendingExport;
              }
              const pendingGen2 = file('backup-pending-selector-gen2');
              const pendingBackupMeta = pendingSrc.createConsistentBackup(pendingGen2);
              assert.equal(pendingBackupMeta.commitSeq, 2);
              assert.equal(pendingBackupMeta.pendingExportSeq, 2);
              assert.equal(existsSync(pendingGen2), false, 'Pending-export backup does not require companion JSON');
              assert.equal(LiveMarketplaceRegistry.isCompletedBackup(pendingGen2), true);
              const pendingPick = LiveMarketplaceRegistry.selectLatestCompletedBackup([pendingGen1, pendingGen2]);
              assert.equal(pendingPick?.persistPath, pendingGen2);
              assert.equal(pendingPick?.commitSeq, 2);
              assert.equal(pendingPick?.pendingExportSeq, 2);

              // Restore the earlier clean generation into a separate working directory.
              // A new legitimate write on each history can produce the same store and
              // sequence with different revocations. No component is damaged.
              const copyRegistryImage = (from: string, to: string): void => {
                for (const suffix of ['.initialized', '.lock.sqlite', '']) {
                  if (existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix);
                }
              };
              const forkLabel = 'backup-restore-divergence';
              copyRegistryImage(destGen1, file(forkLabel));
              const restoredCopy = registry(forkLabel);
              const competing = file('backup-restored-different-gen2');
              const duplicate = file('backup-identical-gen2');
              try {
                assert.deepEqual(restoredCopy.getRevocationList().revokedArtifactSha256s, ['1'.repeat(64)]);
                restoredCopy.revokeArtifactSha256('3'.repeat(64));
                const competingMeta = restoredCopy.createConsistentBackup(competing);
                assert.equal(competingMeta.commitSeq, 2);
                assert.equal(competingMeta.storeId, latest!.storeId);
                assert.deepEqual(restoredCopy.getRevocationList().revokedArtifactSha256s,
                  ['1'.repeat(64), '3'.repeat(64)]);
                assert.deepEqual(childSrc.getRevocationList().revokedArtifactSha256s,
                  ['1'.repeat(64), '2'.repeat(64)]);
                childSrc.createConsistentBackup(duplicate);
              } finally {
                restoredCopy.close();
              }
              const selectOpts = { expectedStoreId: latest!.storeId };
              const different = LiveMarketplaceRegistry.selectLatestCompletedBackup([competing], selectOpts);
              assert.ok(different);
              assert.notEqual(different.snapshotSha256, latest!.snapshotSha256);
              const same = LiveMarketplaceRegistry.selectLatestCompletedBackup([duplicate], selectOpts);
              assert.equal(same?.snapshotSha256, latest!.snapshotSha256);
              for (const order of [[destGen2, competing], [competing, destGen2]]) {
                for (const options of [undefined, selectOpts]) {
                  const pick = LiveMarketplaceRegistry.selectLatestCompletedBackup([destGen1, ...order], options);
                  if (pick !== null) {
                    reviewFailures.push('Ambiguous generation 2 selected by input order (' +
                      (order[0] === destGen2 ? 'original' : 'restored') + ' first, ' +
                      (options ? 'pinned' : 'unpinned') + ')');
                  }
                }
              }
              // Equal hashes remain interchangeable. An older valid copy must never
              // win over two equivalent, independently produced backups at the top.
              for (const order of [[destGen2, duplicate], [duplicate, destGen2]]) {
                const pick = LiveMarketplaceRegistry.selectLatestCompletedBackup([destGen1, ...order], selectOpts);
                assert.equal(pick?.commitSeq, 2);
                assert.equal(pick?.snapshotSha256, latest!.snapshotSha256);
              }

              // A pending backup restores into a working copy. Keep the backup pristine
              // so a repeat selection can still find the same committed generation.
              const pendingWorkId = 'backup-pending-working-copy';
              copyRegistryImage(pendingGen2, file(pendingWorkId));
              const workingCopy = registry(pendingWorkId);
              try {
                assert.deepEqual(workingCopy.getRevocationList().revokedArtifactSha256s,
                  ['4'.repeat(64), '5'.repeat(64)]);
                assert.equal(workingCopy.getExportHealth().pendingExportSeq, 0);
                const repaired = file('backup-equivalent-repaired-gen2');
                assert.equal(workingCopy.createConsistentBackup(repaired).pendingExportSeq, 0);
                const equivalent = LiveMarketplaceRegistry.selectLatestCompletedBackup([pendingGen2, repaired]);
                assert.equal(equivalent?.snapshotSha256, pendingPick!.snapshotSha256);
                assert.equal(equivalent?.skippedCandidates.length, 0);
                workingCopy.revokeArtifactSha256('6'.repeat(64));
                assert.equal(workingCopy.getExportHealth().commitSeq, 3);
              } finally {
                workingCopy.close();
              }
              assert.equal(existsSync(pendingGen2), false);
              assert.equal(LiveMarketplaceRegistry.selectLatestCompletedBackup([pendingGen1, pendingGen2])
                ?.snapshotSha256, pendingPick!.snapshotSha256);
            }
          }

          // Simulate age at the old JSON commit boundary. Only an acknowledged write must survive.
          // Adapt this test seam if saveToDisk is removed when changing storage engines.
          const owner = registry('lock');
          const peer = registry('lock');
          const peerDigest = 'c'.repeat(64);
          const ownerDigest = 'b'.repeat(64);
          owner.revokeArtifactSha256('a'.repeat(64));
          const io = owner as unknown as { saveToDisk: () => void };
          const save = io.saveToDisk;
          let acknowledged = false;
          let entered = false;
          io.saveToDisk = () => {
            entered = true;
            const lockFile = file('lock') + '.lock';
            const past = new Date(Date.now() - 30_000);
            if (existsSync(lockFile)) utimesSync(lockFile, past, past);
            try {
              peer.revokeArtifactSha256(peerDigest);
              acknowledged = true;
            } catch (err) {
              if (!/BUSY|LOCK|UNAVAILABLE|timeout/i.test(String(err))) throw err;
            }
            save.call(owner);
          };
          try {
            owner.revokeArtifactSha256(ownerDigest);
          } finally {
            io.saveToDisk = save;
          }
          assert(entered, 'Expected controlled commit interleaving');
          const durable = registry('lock').getRevocationList().revokedArtifactSha256s;
          assert(durable.includes(ownerDigest));
          if (acknowledged && !durable.includes(peerDigest)) {
            reviewFailures.push('A live writer overwrote an acknowledged revocation after lock aging');
          }

          // Damaged or missing persistent data must be preserved for restoration.
          for (const fault of ['bad-revocations', 'missing-file', 'wrong-schema']) {
            const before = registry(fault);
            assert.equal((await before.publish(first)).ok, true);
            assert.equal(before.unpublishPackage(slug, sellerAMainnetDid, { revokeArtifact: true }).ok, true);
            const f = file(fault);
            const disk = JSON.parse(readFileSync(f, 'utf8'));
            if (fault === 'missing-file') unlinkSync(f);
            else {
              if (fault === 'bad-revocations') disk.revokedArtifactSha256s = {};
              else disk.schema = 'unknown-registry-format';
              writeFileSync(f, JSON.stringify(disk));
            }
            const original = existsSync(f) ? readFileSync(f, 'utf8') : undefined;
            let refused = false;
            try {
              const attempt = await registry(fault).publish(fault === 'wrong-schema' ? second : first);
              refused = attempt.status === 503;
            } catch (err) {
              refused = String(err).includes('MARKETPLACE_REGISTRY_UNAVAILABLE');
            }
            if (!refused || (existsSync(f) ? readFileSync(f, 'utf8') : undefined) !== original) {
              reviewFailures.push('Registry accepted or rewrote damaged storage: ' + fault);
            }
          }
          // Positive control: publishing with the rotated replacement signing key succeeds cleanly!
          const nextKeyPair = generateKeyPairSync('ed25519');
          const nextKeyPem = nextKeyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
          rotB.setActivePublisherKey(sellerAMainnetDid, nextKeyPem);
          const { manifest: rotatedManifest } = signMarketplaceManifest({
            packageId: slug,
            kind: 'skill',
            version: '1.0.1',
            title: 'Seller A Rotated Key Pack',
            description: 'Signed with active rotated key.',
            publisherDid: sellerAMainnetDid,
            artifactContent: pkgArtifactA,
            privateKey: nextKeyPair.privateKey,
          });
          const rotatedPublish = await rotB.publish({
            publisherDid: sellerAMainnetDid,
            manifest: rotatedManifest,
            artifactContent: pkgArtifactA,
          });
          assert.equal(rotatedPublish.ok, true, 'Publishing with the active replacement signing key must succeed');
          assert.equal(rotatedPublish.status, 201);

          // Matched backup restoration (snapshot + initialization sentinel) preserves revocations; mismatched storeId fails closed!
          {
            const srcFile = file('backup-src');
            const dstFile = file('backup-restored');
            const srcReg = registry('backup-src');
            assert.equal((await srcReg.publish(first)).ok, true);
            assert.equal(srcReg.unpublishPackage(slug, sellerAMainnetDid, { revokeArtifact: true }).ok, true);
            copyFileSync(srcFile, dstFile);
            copyFileSync(`${srcFile}.initialized`, `${dstFile}.initialized`);
            const restoredReg = registry('backup-restored');
            assert.equal(
              restoredReg.getRevocationList().revokedArtifactSha256s.includes(pkgManifestA.artifactSha256),
              true,
              'Matched backup restoration (snapshot + sentinel) must preserve revocations',
            );
            // Corrupt sentinel storeId -> must fail closed!
            writeFileSync(
              `${dstFile}.initialized`,
              JSON.stringify({ schemaVersion: 1, storeId: 'wrong-store-id', initializedAt: new Date().toISOString() }),
              'utf8',
            );
            assert.throws(
              () => registry('backup-restored').getRevocationList(),
              /MARKETPLACE_REGISTRY_UNAVAILABLE/,
              'Mismatched sentinel storeId must fail closed',
            );
          }

          // Positive & negative proof-attribution controls:
          // - A new review explicitly bound via signedTerms to Seller B's replacement listing counts exactly once.
          // - A tampered signedTerms preimage or a purchase anchored via recordVerifiedPurchase to another listing fails closed.
          // - Unattributable legacy proofsBySlug entries are archived instead of attached to active listings.
          {
            const attrLabel = 'attribution-controls';
            const attrReg = registry(attrLabel);
            const firstPub = await attrReg.publish(first);
            assert.equal(firstPub.ok, true);
            assert(firstPub.listing);
            // Record an authoritative purchase for Seller A's listing before unpublish (never reviewed on A).
            attrReg.recordVerifiedPurchase({
              listingId: firstPub.listing.listingId,
              publisherDid: sellerAMainnetDid,
              packageId: slug,
              artifactSha256: pkgManifestA.artifactSha256,
              buyerDid: 'did:ccd:mainnet:cred:anchored-buyer',
              escrowId: 'escrow-anchored-seller-a',
            });
            assert.equal(attrReg.unpublishPackage(slug, sellerAMainnetDid, { revokeArtifact: false }).ok, true);
            const secondPub = await registry(attrLabel).publish(bSame);
            assert.equal(secondPub.ok, true);
            assert(secondPub.listing);
            const lidB = secondPub.listing.listingId;

            // Attempting to replay the anchored Seller A escrow onto Seller B's listing fails closed even with forged outer fields!
            const anchoredKey = generateKeyPairSync('ed25519');
            const forgedAnchoredReceipt = signDecisionReceiptEd25519(
              buildDecisionReceiptPayload({
                request_id: 'escrow-anchored-seller-a',
                lobby_id: 'lobby-marketplace',
                decision: 'approved',
                agent_id: slug,
                terms_digest: computeRequestTermsDigest({
                  title: 'Verify replacement skill',
                  category: 'marketplace',
                  terms: {
                    packageId: slug,
                    artifactSha256: pkgManifestA.artifactSha256,
                    listingId: lidB,
                    publisherDid: sellerBMainnetDid,
                  },
                }),
                decided_by: 'did:ccd:mainnet:cred:anchored-buyer',
                decided_at: nowIso,
              }),
              { ...anchoredKey, signerId: 'did:ccd:mainnet:cred:anchored-buyer' },
            );
            const anchoredReplay = await registry(attrLabel).addReputationProof(slug, {
              ...rating,
              proofId: 'proof-anchored-replay',
              listingId: lidB,
              publisherDid: sellerBMainnetDid,
              buyerDid: 'did:ccd:mainnet:cred:anchored-buyer',
              escrowId: 'escrow-anchored-seller-a',
              verdict: { ...rating.verdict, verdictId: 'verd-anchored', taskId: 'escrow-anchored-seller-a' },
              buyerDecisionReceipt: forgedAnchoredReceipt,
            });
            assert.equal(anchoredReplay.ok, false, 'Purchase anchored to Seller A listing must fail closed on Seller B listing');

            // Genuine matching review for Seller B with cryptographically verified signedTerms counts exactly once!
            const bBuyerKey = generateKeyPairSync('ed25519');
            const bBuyerDid = 'did:ccd:mainnet:cred:seller-b-buyer';
            const bSignedTerms = {
              title: 'Verify Seller B replacement skill',
              category: 'marketplace',
              terms: {
                packageId: slug,
                artifactSha256: pkgManifestA.artifactSha256,
                listingId: lidB,
                publisherDid: sellerBMainnetDid,
              },
            };
            const bReceipt = signDecisionReceiptEd25519(
              buildDecisionReceiptPayload({
                request_id: 'escrow-seller-b-1',
                lobby_id: 'lobby-marketplace',
                decision: 'approved',
                agent_id: slug,
                terms_digest: computeRequestTermsDigest(bSignedTerms),
                decided_by: bBuyerDid,
                decided_at: nowIso,
              }),
              { ...bBuyerKey, signerId: bBuyerDid },
            );
            const validBProof: Parameters<LiveMarketplaceRegistry['addReputationProof']>[1] = {
              ...rating,
              proofId: 'proof-seller-b-1',
              listingId: lidB,
              publisherDid: sellerBMainnetDid,
              signedTerms: bSignedTerms,
              buyerDid: bBuyerDid,
              escrowId: 'escrow-seller-b-1',
              verdict: { ...rating.verdict, verdictId: 'verd-seller-b-1', taskId: 'escrow-seller-b-1' },
              buyerDecisionReceipt: bReceipt,
            };
            // Tampered signedTerms fails closed before counting
            const tamperedTermsRes = await registry(attrLabel).addReputationProof(slug, {
              ...validBProof,
              signedTerms: { ...bSignedTerms, title: 'Tampered title' },
            });
            assert.equal(tamperedTermsRes.ok, false, 'Tampered signedTerms digest must be rejected');

            const validBRes = await registry(attrLabel).addReputationProof(slug, validBProof);
            assert.equal(validBRes.ok, true, 'New matching review for Seller B replacement must succeed');
            assert.equal(validBRes.reputation?.verifiedBuyerCount, 1);
            // Re-submitting the same review counts zero additional times (rejected as duplicate)
            const dupBRes = await registry(attrLabel).addReputationProof(slug, validBProof);
            assert.equal(dupBRes.ok, false, 'Duplicate review for Seller B must be rejected');
            assert.equal(registry(attrLabel).getPackage(slug)?.listing.reputation.verifiedBuyerCount, 1);

            // Legacy proofsBySlug migration (pre-SQLite JSON + sentinel upgrade): unattributable legacy reviews are archived rather than attached!
            const legacyFile = file('legacy-slug-archive');
            const legacyReg = registry('legacy-slug-archive');
            const legacyPub = await legacyReg.publish(first);
            assert.equal(legacyPub.ok, true);
            const legacySnap = JSON.parse(readFileSync(legacyFile, 'utf8'));
            delete legacySnap.proofsByListingId;
            legacySnap.proofsBySlug = { [slug]: [rating] };
            writeFileSync(legacyFile, JSON.stringify(legacySnap), 'utf8');
            if (existsSync(`${legacyFile}.lock.sqlite`)) unlinkSync(`${legacyFile}.lock.sqlite`);
            if (existsSync(`${legacyFile}.lock.sqlite-wal`)) unlinkSync(`${legacyFile}.lock.sqlite-wal`);
            if (existsSync(`${legacyFile}.lock.sqlite-shm`)) unlinkSync(`${legacyFile}.lock.sqlite-shm`);
            const migrated = registry('legacy-slug-archive');
            assert.equal(
              migrated.getPackage(slug)?.listing.reputation.verifiedBuyerCount,
              0,
              'Unattributable legacy proofsBySlug must not attach to live listings',
            );
          }

          // Cross-process kernel lock test: killed child releases SQLite lock immediately without waiting for age expiry!
          {
            const procLockFile = file('proc-kill-lock');
            const procLockDb = `${procLockFile}.lock.sqlite`;
            const procReady = join(tmpDir, 'proc-lock-ready.flag');
            const holderScript = [
              `const { DatabaseSync } = require('node:sqlite');`,
              `const { writeFileSync } = require('node:fs');`,
              `const db = new DatabaseSync(${JSON.stringify(procLockDb)});`,
              `db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');`,
              `db.exec('CREATE TABLE IF NOT EXISTS registry_lock_meta (id INTEGER PRIMARY KEY CHECK (id = 1), store_id TEXT NOT NULL, commit_seq INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);');`,
              `db.exec('BEGIN IMMEDIATE;');`,
              `writeFileSync(${JSON.stringify(procReady)}, 'locked', 'utf8');`,
              `setInterval(() => {}, 1000);`,
            ].join(' ');
            const holder = spawn(process.execPath, ['-e', holderScript], { stdio: 'ignore' });
            try {
              const waitEnd = Date.now() + 5_000;
              while (!existsSync(procReady) && Date.now() < waitEnd) {
                await new Promise((r) => setTimeout(r, 20));
              }
              assert.equal(existsSync(procReady), true, 'Child lock holder must acquire kernel SQLite lock');
              // While live child holds kernel lock, peer mutation MUST fail closed (busy/unavailable) rather than stealing lock!
              assert.throws(
                () => registry('proc-kill-lock').revokeArtifactSha256('d'.repeat(64)),
                /MARKETPLACE_REGISTRY_UNAVAILABLE/,
                'Live child holding kernel SQLite lock must block peer write instead of stealing lock',
              );
              // Terminate child process -> OS kernel immediately releases lock so peer succeeds cleanly!
              holder.kill('SIGKILL');
              await new Promise<void>((resolve) => holder.once('close', () => resolve()));
              registry('proc-kill-lock').revokeArtifactSha256('e'.repeat(64));
              assert.equal(
                registry('proc-kill-lock').getRevocationList().revokedArtifactSha256s.includes('e'.repeat(64)),
                true,
                'After child process termination, kernel releases SQLite lock and peer commits cleanly',
              );
            } finally {
              try {
                holder.kill('SIGKILL');
              } catch {
                // ignore
              }
            }
          }
        } finally {
          mod.close();
        }
      }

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

      // Simulate interruption after the hosted submit marker but before the first ledger debit.
      // Preserve the independent submitted + txHash test above.
      const interruptedRes = await reserveOrder('idem_interrupted_debit', 'svc-seller-a-live', sellerAMainnetDid, sellerA.address);
      assert.equal(interruptedRes.status, 200);
      const interruptedId = ((await interruptedRes.json()) as { order: { orderId: string } }).order.orderId;
      hostedLedger.reserveHostedOrderHold({
        orderId: interruptedId, ownerDid: buyer1MainnetDid,
        purchaseAtomic: '1000000', feeReserveAtomic: '0', feePayer: 'operator',
      });
      const submitted = await fetch(base1 + '/api/v1/spend-control/orders/' + encodeURIComponent(interruptedId) + '/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + buyer1Tok },
        body: JSON.stringify({ attempt: { attemptId: 'hosted_' + interruptedId } }),
      });
      assert.equal(submitted.status, 200);
      assert.equal(((await submitted.json()) as { order: { status: string } }).order.status, 'submitted');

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

      // Sole fixed admin CANNOT self-suspend (even with valid fresh wallet signature)!
      const selfSuspendAuth = await signAdminActionAuth({
        action: 'suspend',
        targetDid: adminMainnetDid,
        expectedRevision: 0,
        caseRef: 'CASE-SELF',
        reasonCode: 'operator_error',
      });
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
          actionAuth: selfSuspendAuth,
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
        accountInfoSource: adminAccountInfoSource,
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
        assert.equal(
          impactJson.impact.outstandingOrders,
          4,
          'Impact preview must count ALL distinct active Spend Control orders (3) + pending paid deliveries (1)',
        );
        assert.deepEqual(impactJson.impact.incompleteReads, [], 'Impact preview must have zero incomplete reads on healthy stores');

        // Fresh actionAuth enforcement: missing, expired, and tampered signatures MUST be refused 403!
        const missingAuthRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/suspend`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
          body: JSON.stringify({
            targetDid: sellerAMainnetDid,
            expectedRevision: 0,
            idempotencyKey: 'idem_missing_auth_1',
            reasonCode: 'abuse_investigation',
            caseRef: 'CASE-2026-001',
            confirmTargetDid: sellerAMainnetDid,
          }),
        });
        assert.equal(missingAuthRes.status, 403, 'Suspend without fresh wallet actionAuth MUST fail 403');
        assert.equal(((await missingAuthRes.json()) as any).code, 'ADMIN_ACTION_AUTH_REQUIRED');

        const expiredAuth = await signAdminActionAuth({
          action: 'suspend',
          targetDid: sellerAMainnetDid,
          expectedRevision: 0,
          caseRef: 'CASE-2026-001',
          reasonCode: 'abuse_investigation',
          expiresAt: new Date(Date.now() - 5_000).toISOString(),
        });
        const expiredAuthRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/suspend`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
          body: JSON.stringify({
            targetDid: sellerAMainnetDid,
            expectedRevision: 0,
            idempotencyKey: 'idem_expired_auth_1',
            reasonCode: 'abuse_investigation',
            caseRef: 'CASE-2026-001',
            confirmTargetDid: sellerAMainnetDid,
            actionAuth: expiredAuth,
          }),
        });
        assert.equal(expiredAuthRes.status, 403, 'Expired actionAuth MUST fail 403');
        assert.equal(((await expiredAuthRes.json()) as any).code, 'ADMIN_ACTION_AUTH_EXPIRED');

        const wrongTermsAuth = await signAdminActionAuth({
          action: 'suspend',
          targetDid: sellerAMainnetDid,
          expectedRevision: 0,
          caseRef: 'CASE-WRONG',
          reasonCode: 'abuse_investigation',
        });
        const tamperedAuthRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/suspend`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
          body: JSON.stringify({
            targetDid: sellerAMainnetDid,
            expectedRevision: 0,
            idempotencyKey: 'idem_tampered_auth_1',
            reasonCode: 'abuse_investigation',
            caseRef: 'CASE-2026-001',
            confirmTargetDid: sellerAMainnetDid,
            actionAuth: wrongTermsAuth,
          }),
        });
        assert.equal(tamperedAuthRes.status, 403, 'Signature bound to different caseRef MUST fail 403');
        assert.equal(((await tamperedAuthRes.json()) as any).code, 'ADMIN_ACTION_AUTH_INVALID');

        // Stale expectedRevision -> 409 (with valid fresh actionAuth for expectedRevision=99)
        const staleRevAuth = await signAdminActionAuth({
          action: 'suspend',
          targetDid: sellerAMainnetDid,
          expectedRevision: 99,
          caseRef: 'CASE-2026-001',
          reasonCode: 'abuse_investigation',
        });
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
            actionAuth: staleRevAuth,
          }),
        });
        assert.equal(staleRev.status, 409);

        // Commit suspension on Process 1 with nextReviewAt in the past (must NEVER auto-reinstate!)
        const suspendAuth = await signAdminActionAuth({
          action: 'suspend',
          targetDid: sellerAMainnetDid,
          expectedRevision: 0,
          caseRef: 'CASE-2026-001',
          reasonCode: 'abuse_investigation',
          nextReviewAt: '2026-01-01T00:00:00.000Z',
        });
        const suspendBody = {
          targetDid: sellerAMainnetDid,
          expectedRevision: 0,
          idempotencyKey: 'idem_suspend_a_1',
          reasonCode: 'abuse_investigation',
          caseRef: 'CASE-2026-001',
          confirmTargetDid: sellerAMainnetDid,
          nextReviewAt: '2026-01-01T00:00:00.000Z',
          actionAuth: suspendAuth,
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
        assert.equal(
          String(suspJson.appealRef).includes('CASE-2026-001'),
          false,
          'Public appealRef MUST NOT embed restricted caseRef',
        );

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

        // Reusing the exact same actionAuth nonce under a DIFFERENT idempotencyKey -> 409 ACTION_NONCE_REUSED!
        const replayedNonceAuth = await signAdminActionAuth({
          action: 'reinstate',
          targetDid: sellerAMainnetDid,
          expectedRevision: 1,
          caseRef: 'CASE-2026-001',
          reasonCode: 'replay_attempt',
          nonce: suspendAuth.nonce,
        });
        const replayedNonceRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/reinstate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
          body: JSON.stringify({
            targetDid: sellerAMainnetDid,
            expectedRevision: 1,
            idempotencyKey: 'idem_replay_nonce_1',
            reasonCode: 'replay_attempt',
            caseRef: 'CASE-2026-001',
            confirmTargetDid: sellerAMainnetDid,
            actionAuth: replayedNonceAuth,
          }),
        });
        assert.equal(replayedNonceRes.status, 409, 'Reusing an already-consumed actionAuth nonce MUST fail 409');
        assert.equal(((await replayedNonceRes.json()) as any).code, 'ACTION_NONCE_REUSED');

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

      // Generic /submit on a proven-unsubmitted reserved order for a suspended publisher MUST fail closed 410!
      const blockedSubmit1 = await fetch(
        `${base1}/api/v1/spend-control/orders/${encodeURIComponent(preSuspOrd1.orderId)}/submit`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
          body: JSON.stringify({ attemptId: 'att_blocked_suspended_1' }),
        },
      );
      assert.equal(blockedSubmit1.status, 410, 'Generic /submit MUST block new submission for suspended publisher');

      // Proven-unsubmitted preSuspOrd1: settle-internal MUST fail closed 410, release hosted hold & Spend Control hold ONCE, zero debit!
      const balBeforeSettle = hostedLedger.getOwnerBalances(buyer1MainnetDid);
      assert.equal(balBeforeSettle.heldAtomic, '3000000', 'All three synthetic holds active before settle');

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
      assert.equal(balAfterSettle.heldAtomic, '2000000', 'Release only the proven-unsubmitted hold and preserve both uncertain holds');
      assert.equal(balAfterSettle.availableAtomic, '18000000', 'Buyer balance MUST NOT be debited for proven-unsubmitted suspended order');

      // Verify submitted/uncertain order #2 still preserves its txHash and status!
      const ord2StatusRes = await fetch(
        `${base1}/api/v1/spend-control/orders/${encodeURIComponent(preSuspOrd2.orderId)}`,
        { headers: { authorization: `Bearer ${buyer1Tok}` } },
      );
      assert.equal(ord2StatusRes.status, 200);
      const ord2Json = (await ord2StatusRes.json()) as { order: { status: string; submissionAttempt?: { txHash?: string } } };
      assert.equal(ord2Json.order.status, 'submitted');
      assert.equal(ord2Json.order.submissionAttempt?.txHash, txHash2);

      const dueBefore = hostedLedger.getSellerPayableAtomic(sellerAMainnetDid);
      const resumed = await fetch(base1 + '/api/v1/hosted-balance/orders/' + encodeURIComponent(interruptedId) + '/settle-internal', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + buyer1Tok },
        body: '{}',
      });
      const afterRetry = hostedLedger.getOwnerBalances(buyer1MainnetDid);
      if (![202, 409, 410].includes(resumed.status) ||
          hostedLedger.getSellerPayableAtomic(sellerAMainnetDid) !== dueBefore ||
          afterRetry.heldAtomic !== balAfterSettle.heldAtomic || afterRetry.availableAtomic !== balAfterSettle.availableAtomic) {
        reviewFailures.push('Interrupted submission created a first payable or changed an uncertain hold during suspension');
      }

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
      // 7. Reinstatement Requires Explicit Offer Review + Preserves Containment + Private Audit Query
      // -----------------------------------------------------------------------
      const reinAuth = await signAdminActionAuth({
        action: 'reinstate',
        targetDid: sellerAMainnetDid,
        expectedRevision: 1,
        caseRef: 'CASE-2026-001',
        reasonCode: 'review_cleared',
      });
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
          actionAuth: reinAuth,
        }),
      });
      assert.equal(reinRes.status, 200);
      const reinJson = (await reinRes.json()) as any;
      assert.equal(reinJson.status, 'active');
      assert.equal(reinJson.revision, 2);
      assert.equal(reinJson.requiresOfferReview, true, 'Reinstatement MUST require explicit post-reinstatement offer approval before relisting');

      // Pre-existing paused, quarantined, and deleted-quarantined services MUST stay locked/deleted!
      assert.equal(x402Store1.getService('svc-seller-a-paused')?.status, 'paused');
      assert.equal(x402Store1.getService('svc-seller-a-quarantined')?.status, 'quarantined');
      assert.equal(x402Store1.getService('svc-seller-a-deleted'), undefined);
      const recreateDeleted = await createSvc(base1, sellerATok, 'svc-seller-a-deleted', 'Recreate Deleted', sellerA.address);
      assert.equal(recreateDeleted.status, 403, 'Deleted quarantined slug lock MUST survive publisher reinstatement');

      // Prior offers MUST NOT auto-relist on reinstatement alone!
      const dirBeforeReview = (await (await fetch(`${base1}/x402/directory.json`)).json()) as { services: Array<{ slug: string }> };
      assert.equal(
        dirBeforeReview.services.some((s) => s.slug === 'svc-seller-a-live'),
        false,
        'Previously live service MUST remain hidden after reinstatement until exact revision is explicitly approved',
      );
      const pkgDetailBeforeReview = await fetch(`${base1}/api/v1/marketplace/packages/seller-a-pack`);
      assert.equal(
        pkgDetailBeforeReview.status,
        404,
        'Previously live package MUST remain hidden after reinstatement until exact revision is explicitly approved',
      );
      const resvBeforeReview = await reserveOrder('idem_before_offer_review', 'svc-seller-a-live', sellerAMainnetDid, sellerA.address);
      assert.equal(resvBeforeReview.status, 410, 'Order reservation MUST fail closed 410 while offer awaits post-reinstatement review');

      // Explicitly approve svc-seller-a-live (exact revision + instanceId + termsDigest bound in signed actionAuth)
      const liveSvcA = x402Store1.getService('svc-seller-a-live');
      assert.ok(liveSvcA, 'svc-seller-a-live must exist');
      const svcRev = liveSvcA.revision ?? 1;
      const svcInstanceId = liveSvcA.listingId;
      const svcTermsDigest = computeX402ServiceTermsDigest(liveSvcA);
      // Missing offerInstanceId / offerTermsDigest MUST be rejected with 400 INVALID_INPUT!
      const missingTermsApprove = await fetch(`${base1}/api/v1/marketplace/admin/publishers/approve-offer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({
          targetDid: sellerAMainnetDid,
          kind: 'service',
          slug: 'svc-seller-a-live',
          offerRevision: svcRev,
          expectedPublisherRevision: 2,
          idempotencyKey: 'idem_approve_svc_a_missing_terms',
          reasonCode: 'offer_reviewed',
          caseRef: 'CASE-2026-001',
          confirmTargetDid: sellerAMainnetDid,
          actionAuth: await signAdminActionAuth({
            action: 'approve_offer',
            targetDid: sellerAMainnetDid,
            expectedRevision: 2,
            caseRef: 'CASE-2026-001',
            reasonCode: 'offer_reviewed',
            offerKind: 'service',
            offerSlug: 'svc-seller-a-live',
            offerRevision: svcRev,
          }),
        }),
      });
      assert.equal(missingTermsApprove.status, 400, 'approve-offer MUST reject requests missing offerInstanceId / offerTermsDigest');
      // Mismatched offerTermsDigest MUST fail closed with 409 OFFER_REVISION_MISMATCH!
      const badDigestApprove = await fetch(`${base1}/api/v1/marketplace/admin/publishers/approve-offer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({
          targetDid: sellerAMainnetDid,
          kind: 'service',
          slug: 'svc-seller-a-live',
          offerRevision: svcRev,
          offerInstanceId: svcInstanceId,
          offerTermsDigest: '0'.repeat(64),
          expectedPublisherRevision: 2,
          idempotencyKey: 'idem_approve_svc_a_bad_digest',
          reasonCode: 'offer_reviewed',
          caseRef: 'CASE-2026-001',
          confirmTargetDid: sellerAMainnetDid,
          actionAuth: await signAdminActionAuth({
            action: 'approve_offer',
            targetDid: sellerAMainnetDid,
            expectedRevision: 2,
            caseRef: 'CASE-2026-001',
            reasonCode: 'offer_reviewed',
            offerKind: 'service',
            offerSlug: 'svc-seller-a-live',
            offerRevision: svcRev,
            offerInstanceId: svcInstanceId,
            offerTermsDigest: '0'.repeat(64),
          }),
        }),
      });
      assert.equal(badDigestApprove.status, 409, 'approve-offer MUST reject mismatched offerTermsDigest with 409');
      // Revision-only signature (body includes live values, signature omits them) MUST be rejected!
      const revOnlySigApprove = await fetch(`${base1}/api/v1/marketplace/admin/publishers/approve-offer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({
          targetDid: sellerAMainnetDid,
          kind: 'service',
          slug: 'svc-seller-a-live',
          offerRevision: svcRev,
          offerInstanceId: svcInstanceId,
          offerTermsDigest: svcTermsDigest,
          expectedPublisherRevision: 2,
          idempotencyKey: 'idem_approve_svc_a_rev_only_sig',
          reasonCode: 'offer_reviewed',
          caseRef: 'CASE-2026-001',
          confirmTargetDid: sellerAMainnetDid,
          actionAuth: await signAdminActionAuth({
            action: 'approve_offer',
            targetDid: sellerAMainnetDid,
            expectedRevision: 2,
            caseRef: 'CASE-2026-001',
            reasonCode: 'offer_reviewed',
            offerKind: 'service',
            offerSlug: 'svc-seller-a-live',
            offerRevision: svcRev,
          }),
        }),
      });
      assert.equal(revOnlySigApprove.status, 403, 'approve-offer MUST reject revision-only admin signatures that did not sign instanceId & termsDigest');

      const approveSvcAuth = await signAdminActionAuth({
        action: 'approve_offer',
        targetDid: sellerAMainnetDid,
        expectedRevision: 2,
        caseRef: 'CASE-2026-001',
        reasonCode: 'offer_reviewed',
        offerKind: 'service',
        offerSlug: 'svc-seller-a-live',
        offerRevision: svcRev,
        offerInstanceId: svcInstanceId,
        offerTermsDigest: svcTermsDigest,
      });
      const approveSvcRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/approve-offer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({
          targetDid: sellerAMainnetDid,
          kind: 'service',
          slug: 'svc-seller-a-live',
          offerRevision: svcRev,
          offerInstanceId: svcInstanceId,
          offerTermsDigest: svcTermsDigest,
          expectedPublisherRevision: 2,
          idempotencyKey: 'idem_approve_svc_a_1',
          reasonCode: 'offer_reviewed',
          caseRef: 'CASE-2026-001',
          confirmTargetDid: sellerAMainnetDid,
          actionAuth: approveSvcAuth,
        }),
      });
      assert.equal(approveSvcRes.status, 200);
      const dirAfterSvcApprove = (await (await fetch(`${base1}/x402/directory.json`)).json()) as { services: Array<{ slug: string }> };
      assert.equal(dirAfterSvcApprove.services.some((s) => s.slug === 'svc-seller-a-live'), true, 'Approved service revision becomes visible');
      assert.equal((await fetch(`${base1}/api/v1/marketplace/packages/seller-a-pack`)).status, 404, 'Unapproved package remains hidden');

      // Retry a previously refused order once the listing is active again.
      // A rejected HTTP response alone cannot establish that the journal stayed unchanged.
      const buyerBeforeRetry = hostedLedger.getOwnerBalances(buyer1MainnetDid);
      const sellerBeforeRetry = hostedLedger.getSellerPayableAtomic(sellerAMainnetDid);
      assert.equal(hostedLedger.getCommittedOrderDebit(preSuspOrd1.orderId), null);
      const terminalRetry = await fetch(
        base1 + '/api/v1/hosted-balance/orders/' + encodeURIComponent(preSuspOrd1.orderId) + '/settle-internal',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + buyer1Tok },
          body: '{}',
        },
      );
      await terminalRetry.text();
      const buyerAfterRetry = hostedLedger.getOwnerBalances(buyer1MainnetDid);
      if (terminalRetry.ok || hostedLedger.getCommittedOrderDebit(preSuspOrd1.orderId) ||
          buyerBeforeRetry.availableAtomic !== buyerAfterRetry.availableAtomic ||
          buyerBeforeRetry.heldAtomic !== buyerAfterRetry.heldAtomic ||
          sellerBeforeRetry !== hostedLedger.getSellerPayableAtomic(sellerAMainnetDid)) {
        reviewFailures.push('A failed-before-submit retry must never create an internal payment or change balances');
      }

      // The seller is eligible again. Both original submitted orders are still unpaid.
      // A submission marker is not proof of a debit and a recorded chain hash needs reconciliation.
      const postAsTestBuyer = async (path: string) => {
        const response = await fetch(base1 + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + buyer1Tok },
          body: '{}',
        });
        await response.text();
        return response.status;
      };
      const assertNoNewSettlement = async (orderId: string, label: string) => {
        assert.equal(hostedLedger.getCommittedOrderDebit(orderId), null, label + ' needs an unpaid order');
        const before = hostedLedger.getOwnerBalances(buyer1MainnetDid);
        const due = hostedLedger.getSellerPayableAtomic(sellerAMainnetDid);
        const status = await postAsTestBuyer('/api/v1/hosted-balance/orders/' + encodeURIComponent(orderId) + '/settle-internal');
        const after = hostedLedger.getOwnerBalances(buyer1MainnetDid);
        if (![202, 403, 409, 423].includes(status) || hostedLedger.getCommittedOrderDebit(orderId) ||
            before.heldAtomic !== after.heldAtomic || before.availableAtomic !== after.availableAtomic ||
            due !== hostedLedger.getSellerPayableAtomic(sellerAMainnetDid)) {
          reviewFailures.push(label + ' must preserve the uncertain hold without a first internal debit (HTTP ' + status + ')');
        }
      };
      const policyPath = '/api/v1/spend-control/budgets/' + encodeURIComponent(budgetPolicy.budgetId);
      assert.equal(await postAsTestBuyer(policyPath + '/freeze'), 200);
      try {
        await assertNoNewSettlement(interruptedId, 'Owner freeze after submit');
      } finally {
        assert.equal(await postAsTestBuyer(policyPath + '/unfreeze'), 200);
      }
      await assertNoNewSettlement(preSuspOrd2.orderId, 'Submitted order with unresolved transaction hash');

      // Control for the opposite direction. Model the local journal commit before freeze
      // with the same synthetic amount as the original reservation. Recovery remains free.
      const recordedDebit = hostedLedger.debitForHostedOrder({
        ownerDid: buyer1MainnetDid, sellerDid: sellerAMainnetDid, orderId: interruptedId,
        amountAtomic: '1000000',
      });
      const committedBuyer = hostedLedger.getOwnerBalances(buyer1MainnetDid);
      const committedPayable = hostedLedger.getSellerPayableAtomic(sellerAMainnetDid);
      assert.equal(await postAsTestBuyer(policyPath + '/freeze'), 200);
      try {
        for (let retry = 0; retry < 2; retry++) {
          assert.equal(await postAsTestBuyer('/api/v1/hosted-balance/orders/' + encodeURIComponent(interruptedId) + '/settle-internal'),
            200, 'A freeze must allow reconciliation of an existing matching debit');
          assert.equal(hostedLedger.getCommittedOrderDebit(interruptedId)?.internalPaymentId, recordedDebit.internalPaymentId);
          assert.equal(hostedLedger.getSellerPayableAtomic(sellerAMainnetDid), committedPayable);
          const reconciledBuyer = hostedLedger.getOwnerBalances(buyer1MainnetDid);
          assert.equal(reconciledBuyer.heldAtomic, committedBuyer.heldAtomic);
          assert.equal(reconciledBuyer.availableAtomic, committedBuyer.availableAtomic);
        }
      } finally {
        assert.equal(await postAsTestBuyer(policyPath + '/unfreeze'), 200);
      }

      // Explicitly approve seller-a-pack (revision 1 + instanceId + termsDigest) -> package becomes visible again (temporary suspension did NOT revoke keys!)
      const livePkgA = registry1.getPackage('seller-a-pack', { includeSuspended: true });
      assert.ok(livePkgA, 'seller-a-pack must exist in registry');
      const pkgInstanceId = livePkgA.listing.listingId;
      const pkgTermsDigest = computeMarketplacePackageTermsDigest(livePkgA.listing);
      const approvePkgAuth = await signAdminActionAuth({
        action: 'approve_offer',
        targetDid: sellerAMainnetDid,
        expectedRevision: 2,
        caseRef: 'CASE-2026-001',
        reasonCode: 'offer_reviewed',
        offerKind: 'package',
        offerSlug: 'seller-a-pack',
        offerRevision: 1,
        offerInstanceId: pkgInstanceId,
        offerTermsDigest: pkgTermsDigest,
      });
      const approvePkgRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/approve-offer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({
          targetDid: sellerAMainnetDid,
          kind: 'package',
          slug: 'seller-a-pack',
          offerRevision: 1,
          offerInstanceId: pkgInstanceId,
          offerTermsDigest: pkgTermsDigest,
          expectedPublisherRevision: 2,
          idempotencyKey: 'idem_approve_pkg_a_1',
          reasonCode: 'offer_reviewed',
          caseRef: 'CASE-2026-001',
          confirmTargetDid: sellerAMainnetDid,
          actionAuth: approvePkgAuth,
        }),
      });
      assert.equal(approvePkgRes.status, 200);
      const pkgDetailAfter = await fetch(`${base1}/api/v1/marketplace/packages/seller-a-pack`);
      assert.equal(pkgDetailAfter.status, 200, 'Approved reinstated publisher package must be visible again without permanent key revocation');

      // Package delete + recreate under the same slug MUST allocate a higher monotonic revision + new listingId
      // across workers & restarts and MUST NOT inherit the deleted package's prior approval!
      const unpubPkg = registry1.unpublishPackage('seller-a-pack', sellerAMainnetDid);
      assert.equal(unpubPkg.ok, true);
      // Verify a fresh Worker B registry reloading from disk sees persisted slugGenerations and allocates revision 2!
      const registryRestarted = new LiveMarketplaceRegistry({
        persistPath: registryPersistPath,
        verifyPublisherIdentity: ({ publisherDid }) => verifiedPubs.has(publisherDid),
      });
      const repubViaWorkerB = await registryRestarted.publish({
        publisherDid: sellerAMainnetDid,
        manifest: pkgManifestA,
        artifactContent: pkgArtifactA,
      });
      assert.equal(repubViaWorkerB.status, 201);
      assert.equal(
        repubViaWorkerB.listing?.revision,
        2,
        'Restarted/sibling registry worker MUST persist slugGenerations across restarts and allocate revision 2 (never reusing 1)',
      );
      assert.notEqual(
        repubViaWorkerB.listing?.listingId,
        pkgInstanceId,
        'Recreated package after unpublish MUST receive a fresh listingId',
      );
      assert.equal(
        (await fetch(`${base1}/api/v1/marketplace/packages/seller-a-pack`)).status,
        404,
        'Recreated package after unpublish MUST NOT inherit prior incarnation approval',
      );

      // approve-offer MUST reject non-existent offers (404) and offers owned by a different publisher (403)!
      const missingOfferAuth = await signAdminActionAuth({
        action: 'approve_offer',
        targetDid: sellerAMainnetDid,
        expectedRevision: 2,
        caseRef: 'CASE-2026-001',
        reasonCode: 'offer_reviewed',
        offerKind: 'service',
        offerSlug: 'svc-does-not-exist',
        offerRevision: 1,
        offerInstanceId: 'svc_nonexistent_1',
        offerTermsDigest: '1'.repeat(64),
      });
      const missingOfferRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/approve-offer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({
          targetDid: sellerAMainnetDid,
          kind: 'service',
          slug: 'svc-does-not-exist',
          offerRevision: 1,
          offerInstanceId: 'svc_nonexistent_1',
          offerTermsDigest: '1'.repeat(64),
          expectedPublisherRevision: 2,
          idempotencyKey: 'idem_approve_missing_1',
          reasonCode: 'offer_reviewed',
          caseRef: 'CASE-2026-001',
          confirmTargetDid: sellerAMainnetDid,
          actionAuth: missingOfferAuth,
        }),
      });
      assert.equal(missingOfferRes.status, 404, 'approve-offer MUST reject non-existent offers with 404');

      const liveSvcB = x402Store1.getService('svc-seller-b-live');
      assert.ok(liveSvcB, 'svc-seller-b-live must exist');
      const foreignOfferAuth = await signAdminActionAuth({
        action: 'approve_offer',
        targetDid: sellerAMainnetDid,
        expectedRevision: 2,
        caseRef: 'CASE-2026-001',
        reasonCode: 'offer_reviewed',
        offerKind: 'service',
        offerSlug: 'svc-seller-b-live',
        offerRevision: 1,
        offerInstanceId: liveSvcB.listingId,
        offerTermsDigest: computeX402ServiceTermsDigest(liveSvcB),
      });
      const foreignOfferRes = await fetch(`${base1}/api/v1/marketplace/admin/publishers/approve-offer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({
          targetDid: sellerAMainnetDid,
          kind: 'service',
          slug: 'svc-seller-b-live',
          offerRevision: 1,
          offerInstanceId: liveSvcB.listingId,
          offerTermsDigest: computeX402ServiceTermsDigest(liveSvcB),
          expectedPublisherRevision: 2,
          idempotencyKey: 'idem_approve_foreign_1',
          reasonCode: 'offer_reviewed',
          caseRef: 'CASE-2026-001',
          confirmTargetDid: sellerAMainnetDid,
          actionAuth: foreignOfferAuth,
        }),
      });
      assert.equal(foreignOfferRes.status, 403, 'approve-offer MUST reject offers owned by a different publisher with 403');

      // Restricted caseRef MUST be rejected in URL query strings, and searchable via POST body!
      const badQueryRes = await fetch(`${base1}/api/v1/marketplace/admin/publisher-events?caseRef=CASE-2026-001`, {
        headers: { authorization: `Bearer ${adminTok}` },
      });
      assert.equal(badQueryRes.status, 400, 'caseRef in GET query string MUST be refused 400');
      assert.equal(((await badQueryRes.json()) as any).code, 'SENSITIVE_QUERY_PARAM_FORBIDDEN');

      const postQueryRes = await fetch(`${base1}/api/v1/marketplace/admin/publisher-events/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
        body: JSON.stringify({ caseRef: 'CASE-2026-001', limit: 20 }),
      });
      assert.equal(postQueryRes.status, 200, 'POST /publisher-events/query must support private caseRef filtering');
      const postQueryJson = (await postQueryRes.json()) as any;
      assert.ok(postQueryJson.events.some((e: any) => e.eventType === 'publisher_suspended'));
      assert.ok(postQueryJson.events.some((e: any) => e.eventType === 'offer_relist_approved'));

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

      // 7b. Impact Preview Pagination Completeness (>100 newer services MUST NOT hide Seller A's older service!)
      const bigStore = new X402ServiceMarketplaceStore({ seedDefaults: false });
      bigStore.publishService({
        publisherDid: sellerAMainnetDid,
        mode: 'create',
        slug: 'svc-seller-a-oldest',
        title: 'Oldest Seller A Service',
        description: 'Must never be dropped by any 100-item cap',
        outputType: 'text/markdown',
        executionMode: 'mcp-tool',
        mcpConnectors: [{ url: 'https://example.invalid/mcp', toolName: 'run' }],
        paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: sellerA.address }],
      });
      for (let i = 0; i < 110; i++) {
        bigStore.publishService({
          publisherDid: sellerBMainnetDid,
          mode: 'create',
          slug: `svc-seller-b-fill-${i}`,
          title: `Filler ${i}`,
          description: 'Filler',
          outputType: 'text/markdown',
          executionMode: 'mcp-tool',
          mcpConnectors: [{ url: 'https://example.invalid/mcp', toolName: 'run' }],
          paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: sellerB.address }],
        });
      }
      const srvBig = await startLobbyServer({
        port: 0,
        store: new InMemoryLobbyStore(undefined, true),
        x402ServiceMarketplace: bigStore,
        moderationDbPath: join(tmpDir, 'mod-big.sqlite'),
        accountInfoSource: adminAccountInfoSource,
      });
      try {
        const bigImpactRes = await fetch(`http://127.0.0.1:${srvBig.port}/api/v1/marketplace/admin/publishers/impact`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
          body: JSON.stringify({ targetDid: sellerAMainnetDid }),
        });
        assert.equal(bigImpactRes.status, 200);
        const bigImpactJson = (await bigImpactRes.json()) as any;
        assert.ok(
          bigImpactJson.impact.services.some((s: any) => s.slug === 'svc-seller-a-oldest'),
          'Impact preview MUST find publisher services even when >100 newer services exist',
        );
      } finally {
        await srvBig.close();
      }

      // 7c. CLI Origin-Scoped Credential Isolation (ambient AGENT_OS_SELLER_TOKEN MUST NOT leak to custom registry!)
      const cliManifestPath = join(tmpDir, 'cli-manifest.json');
      const cliArtifactPath = join(tmpDir, 'cli-artifact.md');
      writeFileSync(cliManifestPath, JSON.stringify(pkgManifestA), 'utf8');
      writeFileSync(cliArtifactPath, pkgArtifactA, 'utf8');
      const prevEnvTok = process.env.AGENT_OS_SELLER_TOKEN;
      const prevEnvOrigin = process.env.AGENT_OS_SELLER_TOKEN_ORIGIN;
      try {
        process.env.AGENT_OS_SELLER_TOKEN = 'secret-ambient-seller-token-should-not-leak';
        delete process.env.AGENT_OS_SELLER_TOKEN_ORIGIN;
        let capturedAuthHeader: string | null = null;
        const mockFetch = (async (_url: any, init: any) => {
          const h = (init?.headers ?? {}) as Record<string, string>;
          capturedAuthHeader = h.Authorization ?? h.authorization ?? null;
          return new Response(JSON.stringify({ ok: false, error: 'auth required' }), { status: 401 });
        }) as unknown as typeof fetch;
        await publishMarketplacePackage({
          manifestPath: cliManifestPath,
          artifactPath: cliArtifactPath,
          registryUrl: 'https://untrusted-custom-registry.example.invalid',
          fetchImpl: mockFetch,
        });
        assert.equal(
          capturedAuthHeader,
          null,
          'CLI MUST NOT send ambient AGENT_OS_SELLER_TOKEN to a non-matching custom registry origin',
        );
        const insecureRes = await publishMarketplacePackage({
          manifestPath: cliManifestPath,
          artifactPath: cliArtifactPath,
          registryUrl: 'http://remote-plaintext.example.invalid',
          fetchImpl: mockFetch,
        });
        assert.equal(insecureRes.body.code, 'INSECURE_REGISTRY_ORIGIN', 'CLI MUST reject plaintext HTTP non-loopback registries');
      } finally {
        if (prevEnvTok === undefined) delete process.env.AGENT_OS_SELLER_TOKEN;
        else process.env.AGENT_OS_SELLER_TOKEN = prevEnvTok;
        if (prevEnvOrigin === undefined) delete process.env.AGENT_OS_SELLER_TOKEN_ORIGIN;
        else process.env.AGENT_OS_SELLER_TOKEN_ORIGIN = prevEnvOrigin;
      }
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
      accountInfoSource: adminAccountInfoSource,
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

    // -----------------------------------------------------------------------
    // 9. Cross-Process SQLite Lock Barrier (Both Commit Orders) + Backup/Restore & Live-Replace Hardening
    // -----------------------------------------------------------------------
    {
      const barrierDir = join(tmpDir, 'cross-proc-barrier');
      const barrierDb = join(barrierDir, 'mod-barrier.sqlite');
      const readyFlag = join(barrierDir, 'child-locked.flag');
      const parentStore = new PublisherModerationStore({ dbPath: barrierDb });
      const sellerX = makeAddress(211).address;
      const sellerXDid = `did:ccd:mainnet:${sellerX}`;
      const payerX = makeAddress(212).address;
      const ownerXDid = `did:ccd:mainnet:${payerX}`;
      try {
        // Verify private POSIX permissions on DB + WAL + SHM + sentinel (0o600, no group/world bits)
        if (process.platform !== 'win32') {
          for (const p of [barrierDb, `${barrierDb}-wal`, `${barrierDb}-shm`, `${barrierDb}.initialized`]) {
            if (existsSync(p)) {
              const mode = statSync(p).mode & 0o777;
              assert.equal(mode & 0o077, 0, `Moderation storage file ${p} MUST NOT have group/world permissions (got 0o${mode.toString(8)})`);
            }
          }
        }

        // Seed a service + paid pending delivery before racing two OS processes!
        const barrierMerchant = new X402ServiceMarketplaceStore({
          persistPath: join(barrierDir, 'barrier-services.json'),
          seedDefaults: false,
          publisherModerationPolicy: parentStore,
        });
        barrierMerchant.publishService({
          publisherDid: sellerXDid,
          mode: 'create',
          slug: 'barrier-svc-1',
          title: 'Barrier Test Service',
          description: 'Cross-process serialization fixture',
          outputType: 'text/markdown',
          executionMode: 'mcp-tool',
          mcpConnectors: [{ url: 'https://example.invalid/mcp', toolName: 'run' }],
          paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: sellerX }],
        });
        const bPayId = 'pi_barrier_0001';
        const bTx = 'b'.repeat(64);
        const bLookup = { paymentIdentifier: bPayId, txHash: bTx, network: 'ccd:mainnet', ownerScope: ownerXDid };
        barrierMerchant.verifyAndConsumePayment(
          'barrier-svc-1',
          {
            paymentId: 'pay_barrier_1',
            paymentIdentifier: bPayId,
            network: 'ccd:mainnet',
            asset: 'CCD',
            payTo: sellerX,
            amountDisplay: '1',
            payer: payerX,
            txHash: bTx,
          },
          { ownerDid: ownerXDid, paymentIdentifier: bPayId, originalInput: { prompt: 'barrier' } },
        );

        // Order B: Child OS process holds SQLite BEGIN IMMEDIATE lock while parent calls withSerializedCheck ->
        // proves true cross-process SQLite mutual exclusion across OS processes!
        const childA = spawn(process.execPath, ['-e', `
          const { DatabaseSync } = require('node:sqlite');
          const { writeFileSync, existsSync } = require('node:fs');
          const db = new DatabaseSync(${JSON.stringify(barrierDb)});
          db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
          writeFileSync(${JSON.stringify(readyFlag)}, 'locked');
          const start = Date.now();
          while (Date.now() - start < 220) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          }
          db.exec('COMMIT;');
          db.close();
        `], { stdio: 'pipe' });
        const waitStart = Date.now();
        while (!existsSync(readyFlag) && Date.now() - waitStart < 3000) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(existsSync(readyFlag), true, 'Child OS process must acquire SQLite BEGIN IMMEDIATE lock first');
        // Now call withSerializedCheck in parent while child holds BEGIN IMMEDIATE — parent MUST wait until child commits!
        const tBeforeParentLock = Date.now();
        const serialRes = parentStore.withSerializedCheck(
          sellerXDid,
          (chk) => {
            assert.equal(chk.suspended, false);
            return 'parent_after_child_commit';
          },
          { operation: 'barrier.order_b', resourceId: 'barrier-svc-1' },
        );
        const waitedMs = Date.now() - tBeforeParentLock;
        const childExitCode = await new Promise<number | null>((resolve) => childA.on('close', resolve));
        assert.equal(childExitCode, 0, 'Child SQLite lock holder must exit cleanly');
        assert.equal(serialRes, 'parent_after_child_commit');
        assert.ok(waitedMs >= 100, `Parent withSerializedCheck MUST block on cross-process SQLite BEGIN IMMEDIATE lock (waited ${waitedMs}ms)`);

        // Now suspend Seller X in a second store handle (Order A: suspension commits before parent claim & publish),
        // then verify parent's serialized claim returns reconciliation_required with ZERO in_flight write and publish fails 403!
        const writer2 = new PublisherModerationStore({ dbPath: barrierDb });
        try {
          const sRes = writer2.suspendPublisher({
            actorDid: adminMainnetDid,
            targetDid: sellerXDid,
            confirmTargetDid: sellerXDid,
            expectedRevision: 0,
            idempotencyKey: 'idem_barrier_susp_1',
            reasonCode: 'barrier_test',
            caseRef: 'CASE-BARRIER-1',
          });
          assert.equal(sRes.ok, true);
        } finally {
          writer2.close();
        }
        const blockedClaim = barrierMerchant.claimPendingProviderDispatch('barrier-svc-1', bLookup, {
          attemptClaimId: 'att_barrier_1',
          fallbackOperationKey: 'op_barrier_1',
        });
        assert.equal(blockedClaim.outcome, 'reconciliation_required', 'Suspension-first order MUST yield reconciliation_required');
        const reloadedPending = new X402ServiceMarketplaceStore({
          persistPath: join(barrierDir, 'barrier-services.json'),
          seedDefaults: false,
        }).getPendingDeliveryByLookup('barrier-svc-1', bLookup);
        assert.ok(reloadedPending && reloadedPending.providerStatus !== 'in_flight', 'Suspension-first MUST NOT write in_flight claim');

        // Matched backup/restore test: copy DB + sentinel -> clean restore preserves suspension!
        const backupDb = join(barrierDir, 'restored-mod.sqlite');
        parentStore.close();
        copyFileSync(barrierDb, backupDb);
        copyFileSync(`${barrierDb}.initialized`, `${backupDb}.initialized`);
        const restoredStore = new PublisherModerationStore({ dbPath: backupDb });
        try {
          assert.equal(restoredStore.isAvailable(), true, 'Matched online backup restore with matching storeId MUST open cleanly');
          assert.equal(restoredStore.checkPublisher(sellerXDid).suspended, true, 'Matched restore MUST preserve suspension');
        } finally {
          restoredStore.close();
        }

        // Mismatched sentinel storeId MUST fail closed with sanitized error (no file paths leaked!)
        writeFileSync(`${backupDb}.initialized`, JSON.stringify({ storeId: 'wrong-store-id-0000' }), 'utf8');
        const mismatchedStore = new PublisherModerationStore({ dbPath: backupDb });
        try {
          assert.equal(mismatchedStore.isAvailable(), false, 'Sentinel storeId mismatch MUST fail closed');
          const errText = mismatchedStore.getUnavailableError() || '';
          assert.equal(errText.includes(tmpDir), false, 'Sanitized unavailability message MUST NOT leak filesystem paths');
        } finally {
          mismatchedStore.close();
        }

        // Live file replacement underneath an open worker on POSIX MUST fail closed immediately!
        if (process.platform !== 'win32') {
          const liveReplaceDb = join(barrierDir, 'live-replace.sqlite');
          const liveWorker = new PublisherModerationStore({ dbPath: liveReplaceDb });
          try {
            assert.equal(liveWorker.isAvailable(), true);
            const replacementDb = join(barrierDir, 'replacement.sqlite');
            const repl = new PublisherModerationStore({ dbPath: replacementDb });
            repl.close();
            unlinkSync(liveReplaceDb);
            copyFileSync(replacementDb, liveReplaceDb);
            assert.equal(liveWorker.isAvailable(), false, 'Live file replacement underneath open worker MUST fail closed');
          } finally {
            liveWorker.close();
          }
        }
      } finally {
        parentStore.close();
      }
    }

    // -------------------------------------------------------------------------
    // 10. PR #655 Acceptance Suite:
    //   A) Cross-worker package review on Worker A -> approval on Worker B with replaced
    //      content at the same slug & numeric revision MUST fail closed (409)!
    //   B) Independent writer freezing/revoking budget DURING final seller readiness lookup
    //      on BOTH `/settle-internal` AND production `HostedTaskRunner` (wired guard)
    //      MUST create ZERO debits, ZERO payables, ZERO provider calls, and preserve holds!
    //   C) Policy replacement (v1 -> v2) and expired quote (injected clock +601s vs 600s)
    //      after submit MUST block first debit while preserving uncertain holds!
    //   D) Buyer-intent binding: delete + recreate service with SAME slug, price, network,
    //      asset, payee, but DIFFERENT lobby & title MUST block first debit and require
    //      a fresh quote!
    // -------------------------------------------------------------------------
    {
      const accDir = mkdtempSync(join(tmpDir, 'acc-655-'));
      // (A) Cross-worker package approval with same slug & revision 1 but different content on Worker B:
      {
        const cwModDb = join(accDir, 'cw-mod.sqlite');
        const cwKeyPair = generateKeyPairSync('ed25519');
        const cwArtifactA = [
          '---',
          'schema_version: "1.1.0"',
          'name: "cw-pack"',
          'title: "Worker A Safe Pack"',
          'description: "Reviewed on Worker A."',
          'category: "Testing"',
          '---',
          '# Worker A Pack',
          'Clean markdown content reviewed on Worker A.',
        ].join('\n');
        const { manifest: cwManifestA } = signMarketplaceManifest({
          packageId: 'cw-pack',
          kind: 'skill',
          version: '1.0.0',
          title: 'Worker A Safe Pack',
          description: 'Reviewed on Worker A.',
          publisherDid: sellerAMainnetDid,
          artifactContent: cwArtifactA,
          privateKey: cwKeyPair.privateKey,
        });
        const cwArtifactB = [
          '---',
          'schema_version: "1.1.0"',
          'name: "cw-pack"',
          'title: "Worker B Swapped Pack"',
          'description: "Different content at same slug and revision 1."',
          'category: "Testing"',
          '---',
          '# Worker B Swapped Pack',
          'Different body on Worker B at revision 1.',
        ].join('\n');
        const { manifest: cwManifestB } = signMarketplaceManifest({
          packageId: 'cw-pack',
          kind: 'skill',
          version: '1.0.0',
          title: 'Worker B Swapped Pack',
          description: 'Different content at same slug and revision 1.',
          publisherDid: sellerAMainnetDid,
          artifactContent: cwArtifactB,
          privateKey: cwKeyPair.privateKey,
        });

        const cwRegA = new LiveMarketplaceRegistry({
          persistPath: join(accDir, 'cw-reg-a.json'),
          verifyPublisherIdentity: ({ publisherDid }) => publisherDid === sellerAMainnetDid,
        });
        const cwRegB = new LiveMarketplaceRegistry({
          persistPath: join(accDir, 'cw-reg-b.json'),
          verifyPublisherIdentity: ({ publisherDid }) => publisherDid === sellerAMainnetDid,
        });
        const pubA = await cwRegA.publish({ publisherDid: sellerAMainnetDid, manifest: cwManifestA, artifactContent: cwArtifactA });
        const pubB = await cwRegB.publish({ publisherDid: sellerAMainnetDid, manifest: cwManifestB, artifactContent: cwArtifactB });
        assert.equal(pubA.ok && pubA.listing?.revision === 1, true);
        assert.equal(pubB.ok && pubB.listing?.revision === 1, true);
        assert.notEqual(pubA.listing!.listingId, pubB.listing!.listingId);

        const cwModStore = new PublisherModerationStore({ dbPath: cwModDb });
        assert.equal(
          cwModStore.suspendPublisher({
            actorDid: adminMainnetDid,
            targetDid: sellerAMainnetDid,
            confirmTargetDid: sellerAMainnetDid,
            expectedRevision: 0,
            idempotencyKey: 'cw_susp_1',
            reasonCode: 'review_cw',
            caseRef: 'CASE-CW-1',
          }).ok,
          true,
        );
        assert.equal(
          cwModStore.reinstatePublisher({
            actorDid: adminMainnetDid,
            targetDid: sellerAMainnetDid,
            confirmTargetDid: sellerAMainnetDid,
            expectedRevision: 1,
            idempotencyKey: 'cw_rein_1',
            reasonCode: 'review_cw_done',
            caseRef: 'CASE-CW-1',
          }).ok,
          true,
        );
        cwModStore.close();

        const cwSrvB = await startLobbyServer({
          port: 0,
          store: new InMemoryLobbyStore(join(accDir, 'cw-lobby-b.json'), true),
          x402ServiceMarketplace: new X402ServiceMarketplaceStore({ seedDefaults: false }),
          marketplaceRegistry: cwRegB,
          moderationDbPath: cwModDb,
          accountInfoSource: adminAccountInfoSource,
        });
        try {
          const reviewedDigestA = computeMarketplacePackageTermsDigest(pubA.listing!);
          const reviewedInstA = pubA.listing!.listingId;
          const cwAuth = await signAdminActionAuth({
            action: 'approve_offer',
            targetDid: sellerAMainnetDid,
            expectedRevision: 2,
            caseRef: 'CASE-CW-1',
            reasonCode: 'cw_approve',
            offerKind: 'package',
            offerSlug: 'cw-pack',
            offerRevision: 1,
            offerInstanceId: reviewedInstA,
            offerTermsDigest: reviewedDigestA,
          });
          const cwApproveRes = await fetch(`http://127.0.0.1:${cwSrvB.port}/api/v1/marketplace/admin/publishers/approve-offer`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTok}` },
            body: JSON.stringify({
              targetDid: sellerAMainnetDid,
              kind: 'package',
              slug: 'cw-pack',
              offerRevision: 1,
              offerInstanceId: reviewedInstA,
              offerTermsDigest: reviewedDigestA,
              expectedPublisherRevision: 2,
              idempotencyKey: 'cw_approve_mismatch_1',
              reasonCode: 'cw_approve',
              caseRef: 'CASE-CW-1',
              confirmTargetDid: sellerAMainnetDid,
              actionAuth: cwAuth,
            }),
          });
          assert.equal(
            cwApproveRes.status,
            409,
            'Reviewing package on Worker A and approving against Worker B with different content at same slug/revision MUST fail closed 409',
          );
          const cwPkgCheck = await fetch(`http://127.0.0.1:${cwSrvB.port}/api/v1/marketplace/packages/cw-pack`);
          assert.equal(cwPkgCheck.status, 404, 'Unapproved swapped package on Worker B MUST remain hidden');
        } finally {
          await cwSrvB.close();
        }
      }

      // (B) + (C) + (D): First-debit owner control (concurrent independent writer freeze/revocation,
      //     policy replacement, injected-clock quote expiry, buyer-intent delete+recreate swap):
      {
        let fakeNowMs = Date.now();
        const accOrdersPath = join(accDir, 'acc-orders.sqlite');
        const accLedgerPath = join(accDir, 'acc-ledger.sqlite');
        const accServicesPath = join(accDir, 'acc-services.json');
        const accModPath = join(accDir, 'acc-mod.sqlite');
        const accLobbyStore = new InMemoryLobbyStore(join(accDir, 'acc-lobby.json'), true);
        const accLobbyA = 'lby_acc_seller_a';
        const accLobbyB = 'lby_acc_seller_b';
        const { setProviderKey } = await import('../../packages/lobby-server/src/providers/key-custody.js');
        for (const [lid, name] of [
          [accLobbyA, 'Seller Lobby A'],
          [accLobbyB, 'Seller Lobby B'],
        ] as const) {
          await accLobbyStore.createLobby({
            lobby_id: lid,
            org_id: `org_${lid}`,
            name,
            status: 'active',
            visibility: 'private',
            join_policy: 'none',
            connected_agent_ids: [],
            message_seq: 0,
            created_at: new Date(fakeNowMs).toISOString(),
            updated_at: new Date(fakeNowMs).toISOString(),
            created_by: sellerAMainnetDid,
          });
          await setProviderKey(accLobbyStore, {
            lobbyId: lid,
            provider: 'openai',
            apiKey: 'sk-acc-synthetic-key-1234',
            identityRef: sellerAMainnetDid,
          });
        }

        const accX402 = new X402ServiceMarketplaceStore({ persistPath: accServicesPath, seedDefaults: false });
        const accOriginalSvc = accX402.publishService({
          slug: 'acc-live-svc',
          title: 'Original Verified Service',
          description: 'Original buyer-reviewed service',
          publisherDid: sellerAMainnetDid,
          lobbyId: accLobbyA,
          provider: 'openai',
          executionMode: 'lobby-api',
          modelId: 'gpt-5-mini',
          backendReady: true,
          status: 'active',
          outputType: 'text/markdown',
          paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: sellerA.address }],
        });

        const accEngine = new AuthoritativeOrderEngine({
          persistPath: accOrdersPath,
          nowMs: () => fakeNowMs,
          requireCryptographicVerification: false,
        });
        const accIndependentWriter = new AuthoritativeOrderEngine({
          persistPath: accOrdersPath,
          nowMs: () => fakeNowMs,
          requireCryptographicVerification: false,
        });
        const accWorker = new HostedTreasuryWorker({
          enabled: true,
          network: 'ccd:mainnet',
          treasuryAddress: treasuryAddr.address,
          persistPath: accLedgerPath,
          storageBackend: 'sqlite',
        });
        accWorker.ledger.creditFinalizedDeposit({
          ownerDid: buyer1MainnetDid,
          senderAddress: buyer1.address,
          recipientAddress: treasuryAddr.address,
          amountAtomic: '50000000',
          txHash: 'e'.repeat(64),
          finalizedBlockHeight: 55_770_001n,
          finalized: true,
        });

        const makeAccPolicy = (budgetId: string, version: number, maxPerOrderAtomic = '5000000'): SignedSpendControlPolicy => {
          const payload: SpendControlPolicyPayload = {
            schema: SPEND_CONTROL_POLICY_SCHEMA,
            policyId: `pol_${budgetId}_v${version}`,
            budgetId,
            version,
            ownerDid: buyer1MainnetDid,
            ownerAccountAddress: buyer1.address,
            agentDid: `did:ccd:mainnet:agent:${budgetId}`,
            network: 'ccd:mainnet',
            payerAddress: treasuryAddr.address,
            fundingSource: 'hosted_balance',
            bindingNonce: '0',
            asset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
            feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
            approvalMode: 'auto_within_limits',
            limits: {
              maxPerOrderAtomic,
              maxDailyAtomic: '20000000',
              dailyResetTz: 'UTC',
              maxTotalPolicy: { mode: 'unlimited' },
              maxOrderCountPolicy: { mode: 'unlimited' },
              maxBuyerFeeAtomic: '0',
              autoApproveMaxAtomic: maxPerOrderAtomic,
              usdLimits: { enabled: false },
            },
            sellerScope: { mode: 'explicit_any_verified' },
            serviceScope: { mode: 'explicit_any_for_seller' },
            allowedOperations: ['x402-pay'],
            issuedAt: new Date(fakeNowMs - 60_000).toISOString(),
            expiresAt: new Date(fakeNowMs + 86_400_000).toISOString(),
          };
          return {
            ...payload,
            policyDigest: computeSpendControlPolicyDigest(payload),
            ownerSignature: {
              scheme: 'concordium-ed25519',
              signerRef: buyer1MainnetDid,
              signature: `sig_${budgetId}_v${version}`,
              signedAt: new Date(fakeNowMs).toISOString(),
            },
          };
        };

        const bdgFreezeRace = makeAccPolicy('bdg_acc_freeze_race', 1);
        const bdgRevokeRace = makeAccPolicy('bdg_acc_revoke_race', 1);
        const bdgPolicySwap = makeAccPolicy('bdg_acc_policy_swap', 1);
        const bdgQuoteExp = makeAccPolicy('bdg_acc_quote_exp', 1);
        const bdgBuyerSwap = makeAccPolicy('bdg_acc_buyer_swap', 1);
        for (const p of [bdgFreezeRace, bdgRevokeRace, bdgPolicySwap, bdgQuoteExp, bdgBuyerSwap]) {
          await accEngine.registerOrUpdatePolicy(p);
        }

        // Hook `getProviderKey` on `accLobbyStore` so we deterministically fire an independent-writer
        // SQLite freeze/revocation RIGHT DURING the final async seller-readiness lookup!
        let onNextReadinessLookup: (() => Promise<void>) | null = null;
        const origGetProviderKey = accLobbyStore.getProviderKey.bind(accLobbyStore);
        accLobbyStore.getProviderKey = async (lobbyId: string, provider: string) => {
          const res = await origGetProviderKey(lobbyId, provider);
          if (onNextReadinessLookup) {
            const hook = onNextReadinessLookup;
            onNextReadinessLookup = null;
            await hook();
          }
          return res;
        };

        const prevOrderEnv = process.env.AGENT_OS_ORDER_ENGINE_PATH;
        const prevTasksEnv = process.env.AGENT_OS_HOSTED_TASKS_PATH;
        const accSrv = await startLobbyServer({
          port: 0,
          store: accLobbyStore,
          x402ServiceMarketplace: accX402,
          moderationDbPath: accModPath,
          orderEngine: accEngine,
          hostedTreasuryWorker: accWorker,
          accountInfoSource: adminAccountInfoSource,
        });
        const accBase = `http://127.0.0.1:${accSrv.port}`;
        try {
          const reserveAccOrder = async (budgetId: string, idem: string, quoteTtlMs = 600_000, live = accOriginalSvc) => {
            const r = await fetch(`${accBase}/api/v1/spend-control/orders/reserve`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
              body: JSON.stringify({
                budgetId,
                idempotencyKey: idem,
                requestDigest: `req_${idem}`,
                quote: {
                  network: 'ccd:mainnet',
                  assetId: 'CCD',
                  purchaseAtomic: '1000000',
                  feeAssetId: 'CCD',
                  buyerFeeAtomic: '0',
                  sellerDid: sellerAMainnetDid,
                  sellerOrigin: accBase,
                  serviceSlug: 'acc-live-svc',
                  payeeAddress: sellerA.address,
                  operation: 'x402-pay',
                  quoteExpiresAt: new Date(fakeNowMs + quoteTtlMs).toISOString(),
                },
              }),
            });
            assert.equal(r.status, 200, `reserve ${idem} must succeed`);
            const j = (await r.json()) as { order: { orderId: string; quote: { serviceListingId?: string; serviceTermsDigest?: string } } };
            assert.equal(j.order.quote.serviceListingId, live.listingId, 'Server must bind authoritative serviceListingId on reserve');
            assert.equal(j.order.quote.serviceTermsDigest, computeX402ServiceTermsDigest(live), 'Server must bind authoritative serviceTermsDigest on reserve');
            accWorker.ledger.reserveHostedOrderHold({
              ownerDid: buyer1MainnetDid,
              orderId: j.order.orderId,
              purchaseAtomic: '1000000',
              feeReserveAtomic: '0',
              feePayer: 'operator',
            });
            return j.order.orderId;
          };

          // B1. Independent writer freezes budget DURING final readiness lookup on `/settle-internal`:
          const freezeOrdId = await reserveAccOrder(bdgFreezeRace.budgetId, 'acc_freeze_race_1');
          await accEngine.markSubmitted(freezeOrdId, { attemptId: 'att_freeze_race_1' });
          onNextReadinessLookup = async () => {
            await accIndependentWriter.freezeBudget(bdgFreezeRace.budgetId, 'Independent process owner freeze during readiness');
          };
          const payBeforeB1 = accWorker.ledger.getSellerPayableAtomic(sellerAMainnetDid);
          const balBeforeB1 = accWorker.ledger.getOwnerBalances(buyer1MainnetDid);
          const freezeRaceRes = await fetch(`${accBase}/api/v1/hosted-balance/orders/${encodeURIComponent(freezeOrdId)}/settle-internal`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
            body: '{}',
          });
          assert.equal(freezeRaceRes.status, 202, 'Independent-writer freeze during readiness on /settle-internal MUST pause with 202');
          assert.equal(accWorker.ledger.getCommittedOrderDebit(freezeOrdId), null, 'Zero journal debit when frozen during readiness');
          assert.equal(accWorker.ledger.getSellerPayableAtomic(sellerAMainnetDid), payBeforeB1, 'Zero seller payable delta');
          assert.equal(accWorker.ledger.getOwnerBalances(buyer1MainnetDid).heldAtomic, balBeforeB1.heldAtomic, 'Uncertain hold preserved');

          // B2. Independent writer revokes policy DURING final readiness lookup on `/settle-internal`:
          const revokeOrdId = await reserveAccOrder(bdgRevokeRace.budgetId, 'acc_revoke_race_1');
          await accEngine.markSubmitted(revokeOrdId, { attemptId: 'att_revoke_race_1' });
          onNextReadinessLookup = async () => {
            await accIndependentWriter.revokeBudget(bdgRevokeRace.budgetId);
          };
          const revokeRaceRes = await fetch(`${accBase}/api/v1/hosted-balance/orders/${encodeURIComponent(revokeOrdId)}/settle-internal`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
            body: '{}',
          });
          assert.equal(revokeRaceRes.status, 202, 'Independent-writer revocation during readiness on /settle-internal MUST pause with 202');
          assert.equal(accWorker.ledger.getCommittedOrderDebit(revokeOrdId), null, 'Zero journal debit when revoked during readiness');
          assert.equal(accWorker.ledger.getSellerPayableAtomic(sellerAMainnetDid), payBeforeB1, 'Zero seller payable delta after revocation');

          // B3. Independent writer freezes budget DURING final readiness lookup on production HostedTaskRunner (`/api/v1/hosted-tasks`)!
          const bdgRunnerFreeze = makeAccPolicy('bdg_acc_runner_freeze', 1);
          await accEngine.registerOrUpdatePolicy(bdgRunnerFreeze);
          let readinessCount = 0;
          accLobbyStore.getProviderKey = async (lobbyId: string, provider: string) => {
            const res = await origGetProviderKey(lobbyId, provider);
            readinessCount += 1;
            // 1st lookup = resolveServiceQuote, 2nd lookup = checkBeforeHostedCommit, 3rd lookup = commitGuardedInternalFirstDebit!
            if (readinessCount === 3) {
              await accIndependentWriter.freezeBudget(bdgRunnerFreeze.budgetId, 'Independent process freeze during runner final readiness');
            }
            return res;
          };
          const runnerFreezeRes = await fetch(`${accBase}/api/v1/hosted-tasks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
            body: JSON.stringify({
              budgetId: bdgRunnerFreeze.budgetId,
              agentDid: bdgRunnerFreeze.agentDid,
              serviceSlug: 'acc-live-svc',
              prompt: 'Synthetic runner freeze race test',
              intentId: 'acc_runner_freeze_race_1',
              awaitCompletion: true,
            }),
          });
          accLobbyStore.getProviderKey = origGetProviderKey;
          assert.equal(runnerFreezeRes.status, 201);
          const runnerFreezeJson = (await runnerFreezeRes.json()) as { task: { status: string; orderId?: string } };
          assert.equal(runnerFreezeJson.task.status, 'paused', 'Production HostedTaskRunner MUST pause when independent writer freezes during final readiness');
          assert.ok(runnerFreezeJson.task.orderId);
          assert.equal(accWorker.ledger.getCommittedOrderDebit(runnerFreezeJson.task.orderId!), null, 'Production HostedTaskRunner MUST create zero journal debit when frozen');
          assert.equal(accWorker.ledger.getSellerPayableAtomic(sellerAMainnetDid), payBeforeB1, 'Production HostedTaskRunner MUST create zero seller payable');

          // C1. Policy replacement (v1 -> v2) after submit MUST block first debit:
          const swapPolOrdId = await reserveAccOrder(bdgPolicySwap.budgetId, 'acc_pol_swap_1');
          await accEngine.markSubmitted(swapPolOrdId, { attemptId: 'att_pol_swap_1' });
          await accIndependentWriter.registerOrUpdatePolicy(makeAccPolicy(bdgPolicySwap.budgetId, 2, '4000000'));
          const swapPolRes = await fetch(`${accBase}/api/v1/hosted-balance/orders/${encodeURIComponent(swapPolOrdId)}/settle-internal`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
            body: '{}',
          });
          assert.equal(swapPolRes.status, 202, 'Policy replacement after submit MUST pause first debit with 202');
          assert.equal(((await swapPolRes.json()) as any).code, 'SPEND_POLICY_SUPERSEDED');
          assert.equal(accWorker.ledger.getCommittedOrderDebit(swapPolOrdId), null);

          // C2. Clock advanced 601 seconds against a 600-second quote after submit MUST block first debit:
          const expQuoteOrdId = await reserveAccOrder(bdgQuoteExp.budgetId, 'acc_quote_exp_1', 600_000);
          await accEngine.markSubmitted(expQuoteOrdId, { attemptId: 'att_quote_exp_1' });
          fakeNowMs += 601_000;
          const expQuoteRes = await fetch(`${accBase}/api/v1/hosted-balance/orders/${encodeURIComponent(expQuoteOrdId)}/settle-internal`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
            body: '{}',
          });
          assert.equal(expQuoteRes.status, 202, 'Expired quote after submit (+601s vs 600s) MUST pause first debit with 202');
          assert.equal(((await expQuoteRes.json()) as any).code, 'QUOTE_EXPIRED');
          assert.equal(accWorker.ledger.getCommittedOrderDebit(expQuoteOrdId), null);

          // Recreate the pre-upgrade order shape without inventing a listing ID for historical data.
          const upgradeBudget = makeAccPolicy('bdg_acc_upgrade_unbound', 1);
          await accEngine.registerOrUpdatePolicy(upgradeBudget);
          const available = BigInt(accWorker.ledger.getOwnerBalances(buyer1MainnetDid).availableAtomic);
          const oldQuote = await accEngine.requestOrderReservation({
            budgetId: upgradeBudget.budgetId, idempotencyKey: 'acc_upgrade_old_quote',
            requestDigest: 'req_acc_upgrade_old_quote', buyerAgentDid: upgradeBudget.agentDid,
            connectorId: 'owner-ui', fundingSource: 'hosted_balance',
            payerAvailableAssetAtomic: available, payerAvailableFeeAtomic: available,
            quote: {
              network: 'ccd:mainnet', assetId: 'CCD', feeAssetId: 'CCD', operation: 'x402-pay',
              purchaseAtomic: '1000000', buyerFeeAtomic: '0', sellerDid: sellerAMainnetDid,
              sellerOrigin: accBase, serviceSlug: 'acc-live-svc', payeeAddress: sellerA.address,
              quoteExpiresAt: new Date(fakeNowMs + 600_000).toISOString(),
            },
          });
          assert(oldQuote.ok && oldQuote.order);
          const oldId = oldQuote.order.orderId;
          accWorker.ledger.reserveHostedOrderHold({
            ownerDid: buyer1MainnetDid, orderId: oldId, purchaseAtomic: '1000000',
            feeReserveAtomic: '0', feePayer: 'operator',
          });
          await accEngine.markSubmitted(oldId, { attemptId: 'att_acc_legacy' });

          // D. Buyer-intent binding: delete + recreate service with SAME slug, price, network, asset, payee,
          //    but DIFFERENT lobby and title MUST fail closed on first debit (requiring fresh quote)!
          const buyerSwapOrdId = await reserveAccOrder(bdgBuyerSwap.budgetId, 'acc_buyer_swap_1', 600_000);
          await accEngine.markSubmitted(buyerSwapOrdId, { attemptId: 'att_buyer_swap_1' });
          accX402.deleteService('acc-live-svc', sellerAMainnetDid);
          const recreatedSvc = accX402.publishService({
            slug: 'acc-live-svc',
            title: 'Swapped Title Different Offer',
            description: 'Recreated offer with same price/payee but different lobby & title',
            publisherDid: sellerAMainnetDid,
            lobbyId: accLobbyB,
            provider: 'openai',
            executionMode: 'lobby-api',
            modelId: 'gpt-5-mini',
            backendReady: true,
            status: 'active',
            outputType: 'text/markdown',
            paymentRails: [{ chain: 'ccd:mainnet', asset: 'CCD', amountDisplay: '1', payTo: sellerA.address }],
          });
          assert.notEqual(recreatedSvc.listingId, accOriginalSvc.listingId);
          const buyerSwapRes = await fetch(`${accBase}/api/v1/hosted-balance/orders/${encodeURIComponent(buyerSwapOrdId)}/settle-internal`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer1Tok}` },
            body: '{}',
          });
          assert.equal(
            buyerSwapRes.status,
            202,
            'Delete + recreate with same price/payee but different lobby/title MUST block first debit',
          );
          assert.equal(((await buyerSwapRes.json()) as any).code, 'QUOTE_TERMS_CHANGED');
          assert.equal(accWorker.ledger.getCommittedOrderDebit(buyerSwapOrdId), null, 'Zero debit after listing swap');
          assert.equal(accWorker.ledger.getSellerPayableAtomic(sellerAMainnetDid), payBeforeB1, 'Zero seller payable after listing swap');
          const oldBefore = accWorker.ledger.getOwnerBalances(buyer1MainnetDid);
          const oldResp = await fetch(accBase + '/api/v1/hosted-balance/orders/' + encodeURIComponent(oldId) + '/settle-internal', {
            method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + buyer1Tok }, body: '{}',
          });
          await oldResp.text();
          const oldAfter = accWorker.ledger.getOwnerBalances(buyer1MainnetDid);
          if (![202, 409].includes(oldResp.status) || accWorker.ledger.getCommittedOrderDebit(oldId) ||
              oldAfter.availableAtomic !== oldBefore.availableAtomic || oldAfter.heldAtomic !== oldBefore.heldAtomic) {
            reviewFailures.push('An upgraded unbound order paid a replacement listing');
          }

          // A marker in the order database is not the only place to look for external settlement.
          // Inject a separate ledger state without sending or signing a transaction.
          for (const stage of ['pending', 'broadcasting', 'released'] as const) {
            const policy = makeAccPolicy('bdg_acc_split_' + stage, 1);
            await accEngine.registerOrUpdatePolicy(policy);
            const id = await reserveAccOrder(policy.budgetId, 'acc_split_' + stage, 600_000, recreatedSvc);
            await accEngine.markSubmitted(id, { attemptId: 'att_split_' + stage });
            const ledger = accWorker.ledger;
            if (stage === 'released') {
              ledger.releaseHostedOrderHold(id);
            } else {
              const ext = ledger.queueExternalMerchantPayout({
                orderId: id, ownerDid: buyer1MainnetDid, destinationAddress: sellerA.address,
                amountAtomic: '1000000', reservedFeeAtomic: '0', feePayer: 'operator',
              });
              if (stage === 'broadcasting') {
                ledger.markExternalPayoutBroadcast(ext.payoutId, { nonce: '1', payoutTxHash: 'a'.repeat(64) });
              }
            }
            const before = ledger.getOwnerBalances(buyer1MainnetDid);
            const due = ledger.getSellerPayableAtomic(sellerAMainnetDid);
            const result = await fetch(accBase + '/api/v1/hosted-balance/orders/' + encodeURIComponent(id) + '/settle-internal', {
              method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + buyer1Tok }, body: '{}',
            });
            await result.text();
            const after = ledger.getOwnerBalances(buyer1MainnetDid);
            if (![202, 409].includes(result.status) || ledger.getCommittedOrderDebit(id) ||
                after.availableAtomic !== before.availableAtomic || before.heldAtomic !== after.heldAtomic ||
                due !== ledger.getSellerPayableAtomic(sellerAMainnetDid)) {
              reviewFailures.push('Internal settlement created a payable or changed funds with ledger state ' + stage);
            }
            if (stage === 'released') {
              assert.throws(
                () =>
                  ledger.queueExternalMerchantPayout({
                    orderId: id,
                    ownerDid: buyer1MainnetDid,
                    destinationAddress: sellerA.address,
                    amountAtomic: '1000000',
                    reservedFeeAtomic: '0',
                    feePayer: 'operator',
                  }),
                /HOSTED_PILOT_HOLD_RELEASED/,
                'Reciprocal guard: queueExternalMerchantPayout must refuse released hold',
              );
            }
          }
          // Reciprocal guard: queueing an external payout on an order that already committed an internal debit MUST fail!
          const recipPolicy = makeAccPolicy('bdg_acc_recip_ext', 1);
          await accEngine.registerOrUpdatePolicy(recipPolicy);
          const recipOrdId = await reserveAccOrder(recipPolicy.budgetId, 'acc_recip_ext_1', 600_000, recreatedSvc);
          await accEngine.markSubmitted(recipOrdId, { attemptId: 'att_recip_ext_1' });
          accWorker.ledger.debitForHostedOrder({
            ownerDid: buyer1MainnetDid,
            sellerDid: sellerAMainnetDid,
            orderId: recipOrdId,
            amountAtomic: '1000000',
          });
          assert.throws(
            () =>
              accWorker.ledger.queueExternalMerchantPayout({
                orderId: recipOrdId,
                ownerDid: buyer1MainnetDid,
                destinationAddress: sellerA.address,
                amountAtomic: '1000000',
                reservedFeeAtomic: '0',
                feePayer: 'operator',
              }),
            /HOSTED_PILOT_CONFLICTING_SETTLEMENT/,
            'Reciprocal guard: queueExternalMerchantPayout must refuse order with committed internal debit',
          );
        } finally {
          if (prevOrderEnv === undefined) delete process.env.AGENT_OS_ORDER_ENGINE_PATH;
          else process.env.AGENT_OS_ORDER_ENGINE_PATH = prevOrderEnv;
          if (prevTasksEnv === undefined) delete process.env.AGENT_OS_HOSTED_TASKS_PATH;
          else process.env.AGENT_OS_HOSTED_TASKS_PATH = prevTasksEnv;
          await accSrv.close();
          accIndependentWriter.close();
          accEngine.close();
          accWorker.close();
        }
      }
      console.log('  [PASS] PR #655 Acceptance: cross-worker package approval binding, concurrent freeze/revocation during readiness (handler + runner), policy replacement, quote expiry, and buyer-intent delete+recreate swap all verified');
    }

    assert.deepEqual(reviewFailures, [], 'Publisher moderation boundary checks');
    console.log('  [PASS] All PR A durable publisher suspension, role/network/alias, multi-process CAS, hosted hold-release, paid recovery, workspace marketplace & fail-closed checks passed.');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FAIL verify-publisher-moderation:', err);
  process.exit(1);
});
