// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI for Cryptographically Signed Marketplace Packages (`agent-os marketplace sign|verify`).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  signMarketplaceManifest,
  verifyMarketplacePackage,
  type MarketplacePackageKind,
  type SignedMarketplaceManifest,
} from '@agent-os-protocol/protocol-core';

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function runSign(args: string[]): void {
  const kind = (argValue(args, '--kind') || 'skill') as MarketplacePackageKind;
  const packageId = argValue(args, '--id');
  const title = argValue(args, '--title') || packageId || 'Untitled Package';
  const description = argValue(args, '--description') || 'Signed Agent OS Marketplace package';
  const version = argValue(args, '--version') || '1.0.0';
  const publisherDid = argValue(args, '--publisher');
  const artifactPath = argValue(args, '--artifact');
  const keyPath = argValue(args, '--key');
  const scheme = (argValue(args, '--scheme') === 'es256' ? 'es256' : 'ed25519') as 'ed25519' | 'es256';
  const outPath = argValue(args, '--out');

  if (!packageId || !publisherDid || !artifactPath || !keyPath) {
    console.error(
      'Usage: agent-os marketplace sign --id <pkgId> --kind <skill|agent|verifier|blueprint> --publisher <did> --artifact <file> --key <pem> [--out <manifest.json>]',
    );
    process.exit(1);
  }

  const artifactContent = readFileSync(resolve(artifactPath), 'utf8');
  const privateKey = readFileSync(resolve(keyPath), 'utf8');
  const { manifest, safetyReport } = signMarketplaceManifest({
    packageId,
    kind,
    title,
    description,
    version,
    publisherDid,
    artifactContent,
    privateKey,
    scheme,
  });

  const text = JSON.stringify(manifest, null, 2);
  if (outPath) {
    writeFileSync(resolve(outPath), `${text}\n`, 'utf8');
    console.log(JSON.stringify({ ok: true, out: resolve(outPath), safetyScore: safetyReport.safetyScore }, null, 2));
  } else {
    console.log(text);
  }
}

function runVerify(args: string[]): void {
  const asJson = args.includes('--json');
  const manifestPath = argValue(args, '--manifest');
  const artifactPath = argValue(args, '--artifact');
  if (!manifestPath || !artifactPath) {
    console.error('Usage: agent-os marketplace verify --manifest <manifest.json> --artifact <file> [--json]');
    process.exit(1);
  }
  const absManifest = resolve(manifestPath);
  const absArtifact = resolve(artifactPath);
  if (!existsSync(absManifest) || !existsSync(absArtifact)) {
    const msg = 'Manifest or artifact file not found';
    if (asJson) console.log(JSON.stringify({ valid: false, errors: [msg] }, null, 2));
    else console.error(msg);
    process.exit(1);
  }

  const manifest = JSON.parse(readFileSync(absManifest, 'utf8')) as SignedMarketplaceManifest;
  const artifactContent = readFileSync(absArtifact, 'utf8');
  const result = verifyMarketplacePackage(manifest, artifactContent);
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.valid) {
    console.log(`PASS: ${manifest.packageId}@${manifest.version} verified (safetyScore=${result.safetyReport.safetyScore}, publisher=${manifest.publisherDid})`);
  } else {
    console.error(`FAIL (${result.code}): ${result.errors.join('; ')}`);
  }
  process.exit(result.valid ? 0 : 1);
}

const [subcmd, ...rest] = process.argv.slice(2);
if (subcmd === 'sign') {
  runSign(rest);
} else if (subcmd === 'verify') {
  runVerify(rest);
} else {
  console.error('Usage: agent-os marketplace <sign|verify> [options]');
  process.exit(1);
}
