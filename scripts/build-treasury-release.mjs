#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Builds a self-contained, root-installable Treasury Signer & Payout Worker release directory
 * with bundled workspace modules and locked production dependencies (eliminating `ERR_MODULE_NOT_FOUND`
 * on clean VPS hosts!).
 *
 * Usage:
 *   node scripts/build-treasury-release.mjs --out /opt/agent-os-treasury/releases/<rev>
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function parseOutFlag(argv) {
  const idx = argv.indexOf('--out');
  if (idx >= 0 && argv[idx + 1]) return resolve(argv[idx + 1]);
  const eq = argv.find((a) => a.startsWith('--out='));
  if (eq) return resolve(eq.slice('--out='.length));
  return resolve(REPO_ROOT, 'dist-treasury-release');
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function main() {
  const outDir = parseOutFlag(process.argv.slice(2));
  const skipInstall = process.argv.includes('--skip-npm-install');
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const lockPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  const webSdkVersion =
    lockPkg?.packages?.['node_modules/@concordium/web-sdk']?.version ||
    rootPkg?.dependencies?.['@concordium/web-sdk'] ||
    '^10.2.0';

  // Fail closed if required compiled workspace artifacts do not exist!
  const requiredCompiled = [
    join(REPO_ROOT, 'packages/concordium-commerce/dist/index.js'),
    join(REPO_ROOT, 'packages/lobby-server/dist/hosted/hosted-treasury-worker.js'),
  ];
  for (const reqFile of requiredCompiled) {
    if (!existsSync(reqFile)) {
      console.error(`Error: Missing compiled workspace artifact: ${reqFile}. Run "npx tsc -b" before building a treasury release.`);
      process.exit(1);
    }
  }

  mkdirSync(join(outDir, 'bin'), { recursive: true });
  const signerDest = join(outDir, 'bin/agent-os-treasury-signer.mjs');
  const workerDest = join(outDir, 'bin/agent-os-payout-worker.mjs');

  copyFileSync(join(REPO_ROOT, 'bin/agent-os-treasury-signer.mjs'), signerDest);

  // Bundle the payout worker + all workspace packages (`@agent-os-protocol/*`) into a single self-contained ESM binary,
  // keeping only `@concordium/web-sdk` (installed cleanly from locked package.json) and `node:*` built-ins external!
  await esbuild.build({
    entryPoints: [join(REPO_ROOT, 'bin/agent-os-payout-worker.mjs')],
    outfile: workerDest,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: false,
    external: ['@concordium/web-sdk', '@concordium/web-sdk/*'],
    logLevel: 'silent',
  });

  if (!existsSync(signerDest) || !existsSync(workerDest)) {
    console.error('Error: Treasury release output files missing after build.');
    process.exit(1);
  }

  // Syntax-verify both output binaries fail-closed!
  execFileSync(process.execPath, ['--check', signerDest], { stdio: 'inherit' });
  execFileSync(process.execPath, ['--check', workerDest], { stdio: 'inherit' });

  const releasePkgJson = {
    name: 'agent-os-treasury-release',
    private: true,
    type: 'module',
    version: rootPkg.version,
    dependencies: {
      '@concordium/web-sdk': webSdkVersion,
    },
  };
  writeFileSync(join(outDir, 'package.json'), JSON.stringify(releasePkgJson, null, 2) + '\n', 'utf8');

  if (!skipInstall) {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    execFileSync(npmCmd, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
      cwd: outDir,
      stdio: 'inherit',
    });
  }

  const manifest = {
    schema: 'agent-os-treasury-release-manifest/v1',
    builtAt: new Date().toISOString(),
    packageVersion: rootPkg.version,
    webSdkVersion,
    files: {
      'bin/agent-os-treasury-signer.mjs': sha256File(signerDest),
      'bin/agent-os-payout-worker.mjs': sha256File(workerDest),
      'package.json': sha256File(join(outDir, 'package.json')),
    },
  };
  writeFileSync(join(outDir, 'RELEASE-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  console.log(
    JSON.stringify(
      {
        ok: true,
        outDir,
        webSdkVersion,
        nodeExecutable: process.execPath,
        manifestSha256: manifest.files,
        nextSteps: [
          'Verify RELEASE-MANIFEST.json checksums before root installation',
          'chown -R root:root <outDir>',
          'chmod -R a+rX,go-w <outDir>',
          'Run init-authority and init strictly using <outDir>/bin/agent-os-treasury-signer.mjs',
        ],
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
