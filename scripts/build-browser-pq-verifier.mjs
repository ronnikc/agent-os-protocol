// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { statSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

const entry = `
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';

export function verifyMlDsa65(sigBytes, msgBytes, pubBytes) {
  if (pubBytes.length !== 1952 || sigBytes.length !== 3309) return false;
  try {
    return ml_dsa65.verify(sigBytes, msgBytes, pubBytes);
  } catch {
    return false;
  }
}

export function verifySlhDsaSha2_128s(sigBytes, msgBytes, pubBytes) {
  if (pubBytes.length !== 32 || sigBytes.length !== 7856) return false;
  try {
    return slh_dsa_sha2_128s.verify(sigBytes, msgBytes, pubBytes);
  } catch {
    return false;
  }
}
`;

for (const out of [
  'apps/auditor-portal/pq-browser-verifier.mjs',
  'apps/website/try/pq-browser-verifier.mjs',
]) {
  esbuild.buildSync({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: 'js' },
    bundle: true,
    format: 'esm',
    minify: true,
    platform: 'browser',
    outfile: out,
    banner: {
      js: '// SPDX-License-Identifier: Apache-2.0\n// Bundled @noble/post-quantum FIPS-204 (ML-DSA-65) & FIPS-205 (SLH-DSA-SHA2-128s) offline browser verifier.',
    },
  });
}

console.log(
  'Bundled pq-browser-verifier.mjs:',
  statSync('apps/auditor-portal/pq-browser-verifier.mjs').size,
  'bytes',
);
