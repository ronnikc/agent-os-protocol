// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 22.2.0 (`AO-22C`) Verification Gate:
 * Verification of Payee (`VoP`), Pay-Once Idempotency, CIS-8004 Badge Probe & Proof-of-Delivery
 *
 * Proves deterministically offline:
 *  1. 4-verdict EU Reg 2024/886 VoP gate over real loopback HTTP mock (`MATCH` allowed,
 *     `CLOSE_MATCH` fail-closed `APPROVAL_REQUIRED` -> allowed with signed Ed25519
 *     `DecisionReceipt`, `NO_MATCH` hard-blocked, `UNVERIFIED` hard-blocked) + SSRF guard.
 *  2. Durable `PayOnceIdempotencyLedger` prevents duplicate invoice settlement across retries
 *     and reloads (`PAYABLE_ALREADY_PAID`).
 *  3. Concordium CIS-8004 badge probe (`probeConcordiumAgentBadge`) verifies valid/invalid
 *     badges over loopback HTTP and rejects SSRF cloud metadata hosts.
 *  4. Proof-of-Delivery SHA-256 + Merkle inclusion verifier validates genuine delivery proofs,
 *     rejects tampered bodies (`DELIVERY_HASH_MISMATCH`) & forged Merkle paths
 *     (`DELIVERY_PROOF_INVALID`), and drives `InMemoryPllEscrowTransport.releaseOnVerdict()`.
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDecisionReceiptPayload,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  buildDeliveryMerkleProof,
  computeDeliveryLeafHash,
  computeDeliveryResponseSha256,
  createHttpPayeeVerificationProvider,
  createX402DoctorPayeeVerificationProvider,
  DELIVERY_HASH_MISMATCH_CODE,
  DELIVERY_PROOF_INVALID_CODE,
  evaluatePayeeVerificationGate,
  InMemoryPllEscrowTransport,
  PAYABLE_ALREADY_PAID_CODE,
  PAYEE_VERIFICATION_FAILED_CODE,
  PayOnceIdempotencyLedger,
  probeConcordiumAgentBadge,
  probeX402DoctorBadge,
  probeX402DoctorSeller,
  verifyDeliveryProofForEscrow,
  VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE,
} from '@agent-os-protocol/concordium-commerce';

const SAMPLE_BUYER = '3kBx2h5Y2veb4hZgAJWPrr8GvQjmryqxTaBpAiMrUDsHWixw2a';
const SAMPLE_SELLER = '4fUk1a1rjx5y8p2vK9mN3qR7sT6uW2xY4zA5bC6dE7fG8hJ9kL';

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  console.log(`  PASS ${name}`);
}

