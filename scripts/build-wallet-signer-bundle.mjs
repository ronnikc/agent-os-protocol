#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Bundles the minimal self-hosted Concordium + BIP-39 browser ESM library for the isolated
 * `wallet.agent-os-protocol.com` signing origin (zero third-party CDN scripts, strict CSP!).
 */

import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const entry = join(REPO_ROOT, 'apps/wallet-signer/src/sdk-entry.ts');
const outfile = join(REPO_ROOT, 'apps/wallet-signer/public/vendor/concordium-wallet-sdk.mjs');

mkdirSync(dirname(outfile), { recursive: true });

await esbuild.build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  sourcemap: false,
  define: {
    global: 'globalThis',
    'process.env.NODE_ENV': '"production"',
  },
  inject: [],
});

console.log(`Built isolated wallet-signer self-hosted SDK bundle: ${outfile}`);
