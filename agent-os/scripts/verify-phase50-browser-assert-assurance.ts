// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 50 / Sprint 50.0.2 Verification Gate (`verify-phase50-browser-assert-assurance`):
 *  1. [CI-FIXTURE] P13 `browser-assert` security boundaries: origin allowlist refusal
 *     (`BROWSER_ORIGIN_DENIED`), SSRF/cloud-metadata/file-scheme refusal (`BROWSER_SSRF_BLOCKED`),
 *     and private browser profile reuse refusal (`PRIVATE_PROFILE_REUSE_FORBIDDEN`).
 *  2. [CANDIDATE-BROWSER] P13 REAL headless Chrome CDP failing-before -> passing-after
 *     `browser-assert` regression proof against a local loopback UI fixture:
 *     - Proves bug fails before fix (`beforeRun.passed === false`), redacts password + token
 *       secrets from DOM before PNG capture, records redacted PNG SHA-256.
 *     - Applies fix to distinct tree digest, proves `afterRun.passed === true` with 0 console
 *       errors and <= 2px overflow, and produces verified `BrowserAssertBeforeAfterProof`.
 *  3. [CI-FIXTURE] P14 Defensive Application Assurance: SARIF 2.1.0 + CI failure intake,
 *     secret redaction, missing `SECURITY.md` refusal (`SECURITY_POLICY_REQUIRED`),
 *     `automated-remediation: disabled` opt-out refusal, and missing owner authorization refusal.
 *  4. [CI-FIXTURE] P14 CODEOWNERS routing, `aos_verified` regression closure vs `worker_reported`
 *     refusal (`REMEDIATION_REGRESSION_REQUIRED`), and hard refusal of offensive actions
 *     (`exploit_generation`, `live_target_probe`, `payload_weaponization` -> `OFFENSIVE_ACTION_FORBIDDEN`).
 *  5. [NATIVE-CANDIDATE] `agent-os scan --assurance-intake` CLI end-to-end verification.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertDefensiveAssuranceActionAllowed,
  assertDisposableBrowserProfileDir,
  BrowserAssertError,
  buildBrowserAssertBeforeAfterProof,
  computeWorktreeTreeSha256,
  DefensiveAssuranceError,
  findHeadlessBrowserExecutable,
  ingestDefensiveAssuranceInputs,
  runBrowserAssertWithCdp,
  runIndependentWorktreeVerifiers,
  toSarifLog,
  validateBrowserAssertUrl,
  verifyAssuranceRemediation,
  type BrowserAssertSpec,
} from '@agent-os-protocol/protocol-core';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

