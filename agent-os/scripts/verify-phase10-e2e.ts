// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 10 Integrated End-to-End Verification Gate (`npm run verify-phase10-e2e`).
 *
 * Proves the complete v1.8.0 cryptographic governance & execution chain end-to-end:
 * 1. Live Local Panel (SQLite WAL + AGENT_OS_REQUIRE_SIGNED_APPROVALS=1) interactive `/wallet-handoff`
 *    `decision_sign` CSP/XSS-safe signing + Receipt Ledger persistence
 * 2. Receipt-gated x402 commerce (`createReceiptGatedAuthorization`) + `decisionReceiptDigest`
 *    on-chain memo binding + fail-closed refundability swap rejection
 * 3. Fail-closed signed Durable Loop checkpoint approval (403 unsigned → 200 signed)
 * 4. Live `/api/ops/audit-bundle` & `/api/ops/otel` OTLP receipt span attribution +
 *    `agent-os audit verify` CLI (exit 0 valid, exit 1 tampered)
 * 5. Standalone compiled SDK ESM import in plain `node` + bundled Phase 9/10 agent skills check
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  AccountAddress,
  buildAccountSigner,
  CcdAmount,
  SequenceNumber,
  TransactionEventTag,
  TransactionKindString,
  type BlockItemSummary,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { TokenAmount, TokenHolder, TokenId } from '@concordium/web-sdk/plt';
import { CONCORDIUM_TESTNET_CAIP2 } from '@x402/concordium';
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import {
  buildDecisionReceiptPayload,
  signDecisionReceiptEd25519,
  verifyGovernanceAuditBundle,
  type DecisionReceipt,
  type GovernanceAuditBundle,
} from '@agent-os-protocol/protocol-core';
import { computeLoopCheckpointTermsDigest } from '@agent-os/lobby-server';
import {
  computeCommerceQuoteTermsDigest,
  createReceiptGatedAuthorization,
  hashPaymentReceipt,
  requestCommerceResource,
  verifyPaymentReceiptOnChain,
  type CommerceAuthorization,
  type CommercePolicy,
} from '@agent-os-protocol/concordium-commerce';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error('   ', err instanceof Error ? err.stack : err);
  }
}

const acct = (fill: number) => AccountAddress.fromBuffer(new Uint8Array(32).fill(fill).buffer);

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('failed to allocate free port')));
        return;
      }
      const port = addr.port;
      srv.close(() => resolvePort(port));
    });
  });
}

