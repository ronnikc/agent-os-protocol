#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 12.4.0 (AO-12E) — Checksum-Verified Node.js 22 Runtime Bundler for Tauri v2 Installers.
 *
 * Downloads the pinned official Node.js 22 binary for the target OS/architecture,
 * verifies its SHA-256 digest against the official SHASUMS256.txt manifest (fail-closed),
 * and extracts ONLY the single `node` / `node.exe` binary into:
 *   apps/desktop/src-tauri/binaries/agent-os-node-<target-triple>[.exe]
 *
 * Naming the bundled externalBin `agent-os-node` avoids Linux `.deb` package file
 * collisions with `/usr/bin/node` while still letting Tauri v2 bundle, chmod, and sign
 * the runtime alongside the main desktop executable on Windows, macOS, and Linux.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NODE_VERSION = '22.19.0';
export const SIDECAR_BINARY_BASE = 'agent-os-node';

export const SUPPORTED_TARGETS = {
  'x86_64-pc-windows-msvc': {
    nodePlatform: 'win-x64',
    ext: 'zip',
    isWindows: true,
    innerBinaryRelPath: (version) => `node-v${version}-win-x64/node.exe`,
    outBinaryName: `${SIDECAR_BINARY_BASE}-x86_64-pc-windows-msvc.exe`,
  },
  'aarch64-apple-darwin': {
    nodePlatform: 'darwin-arm64',
    ext: 'tar.gz',
    isWindows: false,
    innerBinaryRelPath: (version) => `node-v${version}-darwin-arm64/bin/node`,
    outBinaryName: `${SIDECAR_BINARY_BASE}-aarch64-apple-darwin`,
  },
  'x86_64-apple-darwin': {
    nodePlatform: 'darwin-x64',
    ext: 'tar.gz',
    isWindows: false,
    innerBinaryRelPath: (version) => `node-v${version}-darwin-x64/bin/node`,
    outBinaryName: `${SIDECAR_BINARY_BASE}-x86_64-apple-darwin`,
  },
  'x86_64-unknown-linux-gnu': {
    nodePlatform: 'linux-x64',
    ext: 'tar.gz',
    isWindows: false,
    innerBinaryRelPath: (version) => `node-v${version}-linux-x64/bin/node`,
    outBinaryName: `${SIDECAR_BINARY_BASE}-x86_64-unknown-linux-gnu`,
  },
};

export function targetTripleToNodeSpec(targetTriple, version = NODE_VERSION) {
  const spec = SUPPORTED_TARGETS[targetTriple];
  if (!spec) {
    throw new Error(
      `Unsupported target triple "${targetTriple}". Supported: ${Object.keys(SUPPORTED_TARGETS).join(', ')}`,
    );
  }
  const archiveName = `node-v${version}-${spec.nodePlatform}.${spec.ext}`;
  return {
    targetTriple,
    version,
    ...spec,
    archiveName,
    innerBinaryPath: spec.innerBinaryRelPath(version),
    downloadUrl: `https://nodejs.org/dist/v${version}/${archiveName}`,
    shasumsUrl: `https://nodejs.org/dist/v${version}/SHASUMS256.txt`,
  };
}

export function detectHostTargetTriple(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && arch === 'x64') return 'x86_64-pc-windows-msvc';
  if (platform === 'darwin' && arch === 'arm64') return 'aarch64-apple-darwin';
  if (platform === 'darwin' && arch === 'x64') return 'x86_64-apple-darwin';
  if (platform === 'linux' && arch === 'x64') return 'x86_64-unknown-linux-gnu';
  throw new Error(`Unsupported host platform/arch for bundled Node.js: ${platform}/${arch}`);
}

