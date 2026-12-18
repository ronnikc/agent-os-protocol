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
  buildFizzlDeliveryMerkleTree,
  buildPayOnceAcknowledgePayeeUpdate,
  buildPayOncePayCcdUpdate,
  computeDeliveryLeafHash,
  computeDeliveryResponseSha256,
  computeFizzlDeliveryLeafHash,
  computeFizzlResourceSha256,
  createHttpPayeeVerificationProvider,
  createPayOnceVopProvider,
  createX402DoctorPayeeVerificationProvider,
  DELIVERY_HASH_MISMATCH_CODE,
  DELIVERY_JEV_NOT_DELIVERED_CODE,
  DELIVERY_JEV_UNCLEAR_CODE,
  DELIVERY_LEAF_MISMATCH_CODE,
  DELIVERY_PROOF_INVALID_CODE,
  DELIVERY_RESOURCE_MISMATCH_CODE,
  DELIVERY_TX_MISMATCH_CODE,
  encodePayOnceAcceptPayeeParams,
  encodePayOnceAcknowledgePayeeParams,
  encodePayOncePayCcdParams,
  encodePayOnceRecordPaymentTxParams,
  encodePayOnceVoidPayableParams,
  evaluatePayeeVerificationGate,
  fetchDeliveryProofFromFeed,
  FIZZL_DELIVERY_PROFILE,
  InMemoryPllEscrowTransport,
  mapPayOnceRejectCode,
  parseFizzlDailyAnchorMemo,
  PAYABLE_ALREADY_PAID_CODE,
  PAYEE_VERIFICATION_FAILED_CODE,
  PAYONCE_CONTRACT_NAME,
  PAYONCE_DEPLOYED_CONTRACTS,
  PayOnceIdempotencyLedger,
  preparePayOnceSponsoredUpdate,
  probeConcordiumAgentBadge,
  probePayOnceConfig,
  probePayOnceMainnetBook,
  probePayOnceRelayConfig,
  probePayOnceVop,
  probeX402DoctorBadge,
  probeX402DoctorSeller,
  reconcileFacilitatorTransactions,
  verifyDeliveryProofForEscrow,
  verifyFizzlDeliveryMerkleProof,
  verifyFizzlDeliveryProofForEscrow,
  VOP_CLOSE_MATCH_APPROVAL_REQUIRED_CODE,
  type FizzlDeliveryRecord,
} from '@agent-os-protocol/concordium-commerce';

