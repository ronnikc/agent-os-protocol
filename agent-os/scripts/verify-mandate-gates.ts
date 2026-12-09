#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 9.2.0 Verification — Mandate-Aware Policy Gate & Signed Receipts Across All 6 Unified Gates (AO-9C).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildUnifiedApprovalsInbox,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  verifyDecisionReceiptEd25519,
  type LobbyRequest,
} from '@agent-os-protocol/protocol-core';
import { AgentDelegationManager } from '@agent-os/identity-derived';
import {
  UnifiedDecisionReceiptStore,
  createMandatePolicyHook,
  resolveRequestDecisionWithHook,
} from '@agent-os/lobby-server';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  console.log('verify-mandate-gates — Sprint 9.2.0 Mandate Policy Gate & Unified Signed Receipts\n');

  await check('All 6 Unified Approvals Inbox sources emit deterministic 64-char terms_digest values', () => {
    const inbox = buildUnifiedApprovalsInbox({
      lobbyRequests: [{ request_id: 'r1', title: 'Hotel €450', status: 'pending', mandate_ref: 'grant:g1', terms: { amount: '450', currency: 'EUR', refundable: true } }],
      loopRuns: [{ runId: 'lp1', status: 'awaiting_checkpoint', pendingAction: 'merge', spec: { goal: 'Ship Sprint 9.2' } }],
      skillProposals: [{ id: 'sk1', skillSlug: 'security', status: 'pending_review', rationale: 'Block SSRF', proposedRule: 'Deny 169.254.169.254' }],
      handoffs: [{ handoffId: 'ho1', taskId: 't1', fromAgent: 'backend', toAgent: 'reviewer', status: 'pending_review', summary: 'Mandate gate ready' }],
      sandboxDiffs: [{ taskId: 'sb1', changedFiles: ['src/b.ts', 'src/a.ts'], agent: 'frontend' }],
      finopsAlerts: [{ id: 'fin1', title: 'Daily Cap', summary: '$9 / $10' }],
    });
    assert.equal(inbox.totalPending, 6);
    for (const item of inbox.items) {
      assert.match(item.terms_digest, /^[a-f0-9]{64}$/, `Missing terms_digest on ${item.source}`);
      assert.equal(item.metadata?.terms_digest, item.terms_digest);
    }
    // Order of changedFiles in sandbox diff must normalize deterministically
    const inboxReordered = buildUnifiedApprovalsInbox({
      sandboxDiffs: [{ taskId: 'sb1', changedFiles: ['src/a.ts', 'src/b.ts'], agent: 'frontend' }],
    });
    const sb1 = inbox.items.find((i) => i.source === 'sandbox');
    assert.equal(sb1?.terms_digest, inboxReordered.items[0].terms_digest);
  });

  await check('MandatePolicyHook enforces active grant, spending cap, asset match, revocation, and authority fingerprint rotation', async () => {
    let liveFingerprint = 'fp-owner-v1';
    const delegations = new AgentDelegationManager({
      resolveAuthorityFingerprint: () => liveFingerprint,
    });
    const holderKeys = generateKeyPairSync('ed25519');
    const operatorKeys = generateKeyPairSync('ed25519');
    const holderJwk = holderKeys.publicKey.export({ format: 'jwk' });

    const grant = delegations.issueFromConcordiumOwner({
      tenant: 'travel-org',
      ownerDid: 'did:ccd:mainnet:owner-1',
      accountAuthorityFingerprint: liveFingerprint,
      agentDid: 'did:ccd:mainnet:travel-agent',
      agentHolderPublicJwk: holderJwk,
      agentHolderAlg: 'EdDSA',
      allowedResources: ['hotel:*'],
      allowedActions: ['request-human-approval'],
      purpose: 'hotel-booking',
      policyVersion: '2026-12',
      spendingCap: { asset: 'EUR', maxAmount: '500' },
    });

    const mandateHook = createMandatePolicyHook({
      delegationManager: delegations,
      tenant: 'travel-org',
      innerHook: (ctx) => ({
        allow: true,
        decision_receipt: signDecisionReceiptEd25519(ctx.receipt_payload, {
          privateKey: operatorKeys.privateKey,
          publicKey: operatorKeys.publicKey,
          signerId: 'operator:travel',
        }),
      }),
    });

    const makeReq = (terms: Record<string, unknown>): LobbyRequest => ({
      request_id: 'req-m1',
      agent_id: 'did:ccd:mainnet:travel-agent',
      agent_display_name: 'Travel Agent',
      category: 'general',
      title: 'Hotel booking',
      description: 'Book hotel',
      status: 'pending',
      mandate_ref: `grant:${grant.grantId}`,
      terms,
      terms_digest: computeRequestTermsDigest({
        title: 'Hotel booking',
        category: 'general',
        mandate_ref: `grant:${grant.grantId}`,
        terms,
      }),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    // 1. €450 EUR within €500 cap -> approved + signed receipt
    const ok = await resolveRequestDecisionWithHook({
      lobbyId: 'lobby-travel',
      request: makeReq({ amount: '450', currency: 'EUR', refundable: true }),
      decision: 'approved',
      decidedBy: 'operator:travel',
      decisionNotes: 'within cap',
      hook: mandateHook,
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.ok(ok.decision_receipt);
      assert.equal(verifyDecisionReceiptEd25519(ok.decision_receipt, { expectedPublicKey: operatorKeys.publicKey }).valid, true);
    }

    // 2. €650 EUR exceeds €500 cap -> 403 veto
    const overCap = await resolveRequestDecisionWithHook({
      lobbyId: 'lobby-travel',
      request: makeReq({ amount: '650', currency: 'EUR', refundable: true }),
      decision: 'approved',
      decidedBy: 'operator:travel',
      decisionNotes: 'over cap',
      hook: mandateHook,
    });
    assert.equal(overCap.ok, false);
    if (!overCap.ok) {
      assert.equal(overCap.status, 403);
      assert.match(overCap.error, /spending_cap_exceeded/);
    }

    // 3. Asset mismatch (USD vs EUR cap) -> 403 veto
    const badAsset = await resolveRequestDecisionWithHook({
      lobbyId: 'lobby-travel',
      request: makeReq({ amount: '200', currency: 'USD', refundable: true }),
      decision: 'approved',
      decidedBy: 'operator:travel',
      decisionNotes: 'wrong currency',
      hook: mandateHook,
    });
    assert.equal(badAsset.ok, false);
    if (!badAsset.ok) {
      assert.equal(badAsset.status, 403);
      assert.match(badAsset.error, /spending_cap_asset_mismatch/);
    }

    // 4. Authority fingerprint rotation -> instant 403 veto
    liveFingerprint = 'fp-owner-v2-rotated';
    const rotated = await resolveRequestDecisionWithHook({
      lobbyId: 'lobby-travel',
      request: makeReq({ amount: '450', currency: 'EUR', refundable: true }),
      decision: 'approved',
      decidedBy: 'operator:travel',
      decisionNotes: 'after rotation',
      hook: mandateHook,
    });
    assert.equal(rotated.ok, false);
    if (!rotated.ok) {
      assert.equal(rotated.status, 403);
      assert.match(rotated.error, /authority_fingerprint_rotated/);
    }

    // 5. Rejections remain allowed even after rotation
    const rejectStillOk = await resolveRequestDecisionWithHook({
      lobbyId: 'lobby-travel',
      request: makeReq({ amount: '450', currency: 'EUR', refundable: true }),
      decision: 'rejected',
      decidedBy: 'operator:travel',
      decisionNotes: 'explicitly rejected',
      hook: mandateHook,
    });
    assert.equal(rejectStillOk.ok, true);

    // 6. Revoked grant -> 403 veto
    liveFingerprint = 'fp-owner-v1';
    delegations.revokeGrant(grant.grantId, 'did:ccd:mainnet:owner-1', 'travel-org');
    const revoked = await resolveRequestDecisionWithHook({
      lobbyId: 'lobby-travel',
      request: makeReq({ amount: '100', currency: 'EUR', refundable: true }),
      decision: 'approved',
      decidedBy: 'operator:travel',
      decisionNotes: 'after revoke',
      hook: mandateHook,
    });
    assert.equal(revoked.ok, false);
    if (!revoked.ok) {
      assert.equal(revoked.status, 403);
      assert.match(revoked.error, /grant_revoked/);
    }
  });

  await check('UnifiedDecisionReceiptStore persists and filters signed receipts across all 6 sources', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'aos-unified-receipts-'));
    const filePath = join(tmpDir, 'receipts.json');
    try {
      const store = new UnifiedDecisionReceiptStore(filePath);
      store.record({
        id: 'loop:run-1',
        source: 'loop',
        sourceId: 'run-1',
        decision: 'approved',
        decided_by: 'panel',
        decided_at: '2026-12-07T11:45:00.000Z',
        terms_digest: 'a'.repeat(64),
      });
      store.record({
        id: 'sandbox:task-9',
        source: 'sandbox',
        sourceId: 'task-9',
        decision: 'approved',
        decided_by: 'panel',
        decided_at: '2026-12-07T11:46:00.000Z',
        terms_digest: 'b'.repeat(64),
      });

      const reopened = new UnifiedDecisionReceiptStore(filePath);
      assert.equal(reopened.list().length, 2);
      assert.equal(reopened.list('sandbox').length, 1);
      assert.equal(reopened.get('loop:run-1')?.terms_digest, 'a'.repeat(64));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  console.log(`\nverify-mandate-gates: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
