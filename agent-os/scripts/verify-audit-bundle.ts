// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 10.3.0 (`AO-10D`) Verification — Tamper-Evident Governance Audit Bundles
 * & OpenTelemetry DecisionReceipt Attribution.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  exportGovernanceAuditBundle,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
  verifyGovernanceAuditBundle,
  type GovernanceAuditBundle,
} from '@agent-os-protocol/protocol-core';
import { exportOpenTelemetryTraces } from '@agent-os/lobby-server';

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
  console.log('verify-audit-bundle — Sprint 10.3.0 Governance Audit Bundles & OTel Receipt Attribution\n');

  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-sprint-10-3-'));
  const edPair = generateKeyPairSync('ed25519');
  const esPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });

  const termsDigest = computeRequestTermsDigest({
    category: 'general',
    title: 'Approve €450 Refundable Hotel Stay',
    mandate_ref: 'mandate:travel-eu-500',
    terms: { amount_eur: 450, refundable: true },
  });

  const edReceipt = signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: 'req-audit-ed25519',
      lobby_id: 'local',
      agent_id: 'travel-booker',
      decision: 'approved',
      mandate_ref: 'mandate:travel-eu-500',
      terms_digest: termsDigest,
      decided_by: 'operator:ronni',
      decided_at: '2026-12-07T12:00:00.000Z',
    }),
    {
      signerId: 'operator:ronni-ed25519',
      privateKey: edPair.privateKey,
      publicKey: edPair.publicKey,
    },
  );

  const esReceipt = signDecisionReceiptEs256(
    buildDecisionReceiptPayload({
      request_id: 'req-audit-es256',
      lobby_id: 'local',
      agent_id: 'release-engineer',
      decision: 'approved',
      mandate_ref: 'mandate:prod-release',
      terms_digest: termsDigest,
      decided_by: 'passkey:ronni',
      decided_at: '2026-12-07T12:05:00.000Z',
    }),
    {
      signerId: 'passkey:ronni-es256',
      privateKey: esPair.privateKey,
      publicKey: esPair.publicKey,
    },
  );

  try {
    await test('1. exportGovernanceAuditBundle strips secrets, builds SHA-256 chain, and verifies offline', () => {
      const bundle = exportGovernanceAuditBundle({
        workspaceName: 'audit-demo',
        lobbyId: 'local-audit',
        events: [
          {
            event_id: 'evt-1',
            type: 'request_decided',
            actor_id: 'operator:ronni',
            at: '2026-12-07T12:00:00.000Z',
            detail: 'Used secret sk-proj-1234567890abcdefghijklmnop',
            api_key: 'MUST_BE_STRIPPED',
            private_key: '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----',
          },
        ],
        decisionReceipts: [edReceipt, esReceipt],
        mandateSummaries: [
          {
            mandateRef: 'mandate:travel-eu-500',
            agentId: 'travel-booker',
            status: 'active',
            cap: '500 EUR',
          },
        ],
        paymentReceipts: [
          {
            receiptHash: 'd'.repeat(64),
            decisionReceiptDigest: edReceipt.payload_digest,
            amount: '450000000',
            asset: 'EURR',
            network: 'concordium:testnet',
          },
        ],
      });

      assert.equal(bundle.chain.length, 5);
      assert.ok(bundle.redactionStats.strippedFields >= 2);
      assert.ok(bundle.redactionStats.redactedStrings >= 1);
      assert.ok(!JSON.stringify(bundle).includes('MUST_BE_STRIPPED'));
      assert.ok(!JSON.stringify(bundle).includes('sk-proj-1234567890'));

      const check = verifyGovernanceAuditBundle(bundle);
      assert.equal(check.valid, true, check.errors.join('; '));
      assert.equal(check.stats.chainLength, 5);
      assert.equal(check.stats.verifiedReceipts, 2);
      assert.equal(check.stats.paymentReceipts, 1);
    });

    await test('2. verifyGovernanceAuditBundle fails closed on broken chain, bad sha256, tampered receipt, or leaked secret', () => {
      const base = exportGovernanceAuditBundle({
        workspaceName: 'tamper-demo',
        events: [{ event_id: 'e1', type: 'request_decided', actor_id: 'op', at: '2026-12-07T12:00:00Z' }],
        decisionReceipts: [edReceipt],
      });

      // 2a: Broken chain entry payload
      const brokenChain = structuredClone(base);
      brokenChain.chain[0].summary = 'TAMPERED_SUMMARY';
      const r1 = verifyGovernanceAuditBundle(brokenChain);
      assert.equal(r1.valid, false);
      assert.ok(r1.errors.some((e) => e.includes('CHAIN_ENTRY_HASH_MISMATCH')));

      // 2b: Modified bundleSha256
      const badSha = { ...base, bundleSha256: '0'.repeat(64) };
      const r2 = verifyGovernanceAuditBundle(badSha);
      assert.equal(r2.valid, false);
      assert.ok(r2.errors.some((e) => e.includes('BUNDLE_SHA256_MISMATCH')));

      // 2c: Tampered DecisionReceipt signature
      const badReceipt = structuredClone(base);
      badReceipt.decisionReceipts[0].signature = 'AAAA';
      const r3 = verifyGovernanceAuditBundle(badReceipt);
      assert.equal(r3.valid, false);
      assert.ok(r3.errors.some((e) => e.includes('RECEIPT_SIGNATURE_INVALID')));

      // 2d: Secret contamination injected into bundle
      const secretInjected = structuredClone(base) as unknown as Record<string, unknown>;
      (secretInjected.chain as Array<Record<string, unknown>>)[0].api_key = 'sk-ant-1234567890abcdefghijklmnop';
      const r4 = verifyGovernanceAuditBundle(secretInjected as unknown as GovernanceAuditBundle);
      assert.equal(r4.valid, false);
      assert.ok(r4.errors.some((e) => e.includes('FORBIDDEN_KEY_DETECTED')));
    });

    await test('3. exportOpenTelemetryTraces attaches DecisionReceipt digest, terms_digest, and mandate_ref spans', () => {
      const otlp = exportOpenTelemetryTraces({
        serviceName: 'agent-os-protocol',
        serviceVersion: '1.8.0',
        outcomes: [
          {
            id: 'out-1',
            agentSlug: 'travel-booker',
            status: 'completed',
            decisionReceiptDigest: edReceipt.payload_digest,
            termsDigest: edReceipt.payload.terms_digest,
            mandateRef: 'mandate:travel-eu-500',
          },
        ],
        decisionReceipts: [edReceipt],
      });

      const spans = otlp.resourceSpans[0].scopeSpans[0].spans;
      assert.equal(spans.length, 2);
      const receiptSpan = spans.find((s) => s.name.startsWith('agent_os.decision_receipt'));
      assert.ok(receiptSpan);
      const attrMap = Object.fromEntries(receiptSpan.attributes.map((a) => [a.key, a.value.stringValue]));
      assert.equal(attrMap['agent_os.decision_receipt.payload_digest'], edReceipt.payload_digest);
      assert.equal(attrMap['agent_os.terms_digest'], edReceipt.payload.terms_digest);
      assert.equal(attrMap['agent_os.mandate_ref'], 'mandate:travel-eu-500');
      assert.equal(attrMap['agent_os.decision_receipt.signer_scheme'], 'ed25519');
    });

    await test('4. CLI `agent-os audit export` and `agent-os audit verify` return exit 0 on valid and exit 1 on tampered', () => {
      const repoRoot = resolve(process.cwd());
      const binCli = join(repoRoot, 'bin', 'agent-os.mjs');
      const receiptsFile = join(tmpDir, 'receipts.json');
      const outBundleFile = join(tmpDir, 'out.agent-os-audit.json');
      writeFileSync(receiptsFile, JSON.stringify([edReceipt, esReceipt], null, 2), 'utf8');

      const exportOut = execFileSync(
        process.execPath,
        [binCli, 'audit', 'export', '--receipts', receiptsFile, '--out', outBundleFile, '--workspace', 'cli-test'],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      const exportSummary = JSON.parse(exportOut) as { ok: boolean; decisionReceipts: number };
      assert.equal(exportSummary.ok, true);
      assert.equal(exportSummary.decisionReceipts, 2);

      const verifyOut = execFileSync(
        process.execPath,
        [binCli, 'audit', 'verify', outBundleFile, '--json'],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      const verifySummary = JSON.parse(verifyOut) as { valid: boolean; stats: { verifiedReceipts: number } };
      assert.equal(verifySummary.valid, true);
      assert.equal(verifySummary.stats.verifiedReceipts, 2);

      // Tamper the exported file and assert exit code 1
      const tampered = JSON.parse(readFileSync(outBundleFile, 'utf8')) as GovernanceAuditBundle;
      tampered.workspaceName = 'TAMPERED';
      const tamperedFile = join(tmpDir, 'tampered.agent-os-audit.json');
      writeFileSync(tamperedFile, JSON.stringify(tampered, null, 2), 'utf8');

      let failedAsExpected = false;
      try {
        execFileSync(process.execPath, [binCli, 'audit', 'verify', tamperedFile, '--json'], {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (err: unknown) {
        const status = (err as { status?: number }).status;
        failedAsExpected = status === 1;
      }
      assert.equal(failedAsExpected, true, 'tampered audit bundle must exit with code 1');
    });

    await test('5. Live Local Panel GET /api/ops/audit-bundle returns verifiable bundle & GET /api/ops/otel succeeds', async () => {
      const repoRoot = resolve(process.cwd());
      const port = await getFreePort();
      const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const panelScript = join(repoRoot, 'agent-os', 'scripts', 'agent-os-panel-server.ts');

      const child = spawn(process.execPath, [tsxCli, panelScript, '--no-relay', '--port', String(port)], {
        cwd: repoRoot,
        env: { ...process.env, AGENT_OS_LOBBY_URL: '', AGENT_OS_MULTIPLEX_AGENTS: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          const timer = setTimeout(() => rejectReady(new Error('Panel boot timeout')), 20_000);
          let buf = '';
          child.stdout.on('data', (d: Buffer) => {
            buf += d.toString('utf8');
            if (buf.includes('AGENT_OS_READY:')) {
              clearTimeout(timer);
              resolveReady();
            }
          });
          child.on('exit', (code) => {
            clearTimeout(timer);
            rejectReady(new Error(`Panel exited early (${code})`));
          });
        });

        const auditRes = await fetch(`http://127.0.0.1:${port}/api/ops/audit-bundle`);
        assert.equal(auditRes.status, 200);
        const auditJson = (await auditRes.json()) as { ok: boolean; bundle: GovernanceAuditBundle };
        assert.equal(auditJson.ok, true);
        const verified = verifyGovernanceAuditBundle(auditJson.bundle);
        assert.equal(verified.valid, true, verified.errors.join('; '));

        const otelRes = await fetch(`http://127.0.0.1:${port}/api/ops/otel`);
        assert.equal(otelRes.status, 200);
        const otelJson = (await otelRes.json()) as { meta: { serviceVersion: string } };
        const expectedVersion = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;
        assert.equal(otelJson.meta.serviceVersion, expectedVersion);
      } finally {
        child.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 250));
        if (!child.killed) child.kill('SIGKILL');
      }
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nverify-audit-bundle: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
