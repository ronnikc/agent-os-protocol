#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Build self-contained Node 22 desktop sidecar bundles (`dist/sidecar/`).
 *
 * Uses esbuild to bundle all `@agent-os/*` workspace packages + JS dependencies into
 * standalone `.mjs` executables runnable directly with plain `node` (zero `tsx`,
 * zero `node_modules` required inside the packaged Tauri desktop app).
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const OUT_DIR = join(REPO_ROOT, 'dist', 'sidecar');

mkdirSync(OUT_DIR, { recursive: true });

// Ensure compiled workspace SDK packages (`dist/index.js`) exist before esbuild bundles the sidecar.
if (!existsSync(join(REPO_ROOT, 'packages', 'protocol-core', 'dist', 'index.js'))) {
  const tscBin = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tscBin, '-b'], { cwd: REPO_ROOT, stdio: 'inherit' });
}

// Ensure compiled React 19 Workbench UI bundle (`dist/workbench-ui/`) exists for Desktop packaging.
const WORKBENCH_OUT_DIR = join(REPO_ROOT, 'dist', 'workbench-ui');
if (!existsSync(join(WORKBENCH_OUT_DIR, 'index.html'))) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCmd, ['run', 'build-workbench-ui'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
}

function measureDir(dirPath) {
  let files = 0;
  let totalBytes = 0;
  if (!existsSync(dirPath)) return { files, totalBytes };
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const sub = measureDir(full);
      files += sub.files;
      totalBytes += sub.totalBytes;
    } else if (entry.isFile()) {
      files += 1;
      totalBytes += statSync(full).size;
    }
  }
  return { files, totalBytes };
}

const BANNER = [
  "import { createRequire as __agentOsCreateRequire } from 'node:module';",
  "import { fileURLToPath as __agentOsFileURLToPath } from 'node:url';",
  "import { dirname as __agentOsDirname } from 'node:path';",
  'const require = __agentOsCreateRequire(import.meta.url);',
  'const __filename = __agentOsFileURLToPath(import.meta.url);',
  'const __dirname = __agentOsDirname(__filename);',
].join('\n');

const TARGETS = [
  {
    name: 'agent-os-panel-server',
    entry: join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts'),
    outfile: join(OUT_DIR, 'agent-os-panel-server.mjs'),
  },
  {
    name: 'aesirx-cmp-mcp',
    entry: join(REPO_ROOT, 'packages', 'aesirx-cmp-mcp', 'src', 'mcp-server.ts'),
    outfile: join(OUT_DIR, 'aesirx-cmp-mcp.mjs'),
  },
  {
    // Registered in CLI configs by the Workbench MCP gateway (`--stdio`).
    name: 'lobby-mcp-server',
    entry: join(REPO_ROOT, 'packages', 'relay', 'src', 'lobby-mcp-server.ts'),
    outfile: join(OUT_DIR, 'lobby-mcp-server.mjs'),
  },
];

const built = [];

for (const target of TARGETS) {
  await build({
    entryPoints: [target.entry],
    outfile: target.outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: { js: BANNER },
    // Keep optional native ws addons and Node built-ins external
    external: ['bufferutil', 'utf-8-validate', 'node:sqlite'],
    logLevel: 'warning',
  });
  if (!existsSync(target.outfile)) {
    throw new Error(`Expected compiled sidecar missing: ${target.outfile}`);
  }
  const bytes = statSync(target.outfile).size;
  built.push({ name: target.name, file: `${target.name}.mjs`, bytes });
  console.log(`[sidecar] Built ${target.name}.mjs (${Math.round(bytes / 1024)} KB)`);
}

// Copy Concordium WASM binding loaded relative to __dirname at runtime
const wasmCandidates = [
  join(REPO_ROOT, 'node_modules', '@concordium', 'rust-bindings', 'lib', 'dapp', 'node', 'cjs', 'index_bg.wasm'),
];
for (const wasmSrc of wasmCandidates) {
  if (existsSync(wasmSrc)) {
    const wasmDst = join(OUT_DIR, 'index_bg.wasm');
    copyFileSync(wasmSrc, wasmDst);
    console.log(`[sidecar] Copied runtime WASM -> ${wasmDst}`);
  }
}

// Copy the Forge uv training worker (launched with `uv run python -I <path>` by the Panel sidecar)
const forgeWorkerSrc = join(REPO_ROOT, 'packages', 'forge', 'worker', 'forge_worker.py');
if (!existsSync(forgeWorkerSrc)) {
  throw new Error(`Forge training worker missing: ${forgeWorkerSrc}`);
}
const forgeWorkerDir = join(OUT_DIR, 'forge-worker');
mkdirSync(forgeWorkerDir, { recursive: true });
copyFileSync(forgeWorkerSrc, join(forgeWorkerDir, 'forge_worker.py'));
console.log(`[sidecar] Copied Forge training worker -> ${join(forgeWorkerDir, 'forge_worker.py')}`);

const workbenchStats = measureDir(WORKBENCH_OUT_DIR);
const manifestPath = join(OUT_DIR, 'sidecar-manifest.json');
writeFileSync(manifestPath, JSON.stringify({
  builtAt: new Date().toISOString(),
  nodeVersion: process.version,
  requiresTsx: false,
  forgeWorker: 'forge-worker/forge_worker.py',
  targets: built,
  workbenchUi: {
    dir: 'dist/workbench-ui',
    files: workbenchStats.files,
    totalBytes: workbenchStats.totalBytes,
  },
}, null, 2) + '\n', 'utf8');

console.log(`[sidecar] Manifest written -> ${manifestPath}`);