export function parseShasums256(shasumsText) {
  const map = new Map();
  for (const rawLine of String(shasumsText).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (match) {
      map.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  return map;
}

export function verifyNodeArchiveSha256(buffer, expectedHex) {
  const normalizedExpected = String(expectedHex ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
    return {
      ok: false,
      actualHex: '',
      expectedHex: normalizedExpected,
      error: 'Expected SHA-256 digest is missing or malformed.',
    };
  }
  const actualHex = createHash('sha256').update(buffer).digest('hex').toLowerCase();
  const ok = actualHex === normalizedExpected;
  return {
    ok,
    actualHex,
    expectedHex: normalizedExpected,
    ...(ok ? {} : { error: `SHA-256 mismatch: expected ${normalizedExpected}, got ${actualHex}` }),
  };
}

export function assertNodeArchiveSha256(buffer, expectedHex, label = 'Node.js archive') {
  const res = verifyNodeArchiveSha256(buffer, expectedHex);
  if (!res.ok) {
    throw new Error(`${label} failed SHA-256 integrity verification: ${res.error}`);
  }
  return res;
}

export function writeStubForCheck({ target = detectHostTargetTriple(), outDir }) {
  const spec = targetTripleToNodeSpec(target);
  mkdirSync(outDir, { recursive: true });
  const dest = join(outDir, spec.outBinaryName);
  if (!existsSync(dest)) {
    writeFileSync(dest, spec.isWindows ? '' : '#!/bin/sh\nexit 0\n', 'utf8');
    if (!spec.isWindows) {
      chmodSync(dest, 0o755);
    }
  }
  return dest;
}

function extractBinaryFromArchive({ archivePath, spec, extractDir }) {
  const extractedPath = join(extractDir, ...spec.innerBinaryPath.split('/'));
  if (spec.ext === 'zip') {
    if (process.platform === 'win32') {
      mkdirSync(dirname(extractedPath), { recursive: true });
      const psScript = [
        'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
        `$zip = [System.IO.Compression.ZipFile]::OpenRead('${archivePath.replace(/'/g, "''")}');`,
        'try {',
        `  $entry = $zip.Entries | Where-Object { $_.FullName -replace '\\\\','/' -eq '${spec.innerBinaryPath}' } | Select-Object -First 1;`,
        `  if (-not $entry) { throw 'Archive entry not found: ${spec.innerBinaryPath}'; }`,
        `  [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, '${extractedPath.replace(/'/g, "''")}', $true);`,
        '} finally { $zip.Dispose(); }',
      ].join(' ');
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { stdio: 'pipe' });
    } else {
      execFileSync('unzip', ['-q', archivePath, spec.innerBinaryPath, '-d', extractDir], { stdio: 'pipe' });
    }
  } else {
    execFileSync('tar', ['-xzf', archivePath, '-C', extractDir, spec.innerBinaryPath], { stdio: 'pipe' });
  }
  if (!existsSync(extractedPath)) {
    throw new Error(`Expected Node binary not found after extraction: ${extractedPath}`);
  }
  return extractedPath;
}

export async function fetchBundledNode({
  target = detectHostTargetTriple(),
  outDir,
  version = NODE_VERSION,
  force = false,
}) {
  const spec = targetTripleToNodeSpec(target, version);
  mkdirSync(outDir, { recursive: true });
  const dest = join(outDir, spec.outBinaryName);

  if (!force && existsSync(dest) && statSync(dest).size > 1_000_000) {
    console.log(`[fetch-bundled-node] Using cached ${dest} (${(statSync(dest).size / (1024 * 1024)).toFixed(1)} MB)`);
    return { dest, cached: true, spec };
  }

  console.log(`[fetch-bundled-node] Fetching official SHASUMS256.txt for Node.js v${version}...`);
  const sumsRes = await fetch(spec.shasumsUrl);
  if (!sumsRes.ok) {
    throw new Error(`Failed to fetch ${spec.shasumsUrl}: HTTP ${sumsRes.status}`);
  }
  const sumsMap = parseShasums256(await sumsRes.text());
  const expectedSha256 = sumsMap.get(spec.archiveName);
  if (!expectedSha256) {
    throw new Error(`Archive ${spec.archiveName} not listed in ${spec.shasumsUrl}`);
  }

  console.log(`[fetch-bundled-node] Downloading ${spec.downloadUrl}...`);
  const binRes = await fetch(spec.downloadUrl);
  if (!binRes.ok) {
    throw new Error(`Failed to download ${spec.downloadUrl}: HTTP ${binRes.status}`);
  }
  const archiveBuf = Buffer.from(await binRes.arrayBuffer());
  assertNodeArchiveSha256(archiveBuf, expectedSha256, spec.archiveName);
  console.log(`[fetch-bundled-node] Verified SHA-256 ${expectedSha256} ✓`);

  const scratch = mkdtempSync(join(tmpdir(), 'agent-os-node-bundle-'));
  try {
    const archivePath = join(scratch, spec.archiveName);
    const extractDir = join(scratch, 'extract');
    mkdirSync(extractDir, { recursive: true });
    writeFileSync(archivePath, archiveBuf);

    const extractedBinary = extractBinaryFromArchive({ archivePath, spec, extractDir });
    copyFileSync(extractedBinary, dest);
    if (!spec.isWindows) {
      chmodSync(dest, 0o755);
    }
    const mb = (statSync(dest).size / (1024 * 1024)).toFixed(1);
    console.log(`[fetch-bundled-node] Wrote bundled Node.js v${version} binary to ${dest} (${mb} MB)`);
    return { dest, cached: false, sha256: expectedSha256, spec };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = {
    target: undefined,
    outDir: undefined,
    version: NODE_VERSION,
    stubForCheck: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--version' && argv[i + 1]) opts.version = argv[++i];
    else if (arg === '--stub-for-check') opts.stubForCheck = true;
    else if (arg === '--force') opts.force = true;
  }
  return opts;
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(thisFile)) {
  const repoRoot = resolve(dirname(thisFile), '..');
  const cli = parseCliArgs(process.argv.slice(2));
  const outDir = cli.outDir
    ? resolve(cli.outDir)
    : join(repoRoot, 'apps', 'desktop', 'src-tauri', 'binaries');
  const target = cli.target || detectHostTargetTriple();

  if (cli.stubForCheck) {
    const dest = writeStubForCheck({ target, outDir });
    console.log(`[fetch-bundled-node] Prepared externalBin stub for check: ${dest}`);
  } else {
    fetchBundledNode({ target, outDir, version: cli.version, force: cli.force }).catch((err) => {
      console.error(`[fetch-bundled-node] ERROR: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
  }
}