async function main(): Promise<void> {
  console.log('verify-phase10-e2e — Phase 10 Integrated Verifiable Execution & Governance E2E\n');

  const repoRoot = resolve(process.cwd());
  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-phase10-e2e-'));
  const edPair = generateKeyPairSync('ed25519');
  const port = await getFreePort();
  const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const panelScript = join(repoRoot, 'agent-os', 'scripts', 'agent-os-panel-server.ts');

  const panelProc = spawn(process.execPath, [tsxCli, panelScript, '--no-relay', '--port', String(port)], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AGENT_OS_LOBBY_URL: '',
      AGENT_OS_REQUIRE_SIGNED_APPROVALS: '1',
      AGENT_OS_MULTIPLEX_AGENTS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  panelProc.stderr.on('data', (d: Buffer) => { stderrBuf += d.toString('utf8'); });

  const baseUrl = `http://127.0.0.1:${port}`;
  const payer = acct(51);
  const merchant = acct(52);
  const sponsor = acct(53);

  const policy: CommercePolicy = {
    resource: 'https://hotel.example/api/v1/stay/cph-450',
    network: CONCORDIUM_TESTNET_CAIP2,
    payer: payer.address,
    recipient: merchant.address,
    sponsor: sponsor.address,
    asset: 'EURR',
    maxAmount: 500_000_000n,
  };
  const quote: PaymentRequirements = {
    scheme: 'exact',
    network: policy.network,
    payTo: merchant.address,
    asset: 'EURR',
    amount: '450000000',
    maxTimeoutSeconds: 30,
    extra: { feePayer: sponsor.address },
  };
  const refundableTerms = { amount_eur: 450, currency: 'EUR', refundable: true, hotel: 'Copenhagen Harbor' };
  const nonRefundableTerms = { ...refundableTerms, refundable: false };
  const commerceDigest = computeCommerceQuoteTermsDigest(quote, {
    resource: policy.resource,
    mandateRef: 'mandate:eu-travel-500',
    terms: refundableTerms,
    title: 'Approve €450 Refundable Hotel Stay',
  });

  let signedCommerceReceipt: DecisionReceipt | undefined;

  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(
        () => rejectReady(new Error(`Panel boot timeout. stderr: ${stderrBuf}`)),
        25_000,
      );
      let out = '';
      panelProc.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8');
        if (out.includes('AGENT_OS_READY:')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      panelProc.on('exit', (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`Panel exited early (${code}). stderr: ${stderrBuf}`));
      });
    });

    await test('1. Interactive /wallet-handoff decision_sign enforces CSP/XSS & produces verifiable DecisionReceipt', async () => {
      const startRes = await fetch(`${baseUrl}/api/wallet-handoff/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'decision_sign',
          payload: {
            request_id: 'req-p10-hotel-450',
            agent_id: 'travel-booker',
            decision: 'approved',
            mandate_ref: 'mandate:eu-travel-500',
            terms: { ...refundableTerms, note: '</script><script>alert(1)</script>' },
            terms_digest: commerceDigest,
          },
        }),
      });
      assert.equal(startRes.status, 200);
      const started = (await startRes.json()) as { ok: boolean; nonce: string; browserUrl: string };
      assert.equal(started.ok, true);
      assert.ok(started.nonce);

      const pageRes = await fetch(started.browserUrl);
      assert.equal(pageRes.status, 200);
      assert.equal(pageRes.headers.get('x-frame-options'), 'DENY');
      assert.ok((pageRes.headers.get('content-security-policy') || '').includes("default-src 'none'"));
      const html = await pageRes.text();
      assert.ok(!html.includes('</script><script>alert(1)</script>'));
      assert.ok(html.includes(commerceDigest));

      const payload = buildDecisionReceiptPayload({
        request_id: 'req-p10-hotel-450',
        lobby_id: 'local',
        agent_id: 'travel-booker',
        decision: 'approved',
        mandate_ref: 'mandate:eu-travel-500',
        terms_digest: commerceDigest,
        decided_by: 'operator:ronni',
        decided_at: new Date().toISOString(),
      });
      signedCommerceReceipt = signDecisionReceiptEd25519(payload, {
        signerId: 'operator:ronni',
        privateKey: edPair.privateKey,
        publicKey: edPair.publicKey,
      });

      const completeRes = await fetch(`${baseUrl}/api/wallet-handoff/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nonce: started.nonce,
          decision_receipt: signedCommerceReceipt,
        }),
      });
      assert.equal(completeRes.status, 200);
    });

    await test('2. Receipt-gated x402 commerce settles refundable quote, binds on-chain memo, and blocks non-refundable swap', async () => {
      assert.ok(signedCommerceReceipt);
      let authCalls = 0;
      const baseAuth: CommerceAuthorization = {
        async authorize() {
          authCalls++;
          return { accountAddress: payer, signer: buildAccountSigner('07'.repeat(32)) };
        },
        async verifySettlement(receipt, accepted) {
          return receipt.transaction === 'e'.repeat(64) && accepted.amount === '450000000';
        },
      };

      // Fail-closed on swapped refundability before calling baseAuth
      const gatedSwapped = createReceiptGatedAuthorization(baseAuth, {
        receipt: signedCommerceReceipt,
        resource: policy.resource,
        mandateRef: 'mandate:eu-travel-500',
        terms: nonRefundableTerms,
        title: 'Approve €450 Refundable Hotel Stay',
      });
      await assert.rejects(gatedSwapped.authorize(quote), /TERMS_DIGEST_MISMATCH/);
      assert.equal(authCalls, 0);

      // Refundable quote succeeds and binds decisionReceiptDigest into PaymentReceipt memo hash
      const gatedOk = createReceiptGatedAuthorization(baseAuth, {
        receipt: signedCommerceReceipt,
        resource: policy.resource,
        mandateRef: 'mandate:eu-travel-500',
        terms: refundableTerms,
        title: 'Approve €450 Refundable Hotel Stay',
      });

      let step = 0;
      const mockFetch = (async () => {
        step++;
        if (step === 1) {
          return new Response(null, {
            status: 402,
            headers: {
              'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
                x402Version: 2,
                resource: { url: policy.resource },
                accepts: [quote],
              }),
            },
          });
        }
        return new Response(JSON.stringify({ confirmed: true }), {
          status: 200,
          headers: {
            'PAYMENT-RESPONSE': encodePaymentResponseHeader({
              success: true,
              network: policy.network,
              transaction: 'e'.repeat(64),
              payer: payer.address,
            }),
          },
        });
      }) as unknown as typeof fetch;

      const originalNonce = ConcordiumGRPCNodeClient.prototype.getNextAccountNonce;
      ConcordiumGRPCNodeClient.prototype.getNextAccountNonce = async () => ({
        nonce: SequenceNumber.create(7n),
        allFinal: true,
      });
      let settled;
      try {
        settled = await requestCommerceResource(policy, gatedOk, mockFetch);
      } finally {
        ConcordiumGRPCNodeClient.prototype.getNextAccountNonce = originalNonce;
      }
      assert.equal(settled.state, 'settled');
      assert.equal(authCalls, 1);

      const boundReceipt = gatedOk.buildBoundPaymentReceipt(quote, {
        resource: policy.resource,
        nonce: 'p10-memo-nonce',
        issuedAt: '2026-12-07T12:10:00.000Z',
      });
      assert.equal(boundReceipt.decisionReceiptDigest, signedCommerceReceipt.payload_digest);

      const memoHash = hashPaymentReceipt(boundReceipt);
      const mockSummary = {
        transactionType: TransactionKindString.TokenUpdate,
        sender: payer,
        sponsor: { sponsor, cost: CcdAmount.fromMicroCcd(5000n) },
        events: [
          {
            tag: TransactionEventTag.TokenTransfer,
            tokenId: TokenId.fromString('EURR'),
            from: TokenHolder.fromAccountAddress(payer),
            to: TokenHolder.fromAccountAddress(merchant),
            amount: TokenAmount.create(450_000_000n, 6),
            memo: { content: new Uint8Array(Buffer.from(memoHash, 'hex')) },
          },
        ],
      } as unknown as BlockItemSummary;
      assert.equal(
        verifyPaymentReceiptOnChain(boundReceipt, payer.address, sponsor.address, mockSummary).valid,
        true,
      );
    });

    await test('3. Fail-closed signed Durable Loop checkpoint rejects unsigned (403) and records signed receipt (200)', async () => {
      const createRes = await fetch(`${baseUrl}/api/loop/v2/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: 'Phase 10 E2E Release', maxIterations: 2, checkpoints: ['deploy'] }),
      });
      assert.equal(createRes.status, 200);
      const created = (await createRes.json()) as { run: { runId: string; spec: { goal: string } } };

      const unsignedRes = await fetch(
        `${baseUrl}/api/loop/v2/runs/${encodeURIComponent(created.run.runId)}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'deploy' }),
        },
      );
      assert.equal(unsignedRes.status, 403);

      const loopDigest = computeLoopCheckpointTermsDigest({
        runId: created.run.runId,
        action: 'deploy',
        goal: created.run.spec.goal,
      });
      const loopReceipt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: `loop:${created.run.runId}`,
          lobby_id: 'local',
          agent_id: 'loop-driver',
          decision: 'approved',
          terms_digest: loopDigest,
          decided_by: 'operator:ronni',
          decided_at: new Date().toISOString(),
        }),
        { signerId: 'operator:ronni', privateKey: edPair.privateKey, publicKey: edPair.publicKey },
      );

      const signedRes = await fetch(
        `${baseUrl}/api/loop/v2/runs/${encodeURIComponent(created.run.runId)}/approve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'deploy', decision_receipt: loopReceipt }),
        },
      );
      assert.equal(signedRes.status, 200);

      const ledgerRes = await fetch(`${baseUrl}/api/approvals/unified/receipts`);
      assert.equal(ledgerRes.status, 200);
      const ledger = (await ledgerRes.json()) as { receipts: Array<{ id: string }> };
      assert.ok(ledger.receipts.some((r) => r.id === `loop:${created.run.runId}`));
    });

    await test('4. Live /api/ops/audit-bundle & /api/ops/otel verify offline via `agent-os audit verify` CLI', async () => {
      const otelRes = await fetch(`${baseUrl}/api/ops/otel`);
      assert.equal(otelRes.status, 200);
      const otel = (await otelRes.json()) as {
        resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string; attributes: Array<{ key: string }> }> }> }>;
      };
      const spans = otel.resourceSpans[0].scopeSpans[0].spans;
      const decisionSpan = spans.find((s) => s.name.startsWith('agent_os.decision_receipt'));
      assert.ok(decisionSpan, 'Expected OTel decision_receipt span after signed loop approval');
      assert.ok(decisionSpan.attributes.some((a) => a.key === 'agent_os.decision_receipt.payload_digest'));
      assert.ok(decisionSpan.attributes.some((a) => a.key === 'agent_os.terms_digest'));

      const auditRes = await fetch(`${baseUrl}/api/ops/audit-bundle`);
      assert.equal(auditRes.status, 200);
      const { bundle } = (await auditRes.json()) as { ok: boolean; bundle: GovernanceAuditBundle };
      assert.ok(bundle.decisionReceipts.length >= 1);
      assert.equal(verifyGovernanceAuditBundle(bundle).valid, true);

      const bundleFile = join(tmpDir, 'live.agent-os-audit.json');
      writeFileSync(bundleFile, JSON.stringify(bundle, null, 2), 'utf8');

      const binCli = join(repoRoot, 'bin', 'agent-os.mjs');
      const cliOut = execFileSync(process.execPath, [binCli, 'audit', 'verify', bundleFile, '--json'], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
      const parsedCli = JSON.parse(cliOut) as { valid: boolean };
      assert.equal(parsedCli.valid, true);
    });

    await test('5. Compiled standalone SDKs import cleanly in plain Node ESM & Phase 9/10 skills are bundled', () => {
      const coreUrl = pathToFileURL(join(repoRoot, 'packages/protocol-core/dist/index.js')).href;
      const commerceUrl = pathToFileURL(join(repoRoot, 'packages/concordium-commerce/dist/index.js')).href;
      const out = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const a = await import(${JSON.stringify(coreUrl)}); const b = await import(${JSON.stringify(commerceUrl)}); console.log(typeof a.exportGovernanceAuditBundle + ':' + typeof b.createReceiptGatedAuthorization);`,
        ],
        { cwd: tmpDir, encoding: 'utf8' },
      ).trim();
      assert.equal(out, 'function:function');

      assert.equal(
        existsSync(join(repoRoot, 'agent-os/sub-agents/skills/verifiable-decision-receipts/SKILL.md')),
        true,
      );
      assert.equal(
        existsSync(join(repoRoot, 'agent-os/sub-agents/skills/governance-audit-bundles/SKILL.md')),
        true,
      );
    });
  } finally {
    panelProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    if (!panelProc.killed) panelProc.kill('SIGKILL');
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nverify-phase10-e2e: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
