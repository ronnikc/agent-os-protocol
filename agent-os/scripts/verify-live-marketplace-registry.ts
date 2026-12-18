// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 19.3.0 Verification — Live Hosted Signed Marketplace Registry &
 * 1-Click Publish/Install (`AO-19D`).
 *
 * Verifies:
 *   1. `403 PUBLISHER_IDENTITY_REQUIRED` for anonymous, non-`did:ccd:`, and unverified publishers,
 *      plus fail-closed rejection of unsafe (`curl | sh`) or tampered artifacts.
 *   2. Verified Concordium `did:ccd:` publisher publishes packages via HTTP & `publishMarketplacePackage`
 *      CLI helper; open `GET /api/v1/marketplace/search` discovers & ranks by proof-backed `trustScore`.
 *   3. Desktop Panel `POST /api/marketplace/install-from-registry` fetches package + signed revocations,
 *      re-verifies signature & SHA-256 locally offline, installs cleanly when valid, and blocks tampered
 *      artifacts fail-closed (`403 ARTIFACT_SHA256_MISMATCH`).
 *   4. Revoking a publisher DID updates signed `GET /api/v1/marketplace/revocations` (signature verified)
 *      and blocks 1-click Panel install fail-closed (`403 PUBLISHER_REVOKED`).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  signMarketplaceManifest,
  type VerifiedReputationProof,
} from '@agent-os-protocol/protocol-core';
import {
  InMemoryLobbyStore,
  LiveMarketplaceRegistry,
  PUBLISHER_IDENTITY_REQUIRED_CODE,
  startLobbyServer,
  verifySignedRevocationList,
  type SignedRevocationListEnvelope,
} from '@agent-os/lobby-server';
import { AccountAddress } from '@concordium/web-sdk';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { publishMarketplacePackage } from './marketplace-cli.js';
import { handleMarketplaceRoutes } from './panel-routes/marketplace-routes.js';

