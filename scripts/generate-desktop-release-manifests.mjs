#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Deterministic Zero-Cost Desktop Release Manifest Generator.
 *
 * Given a directory of built installers (`.msi`, `.exe`, `.dmg`, `.AppImage`, `.deb`), generates:
 * - `SHA256SUMS.txt`
 * - `homebrew/Casks/agent-os.rb` (personal Homebrew Cask tap — free, `--no-quarantine` guidance)
 * - `winget/RonniKC.AgentOSProtocol.yaml` (Winget package manifest)
 * - `scoop/agent-os.json` (Scoop bucket manifest)
 * - `latest.json` (Tauri v2 updater feed, signed with Ed25519 when private key PEM is provided)
 */

import { createHash, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function signUpdaterManifest(manifestPayload, privateKeyPem) {
  const canonical = JSON.stringify(manifestPayload);
  const sig = sign(null, Buffer.from(canonical, 'utf8'), privateKeyPem);
  return sig.toString('base64');
}

export function verifyUpdaterManifest(manifestPayload, signatureB64, publicKeyPem) {
  const canonical = JSON.stringify(manifestPayload);
  return verify(null, Buffer.from(canonical, 'utf8'), publicKeyPem, Buffer.from(signatureB64, 'base64'));
}

export function generateDesktopReleaseManifests({
  version,
  repo = 'ronnikc/agent-os-protocol',
  artifactsDir,
  outDir,
  ed25519PrivateKeyPem,
  pubDate = new Date().toISOString(),
}) {
  const absArtifacts = resolve(artifactsDir);
  const absOut = resolve(outDir);
  mkdirSync(join(absOut, 'homebrew', 'Casks'), { recursive: true });
  mkdirSync(join(absOut, 'winget'), { recursive: true });
  mkdirSync(join(absOut, 'scoop'), { recursive: true });

  const files = existsSync(absArtifacts)
    ? readdirSync(absArtifacts).filter((f) => /\.(msi|exe|dmg|AppImage|deb)$/i.test(f)).sort()
    : [];

  const tag = `v${version.replace(/^v/, '')}`;
  const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;

  const checksums = {};
  const sumLines = [];
  for (const file of files) {
    const hash = sha256File(join(absArtifacts, file));
    checksums[file] = hash;
    sumLines.push(`${hash}  ${file}`);
  }
  writeFileSync(join(absOut, 'SHA256SUMS.txt'), sumLines.join('\n') + (sumLines.length ? '\n' : ''), 'utf8');

  const winMsi = files.find((f) => /\.msi$/i.test(f));
  const winExe = files.find((f) => /\.exe$/i.test(f));
  const macArm = files.find((f) => /(?:aarch64|arm64).*\.dmg$/i.test(f));
  const macX64 = files.find((f) => /(?:x64|x86_64).*\.dmg$/i.test(f));
  const linuxAppImage = files.find((f) => /\.AppImage$/i.test(f));

  // 1. Homebrew Cask (personal tap: brew tap ronnikc/agent-os && brew install --cask agent-os --no-quarantine)
  const caskLines = [
    'cask "agent-os" do',
    `  version "${version.replace(/^v/, '')}"`,
    '',
    '  arch arm: "aarch64", intel: "x64"',
    `  sha256 arm:   "${macArm ? checksums[macArm] : 'REPLACE_ARM64_SHA256'}",`,
    `         intel: "${macX64 ? checksums[macX64] : 'REPLACE_X64_SHA256'}"`,
    '',
    `  url "https://github.com/${repo}/releases/download/v#{version}/AgentOS_#{version}_#{arch}.dmg"`,
    '  name "Agent OS Protocol"',
    '  desc "Local-first operating system for accountable AI agent teams with built-in sandboxes"',
    '  homepage "https://agent-os-protocol.com/"',
    '',
    '  app "Agent OS Protocol.app"',
    '',
    '  caveats <<~EOS',
    '    If installed without --no-quarantine on macOS Sequoia+, approve once in:',
    '    System Settings -> Privacy & Security -> Open Anyway.',
    '  EOS',
    'end',
    '',
  ];
  writeFileSync(join(absOut, 'homebrew', 'Casks', 'agent-os.rb'), caskLines.join('\n'), 'utf8');

  // 2. Winget manifest
  const primaryWin = winMsi || winExe || `AgentOS_${version.replace(/^v/, '')}_x64.msi`;
  const wingetLines = [
    'PackageIdentifier: RonniKC.AgentOSProtocol',
    `PackageVersion: ${version.replace(/^v/, '')}`,
    'PackageLocale: en-US',
    'Publisher: R Digital',
    'PackageName: Agent OS Protocol',
    'License: Apache-2.0',
    'ShortDescription: Local-first operating system for accountable AI agent teams',
    'Installers:',
    '  - Architecture: x64',
    `    InstallerType: ${primaryWin.endsWith('.msi') ? 'wix' : 'nullsoft'}`,
    `    InstallerUrl: ${baseUrl}/${primaryWin}`,
    `    InstallerSha256: ${(checksums[primaryWin] || '0'.repeat(64)).toUpperCase()}`,
    'ManifestType: singleton',
    'ManifestVersion: 1.6.0',
    '',
  ];
  writeFileSync(join(absOut, 'winget', 'RonniKC.AgentOSProtocol.yaml'), wingetLines.join('\n'), 'utf8');

  // 3. Scoop manifest
  const scoopObj = {
    version: version.replace(/^v/, ''),
    description: 'Local-first operating system for accountable AI agent teams',
    homepage: 'https://agent-os-protocol.com/',
    license: 'Apache-2.0',
    architecture: {
      '64bit': {
        url: `${baseUrl}/${primaryWin}`,
        hash: checksums[primaryWin] || '0'.repeat(64),
      },
    },
  };
  writeFileSync(join(absOut, 'scoop', 'agent-os.json'), JSON.stringify(scoopObj, null, 2) + '\n', 'utf8');

  // 4. Updater feed (latest.json) with optional Ed25519 signature
  const platforms = {};
  if (winMsi || winExe) {
    const f = winMsi || winExe;
    platforms['windows-x86_64'] = { url: `${baseUrl}/${f}`, sha256: checksums[f] };
  }
  if (macArm) platforms['darwin-aarch64'] = { url: `${baseUrl}/${macArm}`, sha256: checksums[macArm] };
  if (macX64) platforms['darwin-x86_64'] = { url: `${baseUrl}/${macX64}`, sha256: checksums[macX64] };
  if (linuxAppImage) platforms['linux-x86_64'] = { url: `${baseUrl}/${linuxAppImage}`, sha256: checksums[linuxAppImage] };

  const feedPayload = {
    version: version.replace(/^v/, ''),
    notes: `Agent OS Protocol ${tag} — see https://github.com/${repo}/releases/tag/${tag}`,
    pub_date: pubDate,
    platforms,
  };
  const signature = ed25519PrivateKeyPem ? signUpdaterManifest(feedPayload, ed25519PrivateKeyPem) : null;
  const latestDoc = {
    ...feedPayload,
    ...(signature ? { ed25519_signature: signature } : {}),
  };
  writeFileSync(join(absOut, 'latest.json'), JSON.stringify(latestDoc, null, 2) + '\n', 'utf8');

  return { files, checksums, latestDoc, outDir: absOut };
}

// CLI entry
if (process.argv[1] && process.argv[1].endsWith('generate-desktop-release-manifests.mjs')) {
  const argv = process.argv.slice(2);
  const getArg = (flag, def = '') => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? (argv[idx + 1] ?? def) : def;
  };
  const version = getArg('--version', '1.2.0');
  const repo = getArg('--repo', 'ronnikc/agent-os-protocol');
  const artifactsDir = getArg('--artifacts-dir', 'collected-artifacts');
  const outDir = getArg('--out-dir', 'release-manifests');
  const res = generateDesktopReleaseManifests({
    version,
    repo,
    artifactsDir,
    outDir,
    ed25519PrivateKeyPem: process.env.AGENT_OS_UPDATER_ED25519_PRIVATE_KEY_PEM?.trim() || undefined,
  });
  console.log(`Generated release manifests for v${version} (${res.files.length} artifact(s)) -> ${res.outDir}`);
}
