// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 10.4.0 (`AO-10E`) Verification — Publishable Standalone SDK Packages.
 *
 * Verifies that `@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, and
 * `@agent-os-protocol/concordium-commerce` expose clean compiled ESM (`dist/index.js`) +
 * TypeScript declarations (`dist/index.d.ts`) and can be imported and executed
 * in a clean plain `node` ESM process outside `tsx` and outside the repo cwd.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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

const SDK_PACKAGES = [
  { name: '@agent-os-protocol/protocol-core', dir: 'packages/protocol-core' },
  { name: '@agent-os-protocol/lobby-client', dir: 'packages/lobby-client' },
  { name: '@agent-os-protocol/concordium-commerce', dir: 'packages/concordium-commerce' },
  { name: '@agent-os-protocol/local-wallet', dir: 'packages/local-wallet' },
  { name: '@agent-os-protocol/governance-bridge', dir: 'packages/governance-bridge' },
] as const;

async function main(): Promise<void> {
  console.log('verify-sdk-packages — Sprint 10.4.0 Standalone SDK Package Exports & Node ESM Gate\n');

  const repoRoot = resolve(process.cwd());

  await test('1. SDK package manifests declare compiled ESM main, types, files, and conditional exports', () => {
    for (const pkg of SDK_PACKAGES) {
      const pkgDir = join(repoRoot, pkg.dir);
      const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
        name: string;
        private?: boolean;
        publishConfig?: { access?: string };
        dependencies?: Record<string, string>;
        main?: string;
        types?: string;
        files?: string[];
        exports?: { '.'?: { types?: string; import?: string; default?: string } };
      };
      assert.equal(manifest.name, pkg.name);
      assert.notEqual(manifest.private, true, `${pkg.name} must not be marked private: true`);
      assert.equal(manifest.publishConfig?.access, 'public', `${pkg.name} must declare publishConfig.access = "public"`);
      if (manifest.dependencies?.['@agent-os-protocol/protocol-core']) {
        assert.notEqual(
          manifest.dependencies['@agent-os-protocol/protocol-core'],
          '*',
          `${pkg.name} must pin @agent-os-protocol/protocol-core to a semver range, not "*"`,
        );
      }
      assert.equal(manifest.main, './dist/index.js');
      assert.equal(manifest.types, './dist/index.d.ts');
      assert.ok(Array.isArray(manifest.files) && manifest.files.includes('dist'));
      assert.equal(manifest.exports?.['.']?.types, './dist/index.d.ts');
      assert.equal(manifest.exports?.['.']?.import, './dist/index.js');
      assert.equal(manifest.exports?.['.']?.default, './dist/index.js');

      assert.equal(existsSync(join(pkgDir, 'dist', 'index.js')), true, `${pkg.name} dist/index.js missing (run npm run build-sdk)`);
      assert.equal(existsSync(join(pkgDir, 'dist', 'index.d.ts')), true, `${pkg.name} dist/index.d.ts missing`);
    }
  });

  await test('2. Clean plain Node.js ESM process outside repo cwd imports compiled dist/index.js and executes real SDK APIs', () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), 'agent-os-sdk-esm-'));
    try {
      const coreUrl = pathToFileURL(join(repoRoot, 'packages/protocol-core/dist/index.js')).href;
      const clientUrl = pathToFileURL(join(repoRoot, 'packages/lobby-client/dist/index.js')).href;
      const commerceUrl = pathToFileURL(join(repoRoot, 'packages/concordium-commerce/dist/index.js')).href;
      const walletUrl = pathToFileURL(join(repoRoot, 'packages/local-wallet/dist/index.js')).href;
      const bridgeUrl = pathToFileURL(join(repoRoot, 'packages/governance-bridge/dist/index.js')).href;

      const script = `
        import assert from 'node:assert/strict';
        import { generateKeyPairSync } from 'node:crypto';
        const core = await import(${JSON.stringify(coreUrl)});
        const client = await import(${JSON.stringify(clientUrl)});
        const commerce = await import(${JSON.stringify(commerceUrl)});
        const wallet = await import(${JSON.stringify(walletUrl)});
        const bridge = await import(${JSON.stringify(bridgeUrl)});

        const { publicKey, privateKey } = generateKeyPairSync('ed25519');
        const digest = core.computeRequestTermsDigest({
          category: 'general',
          title: 'SDK Smoke Stay',
          terms: { amount_eur: 450, refundable: true },
        });
        assert.match(digest, /^[a-f0-9]{64}$/);
        const payload = core.buildDecisionReceiptPayload({
          request_id: 'sdk-smoke-1',
          lobby_id: 'local',
          agent_id: 'sdk-agent',
          decision: 'approved',
          terms_digest: digest,
          decided_by: 'operator:sdk',
          decided_at: '2026-12-07T12:00:00.000Z',
        });
        const receipt = core.signDecisionReceiptEd25519(payload, {
          signerId: 'operator:sdk',
          privateKey,
          publicKey,
        });
        assert.equal(core.verifyDecisionReceipt(receipt, { expectedTermsDigest: digest }).valid, true);
        const bundle = core.exportGovernanceAuditBundle({ decisionReceipts: [receipt] });
        assert.equal(core.verifyGovernanceAuditBundle(bundle).valid, true);

        assert.equal(typeof client.LobbyClient, 'function');
        assert.equal(typeof commerce.computeCommerceQuoteTermsDigest, 'function');
        assert.equal(typeof commerce.createReceiptGatedAuthorization, 'function');
        assert.equal(typeof commerce.verifyDecisionReceiptConcordium, 'function');
        assert.equal(typeof commerce.hashPaymentReceipt, 'function');
        assert.equal(typeof wallet.LocalConcordiumVault, 'function');
        assert.equal(typeof wallet.bindPasskeyToConcordiumAccount, 'function');
        assert.equal(typeof wallet.mintAgentIdsWithEmbeddedWallet, 'function');
        assert.equal(typeof bridge.AgentOsGovernanceBridge, 'function');
        assert.equal(typeof bridge.wrapGovernedTool, 'function');
        console.log(JSON.stringify({ ok: true, digest, bundleSha256: bundle.bundleSha256 }));
      `;

      const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: isolatedDir,
        encoding: 'utf8',
      });
      const parsed = JSON.parse(stdout.trim()) as { ok: boolean; digest: string; bundleSha256: string };
      assert.equal(parsed.ok, true);
      assert.match(parsed.digest, /^[a-f0-9]{64}$/);
      assert.match(parsed.bundleSha256, /^[a-f0-9]{64}$/);
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  });

  await test('3. All 5 public SDKs pass npm pack --dry-run with dist/index.js & dist/index.d.ts included', () => {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    for (const pkg of SDK_PACKAGES) {
      const pkgDir = join(repoRoot, pkg.dir);
      const raw = execFileSync(npmCmd, ['pack', '--dry-run', '--json'], {
        cwd: pkgDir,
        encoding: 'utf8',
        windowsHide: true,
        shell: process.platform === 'win32',
      });
      const packed = JSON.parse(raw) as Array<{ name: string; files: Array<{ path: string }> }>;
      assert.equal(packed[0]?.name, pkg.name);
      const paths = new Set((packed[0]?.files ?? []).map((f) => f.path));
      assert.ok(paths.has('dist/index.js'), `${pkg.name} tarball missing dist/index.js`);
      assert.ok(paths.has('dist/index.d.ts'), `${pkg.name} tarball missing dist/index.d.ts`);
    }
  });

  console.log(`\nverify-sdk-packages: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
