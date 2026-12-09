// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 15.3.0 (`AO-15D`) Verification Gate — Enterprise Compliance Evidence Packs
 * (EU AI Act Art. 9/12/14, ISO 27001, SOC 2), Offline CLI `agent-os compliance export|verify`,
 * Declarative Policy-as-Code (`PolicyRuleSet` + OPA HTTP) & Secret-Redacted SIEM Streaming.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  exportComplianceEvidencePack,
  exportOrgGovernanceAuditBundle,
  signDecisionReceiptEd25519,
  verifyComplianceEvidencePack,
  type CapabilityRefusalRecord,
  type VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import {
  EnterpriseSiemDispatcher,
  evaluateExternalOpaPolicy,
  evaluateLocalPolicyRuleSet,
  type PolicyRuleSet,
} from '@agent-os/lobby-server';

async function run(): Promise<void> {
  const signerKey = generateKeyPairSync('ed25519');
  const nowIso = new Date().toISOString();

  const receipt = signDecisionReceiptEd25519(
    buildDecisionReceiptPayload({
      request_id: 'req_comp_1',
      lobby_id: 'org-enterprise',
      decision: 'approved',
      agent_id: 'agent-deploy-eu',
      terms_digest: computeRequestTermsDigest({
        title: 'Deploy EU compliant release',
        category: 'merge_readiness',
        terms: { env: 'prod-eu' },
      }),
      decided_by: 'did:ccd:owner-eu',
      decided_at: nowIso,
    }),
    { privateKey: signerKey.privateKey, publicKey: signerKey.publicKey, signerId: 'did:ccd:owner-eu' },
  );

  const verdict: VerificationVerdict = {
    verdictId: 'verd_comp_1',
    taskId: 'task_comp_1',
    verifierId: 'ci-tests',
    kind: 'command',
    passed: true,
    artifactSha256: 'c'.repeat(64),
    summary: 'All tests passed',
    executedAt: nowIso,
    durationMs: 95,
  };

  const refusal: CapabilityRefusalRecord = {
    refusalId: 'ref_comp_1',
    agentId: 'agent-deploy-eu',
    action: 'pay-x402',
    resource: 'https://vendor.example/api',
    reasonCode: 'SPEND_CAP_EXCEEDED',
    reason: 'Requested $500 exceeds $100 mandate cap',
    recordedAt: nowIso,
  };

  const auditBundle = exportOrgGovernanceAuditBundle({
    orgId: 'org-enterprise-eu',
    workspaceName: 'enterprise-monorepo',
    lobbyId: 'org-enterprise',
    decisionReceipts: [receipt],
    verificationVerdicts: [verdict],
    capabilityRefusals: [refusal],
    mandateSummaries: [{ mandateRef: 'mandate-eu-01', agentId: 'agent-deploy-eu', status: 'active' }],
  });

  // ── Check 1: EU AI Act (Art. 9/12/14), ISO 27001 & SOC 2 Evidence Pack Export + Offline Verification ──
  const pack = exportComplianceEvidencePack({
    framework: 'all',
    organizationId: 'org-enterprise-eu',
    auditBundle,
    eudiAttestations: [
      {
        sessionId: 'eudi_1',
        issuerId: 'https://pid-issuer.eu-lotl.example',
        trustQuality: 'national_authority',
        verifiedPredicates: ['age_over_18', 'issuing_country:DK'],
        verifiedAt: nowIso,
      },
    ],
    consentReceipts: [
      {
        receiptId: 'consent_1',
        regime: 'eu-epd-gdpr',
        ieee7012Term: 'SD-BASE',
        disclosureHash: 'd'.repeat(64),
        recordedAt: nowIso,
      },
    ],
  });

  assert.equal(pack.controls.length, 9, 'All 9 controls across EU AI Act, ISO 27001 & SOC 2 mapped');
  assert.equal(pack.summary.evidencedControls, 9, 'All 9 controls evidenced');
  assert.ok(pack.disclaimer.includes('TECHNICAL EVIDENCE ARTIFACT ONLY'), 'Technical-evidence disclaimer present');

  const verifyOk = verifyComplianceEvidencePack(pack);
  assert.equal(verifyOk.valid, true, `Compliance pack should verify cleanly: ${verifyOk.errors.join('; ')}`);

  // Tampered pack fails closed
  const tamperedPack = { ...pack, organizationId: 'org-tampered' };
  const verifyTampered = verifyComplianceEvidencePack(tamperedPack);
  assert.equal(verifyTampered.valid, false);
  assert.ok(verifyTampered.errors.includes('COMPLIANCE_PACK_SHA256_MISMATCH'));

  // Raw PII injection fails closed during export
  assert.throws(
    () =>
      exportComplianceEvidencePack({
        framework: 'eu-ai-act',
        organizationId: 'org-enterprise-eu',
        auditBundle,
        eudiAttestations: [
          {
            sessionId: 'eudi_pii',
            issuerId: 'https://issuer.example',
            trustQuality: 'national_authority',
            verifiedPredicates: ['age_over_18'],
            verifiedAt: nowIso,
            // @ts-expect-error intentional raw PII leak test
            birth_date: '1990-01-01',
          },
        ],
      }),
    /secret\/PII guard/i,
    'Raw PII must be rejected fail-closed before Compliance Pack export',
  );
  console.log('  [PASS] Check 1: EU AI Act / ISO 27001 / SOC 2 Evidence Pack export, tamper check & raw-PII block');

  // ── Check 2: Offline CLI `agent-os compliance export|verify` ──
  const workDir = mkdtempSync(join(tmpdir(), 'agent-os-15d-cli-'));
  try {
    const auditFile = join(workDir, 'audit.json');
    const packFile = join(workDir, 'compliance-pack.json');
    writeFileSync(auditFile, JSON.stringify(auditBundle, null, 2), 'utf8');
    const cliBin = resolve('bin/agent-os.mjs');

    execFileSync(
      process.execPath,
      [cliBin, 'compliance', 'export', '--audit', auditFile, '--framework', 'all', '--org', 'org-enterprise-eu', '--out', packFile],
      { encoding: 'utf8' },
    );
    const cliVerifyOut = execFileSync(
      process.execPath,
      [cliBin, 'compliance', 'verify', packFile, '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(JSON.parse(cliVerifyOut).valid, true);

    // Tamper file and assert exit 1
    writeFileSync(packFile, JSON.stringify(tamperedPack, null, 2), 'utf8');
    let cliFailed = false;
    try {
      execFileSync(process.execPath, [cliBin, 'compliance', 'verify', packFile], { stdio: 'pipe' });
    } catch {
      cliFailed = true;
    }
    assert.equal(cliFailed, true, 'CLI compliance verify must exit non-zero on tampered pack');
    console.log('  [PASS] Check 2: CLI `agent-os compliance export|verify` returns exit 0 on valid & exit 1 on tampered');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  // ── Check 3: Declarative Policy-as-Code (`PolicyRuleSet` + loopback OPA/Rego HTTP + SSRF guard) ──
  const ruleSet: PolicyRuleSet = {
    version: 1,
    name: 'enterprise-spend-guard',
    defaultEffect: 'deny',
    rules: [
      { id: 'deny-over-100', effect: 'deny', actions: ['pay-x402'], maxAmountUsd: 100, description: 'Payments > $100 blocked' },
      { id: 'allow-small-pay', effect: 'allow', actions: ['pay-x402'], maxAmountUsd: 100 },
    ],
  };

  const allowRes = evaluateLocalPolicyRuleSet(ruleSet, {
    agentId: 'agent-1',
    action: 'pay-x402',
    resource: 'https://api.example/data',
    amountUsd: 50,
  });
  assert.equal(allowRes.allowed, true);

  const denyRes = evaluateLocalPolicyRuleSet(ruleSet, {
    agentId: 'agent-1',
    action: 'pay-x402',
    resource: 'https://api.example/data',
    amountUsd: 250,
  });
  assert.equal(denyRes.allowed, false);
  assert.equal(denyRes.refusal?.reasonCode, 'SPEND_CAP_EXCEEDED');

  // External OPA SSRF guard blocks private metadata IP
  const opaSsrf = await evaluateExternalOpaPolicy('https://169.254.169.254/v1/data/allow', {
    agentId: 'agent-1',
    action: 'deploy',
    resource: 'prod',
  });
  assert.equal(opaSsrf.allowed, false);

  // ── Check 4: Live Secret-Redacted SIEM Streaming (Splunk HEC, Datadog, OTLP, HMAC Signed Webhook + Retry) ──
  let webhookAttempts = 0;
  const receivedBodies: Record<string, { body: string; headers: Record<string, string | string[] | undefined> }> = {};
  const siemSecret = 'siem_hmac_secret_15d';

  const mockCollector = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');

    if (req.url === '/opa') {
      const parsed = JSON.parse(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ result: { allow: parsed.input.action !== 'drop_db', reason: 'OPA evaluated' } }));
      return;
    }
    if (req.url === '/webhook') {
      webhookAttempts++;
      if (webhookAttempts === 1) {
        res.statusCode = 500;
        res.end('transient error');
        return;
      }
      receivedBodies.webhook = { body, headers: req.headers };
      res.statusCode = 200;
      res.end('ok');
      return;
    }
    if (req.url) {
      receivedBodies[req.url] = { body, headers: req.headers };
    }
    res.statusCode = 200;
    res.end('ok');
  });

  await new Promise<void>((resolve) => mockCollector.listen(0, '127.0.0.1', resolve));
  const port = (mockCollector.address() as any).port;

  try {
    const opaLive = await evaluateExternalOpaPolicy(
      `http://127.0.0.1:${port}/opa`,
      { agentId: 'agent-1', action: 'drop_db', resource: 'db://prod' },
      { allowLoopback: true },
    );
    assert.equal(opaLive.allowed, false);
    console.log('  [PASS] Check 3: Declarative PolicyRuleSet, refusal emission & SSRF-guarded OPA/Rego evaluation');

    const dispatcher = new EnterpriseSiemDispatcher([
      { id: 'splunk', format: 'splunk-hec', url: `http://127.0.0.1:${port}/splunk`, token: 'hec-tok', allowLoopback: true },
      { id: 'datadog', format: 'datadog-logs', url: `http://127.0.0.1:${port}/datadog`, token: 'dd-key', allowLoopback: true },
      { id: 'otlp', format: 'otlp-http', url: `http://127.0.0.1:${port}/otlp`, allowLoopback: true },
      { id: 'webhook', format: 'signed-webhook', url: `http://127.0.0.1:${port}/webhook`, token: siemSecret, allowLoopback: true, maxRetries: 2, retryDelayMs: 15 },
    ]);

    const emitResults = await dispatcher.emit({
      eventType: 'capability_refused',
      organizationId: 'org-enterprise-eu',
      actorId: 'agent-deploy-eu',
      timestamp: nowIso,
      summary: 'Refused payment using token sk-ant-secretvalue1234567890abcdef',
      attributes: {
        refusalId: 'ref_comp_1',
        api_key: 'sk-should-be-stripped',
        birth_date: '1990-05-14',
      },
    });

    assert.equal(emitResults.every((r) => r.ok), true, `All 4 SIEM targets should succeed: ${JSON.stringify(emitResults)}`);
    assert.equal(webhookAttempts, 2, 'Signed SIEM webhook retried transient 500 cleanly');

    // Verify zero secrets or PII leaked into any SIEM payload
    for (const [key, rec] of Object.entries(receivedBodies)) {
      assert.ok(!rec.body.includes('sk-ant-secretvalue'), `Secret value leaked to ${key}`);
      assert.ok(!rec.body.includes('sk-should-be-stripped'), `Forbidden api_key leaked to ${key}`);
      assert.ok(!rec.body.includes('1990-05-14'), `Raw birth_date PII leaked to ${key}`);
    }

    // Verify HMAC signature on webhook delivery
    const expectedSig = `sha256=${createHmac('sha256', siemSecret).update(receivedBodies.webhook.body, 'utf8').digest('hex')}`;
    assert.equal(receivedBodies.webhook.headers['x-agent-os-signature'], expectedSig);
    console.log('  [PASS] Check 4: Secret-redacted SIEM streaming (Splunk HEC, Datadog, OTLP, HMAC webhook + retry)');
  } finally {
    await new Promise<void>((resolve) => mockCollector.close(() => resolve()));
  }

  console.log('\nPASS: verify-compliance-packs (4/4 checks passed)');
}

run().catch((err) => {
  console.error('FAIL: verify-compliance-packs', err);
  process.exit(1);
});
