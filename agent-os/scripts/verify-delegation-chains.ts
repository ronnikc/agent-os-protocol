// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 20.1.0 Verification — Hierarchical Sub-Agent Delegation Chains & Attenuation (`AO-20B`).
 *
 * Verifies:
 *   1. Valid 3-level attenuation chain (Human Root -> Boss Agent -> Specialist -> External Agent)
 *      with shrinking actions, origins, spend caps, and TTLs.
 *   2. Fail-closed `DELEGATION_ATTENUATION_VIOLATION` on any attempt to widen actions/tools,
 *      browser origins, spend cap (`childCap > remainingParentCap`), or TTL (`childExpiry > parentExpiry`).
 *   3. Hard `maxDelegationDepth` cap enforcement (`DELEGATION_DEPTH_EXCEEDED`).
 *   4. Instant cascading revocation (`DELEGATION_CHAIN_REVOKED`) from BOTH mid-chain and root
 *      human nodes, recomputed live inside `ExecutionGovernancePipeline`, with `rootHumanDid` +
 *      `delegationChainDigest` stamped into traces, refusals, and `.agent-os-audit.json`.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  DelegationAttenuationError,
  DelegationRevocationRegistry,
  ExecutionGovernancePipeline,
  issueChildDelegation,
  issueRootHumanDelegation,
  revokeDelegationNode,
  verifyDelegationChain,
  verifyGovernanceAuditBundle,
} from '@agent-os-protocol/protocol-core';

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Sprint 20.1.0 — Hierarchical Sub-Agent Delegation Chains Verification\n');

  const humanKey = generateKeyPairSync('ed25519');
  const bossKey = generateKeyPairSync('ed25519');
  const specialistKey = generateKeyPairSync('ed25519');
  const externalKey = generateKeyPairSync('ed25519');

  const rootHumanDid = 'did:ccd:mainnet:cred:human-root-20b';
  const bossDid = 'did:ccd:mainnet:agent:boss-20b';
  const specialistDid = 'did:ccd:mainnet:agent:specialist-20b';
  const externalDid = 'did:ccd:mainnet:agent:external-20b';

  const now = Date.now();
  const rootExp = new Date(now + 4 * 3600_000).toISOString();
  const hop1Exp = new Date(now + 2 * 3600_000).toISOString();
  const hop2Exp = new Date(now + 1 * 3600_000).toISOString();

  // Build valid 3-link chain (depth 0 -> 1 -> 2, maxDelegationDepth=2)
  const rootChain = issueRootHumanDelegation({
    rootHumanDid,
    delegateDid: bossDid,
    maxDelegationDepth: 2,
    capabilities: {
      allowedActions: ['repo.read', 'browser.inspect', 'x402.pay', 'deploy.stage'],
      allowedOrigins: ['https://docs.example.com', 'https://checkout.fizzl.eu'],
      maxSpendUsd: 50,
      expiresAt: rootExp,
    },
    privateKey: humanKey.privateKey,
    publicKey: humanKey.publicKey,
  });

  const specialistChain = issueChildDelegation({
    parentChain: rootChain,
    delegateDid: specialistDid,
    parentSpentUsd: 10, // remaining parent cap = $40
    capabilities: {
      allowedActions: ['repo.read', 'browser.inspect', 'x402.pay'],
      allowedOrigins: ['https://checkout.fizzl.eu'],
      maxSpendUsd: 35,
      expiresAt: hop1Exp,
    },
    parentPrivateKey: bossKey.privateKey,
    parentPublicKey: bossKey.publicKey,
  });

  const externalChain = issueChildDelegation({
    parentChain: specialistChain,
    delegateDid: externalDid,
    parentSpentUsd: 5, // remaining cap = $30
    capabilities: {
      allowedActions: ['browser.inspect', 'x402.pay'],
      allowedOrigins: ['https://checkout.fizzl.eu'],
      maxSpendUsd: 20,
      expiresAt: hop2Exp,
    },
    parentPrivateKey: specialistKey.privateKey,
    parentPublicKey: specialistKey.publicKey,
  });

  // 1. Valid 3-level chain verifies cleanly
  await check('1. Valid 3-level attenuation chain (Human -> Boss -> Specialist -> External) verifies', () => {
    const res = verifyDelegationChain(externalChain, {
      expectedDelegateDid: externalDid,
      action: 'x402.pay',
      origin: 'https://checkout.fizzl.eu',
      amountUsd: 12.5,
    });
    assert.equal(res.valid, true);
    if (res.valid) {
      assert.equal(res.rootHumanDid, rootHumanDid);
      assert.equal(res.effectiveLeafDid, externalDid);
      assert.equal(res.depth, 2);
      assert.equal(res.chainDigest.length, 64);
    }
  });

  // 2. Reject wider tool, origin, spend cap, and TTL (`DELEGATION_ATTENUATION_VIOLATION`)
  await check('2. Strict attenuation rejects wider tools, origins, spend cap & TTL', () => {
    // Wider action (`deploy.prod` not in parent)
    assert.throws(
      () =>
        issueChildDelegation({
          parentChain: rootChain,
          delegateDid: specialistDid,
          capabilities: {
            allowedActions: ['repo.read', 'deploy.prod'],
            allowedOrigins: ['https://checkout.fizzl.eu'],
            maxSpendUsd: 10,
            expiresAt: hop1Exp,
          },
          parentPrivateKey: bossKey.privateKey,
        }),
      (err: unknown) => err instanceof DelegationAttenuationError && err.code === 'DELEGATION_ATTENUATION_VIOLATION',
    );

    // Wider origin (`https://evil.example` not in parent)
    assert.throws(
      () =>
        issueChildDelegation({
          parentChain: rootChain,
          delegateDid: specialistDid,
          capabilities: {
            allowedActions: ['browser.inspect'],
            allowedOrigins: ['https://evil.example'],
            maxSpendUsd: 10,
            expiresAt: hop1Exp,
          },
          parentPrivateKey: bossKey.privateKey,
        }),
      (err: unknown) => err instanceof DelegationAttenuationError && err.code === 'DELEGATION_ATTENUATION_VIOLATION',
    );

    // Spend cap exceeds remaining parent cap ($50 - $35 spent = $15 remaining, child asks $20)
    assert.throws(
      () =>
        issueChildDelegation({
          parentChain: rootChain,
          delegateDid: specialistDid,
          parentSpentUsd: 35,
          capabilities: {
            allowedActions: ['x402.pay'],
            allowedOrigins: ['https://checkout.fizzl.eu'],
            maxSpendUsd: 20,
            expiresAt: hop1Exp,
          },
          parentPrivateKey: bossKey.privateKey,
        }),
      (err: unknown) => err instanceof DelegationAttenuationError && err.code === 'DELEGATION_ATTENUATION_VIOLATION',
    );

    // Longer TTL than parent
    assert.throws(
      () =>
        issueChildDelegation({
          parentChain: rootChain,
          delegateDid: specialistDid,
          capabilities: {
            allowedActions: ['repo.read'],
            allowedOrigins: ['https://checkout.fizzl.eu'],
            maxSpendUsd: 10,
            expiresAt: new Date(now + 10 * 3600_000).toISOString(),
          },
          parentPrivateKey: bossKey.privateKey,
        }),
      (err: unknown) => err instanceof DelegationAttenuationError && err.code === 'DELEGATION_ATTENUATION_VIOLATION',
    );
  });

  // 3. Hard `maxDelegationDepth` cap (`DELEGATION_DEPTH_EXCEEDED`)
  await check('3. Exceeding maxDelegationDepth fails closed with DELEGATION_DEPTH_EXCEEDED', () => {
    assert.throws(
      () =>
        issueChildDelegation({
          parentChain: externalChain, // already at depth 2 with maxDelegationDepth=2
          delegateDid: 'did:ccd:mainnet:agent:depth3-blocked',
          capabilities: {
            allowedActions: ['browser.inspect'],
            allowedOrigins: ['https://checkout.fizzl.eu'],
            maxSpendUsd: 5,
            expiresAt: hop2Exp,
          },
          parentPrivateKey: externalKey.privateKey,
        }),
      (err: unknown) => err instanceof DelegationAttenuationError && err.code === 'DELEGATION_DEPTH_EXCEEDED',
    );
  });

  // 4. ExecutionGovernancePipeline live recomputation, cascading revocation & root-human audit attribution
  await check('4. ExecutionGovernancePipeline cascading revocation & rootHumanDid audit attribution', async () => {
    const revocations = new DelegationRevocationRegistry();
    const pipeline = new ExecutionGovernancePipeline({
      organizationId: 'org-20b',
      lobbyId: 'lobby-20b',
      agentId: externalDid,
      delegationChain: externalChain,
      delegationRevocations: revocations,
    });

    // Allowed action within attenuated leaf scope succeeds and stamps rootHumanDid + delegationChainDigest
    const okRun = await pipeline.execute({
      callerKind: 'custom',
      action: 'browser.inspect',
      resource: 'https://checkout.fizzl.eu/supported',
      amountUsd: 5,
      terms: { action: 'browser.inspect' },
      execute: () => ({ inspected: true }),
    });
    assert.equal(okRun.ok, true);
    assert.equal(okRun.trace.rootHumanDid, rootHumanDid);
    assert.equal(okRun.trace.delegationChainDigest, externalChain.chainDigest);

    // Action outside leaf scope (`deploy.stage` was dropped at hop 1) fails closed
    const deniedScope = await pipeline.execute({
      callerKind: 'custom',
      action: 'deploy.stage',
      resource: 'https://checkout.fizzl.eu',
      terms: { action: 'deploy.stage' },
      execute: () => ({ never: true }),
    });
    assert.equal(deniedScope.ok, false);
    if (!deniedScope.ok) {
      assert.equal(deniedScope.code, 'ACTION_NOT_ALLOWED');
      assert.equal(deniedScope.refusal?.rootHumanDid, rootHumanDid);
    }

    // Revoke mid-chain specialist link -> instant cascading revocation on external leaf!
    revokeDelegationNode(revocations, specialistChain.links[1].linkId, 'Mid-chain compromise');
    const midRevoked = await pipeline.execute({
      callerKind: 'custom',
      action: 'browser.inspect',
      resource: 'https://checkout.fizzl.eu/supported',
      terms: { action: 'browser.inspect' },
      execute: () => ({ never: true }),
    });
    assert.equal(midRevoked.ok, false);
    if (!midRevoked.ok) {
      assert.equal(midRevoked.code, 'DELEGATION_CHAIN_REVOKED');
      assert.equal(midRevoked.refusal?.reasonCode, 'DELEGATION_CHAIN_REVOKED');
      assert.equal(midRevoked.refusal?.rootHumanDid, rootHumanDid);
      assert.equal(midRevoked.refusal?.delegationChainDigest, externalChain.chainDigest);
    }

    // Separate registry: revoking root human DID also cascades immediately to leaf
    const rootRev = new DelegationRevocationRegistry();
    revokeDelegationNode(rootRev, rootHumanDid, 'Operator revoked root mandate');
    const rootCheck = verifyDelegationChain(externalChain, { revocations: rootRev });
    assert.equal(rootCheck.valid, false);
    if (!rootCheck.valid) {
      assert.equal(rootCheck.code, 'DELEGATION_CHAIN_REVOKED');
      assert.equal(rootCheck.failedAtDepth, 0);
    }

    // Export GovernanceAuditBundle & verify offline with rootHumanDid attribution intact
    const { auditBundle } = pipeline.exportEvidence('eu-ai-act');
    const verifiedAudit = verifyGovernanceAuditBundle(auditBundle);
    assert.equal(verifiedAudit.valid, true);
    const hasRootHumanAttribution = auditBundle.capabilityRefusals?.some(
      (r) => r.rootHumanDid === rootHumanDid && r.delegationChainDigest === externalChain.chainDigest,
    );
    assert.equal(hasRootHumanAttribution, true, 'Audit bundle refusals must preserve rootHumanDid & delegationChainDigest');
  });

  console.log(`\nALL ${passed}/${passed} SPRINT 20.1.0 DELEGATION CHAINS CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('verify-delegation-chains failed:', err);
  process.exit(1);
});
