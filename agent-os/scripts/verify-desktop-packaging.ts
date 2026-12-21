#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 5.4.0 verification — Zero-cost multi-OS packaging pipeline, Homebrew/Winget/Scoop
 * manifest generation, SHA256SUMS integrity, and Ed25519-signed updater feed verification.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname ?? __dirname, '../..');

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    failures.push(name);
  }
}

async function main() {
  console.log('verify-desktop-packaging — Phase 5 Sprint 5.4.0 packaging, manifests & Ed25519 updater checks\n');

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-s540-'));
  const artifactsDir = join(scratch, 'artifacts');
  const outDir = join(scratch, 'manifests');
  mkdirSync(artifactsDir, { recursive: true });

  const mod = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'generate-desktop-release-manifests.mjs')).href) as {
    generateDesktopReleaseManifests: (opts: Record<string, unknown>) => {
      files: string[];
      checksums: Record<string, string>;
      latestDoc: Record<string, unknown>;
    };
    verifyUpdaterManifest: (payload: unknown, sig: string, pubPem: string) => boolean;
  };

  try {
    writeFileSync(join(artifactsDir, 'AgentOS_1.3.0_x64.msi'), 'fake-msi-binary-payload');
    writeFileSync(join(artifactsDir, 'AgentOS_1.3.0_aarch64.dmg'), 'fake-mac-arm64-dmg-payload');
    writeFileSync(join(artifactsDir, 'AgentOS_1.3.0_x64.dmg'), 'fake-mac-x64-dmg-payload');
    writeFileSync(join(artifactsDir, 'AgentOS_1.3.0_amd64.AppImage'), 'fake-linux-appimage-payload');

    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const result = mod.generateDesktopReleaseManifests({
      version: '1.3.0',
      repo: 'ronnikc/agent-os-protocol',
      artifactsDir,
      outDir,
      ed25519PrivateKeyPem: privateKey,
      pubDate: '2026-12-05T12:00:00.000Z',
    });

    await check('SHA256SUMS.txt covers all 4 multi-OS installers accurately', () => {
      assert.equal(result.files.length, 4);
      const sums = readFileSync(join(outDir, 'SHA256SUMS.txt'), 'utf8');
      for (const f of result.files) {
        assert.ok(sums.includes(`${result.checksums[f]}  ${f}`), `missing checksum for ${f}`);
      }
    });

    await check('Homebrew Cask, Winget YAML, and Scoop JSON match version, URLs, and SHA-256 digests', () => {
      const cask = readFileSync(join(outDir, 'homebrew', 'Casks', 'agent-os.rb'), 'utf8');
      assert.ok(cask.includes('version "1.3.0"'));
      assert.ok(cask.includes(result.checksums['AgentOS_1.3.0_aarch64.dmg']));
      assert.ok(cask.includes(result.checksums['AgentOS_1.3.0_x64.dmg']));
      assert.ok(cask.includes('--no-quarantine'));

      const winget = readFileSync(join(outDir, 'winget', 'RonniKC.AgentOSProtocol.yaml'), 'utf8');
      assert.ok(winget.includes('PackageVersion: 1.3.0'));
      assert.ok(winget.includes(result.checksums['AgentOS_1.3.0_x64.msi'].toUpperCase()));

      const scoop = JSON.parse(readFileSync(join(outDir, 'scoop', 'agent-os.json'), 'utf8')) as {
        version: string;
        architecture: { '64bit': { hash: string } };
      };
      assert.equal(scoop.version, '1.3.0');
      assert.equal(scoop.architecture['64bit'].hash, result.checksums['AgentOS_1.3.0_x64.msi']);
    });

    await check('Ed25519-signed latest.json verifies cleanly and rejects tampering', () => {
      const latest = JSON.parse(readFileSync(join(outDir, 'latest.json'), 'utf8')) as Record<string, unknown>;
      const sig = String(latest.ed25519_signature ?? '');
      assert.ok(sig.length > 20);
      const { ed25519_signature: _omit, ...payload } = latest;
      assert.equal(mod.verifyUpdaterManifest(payload, sig, publicKey), true);
      assert.equal(mod.verifyUpdaterManifest({ ...payload, version: '9.9.9' }, sig, publicKey), false);
    });

    await check('.github/workflows/release-desktop.yml covers Win/Mac(arm64+x64)/Linux, bundled Node 22, ad-hoc signing, SLSA, and optional paid hooks', () => {
      const wfPath = join(REPO_ROOT, '.github', 'workflows', 'release-desktop.yml');
      assert.ok(existsSync(wfPath), 'release-desktop.yml missing');
      const wf = readFileSync(wfPath, 'utf8');
      for (const token of [
        'x86_64-pc-windows-msvc',
        'aarch64-apple-darwin',
        'x86_64-apple-darwin',
        'x86_64-unknown-linux-gnu',
        'fetch-bundled-node.mjs',
        'codesign --force --deep --sign -',
        'APPLE_CERTIFICATE',
        'attest-build-provenance',
        'generate-desktop-release-manifests.mjs',
      ]) {
        assert.ok(wf.includes(token), `release-desktop.yml missing ${token}`);
      }
    });

    await check('Sprint 12.4.0: fetch-bundled-node.mjs enforces fail-closed SHA-256 verification and target-triple mapping', async () => {
      const bundlerMod = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'fetch-bundled-node.mjs')).href) as {
        NODE_VERSION: string;
        targetTripleToNodeSpec: (triple: string) => { archiveName: string; outBinaryName: string; downloadUrl: string };
        parseShasums256: (text: string) => Map<string, string>;
        verifyNodeArchiveSha256: (buf: Buffer, expected: string) => { ok: boolean; actualHex: string };
        assertNodeArchiveSha256: (buf: Buffer, expected: string) => { ok: boolean };
        writeStubForCheck: (opts: { target: string; outDir: string }) => string;
      };

      assert.ok(bundlerMod.NODE_VERSION.startsWith('22.'), `expected Node 22.x pin, got ${bundlerMod.NODE_VERSION}`);
      for (const triple of [
        'x86_64-pc-windows-msvc',
        'aarch64-apple-darwin',
        'x86_64-apple-darwin',
        'x86_64-unknown-linux-gnu',
      ]) {
        const spec = bundlerMod.targetTripleToNodeSpec(triple);
        assert.ok(spec.outBinaryName.startsWith(`agent-os-node-${triple}`), `unexpected binary name ${spec.outBinaryName}`);
        assert.ok(spec.downloadUrl.includes(`https://nodejs.org/dist/v${bundlerMod.NODE_VERSION}/`));
      }
      assert.throws(() => bundlerMod.targetTripleToNodeSpec('mips64-unknown-none'));

      const payload = Buffer.from('synthetic-node-22-archive-payload', 'utf8');
      const { createHash } = await import('node:crypto');
      const digest = createHash('sha256').update(payload).digest('hex');
      const parsed = bundlerMod.parseShasums256(`${digest}  node-v22.19.0-linux-x64.tar.gz\n`);
      assert.equal(parsed.get('node-v22.19.0-linux-x64.tar.gz'), digest);
      assert.equal(bundlerMod.verifyNodeArchiveSha256(payload, digest).ok, true);
      assert.equal(bundlerMod.verifyNodeArchiveSha256(Buffer.from('tampered'), digest).ok, false);
      assert.throws(() => bundlerMod.assertNodeArchiveSha256(Buffer.from('tampered'), digest));

      const stubDir = join(scratch, 'stubs');
      const stubPath = bundlerMod.writeStubForCheck({ target: 'x86_64-unknown-linux-gnu', outDir: stubDir });
      assert.ok(existsSync(stubPath), 'stub binary must be written');
    });

    await check('Sprint 12.4.0: tauri.conf.json registers externalBin binaries/agent-os-node and verify-desktop-rust.yml prepares stub', () => {
      const conf = JSON.parse(readFileSync(join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8')) as {
        bundle?: { externalBin?: string[] };
      };
      assert.ok(
        Array.isArray(conf.bundle?.externalBin) && conf.bundle!.externalBin!.includes('binaries/agent-os-node'),
        'tauri.conf.json missing bundle.externalBin binaries/agent-os-node',
      );
      const rustWf = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'verify-desktop-rust.yml'), 'utf8');
      assert.ok(rustWf.includes('fetch-bundled-node.mjs --stub-for-check'), 'verify-desktop-rust.yml missing --stub-for-check step');
    });

    await check('Sprint 37.4.0 R4-E: GRPO notebook export works from the bundled sidecar layout (worker at dist/sidecar/forge-worker/)', async () => {
      // Reproduce the packaged resource layout: the exporter inlined into dist/sidecar/<bundle>.mjs by
      // esbuild with build-desktop-sidecar.mjs's options, and the worker copied beside it — and NO
      // packages/forge/worker next to the bundle, as in the installed app.
      const { build } = await import('esbuild');
      const app = join(scratch, 'packaged-app');
      const sidecarDir = join(app, 'dist', 'sidecar');
      const workerDir = join(sidecarDir, 'forge-worker');
      mkdirSync(workerDir, { recursive: true });
      const workerCopy = join(workerDir, 'forge_worker.py');
      copyFileSync(join(REPO_ROOT, 'packages', 'forge', 'worker', 'forge_worker.py'), workerCopy);
      const exporterSrc = join(REPO_ROOT, 'packages', 'forge', 'src', 'notebook-exporter.ts').replace(/\\/g, '/');
      const entry = join(scratch, 'notebook-probe-entry.ts');
      writeFileSync(entry, [
        `import { generateForgeNotebook } from ${JSON.stringify(exporterSrc)};`,
        'const workerScriptPath = process.env.PROBE_WORKER_SCRIPT || undefined;',
        'try {',
        "  const nb = generateForgeNotebook({ target: 'colab', baseModel: 'Qwen/Qwen3-0.6B', recipe: 'grpo-lora', ...(workerScriptPath ? { workerScriptPath } : {}) });",
        "  console.log(JSON.stringify({ ok: true, verifier: nb.notebookJson.includes('def verify_exact_answer') && nb.notebookJson.includes('forge-portable-verifiers') }));",
        '} catch (err) {',
        '  console.log(JSON.stringify({ ok: false, code: (err as { code?: string }).code, message: String((err as Error).message) }));',
        '}',
      ].join('\n'));
      const bundle = join(sidecarDir, 'notebook-probe.mjs');
      await build({
        entryPoints: [entry],
        outfile: bundle,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node22',
        banner: { js: "import { createRequire as __c } from 'node:module'; const require = __c(import.meta.url);" },
        external: ['bufferutil', 'utf-8-validate', 'node:sqlite'],
        logLevel: 'error',
        absWorkingDir: REPO_ROOT,
      });
      const run = (env: Record<string, string> = {}): Record<string, unknown> => {
        const r = spawnSync(process.execPath, [bundle], { cwd: app, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60_000 });
        assert.equal(r.status, 0, `probe exited ${r.status}: ${r.stderr.slice(0, 500)}`);
        return JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}') as Record<string, unknown>;
      };
      // No path passed: the module-relative default must find the sibling forge-worker/ copy.
      const byDefault = run();
      assert.deepEqual(byDefault, { ok: true, verifier: true }, `default resolution in the bundle: ${JSON.stringify(byDefault)}`);
      // The path the Panel resolves for training (resolveForgeWorkerScriptPath) is honoured.
      const explicit = run({ PROBE_WORKER_SCRIPT: workerCopy });
      assert.deepEqual(explicit, { ok: true, verifier: true }, `explicit worker path: ${JSON.stringify(explicit)}`);
      // Fail closed when the worker is missing: never a notebook without the verifier block.
      rmSync(workerDir, { recursive: true, force: true });
      const missing = run();
      assert.equal(missing.ok, false);
      assert.equal(missing.code, 'FORGE_NOTEBOOK_VERIFIER_SOURCE_UNAVAILABLE', JSON.stringify(missing));
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(`FAILED: ${failures.join(', ')}`);
    process.exit(1);
  }
  console.log('verify-desktop-packaging: all checks passed ✓');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
