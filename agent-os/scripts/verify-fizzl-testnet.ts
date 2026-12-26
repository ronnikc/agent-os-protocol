// SPDX-License-Identifier: Apache-2.0
// Offline exercise of Agent OS commerce, the real Concordium sender SDK and a synthetic merchant.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, buildAccountSigner, SequenceNumber } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { CONCORDIUM_TESTNET_CAIP2 as network } from '@x402/concordium';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { purchase, quote, recipient, recover, resource, sponsor, type Chain } from './fizzl-testnet.js';
import { fizzlTestnet } from './fizzl-testnet-cli.js';

const payer = AccountAddress.fromBuffer(new Uint8Array(32).fill(13).buffer).address;
const transaction = 'ab'.repeat(32);
const offer = { scheme: 'exact', amount: '1000', asset: 'CCD', network, payTo: recipient,
  maxTimeoutSeconds: 120, extra: { feePayer: sponsor } };
function challenge(changes = {}, required = true) {
  return new Response(null, { status: 402, headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
    x402Version: 2, resource: { url: resource }, accepts: [{ ...offer, ...changes }],
    extensions: required ? { 'payment-identifier': { info: { required } } } : {},
  }) } });
}

for (const changed of [{ amount: '999' }, { amount: '1001' }, { asset: 'USDC' }, { scheme: 'upto' },
  { network: 'ccd:mainnet' }, { extra: { feePayer: payer } }, { payTo: payer }, { maxTimeoutSeconds: 121 }]) {
  await assert.rejects(quote(async () => challenge(changed)), /Unapproved/);
}
await assert.rejects(quote(async () => challenge({}, false)), /Unapproved/);
for (const bad of [['run'], ['run', '--dry-run'], ['run', '--approve-1000-microccd', '--network', 'mainnet'],
  ['recover', 'https://example.org'], ['quote', '--approve-1000-microccd']]) {
  await assert.rejects(fizzlTestnet(bad), /Usage/);
}

const realNonce = ConcordiumGRPCNodeClient.prototype.getNextAccountNonce;
ConcordiumGRPCNodeClient.prototype.getNextAccountNonce = async () => ({ nonce: SequenceNumber.create(7n), allFinal: true });
async function exercise(fault: string) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-os-fizzl-'));
  const sent: string[] = [];
  let signs = 0, verifications = 0, waits = 0;
  try {
    const signer = buildAccountSigner('04'.repeat(32));
    const chain: Chain = {
      async snapshot(address, key) {
        assert.equal(address, payer);
        if (key || fault === 'unsettled') return { nonce: '7', balance: '5000', height: '3' };
        return { nonce: fault === 'double' ? '9' : '8', balance: fault === 'fee' ? '3999' : '4000', height: '7' };
      },
      async verify(address, hash) {
        assert.equal(address, payer);
        assert.equal(hash, transaction);
        verifications++;
        if (fault === 'chain') throw new Error('bad transfer');
      },
    };
    const send: typeof fetch = async (url, init) => {
      assert.equal(String(url), resource);
      assert.equal(init?.method, 'GET');
      assert.equal(init.redirect, 'error');
      const header = new Headers(init.headers).get('PAYMENT-SIGNATURE');
      if (!header) return challenge();
      assert.ok(readFileSync(join(dir, 'ticket')).length);
      sent.push(header);
      if (sent.length === 1) {
        if (fault === 'loss') throw new Error('connection reset');
        return new Response(null, { status: 502 });
      }
      assert.ok(waits >= 1);
      if (fault === 'restart' && sent.length === 2) throw new Error('restart');
      if (fault === 'conflict') return Response.json({ error: 'payment_identifier_conflict' },
        { status: 409, headers: { 'Retry-After': '5' } });
      if (fault === 'busy') return Response.json({ error: 'operation_in_flight' },
        { status: 409, headers: { 'Retry-After': '60' } });
      const receipt = encodePaymentResponseHeader({
        success: true, transaction, network, payer: fault === 'wrong buyer' ? recipient : payer,
        ...(fault === 'receipt' && sent.length === 3 ? { extensions: { changed: true } } : {}),
      });
      const bytes = JSON.stringify({ paid: true, recovered: true, transaction, payer });
      return new Response(bytes + (fault === 'bytes' && sent.length === 3 ? ' ' : ''),
        { headers: { 'PAYMENT-RESPONSE': receipt } });
    };
    const ctx = { dir, key: randomBytes(32), chain, send, wait: async (ms?: number) => {
      assert.ok(ms && ms >= 2000); waits++;
    } };
    const start = () => purchase(ctx, payer, 'synthetic', {
      getSignatureCount: () => 1n, sign(digest) { signs++; return signer.sign(digest); },
    });
    if (fault === 'loss' || fault === '502' || fault === 'restart') {
      if (fault === 'restart') {
        await assert.rejects(start(), /restart/);
        await assert.rejects(recover({ ...ctx, key: randomBytes(32) }));
        assert.equal(sent.length, 2);
      }
      const report = fault === 'restart' ? await recover({ ...ctx }) : await start();
      assert.equal(report.firstPaidResponse, fault === 'loss' ? 'connection_lost' : 502);
      assert.equal(report.signatureCount, 1);
      assert.equal(verifications, 1);
      assert.equal(sent.length, fault === 'restart' ? 4 : 3);
    } else {
      const expected: Record<string, RegExp> = {
        conflict: /HTTP 409/, busy: /Wait 60/, chain: /bad transfer/, bytes: /Changed receipt/,
        receipt: /Changed receipt/, 'wrong buyer': /Receipt mismatch/, fee: /one finalized/,
        double: /one finalized/, unsettled: /one finalized/,
      };
      await assert.rejects(start(), expected[fault]);
      if (fault === 'conflict' || fault === 'busy') {
        await assert.rejects(recover(ctx), fault === 'busy' ? /Retry-After/ : /Terminal/);
        assert.equal(sent.length, 2);
      }
      if (['fee', 'double', 'unsettled'].includes(fault)) assert.equal(sent.length, 1);
    }
    await assert.rejects(start(), /EEXIST/);
    assert.equal(signs, 1);
    assert.equal(new Set(sent).size, 1);
    assert.ok(!readFileSync(join(dir, 'ticket')).includes(sent[0]));
    const decoded = decodePaymentSignatureHeader(sent[0]);
    assert.ok(decoded.payload.signedTransaction);
    const ext = decoded.extensions?.['payment-identifier'] as { info: { required: boolean; id: string } };
    assert.equal(ext.info.required, true);
    assert.match(ext.info.id, /^pay_[a-zA-Z0-9_-]{16,124}$/);
    const [row] = JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'));
    assert.equal(row.state, ['502', 'loss', 'restart'].includes(fault) ? 'settled' : 'reserved');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
try {
  for (const f of ['502', 'loss', 'restart', 'wrong buyer', 'conflict', 'busy', 'bytes', 'receipt', 'fee',
    'unsettled', 'double', 'chain']) await exercise(f);
} finally { ConcordiumGRPCNodeClient.prototype.getNextAccountNonce = realNonce; }
console.log('PASS Fizzl Testnet pilot, 12 offline scenarios plus quote and CLI guards. No live spend.');