async function main(): Promise<void> {
  console.log('\nSprint 22.2.0 — Verification of Payee (VoP), Pay-Once & Proof-of-Delivery\n');

  const tempDir = mkdtempSync(join(tmpdir(), 'agent-os-sprint-22-2-'));
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/api/vop/check') {
      const name = u.searchParams.get('name') ?? '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (name === 'Acme ApS') {
        res.end(JSON.stringify({ verdict: 'MATCH', matchedLegalName: 'Acme ApS', reasons: ['Exact legalName match'] }));
        return;
      }
      if (name === 'Acme Labs') {
        res.end(JSON.stringify({ verdict: 'CLOSE_MATCH', matchedLegalName: 'Acme ApS', reasons: ['Close legal suffix delta'] }));
        return;
      }
      if (name === 'Impostor Corp') {
        res.end(JSON.stringify({ verdict: 'NO_MATCH', matchedLegalName: 'Acme ApS', reasons: ['Account belongs to another legal entity'] }));
        return;
      }
      res.end(JSON.stringify({ verdict: 'UNVERIFIED', reasons: ['No identity proof bound on chain'] }));
      return;
    }

    if (u.pathname.startsWith('/v1/check-badge/')) {
      const token = u.pathname.slice('/v1/check-badge/'.length);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          badge_valid: token === 'valid_badge_token',
          agent_id: '5729',
          payTo: SAMPLE_SELLER,
        }),
      );
      return;
    }

    if (u.pathname === '/api/v1/concordium/badge' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { badge?: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (parsed.badge === 'Mf22oVsbu3vf4Jb1cga49') {
          res.end(
            JSON.stringify({
              badge: 'Mf22oVsbu3vf4Jb1cga49',
              valid: true,
              issues: [],
              network: 'mainnet',
              chain: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
              tokenId: '5120',
              tokenAddress: 'Mf22oVsbu3vf4Jb1cga49',
              owner: SAMPLE_SELLER,
              agentWallet: SAMPLE_SELLER,
              status: 'Active',
              agentUri: 'https://x402-doctor.fizzl.eu/.well-known/agent-card.json',
              card: 'match',
              card_origins: ['https://x402-doctor.fizzl.eu'],
              external_key: {
                namespace: 'eip155:8453',
                key_type: 'secp256k1-uncompressed',
                address: '0x6b0f4651ed42893ab58139938175e4a69f175f25',
                still_bound: true,
              },
              spending_rules: null,
            }),
          );
          return;
        }
        if (parsed.badge === 'unread_card_badge') {
          res.end(
            JSON.stringify({
              badge: 'unread_card_badge',
              valid: true,
              issues: [],
              network: 'mainnet',
              owner: SAMPLE_SELLER,
              agentWallet: SAMPLE_SELLER,
              card: 'unread',
              card_origins: [],
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            badge: parsed.badge ?? '',
            valid: false,
            issues: ['Badge not found in CIS-8004 registry'],
            network: 'mainnet',
            card: 'unread',
            card_origins: [],
          }),
        );
      });
      return;
    }

    if (u.pathname === '/api/v1/concordium/seller' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { url?: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            url: parsed.url ?? '',
            badge: {
              verdict: 'partial',
              summary: 'Verified by Concordium for 1 of 2 payTos',
              agent: {
                network: 'mainnet',
                tokenId: '5120',
                tokenAddress: 'Mf22oVsbu3vf4Jb1cga49',
                owner: SAMPLE_SELLER,
                agentWallet: SAMPLE_SELLER,
              },
              payees: [
                { network: 'eip155:8453', payTo: '0x6b0f4651ed42893ab58139938175e4a69f175f25', outcome: 'verified-external-key' },
                { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', payTo: 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9', outcome: 'not-bound' },
              ],
            },
            proof: null,
          }),
        );
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await check('1. 4-verdict VoP gate over HTTP (MATCH, CLOSE_MATCH+Ed25519 receipt, NO_MATCH, UNVERIFIED) + SSRF guard', async () => {
      // SSRF cloud metadata blocked
      assert.throws(() =>
        createHttpPayeeVerificationProvider({
          endpointUrl: 'http://169.254.169.254/latest/meta-data',
        }),
      );

      const provider = createHttpPayeeVerificationProvider({
        name: 'mock-vop',
        endpointUrl: `${baseUrl}/api/vop/check`,
        allowLoopback: true,
      });

      // MATCH -> allowed
      const matchRes = await evaluatePayeeVerificationGate({
        request: { payTo: SAMPLE_SELLER, expectedLegalName: 'Acme ApS', network: 'ccd:mainnet' },
        provider,
      });
      assert.equal(matchRes.allowed, true);
      assert.equal(matchRes.verdict, 'MATCH');

      // CLOSE_MATCH without receipt -> APPROVAL_REQUIRED
      const closeBlocked = await evaluatePayeeVerificationGate({
        request: { payTo: SAMPLE_SELLER, expectedLegalName: 'Acme Labs', network: 'ccd:mainnet' },
        provider,
      });
      assert.equal(closeBlocked.allowed, false);
      assert.equal(closeBlocked.code, 'APPROVAL_REQUIRED');
      assert.equal(closeBlocked.detailCode, VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE);
      assert.ok(closeBlocked.termsDigest && closeBlocked.termsDigest.length === 64);

      // CLOSE_MATCH with verified Ed25519 DecisionReceipt -> allowed
      const key = generateKeyPairSync('ed25519');
      const receipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-vop-close-1',
          lobby_id: 'lobby-vop',
          decision: 'approved',
          agent_id: 'buyer-agent',
          terms_digest: closeBlocked.termsDigest!,
          decided_by: 'did:ccd:mainnet:cred:owner-1',
          decided_at: new Date().toISOString(),
        }),
        { privateKey: key.privateKey, publicKey: key.publicKey, signerId: 'did:ccd:mainnet:cred:owner-1' },
      );
      const closeApproved = await evaluatePayeeVerificationGate({
        request: { payTo: SAMPLE_SELLER, expectedLegalName: 'Acme Labs', network: 'ccd:mainnet' },
        provider,
        humanDecisionReceipt: receipt,
      });
      assert.equal(closeApproved.allowed, true);
      assert.equal(closeApproved.verdict, 'CLOSE_MATCH');
      assert.equal(closeApproved.receiptDigest, receipt.payload_digest);

      // NO_MATCH -> hard blocked even if receipt supplied
      const noMatch = await evaluatePayeeVerificationGate({
        request: { payTo: SAMPLE_SELLER, expectedLegalName: 'Impostor Corp', network: 'ccd:mainnet' },
        provider,
        humanDecisionReceipt: receipt,
      });
      assert.equal(noMatch.allowed, false);
      assert.equal(noMatch.code, PAYEE_VERIFICATION_FAILED_CODE);
      assert.equal(noMatch.verdict, 'NO_MATCH');

      // UNVERIFIED -> hard blocked
      const unverified = await evaluatePayeeVerificationGate({
        request: { payTo: SAMPLE_SELLER, expectedLegalName: 'Unknown Entity', network: 'ccd:mainnet' },
        provider,
      });
      assert.equal(unverified.allowed, false);
      assert.equal(unverified.code, PAYEE_VERIFICATION_FAILED_CODE);
      assert.equal(unverified.verdict, 'UNVERIFIED');
    });

    await check('2. Durable PayOnceIdempotencyLedger blocks duplicate invoice payment across retries & restarts', () => {
      const ledgerFile = join(tempDir, 'pay-once-ledger.json');
      const ledger1 = new PayOnceIdempotencyLedger({ filePath: ledgerFile });

      const inv = {
        network: 'ccd:mainnet',
        invoiceId: 'INV-2026-0042',
        payTo: SAMPLE_SELLER,
        asset: 'CCD',
        amount: '1000000',
      };
      const first = ledger1.reservePayable(inv);
      assert.equal(first.ok, true);
      if (!first.ok) throw new Error('expected first reservation');
      ledger1.markSettled(first.idempotencyKey, 'ccd_tx_paid_once_abc');

      // Immediate retry blocked fail-closed
      const dup1 = ledger1.reservePayable(inv);
      assert.equal(dup1.ok, false);
      if (!dup1.ok) {
        assert.equal(dup1.code, PAYABLE_ALREADY_PAID_CODE);
        assert.equal(dup1.existing.txHash, 'ccd_tx_paid_once_abc');
      }

      // Reloaded ledger after restart still blocks duplicate payment
      const ledger2 = new PayOnceIdempotencyLedger({ filePath: ledgerFile });
      const dup2 = ledger2.reservePayable(inv);
      assert.equal(dup2.ok, false);
      if (!dup2.ok) assert.equal(dup2.code, PAYABLE_ALREADY_PAID_CODE);
    });

    await check('3. Concordium CIS-8004 badge probe verifies valid/invalid tokens & blocks SSRF hosts', async () => {
      const okBadge = await probeConcordiumAgentBadge({
        token: 'valid_badge_token',
        network: 'testnet',
        baseUrl,
        allowLoopback: true,
      });
      assert.equal(okBadge.ok, true);
      assert.equal(okBadge.badgeValid, true);
      assert.equal(okBadge.payTo, SAMPLE_SELLER);

      const badBadge = await probeConcordiumAgentBadge({
        token: 'revoked_badge_token',
        network: 'testnet',
        baseUrl,
        allowLoopback: true,
      });
      assert.equal(badBadge.ok, true);
      assert.equal(badBadge.badgeValid, false);

      const ssrfBlocked = await probeConcordiumAgentBadge({
        token: 'valid_badge_token',
        network: 'mainnet',
        baseUrl: 'http://169.254.169.254',
      });
      assert.equal(ssrfBlocked.ok, false);
      assert.equal(ssrfBlocked.badgeValid, false);
    });

    await check('4. Proof-of-Delivery SHA-256 + Merkle proof verifies delivery & drives PllEscrowTransport release', async () => {
      const verifierContractSha = createHash('sha256').update('delivery-proof-contract-v1').digest('hex');
      const transport = new InMemoryPllEscrowTransport();
      const prepared = await transport.prepareLock({
        commitmentInput: {
          escrowId: 'escrow-pod-22c',
          network: 'ccd:testnet',
          buyerAddress: SAMPLE_BUYER,
          sellerAddress: SAMPLE_SELLER,
          assetKind: 'CCD',
          amount: '5000000',
          verifierContractSha256: verifierContractSha,
          buyerDecisionReceiptDigest: createHash('sha256').update('buyer-receipt-22c').digest('hex'),
          arbitrators: [SAMPLE_BUYER, SAMPLE_SELLER],
          arbitratorQuorumM: 2,
          expiresAtUnix: Math.floor(Date.now() / 1000) + 3600,
        },
      });
      const fin = await transport.verifyLockFinality('escrow-pod-22c', prepared.commitment.commitmentHex);
      assert.equal(fin.finalized, true);

      const sellerResponse = JSON.stringify({ report: 'Audit complete', status: 'delivered' });
      const deliverySha = computeDeliveryResponseSha256(sellerResponse);
      const txHash = '3e21d7565d938e1137e506e586c1e422080404c5d92375566f72f4f43af74e64';
      const targetLeaf = computeDeliveryLeafHash({ txHash, deliverySha256: deliverySha });
      const otherLeaf1 = createHash('sha256').update('other-delivery-1').digest('hex');
      const otherLeaf2 = createHash('sha256').update('other-delivery-2').digest('hex');
      const tree = buildDeliveryMerkleProof([otherLeaf1, targetLeaf, otherLeaf2], 1);

      // Tampered response body -> DELIVERY_HASH_MISMATCH
      const badBody = verifyDeliveryProofForEscrow({
        escrowId: 'escrow-pod-22c',
        verifierContractSha256: verifierContractSha,
        txHash,
        responseBody: '{"report":"TAMPERED"}',
        expectedDeliverySha256: deliverySha,
        merkleProof: tree.proof,
        expectedDailyRoot: tree.root,
      });
      assert.equal(badBody.ok, false);
      assert.equal(badBody.code, DELIVERY_HASH_MISMATCH_CODE);
      assert.equal(badBody.verdict.passed, false);

      // Forged Merkle root -> DELIVERY_PROOF_INVALID
      const badRoot = verifyDeliveryProofForEscrow({
        escrowId: 'escrow-pod-22c',
        verifierContractSha256: verifierContractSha,
        txHash,
        responseBody: sellerResponse,
        expectedDeliverySha256: deliverySha,
        merkleProof: tree.proof,
        expectedDailyRoot: 'f'.repeat(64),
      });
      assert.equal(badRoot.ok, false);
      assert.equal(badRoot.code, DELIVERY_PROOF_INVALID_CODE);

      // Genuine delivery proof -> passes and releases PLL-ready escrow cleanly!
      const validProof = verifyDeliveryProofForEscrow({
        escrowId: 'escrow-pod-22c',
        verifierContractSha256: verifierContractSha,
        txHash,
        responseBody: sellerResponse,
        expectedDeliverySha256: deliverySha,
        merkleProof: tree.proof,
        expectedDailyRoot: tree.root,
      });
      assert.equal(validProof.ok, true);
      assert.equal(validProof.merkleVerified, true);
      assert.equal(validProof.verdict.passed, true);

      const released = await transport.releaseWithVerdict({
        escrowId: 'escrow-pod-22c',
        commitmentHex: prepared.commitment.commitmentHex,
        verifierContractSha256: verifierContractSha,
        verdict: validProof.verdict,
      });
      assert.equal(released.ok, true);
      assert.equal(released.state, 'released');
    });

    await check('5. Fizzl x402 Doctor badge & seller probes + PayeeVerificationProvider adapter & SSRF guards', async () => {
      const badgeOk = await probeX402DoctorBadge({
        badge: 'Mf22oVsbu3vf4Jb1cga49',
        baseUrl,
        allowLoopback: true,
      });
      assert.equal(badgeOk.ok, true);
      assert.equal(badgeOk.valid, true);
      assert.equal(badgeOk.card, 'match');
      assert.equal(badgeOk.agentWallet, SAMPLE_SELLER);
      assert.equal(badgeOk.externalKey?.stillBound, true);
      assert.deepEqual(badgeOk.cardOrigins, ['https://x402-doctor.fizzl.eu']);

      const badgeSsrf = await probeX402DoctorBadge({
        badge: 'Mf22oVsbu3vf4Jb1cga49',
        baseUrl: 'http://169.254.169.254',
      });
      assert.equal(badgeSsrf.ok, false);
      assert.equal(badgeSsrf.valid, false);

      const sellerOk = await probeX402DoctorSeller({
        url: 'https://x402-doctor.fizzl.eu/api/v1/diagnose',
        baseUrl,
        allowLoopback: true,
      });
      assert.equal(sellerOk.ok, true);
      assert.equal(sellerOk.verdict, 'partial');
      assert.equal(sellerOk.payees.length, 2);
      assert.equal(sellerOk.verifiedPayees.length, 1);
      assert.equal(sellerOk.agent?.tokenAddress, 'Mf22oVsbu3vf4Jb1cga49');

      const sellerSsrf = await probeX402DoctorSeller({
        url: 'http://169.254.169.254/latest/meta-data',
        baseUrl,
        allowLoopback: true,
      });
      assert.equal(sellerSsrf.ok, false);

      // Adapter into evaluatePayeeVerificationGate
      const doctorProvider = createX402DoctorPayeeVerificationProvider({ baseUrl, allowLoopback: true });
      const vopMatch = await evaluatePayeeVerificationGate({
        request: { payTo: SAMPLE_SELLER, expectedLegalName: 'x402 Doctor', network: 'ccd:mainnet', agentToken: 'Mf22oVsbu3vf4Jb1cga49' },
        provider: doctorProvider,
      });
      assert.equal(vopMatch.allowed, true);
      assert.equal(vopMatch.verdict, 'MATCH');

      const vopClose = await evaluatePayeeVerificationGate({
        request: { payTo: SAMPLE_SELLER, expectedLegalName: 'x402 Doctor', network: 'ccd:mainnet', agentToken: 'unread_card_badge' },
        provider: doctorProvider,
      });
      assert.equal(vopClose.allowed, false);
      assert.equal(vopClose.verdict, 'CLOSE_MATCH');
      assert.equal(vopClose.code, 'APPROVAL_REQUIRED');

      const vopImpostor = await evaluatePayeeVerificationGate({
        request: { payTo: SAMPLE_BUYER, expectedLegalName: 'Impostor', network: 'ccd:mainnet', agentToken: 'Mf22oVsbu3vf4Jb1cga49' },
        provider: doctorProvider,
      });
      assert.equal(vopImpostor.allowed, false);
      assert.equal(vopImpostor.verdict, 'NO_MATCH');
      assert.equal(vopImpostor.code, PAYEE_VERIFICATION_FAILED_CODE);
    });

    console.log('\nALL 5/5 SPRINT 22.2.0 VOP, PAY-ONCE, X402 DOCTOR & PROOF-OF-DELIVERY CHECKS PASSED.\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-payee-vop-and-delivery failed:', err);
  process.exit(1);
});
