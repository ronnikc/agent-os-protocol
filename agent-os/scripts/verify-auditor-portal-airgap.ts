// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 20.3.0 Verification — Zero-Install Browser Auditor Portal &
 * Air-Gapped Enterprise Bundle (`AO-20D`).
 *
 * Verifies:
 *   1. `apps/auditor-portal/index.html` enforces strict `connect-src 'none'` CSP & zero
 *      external CDN references, and `verifier.mjs` contains zero `node:*` imports.
 *   2. Pure W3C WebCrypto (`apps/auditor-portal/verifier.mjs`) cryptographically verifies
 *      authentic Ed25519 + ES256 `DecisionReceipt`s, `GovernanceAuditBundle` (`.agent-os-audit.json`),
 *      EU AI Act `ComplianceEvidencePack`, and CycloneDX 1.5 SBOM — and rejects tampered artifacts fail-closed.
 *   3. `agent-os airgap bundle|verify` (`airgap-cli.ts`) creates and verifies a deterministic
 *      SHA-256 zero-egress bundle, detects tampered files (`AIRGAP_DIGEST_MISMATCH`), and
 *      blocks `.env` / vault / secret files fail-closed (`SECRET_MATERIAL_FORBIDDEN`).
 */

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  exportComplianceEvidencePack,
  exportGovernanceAuditBundle,
  signDecisionReceiptEd25519,
  signDecisionReceiptEs256,
} from '@agent-os-protocol/protocol-core';
// @ts-expect-error Pure browser ESM module without ambient .d.ts
import { verifyAnyAuditArtifactWebCrypto } from '../../apps/auditor-portal/verifier.mjs';
import {
  AirgapSecretError,
  createAirgapBundle,
  SECRET_MATERIAL_FORBIDDEN_CODE,
  verifyAirgapBundle,
} from './airgap-cli.js';

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Sprint 20.3.0 — Browser Auditor Portal & Air-Gapped Bundle Verification\n');

  const root = resolve(process.cwd());
  const portalDir = join(root, 'apps', 'auditor-portal');

  // 1. Strict `connect-src 'none'` CSP, zero external CDNs & zero `node:*` imports
  await check('1. Auditor Portal enforces connect-src none CSP, zero CDNs & zero node:* imports', () => {
    const html = readFileSync(join(portalDir, 'index.html'), 'utf8');
    const verifierSrc = readFileSync(join(portalDir, 'verifier.mjs'), 'utf8');
    const appSrc = readFileSync(join(portalDir, 'app.js'), 'utf8');

    assert.ok(html.includes("connect-src 'none'"), 'CSP must declare connect-src none');
    assert.ok(html.includes("default-src 'self'"), 'CSP must declare default-src self');
    assert.equal(/https?:\/\/[^\s"']+/.test(html), false, 'index.html must reference zero external CDN URLs');
    assert.equal(/from\s+['"]node:/.test(verifierSrc), false, 'verifier.mjs must use pure WebCrypto (zero node:* imports)');
    assert.ok(verifierSrc.includes('crypto.subtle'), 'verifier.mjs must use WebCrypto crypto.subtle');
    assert.ok(appSrc.includes('window.print()'), 'app.js must support printable Executive Audit Report');
  });

  // 2. Pure WebCrypto verification against authentic & tampered DecisionReceipts, Audit Bundle, Compliance Pack & SBOM
  await check('2. Pure WebCrypto verifies authentic artifacts & fails closed on tampering', async () => {
    const ed = generateKeyPairSync('ed25519');
    const es = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const nowIso = new Date().toISOString();
    const termsDigest = computeRequestTermsDigest({
      title: 'Auditor Portal Verification Check',
      category: 'approval',
      terms: { release: '3.0.0' },
    });
    const payload = buildDecisionReceiptPayload({
      request_id: 'req-auditor-20d',
      lobby_id: 'lobby-auditor',
      decision: 'approved',
      agent_id: 'release-agent',
      terms_digest: termsDigest,
      decided_by: 'did:ccd:mainnet:cred:auditor-signer',
      decided_at: nowIso,
    });
    const edReceipt = signDecisionReceiptEd25519(payload, {
      privateKey: ed.privateKey,
      publicKey: ed.publicKey,
      signerId: 'did:ccd:mainnet:cred:auditor-signer',
    });
    const esReceipt = signDecisionReceiptEs256(payload, {
      privateKey: es.privateKey,
      publicKey: es.publicKey,
      signerId: 'did:ccd:mainnet:passkey:auditor-passkey',
    });

    // Verify authentic Ed25519 & ES256 receipts via pure WebCrypto
    const edRes = await verifyAnyAuditArtifactWebCrypto(edReceipt);
    assert.equal(edRes.valid, true, `Ed25519 receipt failed WebCrypto: ${edRes.errors?.join('; ')}`);
    const esRes = await verifyAnyAuditArtifactWebCrypto(esReceipt);
    assert.equal(esRes.valid, true, `ES256 receipt failed WebCrypto: ${esRes.errors?.join('; ')}`);

    // Tampered signature must fail closed
    const badEdRes = await verifyAnyAuditArtifactWebCrypto({ ...edReceipt, signature: 'A'.repeat(86) });
    assert.equal(badEdRes.valid, false);

    // GovernanceAuditBundle
    const auditBundle = exportGovernanceAuditBundle({
      workspaceName: 'auditor-ws',
      protocolVersion: '2.7.0',
      lobbyId: 'lobby-auditor',
      decisionReceipts: [edReceipt, esReceipt],
      verificationVerdicts: [
        {
          verdictId: 'verd-20d',
          taskId: 'task-20d',
          verifierId: 'schema-check',
          kind: 'json-schema',
          passed: true,
          artifactSha256: createHash('sha256').update('20d').digest('hex'),
          summary: 'Passed',
          executedAt: nowIso,
          durationMs: 8,
        },
      ],
    });
    const auditRes = await verifyAnyAuditArtifactWebCrypto(auditBundle);
    assert.equal(auditRes.valid, true, `Audit bundle failed WebCrypto: ${auditRes.errors?.join('; ')}`);

    // Tampered audit chain entry must fail closed
    const badAudit = await verifyAnyAuditArtifactWebCrypto({
      ...auditBundle,
      chain: auditBundle.chain.map((e, i) => (i === 0 ? { ...e, summary: 'TAMPERED' } : e)),
    });
    assert.equal(badAudit.valid, false);

    // ComplianceEvidencePack (EU AI Act)
    const pack = exportComplianceEvidencePack({
      framework: 'eu-ai-act',
      organizationId: 'org-auditor',
      auditBundle,
    });
    const packRes = await verifyAnyAuditArtifactWebCrypto(pack);
    assert.equal(packRes.valid, true, `Compliance pack failed WebCrypto: ${packRes.errors?.join('; ')}`);

    const badPack = await verifyAnyAuditArtifactWebCrypto({ ...pack, packSha256: '0'.repeat(64) });
    assert.equal(badPack.valid, false);

    // CycloneDX 1.5 SBOM
    const sbom = {
      bomFormat: 'CycloneDX',
      specVersion: '1.5',
      serialNumber: 'urn:uuid:20d-sbom-test',
      components: [{ type: 'library', name: '@agent-os-protocol/protocol-core', version: '2.7.0' }],
    };
    const sbomRes = await verifyAnyAuditArtifactWebCrypto(sbom);
    assert.equal(sbomRes.valid, true);
  });

  // 3. Air-gapped enterprise bundle creation, verification, tamper detection & fail-closed secret guard
  await check('3. Air-gapped bundle round-trip, tamper detection & fail-closed SECRET_MATERIAL_FORBIDDEN', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agent-os-airgap-20d-'));
    try {
      const sbomFile = join(tmp, 'agent-os-sbom.cdx.json');
      writeFileSync(
        sbomFile,
        JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', components: [{ name: 'protocol-core' }] }),
        'utf8',
      );
      const outDir = join(tmp, 'offline-bundle');

      const created = createAirgapBundle({
        outDir,
        sbomPath: sbomFile,
      });
      assert.ok(created.manifest.files.length >= 8, 'bundle must include local LLM presets, 6 spec schemas & SBOM');

      const okVerify = verifyAirgapBundle(outDir);
      assert.equal(okVerify.valid, true);
      assert.equal(okVerify.code, 'AIRGAP_BUNDLE_VERIFIED');

      // Tamper a bundled file -> must fail closed with AIRGAP_DIGEST_MISMATCH
      writeFileSync(join(outDir, 'files', 'local-llm-presets.json'), '{"tampered":true}', 'utf8');
      const tamperVerify = verifyAirgapBundle(outDir);
      assert.equal(tamperVerify.valid, false);
      assert.equal(tamperVerify.code, 'AIRGAP_DIGEST_MISMATCH');

      // Attempt to include a `.env` file -> fail closed with SECRET_MATERIAL_FORBIDDEN
      const envFile = join(tmp, '.env');
      writeFileSync(envFile, 'OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop\n', 'utf8');
      assert.throws(
        () =>
          createAirgapBundle({
            outDir: join(tmp, 'blocked-env'),
            includeFiles: [{ srcPath: envFile }],
          }),
        (err: unknown) => err instanceof AirgapSecretError && err.code === SECRET_MATERIAL_FORBIDDEN_CODE,
      );

      // Attempt to include a text file containing an embedded API key -> fail closed
      const leakedFile = join(tmp, 'notes.txt');
      writeFileSync(leakedFile, 'token: ghp_1234567890abcdefghij1234567890\n', 'utf8');
      assert.throws(
        () =>
          createAirgapBundle({
            outDir: join(tmp, 'blocked-token'),
            includeFiles: [{ srcPath: leakedFile }],
          }),
        (err: unknown) => err instanceof AirgapSecretError && err.code === SECRET_MATERIAL_FORBIDDEN_CODE,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  console.log(`\nALL ${passed}/${passed} SPRINT 20.3.0 AUDITOR PORTAL & AIRGAP BUNDLE CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('verify-auditor-portal-airgap failed:', err);
  process.exit(1);
});
