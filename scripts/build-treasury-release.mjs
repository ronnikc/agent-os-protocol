#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Builds a self-contained, root-installable Treasury Signer & Payout Worker release directory
 * with locked production dependencies (eliminating `ERR_MODULE_NOT_FOUND` on clean VPS hosts!).
 *
 * Usage:
 *   node scripts/build-treasury-release.mjs --out /opt/agent-os-treasury/releases/<rev>
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function parseOutFlag(argv) {
  const idx = argv.indexOf('--out');
  if (idx >= 0 && argv[idx + 1]) return resolve(argv[idx + 1]);
  const eq = argv.find((a) => a.startsWith('--out='));
  if (eq) return resolve(eq.slice('--out='.length));
  return resolve(REPO_ROOT, 'dist-treasury-release');
}

const outDir = parseOutFlag(process.argv.slice(2));
const skipInstall = process.argv.includes('--skip-npm-install');
const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
const lockPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8'));
const webSdkVersion =
  lockPkg?.packages?.['node_modules/@concordium/web-sdk']?.version ||
  rootPkg?.dependencies?.['@concordium/web-sdk'] ||
  '^10.2.0';

mkdirSync(join(outDir, 'bin'), { recursive: true });
copyFileSync(join(REPO_ROOT, 'bin/agent-os-treasury-signer.mjs'), join(outDir, 'bin/agent-os-treasury-signer.mjs'));
copyFileSync(join(REPO_ROOT, 'bin/agent-os-payout-worker.mjs'), join(outDir, 'bin/agent-os-payout-worker.mjs'));

// Copy compiled JS artifacts for packages needed by the payout worker if built
for (const pkgName of ['protocol-core', 'concordium-commerce', 'lobby-server']) {
  const srcDist = join(REPO_ROOT, 'packages', pkgName, 'dist');
  const srcPkgJson = join(REPO_ROOT, 'packages', pkgName, 'package.json');
  if (existsSync(srcDist) && existsSync(srcPkgJson)) {
    const destPkg = join(outDir, 'packages', pkgName);
    mkdirSync(destPkg, { recursive: true });
    cpSync(srcDist, join(destPkg, 'dist'), { recursive: true });
    copyFileSync(srcPkgJson, join(destPkg, 'package.json'));
  }
}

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

console.log(
  JSON.stringify(
    {
      ok: true,
      outDir,
      webSdkVersion,
      nodeExecutable: process.execPath,
      nextSteps: [
        'chown -R root:root <outDir>',
        'chmod -R a+rX,go-w <outDir>',
        'Run init-authority and init strictly using <outDir>/bin/agent-os-treasury-signer.mjs',
      ],
    },
    null,
    2,
  ),
);