const SAMPLE_BUYER = '3kBx2h5Y2veb4hZgAJWPrr8GvQjmryqxTaBpAiMrUDsHWixw2a';
const SAMPLE_SELLER = '4fUk1a1rjx5y8p2vK9mN3qR7sT6uW2xY4zA5bC6dE7fG8hJ9kL';
// Valid Concordium Base58Check account addresses (PayOnce public mainnet payee & testnet relay sponsor)
const VALID_CCD_PAYEE = '3zs9ScKaXWjiv3iQKTMxTPiyCRJeV4EBZd6bNs1zH8rX4ub9jo';
const VALID_CCD_SPONSOR = '3Fue7Dp3yT1wqc5MT8aXvRJqqoi8Rmw2ufknhNz5oyr7ZVHzvc';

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
      const payee = u.searchParams.get('payee') ?? SAMPLE_SELLER;
      const evidenceHash = createHash('sha256').update(`${payee}:${name}`).digest('hex');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (name === 'Acme ApS') {
        res.end(
          JSON.stringify({
            verdict: 'MATCH',
            payable: true,
            verified_name: 'Acme ApS',
            matchedLegalName: 'Acme ApS',
            reasons: ['Exact legalName match'],
            checks: [{ id: 'proof_valid', ok: true, detail: 'presentation verified against the chain' }],
            evidence_hash: evidenceHash,
            book: '<10115,0>',
            subject: {
              contract: '<10115,0>',
              seller: VALID_CCD_PAYEE,
              payee,
              book: { status: 'Bound', version: 2, proof_anchor: 'a'.repeat(64) },
            },
          }),
        );
        return;
      }
      if (name === 'Cooling Off ApS') {
        res.end(
          JSON.stringify({
            verdict: 'MATCH',
            payable: false,
            verified_name: 'Cooling Off ApS',
            reasons: ['Cooling-off period still active'],
            checks: [{ id: 'cooling_off_over', ok: false, detail: 'cooling-off active' }],
            evidence_hash: evidenceHash,
            book: '<13172,0>',
            subject: {
              contract: '<13172,0>',
              seller: VALID_CCD_PAYEE,
              payee,
              book: { status: 'Bound', version: 2 },
            },
          }),
        );
        return;
      }
      if (name === 'Acme Labs') {
        res.end(
          JSON.stringify({
            verdict: 'CLOSE_MATCH',
            payable: false,
            verified_name: 'Acme ApS',
            matchedLegalName: 'Acme ApS',
            reasons: ['Close legal suffix delta'],
            checks: [{ id: 'proof_valid', ok: true, detail: 'presentation verified' }],
            evidence_hash: evidenceHash,
            book: '<10115,0>',
            subject: {
              contract: '<10115,0>',
              seller: VALID_CCD_PAYEE,
              payee,
              book: { status: 'Bound', version: 2 },
            },
          }),
        );
        return;
      }
      if (name === 'Impostor Corp') {
        res.end(
          JSON.stringify({
            verdict: 'NO_MATCH',
            payable: false,
            verified_name: null,
            matchedLegalName: 'Acme ApS',
            reasons: ['Account belongs to another legal entity'],
            checks: [{ id: 'legal_name', ok: false, detail: 'NO_MATCH' }],
            evidence_hash: evidenceHash,
            book: '<10115,0>',
            subject: { contract: '<10115,0>', seller: VALID_CCD_PAYEE, payee, book: { status: 'Bound', version: 2 } },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ verdict: 'UNVERIFIED', payable: false, reasons: ['No identity proof bound on chain'], checks: [] }));
      return;
    }

    if (u.pathname === '/api/vop/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          contract: {
            address: '<13172,0>',
            name: 'payable_registry_v3',
            module_ref: '8641046eb939a5693731b6d79b227a1a4b356d8cf10308baabca0a93a16b3946',
            config: { cis8004: '<12802,0>', reservation_secs: 3600, cooling_off_secs: 600 },
          },
          verdicts: ['MATCH', 'CLOSE_MATCH', 'NO_MATCH', 'UNVERIFIED'],
        }),
      );
      return;
    }

    if (u.pathname === '/api/mainnet/book') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          book: {
            contract: '<10115,0>',
            name: 'payable_registry_v3',
            module_ref: '8641046eb939a5693731b6d79b227a1a4b356d8cf10308baabca0a93a16b3946',
            registry: '<10082,0>',
            agent_token: 5729,
            seller: VALID_CCD_PAYEE,
            payee: VALID_CCD_PAYEE,
            payable: { payable_id: 2, amount_micro_ccd: '10000' },
            payee_record: { version: 2, proof_anchor: 'a'.repeat(64) },
          },
        }),
      );
      return;
    }

    if (u.pathname === '/api/relay/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          sponsor: VALID_CCD_SPONSOR,
          contract: { index: '13172', subindex: '0', name: 'payable_registry_v3' },
          entrypoints: ['accept_payee', 'acknowledge_payee', 'pay_ccd', 'void_payable'],
          limits: { max_contract_energy: '30000' },
        }),
      );
      return;
    }

    if (u.pathname === '/api/relay/prepare' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          sender?: string;
          entrypoint?: string;
          parameter?: string;
          amount_micro_ccd?: string;
        };
        if (parsed.entrypoint === 'pay_ccd' && parsed.amount_micro_ccd === '999999') {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                code: 'would_reject',
                message: 'Dry-run would reject this call (reject code -5 WrongStatus)',
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            mode: 'sponsor-first',
            transaction: { sender: parsed.sender, entrypoint: parsed.entrypoint, parameter: parsed.parameter },
            sender: parsed.sender,
            sponsor: VALID_CCD_SPONSOR,
            fee_paid_by: VALID_CCD_SPONSOR,
            expires_at: new Date(Date.now() + 300_000).toISOString(),
            schema: null,
          }),
        );
      });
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

    if (u.pathname.startsWith('/delivery/')) {
      const tx = decodeURIComponent(u.pathname.slice('/delivery/'.length));
      const bodySha = computeDeliveryResponseSha256('answer 3');
      const fp3 = `x402r:${'3'.repeat(64)}`;
      const rec: FizzlDeliveryRecord = {
        v: 1,
        day: '2026-12-12',
        at: '2026-12-12T09:30:00.000Z',
        network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
        tx: tx === 'wrong-tx-test' ? 'a'.repeat(64) : tx,
        fingerprint: fp3,
        resource_sha256: computeFizzlResourceSha256('https://buy.fizzl.eu/api/v1/answer', 'buyer-salt-99'),
        status: 200,
        body_sha256: bodySha,
        jev: { verdict: 'yes', p: 0.98, by: 'typesafe.ai/jev', q: 'delivered/v1' },
      };
      const tree = buildFizzlDeliveryMerkleTree([
        { key: 'x402r:' + '1'.repeat(64), record: { ...rec, tx: '1'.repeat(64), fingerprint: 'x402r:' + '1'.repeat(64) } },
        { key: 'x402r:' + '2'.repeat(64), record: { ...rec, tx: '2'.repeat(64), fingerprint: 'x402r:' + '2'.repeat(64) } },
        { key: fp3, record: rec },
      ]);
      const p = tree.getProof(fp3);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          key: p.key,
          record: p.record,
          leaf: p.leaf,
          path: p.path,
          root: p.root,
          day: '2026-12-12',
          anchor: { tx: 'f'.repeat(64) },
        }),
      );
      return;
    }

    if (u.pathname === '/transactions.json') {
      const tx = '3'.repeat(64);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          transactions: [
            {
              txHash: tx,
              payTo: SAMPLE_SELLER,
              asset: 'CCD',
              amount: '10000',
              network: 'ccd:mainnet',
              delivery: {
                key: `x402r:${'3'.repeat(64)}`,
                leaf: '5103903c2db2f39f811688d97531456ab9646498b48c132f44c0711ac1653bb9',
                path: [{ s: 'L', h: '89974d3deefa1f793af8ad5a2d259f24b715019111ec6e62e0cabcec5780c695' }],
                root: 'd4c8a290c601f04aadf3934d036c052bdf129afa255f323178b5d3acbb70b0ce',
                day: '2026-12-12',
                anchor: null,
              },
            },
          ],
        }),
      );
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
      ledger1.markSettled(first.idempotencyKey, 'ccd_tx_paid_once_abc', first.reservationToken);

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

    await check('6. PayOnce live VoP adapter, payable=false fail-closed, payable_registry_v3 binary ABI & wallet-signed builders', async () => {
      // Config, Mainnet Book & Relay Config probes
      const cfg = await probePayOnceConfig({ baseUrl, allowLoopback: true });
      assert.equal(cfg.ok, true);
      assert.equal(cfg.contractAddress, '<13172,0>');
      assert.equal(cfg.contractName, PAYONCE_CONTRACT_NAME);

      const book = await probePayOnceMainnetBook({ baseUrl, allowLoopback: true });
      assert.equal(book.ok, true);
      assert.equal(book.contract, '<10115,0>');
      assert.equal(book.agentToken, 5729);

      const relay = await probePayOnceRelayConfig({ baseUrl, allowLoopback: true });
      assert.equal(relay.ok, true);
      assert.equal(relay.sponsor, VALID_CCD_SPONSOR);
      assert.ok(relay.entrypoints.includes('acknowledge_payee'));
      assert.ok(relay.entrypoints.includes('pay_ccd'));

      // SSRF guard blocks cloud metadata
      const ssrfProbe = await probePayOnceVop({
        payee: VALID_CCD_PAYEE,
        name: 'Acme ApS',
        baseUrl: 'http://169.254.169.254',
      });
      assert.equal(ssrfProbe.ok, false);

      // PayOnce provider enforces payable=true fail-closed even on MATCH
      const payonceProvider = createPayOnceVopProvider({ baseUrl, allowLoopback: true });
      const coolingBlocked = await evaluatePayeeVerificationGate({
        request: { payTo: VALID_CCD_PAYEE, expectedLegalName: 'Cooling Off ApS', network: 'ccd:testnet' },
        provider: payonceProvider,
      });
      assert.equal(coolingBlocked.allowed, false);
      assert.equal(coolingBlocked.code, PAYEE_VERIFICATION_FAILED_CODE);

      // Byte-exact payable_registry_v3 Concordium Rust Serial binary encodings
      const evHash = 'b'.repeat(64);
      const ackHex = encodePayOnceAcknowledgePayeeParams({
        seller: VALID_CCD_PAYEE,
        payee: VALID_CCD_SPONSOR,
        version: 2,
        verdict: 'MATCH',
        evidenceHash: evHash,
      });
      assert.equal(ackHex.length, 101 * 2); // 32 + 32 + 4 + 1 + 32 = 101 bytes
      assert.equal(ackHex.slice(64 * 2, 68 * 2), '02000000'); // u32 LE version=2
      assert.equal(ackHex.slice(68 * 2, 69 * 2), '00'); // MATCH=0
      assert.equal(ackHex.slice(69 * 2), evHash);

      const payHex = encodePayOncePayCcdParams({ seller: VALID_CCD_PAYEE, payableId: 42n });
      assert.equal(payHex.length, 40 * 2); // 32 + 8 = 40 bytes
      assert.equal(payHex.slice(32 * 2), '2a00000000000000'); // u64 LE 42

      const acceptHex = encodePayOnceAcceptPayeeParams({
        seller: VALID_CCD_PAYEE,
        version: 2,
        proofAnchor: 'a'.repeat(64),
      });
      assert.equal(acceptHex.length, 68 * 2); // 32 + 4 + 32 = 68 bytes

      const recTxHex = encodePayOnceRecordPaymentTxParams({
        seller: VALID_CCD_PAYEE,
        payableId: 2,
        txHash: 'c'.repeat(64),
      });
      assert.equal(recTxHex.length, 72 * 2); // 32 + 8 + 32 = 72 bytes

      const voidHex = encodePayOnceVoidPayableParams({ payableId: 7 });
      assert.equal(voidHex, '0700000000000000');

      // Governance-gated non-custodial UpdateContract builders
      const vopMatch = await probePayOnceVop({
        payee: VALID_CCD_PAYEE,
        name: 'Acme ApS',
        network: 'mainnet',
        baseUrl,
        allowLoopback: true,
      });
      const builtAck = buildPayOnceAcknowledgePayeeUpdate({ vop: vopMatch });
      assert.equal(builtAck.allowed, true);
      assert.equal(builtAck.update?.contractAddress.formatted, PAYONCE_DEPLOYED_CONTRACTS.mainnet.address);
      assert.equal(builtAck.update?.receiveName, 'payable_registry_v3.acknowledge_payee');
      assert.equal(builtAck.update?.parameterByteLength, 101);
      assert.equal(builtAck.update?.signingMode, 'non-custodial-wallet');

      // CLOSE_MATCH refuses without verified human DecisionReceipt -> passes with signed receipt
      const vopClose = await probePayOnceVop({
        payee: VALID_CCD_PAYEE,
        name: 'Acme Labs',
        network: 'mainnet',
        baseUrl,
        allowLoopback: true,
      });
      const closeNoReceipt = buildPayOnceAcknowledgePayeeUpdate({ vop: vopClose });
      assert.equal(closeNoReceipt.allowed, false);
      assert.equal(closeNoReceipt.code, 'APPROVAL_REQUIRED');
      assert.ok(closeNoReceipt.termsDigest);

      const key = generateKeyPairSync('ed25519');
      const closeReceipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-payonce-close-1',
          lobby_id: 'lobby-payonce',
          decision: 'approved',
          agent_id: 'buyer-agent',
          terms_digest: closeNoReceipt.termsDigest!,
          decided_by: 'did:ccd:mainnet:cred:owner-1',
          decided_at: new Date().toISOString(),
        }),
        { privateKey: key.privateKey, publicKey: key.publicKey, signerId: 'did:ccd:mainnet:cred:owner-1' },
      );
      const closeWithReceipt = buildPayOnceAcknowledgePayeeUpdate({
        vop: vopClose,
        humanDecisionReceipt: closeReceipt,
      });
      assert.equal(closeWithReceipt.allowed, true);
      assert.equal(closeWithReceipt.update?.metadata.verdictByte, 1);

      // NO_MATCH hard-blocked
      const vopNoMatch = await probePayOnceVop({
        payee: VALID_CCD_PAYEE,
        name: 'Impostor Corp',
        network: 'mainnet',
        baseUrl,
        allowLoopback: true,
      });
      const blockedNoMatch = buildPayOnceAcknowledgePayeeUpdate({ vop: vopNoMatch });
      assert.equal(blockedNoMatch.allowed, false);
      assert.equal(blockedNoMatch.code, PAYEE_VERIFICATION_FAILED_CODE);

      // pay_ccd builder + local PayOnceIdempotencyLedger double-pay protection
      const payLedger = new PayOnceIdempotencyLedger({ filePath: join(tempDir, 'payonce-v3-ledger.json') });
      const builtPay = buildPayOncePayCcdUpdate({
        vop: vopMatch,
        payableId: 2,
        amountMicroCcd: '10000',
        idempotencyLedger: payLedger,
      });
      assert.equal(builtPay.allowed, true);
      assert.equal(builtPay.update?.receiveName, 'payable_registry_v3.pay_ccd');
      assert.equal(builtPay.update?.parameterByteLength, 40);

      // Second attempt on same payableId fails closed before signing
      const builtPayDup = buildPayOncePayCcdUpdate({
        vop: vopMatch,
        payableId: 2,
        amountMicroCcd: '10000',
        idempotencyLedger: payLedger,
      });
      assert.equal(builtPayDup.allowed, false);
      assert.equal(builtPayDup.code, PAYABLE_ALREADY_PAID_CODE);

      // The unsigned builder must return the local ownership handle without
      // putting the token inside the serializable contract update or relay payload.
      const local = builtPay.localReservation;
      assert.ok(local?.reservationToken);
      assert.ok(!JSON.stringify(builtPay).includes(local.reservationToken));
      assert.ok(!JSON.stringify(builtPay.update).includes(local.reservationToken));
      assert.equal(payLedger.releaseUnsentReservation(local.idempotencyKey), false);
      assert.equal(payLedger.releaseUnsentReservation(local.idempotencyKey, local.reservationToken), true);
      const rebuilt = buildPayOncePayCcdUpdate({
        vop: vopMatch, payableId: 2, amountMicroCcd: '10000', idempotencyLedger: payLedger,
      });
      assert.equal(rebuilt.allowed, true);
      assert.equal(payLedger.releaseUnsentReservation(local.idempotencyKey, local.reservationToken), false);

      // Sponsored relay prepare + reject code -5 mapping
      const preparedOk = await preparePayOnceSponsoredUpdate({
        sender: VALID_CCD_SPONSOR,
        update: rebuilt.update!,
        baseUrl,
        allowLoopback: true,
      });
      assert.equal(preparedOk.ok, true);
      assert.equal(preparedOk.mode, 'sponsor-first');
      assert.equal(preparedOk.sponsor, VALID_CCD_SPONSOR);

      const builtDupForRelay = buildPayOncePayCcdUpdate({
        vop: vopMatch,
        payableId: 3,
        amountMicroCcd: '999999',
      });
      const relayRefused = await preparePayOnceSponsoredUpdate({
        sender: VALID_CCD_SPONSOR,
        update: builtDupForRelay.update!,
        baseUrl,
        allowLoopback: true,
      });
      assert.equal(relayRefused.ok, false);
      assert.equal(relayRefused.reject?.code, -5);
      assert.equal(relayRefused.reject?.agentOsCode, PAYABLE_ALREADY_PAID_CODE);
      assert.equal(mapPayOnceRejectCode(-30).agentOsCode, 'APPROVAL_REQUIRED');
    });

    await check('7. Fizzl fizzl-fzdl-v1 Merkle profile (Frits exact vector, record.tx, salted resource_sha256, Jev verdicts, FZDL anchor & /delivery/:tx)', async () => {
      // 7a. Frits's exact published test vector (body "answer 3", updated record with tx & resource_sha256, jev: null)
      const fritsKey = `x402r:${'3'.repeat(64)}`;
      const fritsBodySha = computeDeliveryResponseSha256('answer 3');
      assert.equal(fritsBodySha, 'c55ff159f576dee35e5dee061e73418cc7f3e2ab003524e08ff9901fb316f733');
      const fritsRecord: FizzlDeliveryRecord = {
        v: 1,
        day: '2026-12-12',
        at: '2026-12-12T09:30:00.000Z',
        network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
        tx: 'tx3',
        fingerprint: fritsKey,
        resource_sha256: '40cfe256fe38d66fbf997582e9e1a5cff8cf641cbe781ef94e6b09a1cf3d966f',
        status: 200,
        body_sha256: fritsBodySha,
        jev: null,
      };
      const fritsLeaf = '5103903c2db2f39f811688d97531456ab9646498b48c132f44c0711ac1653bb9';
      const fritsPath = [{ s: 'L' as const, h: '89974d3deefa1f793af8ad5a2d259f24b715019111ec6e62e0cabcec5780c695' }];
      const fritsRoot = 'd4c8a290c601f04aadf3934d036c052bdf129afa255f323178b5d3acbb70b0ce';
      assert.equal(computeFizzlDeliveryLeafHash(fritsKey, fritsRecord), fritsLeaf);
      assert.equal(
        verifyFizzlDeliveryMerkleProof({ leafHash: fritsLeaf, path: fritsPath, expectedRoot: fritsRoot }),
        true,
      );

      // Escrow verification against Frits's exact vector (jev: null -> passes hash-only, blocks when requireJevDelivered: true)
      const fritsHashOnlyRes = verifyFizzlDeliveryProofForEscrow({
        escrowId: 'escrow-frits-vector',
        verifierContractSha256: 'e'.repeat(64),
        responseBody: 'answer 3',
        expectedTxHash: 'tx3',
        envelope: {
          key: fritsKey,
          record: fritsRecord,
          leaf: fritsLeaf,
          path: fritsPath,
          root: fritsRoot,
        },
      });
      assert.equal(fritsHashOnlyRes.ok, true);
      assert.equal(fritsHashOnlyRes.profile, FIZZL_DELIVERY_PROFILE);
      assert.equal(fritsHashOnlyRes.merkleVerified, true);
      assert.equal(fritsHashOnlyRes.jevVerdict, null);

      // jev: null + requireJevDelivered: true -> fail-closed DELIVERY_JEV_UNCLEAR
      const fritsJevNullBlocked = verifyFizzlDeliveryProofForEscrow({
        escrowId: 'escrow-frits-jev-null',
        verifierContractSha256: 'e'.repeat(64),
        responseBody: 'answer 3',
        expectedTxHash: 'tx3',
        envelope: {
          key: fritsKey,
          record: fritsRecord,
          leaf: fritsLeaf,
          path: fritsPath,
          root: fritsRoot,
        },
        requireJevDelivered: true,
      });
      assert.equal(fritsJevNullBlocked.ok, false);
      assert.equal(fritsJevNullBlocked.code, DELIVERY_JEV_UNCLEAR_CODE);

      // record.tx != expectedTxHash -> fail-closed DELIVERY_TX_MISMATCH
      const fritsTxMismatch = verifyFizzlDeliveryProofForEscrow({
        escrowId: 'escrow-frits-tx-mismatch',
        verifierContractSha256: 'e'.repeat(64),
        responseBody: 'answer 3',
        expectedTxHash: 'tx999',
        envelope: {
          key: fritsKey,
          record: fritsRecord,
          leaf: fritsLeaf,
          path: fritsPath,
          root: fritsRoot,
        },
      });
      assert.equal(fritsTxMismatch.ok, false);
      assert.equal(fritsTxMismatch.code, DELIVERY_TX_MISMATCH_CODE);

      // 7b. 3-leaf tree verifies odd trailing node moves up unchanged (NOT duplicated)
      const makeRec = (n: string, body: string, jev: FizzlDeliveryRecord['jev']): FizzlDeliveryRecord => ({
        v: 1,
        day: '2026-12-12',
        at: '2026-12-12T09:30:00.000Z',
        network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb',
        tx: n.repeat(64),
        fingerprint: `x402r:${n.repeat(64)}`,
        resource_sha256: computeFizzlResourceSha256('https://buy.fizzl.eu/test', `salt-${n}`),
        status: 200,
        body_sha256: computeDeliveryResponseSha256(body),
        jev,
      });
      const rec1 = makeRec('1', 'answer 1', { verdict: 'yes', p: 0.97, by: 'typesafe.ai', q: 'delivered/v1' });
      const rec2 = makeRec('2', 'answer 2', { verdict: 'no', p: 0.94, by: 'typesafe.ai', q: 'delivered/v1' });
      const rec3 = makeRec('3', 'answer 3', { verdict: 'unsure', p: 0.51, by: 'typesafe.ai', q: 'delivered/v1' });
      const tree3 = buildFizzlDeliveryMerkleTree([
        { key: `x402r:${'3'.repeat(64)}`, record: rec3 },
        { key: `x402r:${'1'.repeat(64)}`, record: rec1 },
        { key: `x402r:${'2'.repeat(64)}`, record: rec2 },
      ]);
      // Odd 3rd leaf promotes unchanged -> its proof has ONLY 1 step (sibling on Left = hash(leaf1, leaf2))!
      const p3 = tree3.getProof(`x402r:${'3'.repeat(64)}`);
      assert.equal(p3.path.length, 1);
      assert.equal(p3.path[0]!.s, 'L');
      assert.equal(verifyFizzlDeliveryMerkleProof({ leafHash: p3.leaf, path: p3.path, expectedRoot: tree3.root }), true);

      // Jev "yes" passes when requireJevDelivered=true
      const p1 = tree3.getProof(`x402r:${'1'.repeat(64)}`);
      const jevYesPass = verifyFizzlDeliveryProofForEscrow({
        escrowId: 'escrow-jev-yes',
        verifierContractSha256: 'e'.repeat(64),
        responseBody: 'answer 1',
        expectedTxHash: '1'.repeat(64),
        envelope: { ...p1, day: '2026-12-12', anchor: null },
        requireJevDelivered: true,
      });
      assert.equal(jevYesPass.ok, true);
      assert.equal(jevYesPass.jevVerdict, 'yes');

      // Jev "no" ALWAYS blocks escrow release fail-closed
      const p2 = tree3.getProof(`x402r:${'2'.repeat(64)}`);
      const jevFail = verifyFizzlDeliveryProofForEscrow({
        escrowId: 'escrow-jev-bad',
        verifierContractSha256: 'e'.repeat(64),
        responseBody: 'answer 2',
        envelope: { ...p2, day: '2026-12-12', anchor: null },
      });
      assert.equal(jevFail.ok, false);
      assert.equal(jevFail.code, DELIVERY_JEV_NOT_DELIVERED_CODE);

      // Jev "unsure" blocks when requireJevDelivered=true, allows hash-only when requireJevDelivered=false
      const jevUnclearBlocked = verifyFizzlDeliveryProofForEscrow({
        escrowId: 'escrow-jev-unclear',
        verifierContractSha256: 'e'.repeat(64),
        responseBody: 'answer 3',
        envelope: { ...p3, day: '2026-12-12', anchor: null },
        requireJevDelivered: true,
      });
      assert.equal(jevUnclearBlocked.ok, false);
      assert.equal(jevUnclearBlocked.code, DELIVERY_JEV_UNCLEAR_CODE);

      // Preliminary paid-reply jev: "pending" ALWAYS rejected fail-closed (not final, not in leaf)
      const jevPendingBlocked = verifyFizzlDeliveryProofForEscrow({
        escrowId: 'escrow-jev-pending',
        verifierContractSha256: 'e'.repeat(64),
        responseBody: 'answer 1',
        envelope: {
          ...p1,
          record: undefined,
          bodySha256: computeDeliveryResponseSha256('answer 1'),
          jev: 'pending' as unknown as FizzlDeliveryRecord['jev'],
          day: '2026-12-12',
          anchor: null,
        },
      });
      assert.equal(jevPendingBlocked.ok, false);
      assert.equal(jevPendingBlocked.code, DELIVERY_JEV_UNCLEAR_CODE);

      // Tampered leaf rejected with DELIVERY_LEAF_MISMATCH
      const badLeaf = verifyFizzlDeliveryProofForEscrow({
        escrowId: 'escrow-bad-leaf',
        verifierContractSha256: 'e'.repeat(64),
        responseBody: 'answer 1',
        envelope: { ...tree3.getProof(`x402r:${'1'.repeat(64)}`), leaf: '0'.repeat(64), day: '2026-12-12', anchor: null },
      });
      assert.equal(badLeaf.ok, false);
      assert.equal(badLeaf.code, DELIVERY_LEAF_MISMATCH_CODE);

      // 7c. Daily Concordium mainnet FZDL anchor memo parser
      const parsedMemo = parseFizzlDailyAnchorMemo(
        JSON.stringify({
          FZDL: 1,
          index: 'Fizzl deliveries',
          day: '2026-12-12',
          records: 3,
          root: tree3.root,
          verify: 'fizzl.eu/concordium',
        }),
      );
      assert.equal(parsedMemo.valid, true);
      assert.equal(parsedMemo.anchor?.root, tree3.root);

      // 7d. Live loopback HTTP GET /delivery/:tx (incl. record.tx match + mismatch rejection) + salted resource_sha256 + PLL escrow release!
      const feedMismatch = await fetchDeliveryProofFromFeed({
        baseUrl,
        txHash: 'wrong-tx-test',
        allowLoopback: true,
      });
      assert.equal(feedMismatch.ok, false);
      assert.ok(feedMismatch.error?.includes(DELIVERY_TX_MISMATCH_CODE));

      const feedRes = await fetchDeliveryProofFromFeed({
        baseUrl,
        txHash: '3'.repeat(64),
        allowLoopback: true,
      });
      assert.equal(feedRes.ok, true);
      assert.equal(feedRes.profile, FIZZL_DELIVERY_PROFILE);
      assert.ok(feedRes.fizzlEnvelope);
      assert.equal(
        computeFizzlDeliveryLeafHash(feedRes.fizzlEnvelope!.key, feedRes.fizzlEnvelope!.record),
        feedRes.fizzlEnvelope!.leaf,
      );

      // Wrong buyer salt fails closed with DELIVERY_RESOURCE_MISMATCH; omitting salt skips check
      const badSaltRes = verifyFizzlDeliveryProofForEscrow({
        escrowId: 'escrow-bad-salt',
        verifierContractSha256: 'e'.repeat(64),
        responseBody: 'answer 3',
        expectedTxHash: '3'.repeat(64),
        expectedResourceUrl: 'https://buy.fizzl.eu/api/v1/answer',
        resourceSalt: 'wrong-salt',
        envelope: feedRes.fizzlEnvelope!,
        requireJevDelivered: true,
      });
      assert.equal(badSaltRes.ok, false);
      assert.equal(badSaltRes.code, DELIVERY_RESOURCE_MISMATCH_CODE);

      const transport = new InMemoryPllEscrowTransport();
      const vContract = createHash('sha256').update('fzdl-v1-contract').digest('hex');
      const prep = await transport.prepareLock({
        commitmentInput: {
          escrowId: 'escrow-fzdl-live',
          network: 'ccd:mainnet',
          buyerAddress: SAMPLE_BUYER,
          sellerAddress: SAMPLE_SELLER,
          assetKind: 'CCD',
          amount: '10000',
          verifierContractSha256: vContract,
          buyerDecisionReceiptDigest: createHash('sha256').update('buyer-receipt-fzdl').digest('hex'),
          arbitrators: [SAMPLE_BUYER, SAMPLE_SELLER],
          arbitratorQuorumM: 2,
          expiresAtUnix: Math.floor(Date.now() / 1000) + 3600,
        },
      });
      const fin = await transport.verifyLockFinality('escrow-fzdl-live', prep.commitment.commitmentHex);
      assert.equal(fin.finalized, true);
      const verifiedLive = verifyFizzlDeliveryProofForEscrow({
        escrowId: 'escrow-fzdl-live',
        verifierContractSha256: vContract,
        responseBody: 'answer 3',
        expectedTxHash: '3'.repeat(64),
        expectedResourceUrl: 'https://buy.fizzl.eu/api/v1/answer',
        resourceSalt: 'buyer-salt-99',
        envelope: feedRes.fizzlEnvelope!,
        requireJevDelivered: true,
      });
      assert.equal(verifiedLive.ok, true);
      const released = await transport.releaseWithVerdict({
        escrowId: 'escrow-fzdl-live',
        commitmentHex: prep.commitment.commitmentHex,
        verifierContractSha256: vContract,
        verdict: verifiedLive.verdict,
      });
      assert.equal(released.ok, true);
      assert.equal(released.state, 'released');

      const recon = await reconcileFacilitatorTransactions(
        `${baseUrl}/transactions.json`,
        { txHash: '3'.repeat(64) },
        { allowLoopback: true },
      );
      assert.equal(recon.ok, true);
      assert.equal(recon.matched, true);
      assert.equal((recon.record?.delivery as { root?: string })?.root, fritsRoot);
    });

    console.log('\nALL 7/7 SPRINT 22.2.0 VOP, PAY-ONCE, X402 DOCTOR & FIZZL FZDL-V1 PROOF-OF-DELIVERY CHECKS PASSED.\n');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('verify-payee-vop-and-delivery failed:', err);
  process.exit(1);
});
