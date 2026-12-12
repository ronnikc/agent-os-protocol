// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 29.5.0 Verification Gate (`AO-29F`):
 * Open Protocol v2.0 Conformance CLI (`--v2.0`), Planned v4.0 Breaking Unpinned
 * Verifier Removal (Go & Rust), `agent-os quickstart` & Public `/verify` Trust Badge.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

async function main() {
  console.log('\n=== Sprint 29.5.0 — Open Protocol v2.0, Quickstart & Public /verify Portal (AO-29F) ===');

  // 1. Open Protocol v2.0 conformance CLI (--v2.0 --json)
  const confOut = execFileSync(
    process.execPath,
    [join(process.cwd(), 'packages/conformance/dist/cli.js'), '--v2.0', '--json'],
    { encoding: 'utf8', windowsHide: true },
  );
  const conf = JSON.parse(confOut) as { specVersion: string; ok: boolean; schemasValidated: string[]; passed: number };
  assert.equal(conf.ok, true);
  assert.equal(conf.specVersion, '2.0');
  assert.ok(conf.schemasValidated.includes('agent-passport'), `Missing agent-passport in ${JSON.stringify(conf.schemasValidated)}`);
  assert.ok(conf.schemasValidated.includes('resilience-certificate'), `Missing resilience-certificate in ${JSON.stringify(conf.schemasValidated)}`);
  console.log(`  [PASS] @agent-os-protocol/conformance --v2.0 passed (${conf.passed} vectors, ${conf.schemasValidated.length} schemas)`);

  // 2. Verify deprecated unpinned Go & Rust functions are removed for v4.0.0 fail-closed security
  const goBridge = readFileSync(join(process.cwd(), 'sdks/go/agentosbridge/bridge.go'), 'utf8');
  assert.ok(!goBridge.includes('func VerifyDecisionReceiptEd25519('), 'Deprecated unpinned Go VerifyDecisionReceiptEd25519 must be removed in v4.0.0');
  assert.ok(goBridge.includes('func VerifyDecisionReceiptEd25519WithTrustedKeys('));
  const rustBridge = readFileSync(join(process.cwd(), 'sdks/rust/agent-os-bridge/src/lib.rs'), 'utf8');
  assert.ok(!rustBridge.includes('pub fn verify_decision_receipt_ed25519('), 'Deprecated unpinned Rust verify_decision_receipt_ed25519 must be removed in v4.0.0');
  assert.ok(rustBridge.includes('pub fn verify_decision_receipt_ed25519_with_trusted_keys('));
  console.log('  [PASS] v4.0.0 breaking security cleanup verified: deprecated unpinned Go & Rust verifiers removed');

  // 3. `agent-os quickstart` CLI & Public zero-CDN `/verify` Trust Badge portal
  const qsOut = execFileSync(process.execPath, [join(process.cwd(), 'bin/agent-os.mjs'), 'quickstart'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const qs = JSON.parse(qsOut) as { ok: boolean; detectedFramework: string; verifyPortalUrl: string };
  assert.equal(qs.ok, true);
  assert.ok(qs.verifyPortalUrl.includes('/verify'));

  const verifyHtmlPath = join(process.cwd(), 'apps/website/verify/index.html');
  assert.equal(existsSync(verifyHtmlPath), true, 'Missing apps/website/verify/index.html');
  const html = readFileSync(verifyHtmlPath, 'utf8');
  assert.ok(html.includes("connect-src 'none'"), '/verify must enforce connect-src none');
  assert.ok(html.includes('pq-browser-verifier.mjs'), '/verify must import bundled FIPS-204/205 browser verifier');
  assert.ok(!html.includes('cdn.jsdelivr.net') && !html.includes('unpkg.com'));
  console.log(`  [PASS] \`agent-os quickstart\` (detected=${qs.detectedFramework}) & zero-CDN /verify trust portal verified`);
}

main().catch((err) => {
  console.error('[verify-protocol-v2-and-onboarding] FAILED:', err);
  process.exit(1);
});
