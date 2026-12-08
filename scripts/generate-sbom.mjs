#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Dependency CycloneDX 1.5 SBOM Generator (`scripts/generate-sbom.mjs`, Phase 17 / AO-17E).
 *
 * Deterministically emits `agent-os-sbom.cdx.json` from `package.json` and `package-lock.json`
 * with `pkg:npm/...` PURLs, Apache-2.0 metadata, and SHA-512 / SHA-256 component hashes.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function encodePurlName(pkgName) {
  if (pkgName.startsWith('@')) {
    const slash = pkgName.indexOf('/');
    if (slash > 0) {
      return `${encodeURIComponent(pkgName.slice(0, slash))}/${encodeURIComponent(pkgName.slice(slash + 1))}`;
    }
  }
  return encodeURIComponent(pkgName);
}

function parseIntegrityHash(integrity) {
  if (typeof integrity !== 'string' || !integrity.includes('-')) return [];
  const [alg, b64] = integrity.split('-', 2);
  const hex = Buffer.from(b64, 'base64').toString('hex');
  if (alg === 'sha512') return [{ alg: 'SHA-512', content: hex }];
  if (alg === 'sha256') return [{ alg: 'SHA-256', content: hex }];
  if (alg === 'sha384') return [{ alg: 'SHA-384', content: hex }];
  return [];
}

function deterministicUuid(seedHex) {
  const h = seedHex.slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function generateCycloneDxSbom(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? resolve(import.meta.dirname, '..'));
  const pkgJson = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
  const lockJson = JSON.parse(readFileSync(resolve(repoRoot, 'package-lock.json'), 'utf8'));

  const seen = new Map();
  const packagesMap = lockJson.packages ?? {};

  for (const [pkgPath, entry] of Object.entries(packagesMap)) {
    if (!pkgPath || !entry || typeof entry !== 'object') continue;
    if (entry.link === true) continue;

    let name = entry.name;
    if (!name && pkgPath.includes('node_modules/')) {
      const idx = pkgPath.lastIndexOf('node_modules/');
      name = pkgPath.slice(idx + 'node_modules/'.length);
    }
    const version = entry.version;
    if (!name || !version) continue;

    const key = `${name}@${version}`;
    if (seen.has(key)) continue;

    const purl = `pkg:npm/${encodePurlName(name)}@${encodeURIComponent(version)}`;
    const hashes = parseIntegrityHash(entry.integrity);
    const licenseId = typeof entry.license === 'string' && entry.license.trim() ? entry.license.trim() : undefined;

    seen.set(key, {
      type: 'library',
      'bom-ref': purl,
      name,
      version,
      purl,
      scope: entry.dev === true ? 'optional' : 'required',
      ...(licenseId ? { licenses: [{ license: { id: licenseId } }] } : {}),
      ...(hashes.length > 0 ? { hashes } : {}),
    });
  }

  const components = [...seen.values()].sort((a, b) => a['bom-ref'].localeCompare(b['bom-ref']));
  const digestSeed = createHash('sha256')
    .update(JSON.stringify({ name: pkgJson.name, version: pkgJson.version, components }))
    .digest('hex');

  const bom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${deterministicUuid(digestSeed)}`,
    version: 1,
    metadata: {
      timestamp: options.timestamp ?? new Date().toISOString(),
      tools: [
        {
          vendor: 'R Digital',
          name: 'agent-os-generate-sbom',
          version: pkgJson.version,
        },
      ],
      component: {
        type: 'application',
        'bom-ref': `pkg:npm/${encodePurlName(pkgJson.name)}@${encodeURIComponent(pkgJson.version)}`,
        name: pkgJson.name,
        version: pkgJson.version,
        licenses: [{ license: { id: pkgJson.license || 'Apache-2.0' } }],
        purl: `pkg:npm/${encodePurlName(pkgJson.name)}@${encodeURIComponent(pkgJson.version)}`,
      },
    },
    components,
  };

  if (options.outPath) {
    const absOut = resolve(repoRoot, options.outPath);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, JSON.stringify(bom, null, 2) + '\n', 'utf8');
  }

  return bom;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx >= 0 && process.argv[outIdx + 1] ? process.argv[outIdx + 1] : 'agent-os-sbom.cdx.json';
  const bom = generateCycloneDxSbom({ outPath });
  console.log(
    JSON.stringify({
      ok: true,
      bomFormat: bom.bomFormat,
      specVersion: bom.specVersion,
      serialNumber: bom.serialNumber,
      componentCount: bom.components.length,
      outPath,
    }),
  );
}