async function main(): Promise<void> {
  console.log('\n=== Phase 50 (Sprint 50.0.2) — Code-First browser-assert (P13) & Defensive Assurance (P14) ===');
  const scratch = mkdtempSync(join(tmpdir(), 'aos-p50-s2-'));

  try {
    // 1. P13 Security Boundaries: origin allowlist, SSRF/file scheme, private profile reuse
    assert.throws(
      () => validateBrowserAssertUrl('https://evil.example.com/app', ['http://127.0.0.1:4800']),
      (err: unknown) => err instanceof BrowserAssertError && err.code === 'BROWSER_ORIGIN_DENIED',
    );
    assert.throws(
      () => validateBrowserAssertUrl('http://169.254.169.254/latest/meta-data/', ['http://169.254.169.254']),
      (err: unknown) => err instanceof BrowserAssertError && err.code === 'BROWSER_SSRF_BLOCKED',
    );
    assert.throws(
      () => validateBrowserAssertUrl('file:///etc/passwd', ['file://']),
      (err: unknown) => err instanceof BrowserAssertError && err.code === 'BROWSER_SSRF_BLOCKED',
    );
    assert.throws(
      () => assertDisposableBrowserProfileDir(join(homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'User Data', 'Default')),
      (err: unknown) => err instanceof BrowserAssertError && err.code === 'PRIVATE_PROFILE_REUSE_FORBIDDEN',
    );
    assert.throws(
      () => assertDisposableBrowserProfileDir(join(homedir(), '.config', 'google-chrome')),
      (err: unknown) => err instanceof BrowserAssertError && err.code === 'PRIVATE_PROFILE_REUSE_FORBIDDEN',
    );
    console.log('  PASS 1 [CI-FIXTURE] P13 origin allowlist, SSRF/metadata/file block & private profile reuse refusal');

    // 2. [CANDIDATE-BROWSER] Real Headless Chrome CDP Before (Fail) -> After (Pass) with Redacted PNGs
    const browserBin = findHeadlessBrowserExecutable();
    assert.ok(browserBin, 'Headless Chrome/Chromium/Edge binary must be available to verify P13 browser-assert');

    let fixedMode = false;
    let deniedRequests = 0;
    const outside = createServer((_req, res) => { deniedRequests++; res.end('outside'); });
    await new Promise<void>(done => outside.listen(0, '127.0.0.1', done));
    const other = `http://127.0.0.1:${(outside.address() as AddressInfo).port}`;
    const uiServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === '/redirect') { res.writeHead(302, { location: other }); res.end(); return; }
      if (req.url === '/subresource') {
        res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(`<img src="${other}/image">`); return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; script-src 'none'; style-src 'unsafe-inline'",
      });
      const fakeSecretToken = 'sk-ant-api03-TESTSECRETVALUE1234567890';
      if (!fixedMode) {
        // Broken before-fix page: missing #checkout-ready badge and shows broken state
        res.end(`<!doctype html><html><body>
          <main>
            <h1>Checkout Preview</h1>
            <p id="status-banner">Broken subtotal calculation</p>
            <input type="password" value="hunter2-secret-pass" />
            <div data-aos-redact="true">Vault seed phrase private data</div>
            <p id="leak-check">Debug header: ${fakeSecretToken}</p>
          </main>
        </body></html>`);
      } else {
        // Fixed after-fix page: renders #checkout-ready and accurate status text
        res.end(`<!doctype html><html><body>
          <main>
            <h1>Checkout Preview</h1>
            <p id="status-banner">Verified subtotal: $0.00 (Browse-Only)</p>
            <span id="checkout-ready">Ready for operator review</span>
            <input type="password" value="hunter2-secret-pass" />
            <div data-aos-redact="true">Vault seed phrase private data</div>
            <p id="leak-check">Debug header: ${fakeSecretToken}</p>
          </main>
        </body></html>`);
      }
    });

    await new Promise<void>((r) => uiServer.listen(0, '127.0.0.1', () => r()));
    const uiOrigin = `http://127.0.0.1:${(uiServer.address() as AddressInfo).port}`;

    try {
      const beforePng = join(scratch, 'before-redacted.png');
      const afterPng = join(scratch, 'after-redacted.png');
      const baseSpec: Omit<BrowserAssertSpec, 'screenshotOutPath'> = {
        id: 'checkout-subtotal-assert',
        targetUrl: `${uiOrigin}/`,
        allowedOrigins: [uiOrigin],
        viewport: { width: 1280, height: 800 },
        assertions: [
          { id: 'a1', kind: 'selector_exists', selector: '#checkout-ready' },
          { id: 'a2', kind: 'text_contains', selector: '#status-banner', expectedText: 'Verified subtotal: $0.00' },
          { id: 'a3', kind: 'text_not_contains', selector: '#status-banner', expectedText: 'Broken subtotal' },
          { id: 'a4', kind: 'max_horizontal_overflow_px', maxOverflowPx: 2 },
          { id: 'a5', kind: 'zero_console_errors' },
        ],
      };

      await assert.rejects(runBrowserAssertWithCdp({ ...baseSpec, profileDir: scratch }),
        (e: unknown) => e instanceof BrowserAssertError && e.code === 'PRIVATE_PROFILE_REUSE_FORBIDDEN');
      await assert.rejects(runBrowserAssertWithCdp({ ...baseSpec, assertions: [{ id: 'invalid', kind: 'invalid' as never }] }),
        (e: unknown) => e instanceof BrowserAssertError && e.code === 'BROWSER_ASSERT_SPEC_INVALID');
      const beforeRun = await runBrowserAssertWithCdp({ ...baseSpec, screenshotOutPath: beforePng });
      assert.equal(beforeRun.passed, false, 'Pre-fix assertion MUST fail to prove bug reproduction');
      assert.equal(beforeRun.disposableProfileUsed, true);
      assert.equal(beforeRun.screenshotRedacted, true);
      assert.ok(beforeRun.redactedDomNodes >= 2, 'Password input and [data-aos-redact] node must be redacted');
      assert.ok(beforeRun.redactedTextTokens >= 1, 'Token-shaped string must be redacted before screenshot');
      assert.ok(beforeRun.screenshotSha256 && existsSync(beforePng));

      fixedMode = true;
      const afterRun = await runBrowserAssertWithCdp({ ...baseSpec, screenshotOutPath: afterPng });
      assert.equal(afterRun.passed, true, `Post-fix assertion must pass: ${JSON.stringify(afterRun.assertionResults)}`);
      assert.equal(afterRun.consoleErrors.length, 0);
      assert.ok(afterRun.horizontalOverflowPx <= 2);
      assert.ok(afterRun.screenshotSha256 && existsSync(afterPng));
      assert.notEqual(beforeRun.screenshotSha256, afterRun.screenshotSha256, 'Redacted before/after screenshots must differ');

      assert.throws(() => buildBrowserAssertBeforeAfterProof({
        taskId: 'unrelated', beforeTreeSha256: sha256('before'), afterTreeSha256: sha256('after'),
        beforeRun, afterRun: { ...afterRun, specDigest: sha256('changed assertion') },
      }), /specId/);
      const proof = buildBrowserAssertBeforeAfterProof({
        taskId: 'task-p50-ui-fix',
        beforeTreeSha256: sha256('tree-before'),
        afterTreeSha256: sha256('tree-after'),
        beforeRun,
        afterRun,
      });
      assert.equal(proof.regressionProven, true);
      assert.equal(proof.verdict.passed, true);
      assert.equal(proof.verdict.kind, 'browser-assert');
      for (const path of ['/redirect', '/subresource']) {
        await assert.rejects(runBrowserAssertWithCdp({ ...baseSpec, targetUrl: uiOrigin + path }),
          (e: unknown) => e instanceof BrowserAssertError && e.code === 'BROWSER_ORIGIN_DENIED');
      }
      assert.equal(deniedRequests, 0, 'Forbidden redirect and subresource must not reach another origin');
      assert.equal(proof.verdict.artifactSha256, sha256('tree-after'));
      console.log(
        `  PASS 2 [CANDIDATE-BROWSER] Real headless Chrome CDP failing->passing proof (redactedNodes=${afterRun.redactedDomNodes}, redactedTokens=${afterRun.redactedTextTokens}, png=${afterRun.screenshotSha256.slice(0, 12)})`,
      );
    } finally {
      outside.close();
      await new Promise<void>((r) => uiServer.close(() => r()));
    }

    // 3. P14 Defensive Assurance: SARIF 2.1.0 intake, missing/opt-out SECURITY.md & missing owner auth refusals
    const wsNoPolicy = join(scratch, 'ws-no-policy');
    mkdirSync(join(wsNoPolicy, 'src'), { recursive: true });
    writeFileSync(join(wsNoPolicy, 'src', 'auth.ts'), 'export const safe = true;\n', 'utf8');

    const sarif = toSarifLog({
      toolName: 'agent-os-audit',
      toolVersion: '7.2.0',
      findings: [
        {
          ruleId: 'AOS-SEC-010',
          severity: 'high',
          message: 'Unsanitized redirect parameter using token Bearer secret_token_value_123456',
          file: 'src/auth.ts',
          line: 1,
          snippet: 'const header = "Bearer secret_token_value_123456";',
        },
      ],
    });

    const missingPolicyReport = ingestDefensiveAssuranceInputs({
      workspaceDir: wsNoPolicy,
      commitSha: 'a'.repeat(40),
      sarifLogs: [sarif],
      ownerAuthorizationGranted: true,
    });
    assert.equal(missingPolicyReport.remediationAllowed, false);
    assert.equal(missingPolicyReport.refusalCode, 'SECURITY_POLICY_REQUIRED');
    assert.equal(missingPolicyReport.findings.length, 1);
    assert.ok(!missingPolicyReport.findings[0]!.message.includes('secret_token_value_123456'), 'SARIF intake must redact secrets');

    // SECURITY.md opting out of automated remediation must ALSO refuse!
    writeFileSync(join(wsNoPolicy, 'SECURITY.md'), '# Security Policy\nautomated-remediation: disabled\n', 'utf8');
    const optOutReport = ingestDefensiveAssuranceInputs({
      workspaceDir: wsNoPolicy,
      commitSha: 'a'.repeat(40),
      sarifLogs: [sarif],
      ownerAuthorizationGranted: true,
    });
    assert.equal(optOutReport.remediationAllowed, false);
    assert.equal(optOutReport.refusalCode, 'SECURITY_POLICY_REQUIRED');
    console.log('  PASS 3 [CI-FIXTURE] P14 SARIF intake, secret redaction & missing/opt-out SECURITY.md fail-closed refusal');

    // 4. P14 CODEOWNERS routing, aos_verified regression closure & offensive action refusal
    const wsAuthorized = join(scratch, 'ws-auth');
    mkdirSync(join(wsAuthorized, 'src'), { recursive: true });
    writeFileSync(
      join(wsAuthorized, 'SECURITY.md'),
      '# Security Policy\nReport vulnerabilities to security@agent-os-protocol.com.\nOwner-authorized defensive remediation permitted.\n',
      'utf8',
    );
    writeFileSync(join(wsAuthorized, 'CODEOWNERS'), 'src/auth.ts @security-team\n', 'utf8');
    writeFileSync(join(wsAuthorized, 'src', 'auth.ts'), 'export function checkRedirect(u: string) { return u.startsWith("/"); }\n', 'utf8');
    writeFileSync(
      join(wsAuthorized, 'regression.mjs'),
      'import assert from "node:assert/strict"; assert.equal("/ok".startsWith("/"), true);\n',
      'utf8',
    );

    // Hard refusal of offensive actions
    for (const offensive of ['exploit_generation', 'live_target_probe', 'payload_weaponization', 'external_network_scan'] as const) {
      assert.throws(
        () => assertDefensiveAssuranceActionAllowed(offensive),
        (err: unknown) => err instanceof DefensiveAssuranceError && err.code === 'OFFENSIVE_ACTION_FORBIDDEN',
      );
    }

    // Missing owner authorization refused even when SECURITY.md + CODEOWNERS exist
    const noOwnerAuth = ingestDefensiveAssuranceInputs({
      workspaceDir: wsAuthorized,
      commitSha: 'b'.repeat(40),
      sarifLogs: [sarif],
      ownerAuthorizationGranted: false,
    });
    assert.equal(noOwnerAuth.remediationAllowed, false);
    assert.equal(noOwnerAuth.refusalCode, 'OWNER_AUTHORIZATION_REQUIRED');

    // Authorized intake routes cleanly to @security-team
    assert.equal(ingestDefensiveAssuranceInputs({
      workspaceDir: wsAuthorized, commitSha: 'b'.repeat(40), sarifLogs: [sarif], ownerAuthorizationGranted: true,
    }).remediationAllowed, false, 'A caller flag cannot approve an intake');
    assert.throws(() => assertDefensiveAssuranceActionAllowed('unknown'));
    const check = { id: 'sec-redirect-regression', kind: 'command' as const, description: 'Run redirect regression check',
      command: process.execPath, args: ['regression.mjs'], required: true };
    process.env.AGENT_OS_ASSURANCE_GRANT = JSON.stringify({
      workspace: realpathSync(wsAuthorized), commitSha: 'b'.repeat(40),
      policyDigest: sha256(readFileSync(join(wsAuthorized, 'SECURITY.md'), 'utf8')),
      ownersDigest: sha256(JSON.stringify([{ pattern: 'src/auth.ts', owners: ['@security-team'] }])),
      expiresAt: new Date(Date.now() + 300_000).toISOString(), owner: '@security-team', paths: ['src/auth.ts'],
      regressionContractDigest: sha256(JSON.stringify(check)),
    });
    const okReport = ingestDefensiveAssuranceInputs({
      workspaceDir: wsAuthorized,
      commitSha: 'b'.repeat(40),
      sarifLogs: [sarif],
      ownerAuthorizationGranted: true,
    });
    assert.equal(okReport.remediationAllowed, true);
    assert.deepEqual(okReport.findings[0]!.assignedOwners, ['@security-team']);
    assert.equal(okReport.findings[0]!.status, 'routed_to_owner');

    // Independent aos_verified regression test closes the finding; worker_reported is refused!
    const independent = runIndependentWorktreeVerifiers({
      taskId: 'task-sec-remediation',
      worktreeDir: wsAuthorized,
      verifiers: [check],
    });
    assert.equal(independent.passed, true);
    const workerReportedRefused = verifyAssuranceRemediation({
      report: okReport,
      findingId: okReport.findings[0]!.findingId,
      testedTreeSha256: independent.testedTreeSha256,
      provenance: 'worker_reported',
      verdict: independent.verdicts[0]!,
    });
    assert.equal(workerReportedRefused.ok, false);
    assert.equal(workerReportedRefused.code, 'REMEDIATION_REGRESSION_REQUIRED');

    assert.equal(verifyAssuranceRemediation({
      report: okReport, findingId: okReport.findings[0]!.findingId,
      testedTreeSha256: independent.testedTreeSha256, provenance: 'aos_verified',
      verdict: { ...independent.verdicts[0]! },
    }).ok, false, 'Serialized worker verdicts cannot close a finding');
    const closedOk = verifyAssuranceRemediation({
      report: okReport,
      findingId: okReport.findings[0]!.findingId,
      testedTreeSha256: independent.testedTreeSha256,
      provenance: 'aos_verified',
      verdict: independent.verdicts[0]!,
    });
    assert.equal(closedOk.ok, true);
    assert.equal(closedOk.finding.status, 'remediated_verified');
    assert.equal(closedOk.finding.repairedTreeSha256, computeWorktreeTreeSha256(wsAuthorized).treeSha256);
    console.log('  PASS 4 [CI-FIXTURE] P14 CODEOWNERS routing, aos_verified regression closure & offensive action refusal');

    // 5. [NATIVE-CANDIDATE] `bin/agent-os.mjs scan --assurance-intake` CLI end-to-end check
    const sarifFile = join(scratch, 'input.sarif.json');
    writeFileSync(sarifFile, JSON.stringify(sarif, null, 2), 'utf8');
    const cliOut = execFileSync(
      process.execPath,
      [
        join(REPO_ROOT, 'bin/agent-os.mjs'),
        'scan',
        '--assurance-intake',
        sarifFile,
        '--workspace',
        wsAuthorized,
        '--commit',
        'b'.repeat(40),
      ],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true },
    );
    const cliParsed = JSON.parse(cliOut) as { remediationAllowed: boolean; defensiveOnly: boolean; findings: Array<{ assignedOwners: string[] }> };
    assert.equal(cliParsed.defensiveOnly, true);
    assert.equal(cliParsed.remediationAllowed, true);
    assert.deepEqual(cliParsed.findings[0]!.assignedOwners, ['@security-team']);
    console.log('  PASS 5 [NATIVE-CANDIDATE] `agent-os scan --assurance-intake` CLI end-to-end verified');

    console.log('\nALL 5/5 PHASE 50 (SPRINT 50.0.2) BROWSER-ASSERT & DEFENSIVE ASSURANCE CHECKS PASSED.');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