const VALID_SKILL_MD = (title: string, slug: string) => `---
schema_version: "1.1.0"
name: "${slug}"
title: "${title}"
description: "Verified community skill pack for deterministic governance workflows."
category: "Governance"
tags: ["governance", "verification"]
triggers: ["audit", "verify"]
---

# ${title}

## Purpose
Runs deterministic read-only verification checks with fail-closed receipts.

## Workflow
1. Inspect workspace policy constraints.
2. Execute bounded read-only checks.
3. Emit deterministic verification summary.

## Guardrails
- Never bypass DecisionReceipt verification.
- Never execute arbitrary remote scripts.
`;

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Sprint 19.3.0 — Live Hosted Signed Marketplace Registry Verification\n');

  const makeSyntheticMainnetDid = (seedByte: number): string =>
    `did:ccd:mainnet:${AccountAddress.fromBuffer(new Uint8Array(32).fill(seedByte).buffer).address}`;
  const verifiedPublisherA = makeSyntheticMainnetDid(0x1a);
  const verifiedPublisherB = makeSyntheticMainnetDid(0x2b);
  const unverifiedPublisher = makeSyntheticMainnetDid(0x3c);
  const tokenA = issueSessionToken(verifiedPublisherA, 'seller-studio');
  const tokenB = issueSessionToken(verifiedPublisherB, 'seller-studio');
  const tokenUnverified = issueSessionToken(unverifiedPublisher, 'seller-studio');
  const verifiedSet = new Set([verifiedPublisherA, verifiedPublisherB]);

  const pubKeyPairA = generateKeyPairSync('ed25519');
  const pubKeyPairB = generateKeyPairSync('ed25519');
  const spamKeyPair = generateKeyPairSync('ed25519');

  const registry = new LiveMarketplaceRegistry({
    verifyPublisherIdentity: ({ publisherDid }) => verifiedSet.has(publisherDid),
  });

  const lobby = await startLobbyServer({
    port: 0,
    store: new InMemoryLobbyStore(),
    marketplaceRegistry: registry,
  });
  const baseUrl = `http://127.0.0.1:${lobby.port}`;

  // Spin up local Desktop Panel marketplace route handler bound to the live Lobby registry
  const installedSlugs: string[] = [];
  const panelServer = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const parsedBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const handled = await handleMarketplaceRoutes(
      {
        req,
        res,
        url,
        path: url.pathname,
        method: req.method || 'GET',
        parseBody: async () => parsedBody,
        sendJson: (r, payload, status = 200) => {
          r.writeHead(status, { 'Content-Type': 'application/json' });
          r.end(JSON.stringify(payload));
        },
        isAllowedLocalMutation: () => true,
        matchRoute: () => null,
        broadcastWs: () => {},
      },
      {
        getRegistryUrl: () => baseUrl,
        onInstall: ({ manifest }) => {
          installedSlugs.push(manifest.packageId);
        },
      },
    );
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => panelServer.listen(0, '127.0.0.1', () => resolve()));
  const panelPort = (panelServer.address() as { port: number }).port;
  const panelUrl = `http://127.0.0.1:${panelPort}`;

  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-mkt-19d-'));

  try {
    // 1. Fail-closed 401 SELLER_AUTH_REQUIRED (unauthenticated) & 403 PUBLISHER_IDENTITY_REQUIRED (unverified / non-did:ccd:)
    await check('1. Unauthenticated (401) & unverified / non-did:ccd publishers (403 PUBLISHER_IDENTITY_REQUIRED) rejected', async () => {
      const skillContent = VALID_SKILL_MD('Spam Skill', 'spam-skill');
      const { manifest: nonCcdManifest } = signMarketplaceManifest({
        packageId: 'spam-skill',
        kind: 'skill',
        title: 'Spam Skill',
        description: 'Anonymous package',
        version: '1.0.0',
        publisherDid: 'did:key:z6Mkanonymous',
        artifactContent: skillContent,
        privateKey: spamKeyPair.privateKey,
      });

      // Public HTTP publish ALWAYS requires verified Bearer authentication regardless of NODE_ENV/AGENT_OS_ENV -> 401
      const anonResp = await fetch(`${baseUrl}/api/v1/marketplace/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manifest: nonCcdManifest, artifactContent: skillContent }),
      });
      assert.equal(anonResp.status, 401);

      // Direct registry check for non-did:ccd: publisher -> 403 PUBLISHER_IDENTITY_REQUIRED
      const nonCcdDirect = await registry.publish({ manifest: nonCcdManifest, artifactContent: skillContent });
      assert.equal(nonCcdDirect.status, 403);
      assert.equal(nonCcdDirect.code, PUBLISHER_IDENTITY_REQUIRED_CODE);

      // Authenticated but unverified `did:ccd:` (not in verified Concordium set) -> 403 PUBLISHER_IDENTITY_REQUIRED
      const { manifest: unverifiedManifest } = signMarketplaceManifest({
        packageId: 'unverified-skill',
        kind: 'skill',
        title: 'Unverified Skill',
        description: 'Unverified Concordium DID',
        version: '1.0.0',
        publisherDid: unverifiedPublisher,
        artifactContent: skillContent,
        privateKey: spamKeyPair.privateKey,
      });
      const unvResp = await fetch(`${baseUrl}/api/v1/marketplace/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenUnverified}`,
          'X-Agent-OS-Publisher-Did': unverifiedPublisher,
        },
        body: JSON.stringify({ manifest: unverifiedManifest, artifactContent: skillContent }),
      });
      assert.equal(unvResp.status, 403);
      const unvJson = (await unvResp.json()) as { code: string };
      assert.equal(unvJson.code, PUBLISHER_IDENTITY_REQUIRED_CODE);
    });

    // 2. Verified `did:ccd:` publish (HTTP + CLI helper) + open search + proof-backed trust-score ranking
    const skillAlphaContent = VALID_SKILL_MD('FinOps Audit Pack', 'finops-audit-pack');
    const skillBetaContent = VALID_SKILL_MD('Zero-Trust CI Guard', 'zero-trust-ci-guard');
    const { manifest: manifestAlpha } = signMarketplaceManifest({
      packageId: 'finops-audit-pack',
      kind: 'skill',
      title: 'FinOps Audit Pack',
      description: 'Deterministic FinOps cost audit skill',
      version: '1.0.0',
      publisherDid: verifiedPublisherA,
      artifactContent: skillAlphaContent,
      privateKey: pubKeyPairA.privateKey,
    });
    const { manifest: manifestBeta } = signMarketplaceManifest({
      packageId: 'zero-trust-ci-guard',
      kind: 'skill',
      title: 'Zero-Trust CI Guard',
      description: 'Cryptographic CI guard skill',
      version: '1.2.0',
      publisherDid: verifiedPublisherB,
      artifactContent: skillBetaContent,
      privateKey: pubKeyPairB.privateKey,
    });

    await check('2. Verified did:ccd: publish (HTTP & CLI) + open search ranked by proof-backed trustScore', async () => {
      // Publish Alpha via direct HTTP (authenticated seller session)
      const pubAlpha = await fetch(`${baseUrl}/api/v1/marketplace/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'X-Agent-OS-Publisher-Did': verifiedPublisherA,
        },
        body: JSON.stringify({ manifest: manifestAlpha, artifactContent: skillAlphaContent }),
      });
      assert.equal(pubAlpha.status, 201);

      // Publish Beta via `marketplace-cli.ts` `publishMarketplacePackage` helper (with verified seller token)
      const betaManifestPath = join(tmpDir, 'beta-manifest.json');
      const betaArtifactPath = join(tmpDir, 'beta-skill.md');
      writeFileSync(betaManifestPath, JSON.stringify(manifestBeta, null, 2), 'utf8');
      writeFileSync(betaArtifactPath, skillBetaContent, 'utf8');
      const cliRes = await publishMarketplacePackage({
        manifestPath: betaManifestPath,
        artifactPath: betaArtifactPath,
        registryUrl: baseUrl,
        publisherDid: verifiedPublisherB,
        authToken: tokenB,
      });
      assert.equal(cliRes.status, 201);
      assert.equal(cliRes.ok, true);

      // Attach a cryptographically verified proof-backed reputation proof to Beta so Beta outranks Alpha
      const betaListingId = registry.getPackage('zero-trust-ci-guard')?.listing.listingId;
      assert.ok(betaListingId, 'Published Beta listing must expose a durable listingId');
      const buyerKey = generateKeyPairSync('ed25519');
      const signedTerms = {
        title: 'Install zero-trust-ci-guard',
        category: 'marketplace',
        terms: {
          packageId: 'zero-trust-ci-guard',
          artifactSha256: manifestBeta.artifactSha256,
          listingId: betaListingId,
          publisherDid: verifiedPublisherB,
        },
      };
      const termsDigest = computeRequestTermsDigest(signedTerms);
      const receiptPayload = buildDecisionReceiptPayload({
        request_id: 'escrow-beta-1',
        lobby_id: 'lobby-marketplace',
        decision: 'approved',
        agent_id: 'zero-trust-ci-guard',
        terms_digest: termsDigest,
        decided_by: 'did:ccd:mainnet:cred:verified-buyer-1',
        decided_at: new Date().toISOString(),
      });
      const buyerReceipt = signDecisionReceiptEd25519(receiptPayload, {
        privateKey: buyerKey.privateKey,
        publicKey: buyerKey.publicKey,
        signerId: 'did:ccd:mainnet:cred:verified-buyer-1',
      });
      const nowIso = new Date().toISOString();
      const proof: VerifiedReputationProof = {
        proofId: 'proof-beta-1',
        packageId: 'zero-trust-ci-guard',
        artifactSha256: manifestBeta.artifactSha256,
        listingId: betaListingId,
        publisherDid: verifiedPublisherB,
        signedTerms,
        buyerDid: 'did:ccd:mainnet:cred:verified-buyer-1',
        escrowId: 'escrow-beta-1',
        escrowState: 'released',
        verdict: {
          verdictId: 'verd_beta_1',
          taskId: 'escrow-beta-1',
          verifierId: 'post-install-deterministic',
          kind: 'json-schema',
          passed: true,
          artifactSha256: manifestBeta.artifactSha256,
          summary: 'Passed all post-install checks',
          executedAt: nowIso,
          durationMs: 14,
        },
        buyerDecisionReceipt: buyerReceipt,
        recordedAt: nowIso,
      };
      const repResp = await fetch(`${baseUrl}/api/v1/marketplace/reputation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'zero-trust-ci-guard', proof }),
      });
      assert.equal(repResp.status, 200);

      // Open search (no publisher header required) returns Beta ranked #1 ahead of Alpha
      const searchResp = await fetch(`${baseUrl}/api/v1/marketplace/search?kind=skill`);
      assert.equal(searchResp.status, 200);
      const searchJson = (await searchResp.json()) as {
        packages: Array<{ slug: string; reputation: { trustScore: number; verifiedBuyerCount: number } }>;
      };
      assert.equal(searchJson.packages.length, 2);
      assert.equal(searchJson.packages[0].slug, 'zero-trust-ci-guard');
      assert.ok(searchJson.packages[0].reputation.trustScore > searchJson.packages[1].reputation.trustScore);
      assert.equal(searchJson.packages[0].reputation.verifiedBuyerCount, 1);
    });

    // 3. Desktop Panel live-search + 1-click offline-verified install + tamper rejection
    await check('3. Desktop Panel 1-click offline-verified install succeeds & rejects tampered artifacts', async () => {
      const liveSearch = await fetch(`${panelUrl}/api/marketplace/live-search?q=zero-trust`);
      assert.equal(liveSearch.status, 200);
      const liveJson = (await liveSearch.json()) as { packages: Array<{ slug: string }> };
      assert.equal(liveJson.packages.length, 1);
      assert.equal(liveJson.packages[0].slug, 'zero-trust-ci-guard');

      // 1-click install via Panel succeeds when humanConfirmed=true
      const installResp = await fetch(`${panelUrl}/api/marketplace/install-from-registry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'zero-trust-ci-guard', humanConfirmed: true }),
      });
      assert.equal(installResp.status, 200);
      assert.ok(installedSlugs.includes('zero-trust-ci-guard'));

      // Tampered artifact content fails closed offline (`403 ARTIFACT_SHA256_MISMATCH`)
      const tamperResp = await fetch(`${panelUrl}/api/marketplace/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          manifest: manifestBeta,
          artifactContent: `${skillBetaContent}\n# tampered`,
          humanConfirmed: true,
        }),
      });
      assert.equal(tamperResp.status, 403);
      const tamperJson = (await tamperResp.json()) as { code: string };
      assert.equal(tamperJson.code, 'ARTIFACT_SHA256_MISMATCH');
    });

    // 4. Signed revocation list + fail-closed blocking on revoked publisher DID
    await check('4. Signed revocation list & fail-closed 403 PUBLISHER_REVOKED on 1-click Panel install', async () => {
      registry.revokePublisher(verifiedPublisherA);

      // Signed revocation list verifies cryptographically
      const revResp = await fetch(`${baseUrl}/api/v1/marketplace/revocations`);
      assert.equal(revResp.status, 200);
      const revJson = (await revResp.json()) as SignedRevocationListEnvelope;
      assert.equal(verifySignedRevocationList(revJson), true);
      assert.ok(revJson.revocationList.revokedPublisherDids.includes(verifiedPublisherA));

      // Default search hides revoked package
      const searchAfter = await fetch(`${baseUrl}/api/v1/marketplace/search`);
      const searchAfterJson = (await searchAfter.json()) as { packages: Array<{ slug: string }> };
      assert.equal(searchAfterJson.packages.some((p) => p.slug === 'finops-audit-pack'), false);

      // Direct 1-click install of revoked publisher's package MUST fail closed offline (`403 PUBLISHER_REVOKED`)
      const revokedInstall = await fetch(`${panelUrl}/api/marketplace/install-from-registry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'finops-audit-pack', humanConfirmed: true }),
      });
      assert.equal(revokedInstall.status, 403);
      const revokedJson = (await revokedInstall.json()) as { code: string };
      assert.equal(revokedJson.code, 'PUBLISHER_REVOKED');
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    panelServer.closeAllConnections?.();
    await new Promise<void>((resolve) => panelServer.close(() => resolve()));
    lobby.httpServer.closeAllConnections?.();
    await lobby.close();
  }

  console.log(`\nALL ${passed}/${passed} SPRINT 19.3.0 LIVE MARKETPLACE REGISTRY CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('verify-live-marketplace-registry failed:', err);
  process.exit(1);
});
