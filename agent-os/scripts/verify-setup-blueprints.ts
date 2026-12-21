// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 13.4.0 (`AO-13E`) Verification — Ed25519-Verified Desktop Auto-Updater,
 * Portable Secret-Free Setup Blueprints (`.agent-os-setup.json`) & Explore Demo Mode.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  checkForVerifiedDesktopUpdate,
  compareSemver,
  exportSetupBlueprint,
  validateAndParseSetupBlueprint,
  verifySignedUpdateManifest,
} from '@agent-os-protocol/protocol-core';
import { handleSetupRoutes } from './panel-routes/setup-routes.js';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');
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

async function main(): Promise<void> {
  console.log('verify-setup-blueprints — Sprint 13.4.0 Auto-Updater, Setup Blueprints & Explore Demo\n');

  await test('1. exportSetupBlueprint & validateAndParseSetupBlueprint round-trip cleanly and reject secrets/seeds/tampering', () => {
    const bp = exportSetupBlueprint({
      name: 'Unsloth Local Research Squad',
      providerPreset: 'unsloth-local',
      modelId: 'qwen3-coder',
      harnessProfile: 'auto',
      starterSquad: 'research-assistant',
      signingProviderPreference: 'auto',
      defaultMandatePreset: 'workspace-builder',
    });
    assert.match(bp.blueprintSha256, /^[a-f0-9]{64}$/);
    const ok = validateAndParseSetupBlueprint(JSON.stringify(bp));
    assert.equal(ok.valid, true);
    assert.equal(ok.blueprint?.name, 'Unsloth Local Research Squad');

    // Tampering fails closed
    const tampered = { ...bp, providerPreset: 'evil-provider' };
    assert.equal(validateAndParseSetupBlueprint(tampered).valid, false);

    // Embedded API key fails closed on export & import
    assert.throws(
      () => exportSetupBlueprint({ description: 'Use sk-ant-secretvalue1234567890 here' }),
      /secret detected/i,
    );
    const seedWords = Array.from({ length: 24 }, () => 'abandon').join(' ');
    assert.throws(
      () => exportSetupBlueprint({ description: seedWords }),
      /secret detected/i,
    );
  });

  await test('2. Ed25519-signed Desktop update checker verifies valid updates, ignores downgrades & rejects tampered manifests', async () => {
    assert.equal(compareSemver('2.1.0', '2.0.0'), 1);
    assert.equal(compareSemver('2.0.0', '2.0.0'), 0);
    assert.equal(compareSemver('1.9.0', '2.0.0'), -1);

    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const payload = {
      version: '2.1.0',
      notes: 'Live Concordium transport & Verifier-Gated Autonomy',
      pub_date: '2026-12-08T06:00:00.000Z',
      platforms: {
        'windows-x86_64': {
          url: 'https://github.com/ronnikc/agent-os-protocol/releases/download/v2.1.0/AgentOS_2.1.0_x64_en-US.msi',
          sha256: 'ab'.repeat(32),
        },
      },
    };
    const sig = cryptoSign(null, Buffer.from(JSON.stringify(payload), 'utf8'), privateKey).toString('base64');
    const signedManifest = { ...payload, ed25519_signature: sig };

    assert.equal(verifySignedUpdateManifest(signedManifest, publicKey), true);
    assert.equal(verifySignedUpdateManifest({ ...signedManifest, version: '9.9.9' }, publicKey), false);

    const mockFetch = (async () => new Response(JSON.stringify(signedManifest), { status: 200 })) as unknown as typeof fetch;

    const avail = await checkForVerifiedDesktopUpdate({
      currentVersion: '2.0.0',
      publicKeyPem: publicKey,
      platformKey: 'windows-x86_64',
      fetchFn: mockFetch,
    });
    assert.equal(avail.ok, true);
    assert.equal(avail.updateAvailable, true);
    assert.equal(avail.signatureVerified, true);
    assert.equal(avail.latestVersion, '2.1.0');

    const unsigned = await checkForVerifiedDesktopUpdate({
      currentVersion: '2.0.0', publicKeyPem: publicKey, platformKey: 'windows-x86_64',
      fetchFn: async () => Response.json(payload),
    });
    assert.equal(unsigned.ok, false);
    assert.equal(unsigned.downloadUrl, undefined);

    // Already on 2.1.0 -> updateAvailable: false
    const current = await checkForVerifiedDesktopUpdate({
      currentVersion: '2.1.0',
      publicKeyPem: publicKey,
      platformKey: 'windows-x86_64',
      fetchFn: mockFetch,
    });
    assert.equal(current.ok, true);
    assert.equal(current.updateAvailable, false);
    assert.equal(current.downloadUrl, undefined);

    // Tampered manifest MUST fail closed!
    const badFetch = (async () =>
      new Response(JSON.stringify({ ...signedManifest, version: '2.9.9' }), { status: 200 })) as unknown as typeof fetch;
    const rejected = await checkForVerifiedDesktopUpdate({
      currentVersion: '2.0.0',
      publicKeyPem: publicKey,
      fetchFn: badFetch,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.updateAvailable, false);
    assert.match(String(rejected.error), /signature verification failed/i);
  });

  await test('3. /api/setup/blueprint/{export,import}, /api/setup/demo-mode & Panel UI work cleanly', async () => {
    const callRoute = async (method: string, path: string, bodyObj: Record<string, unknown> = {}) => {
      let code = 0;
      let data: any = null;
      const handled = await handleSetupRoutes(
        {
          req: { headers: { host: '127.0.0.1:4800' } } as any,
          res: {} as any,
          url: new URL(`http://127.0.0.1:4800${path}`),
          path: path.split('?')[0],
          method,
          parseBody: async () => bodyObj,
          sendJson: (_r, d, c) => { data = d; code = c ?? 200; },
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => {},
        },
        {
          getLobbyUrl: () => '',
          getDefaultRuntime: () => 'api',
          getDefaultHarnessProfile: () => 'auto',
          getCurrentVersion: () => '2.0.0',
        },
      );
      assert.equal(handled, true);
      return { code, data };
    };

    const exp = await callRoute('GET', '/api/setup/blueprint/export?name=Team%20Blueprint');
    assert.equal(exp.code, 200);
    assert.equal(exp.data.blueprint.name, 'Team Blueprint');

    const imp = await callRoute('POST', '/api/setup/blueprint/import', { blueprint: exp.data.blueprint });
    assert.equal(imp.code, 200);
    assert.equal(imp.data.applied, true);

    const demo = await callRoute('GET', '/api/setup/demo-mode');
    assert.equal(demo.code, 200);
    assert.equal(demo.data.readOnly, true);
    assert.ok(Array.isArray(demo.data.demo.sampleTasks));

    const indexHtml = readFileSync(join(REPO_ROOT, 'agent-os-panel/index.html'), 'utf8');
    assert.ok(indexHtml.includes('id="btn-open-welcome-wizard"'));
    assert.ok(readFileSync(join(REPO_ROOT, 'agent-os-panel/main.js'), 'utf8').includes('./tabs/welcome-blueprints.js'));
  });

  console.log(`\nverify-setup-blueprints: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
