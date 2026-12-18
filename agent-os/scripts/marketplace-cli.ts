// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI for Cryptographically Signed Marketplace Packages
 * (`agent-os marketplace sign|verify|publish`).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  signMarketplaceManifest,
  verifyMarketplacePackage,
  type MarketplacePackageKind,
  type SignedMarketplaceManifest,
} from '@agent-os-protocol/protocol-core';

const DEFAULT_MARKETPLACE_REGISTRY =
  process.env.AGENT_OS_MARKETPLACE_REGISTRY_URL ||
  process.env.AGENT_OS_LOBBY_URL ||
  'https://lobby.agent-os-protocol.com';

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

export interface PublishMarketplaceOptions {
  manifestPath: string;
  artifactPath: string;
  registryUrl?: string;
  publisherDid?: string;
  /** Signed seller wallet session Bearer token (required by `/api/v1/marketplace/publish`). */
  authToken?: string;
  fetchImpl?: typeof fetch;
}

export async function publishMarketplacePackage(options: PublishMarketplaceOptions): Promise<{
  status: number;
  ok: boolean;
  body: Record<string, any>;
}> {
  const absManifest = resolve(options.manifestPath);
  const absArtifact = resolve(options.artifactPath);
  if (!existsSync(absManifest) || !existsSync(absArtifact)) {
    return {
      status: 400,
      ok: false,
      body: { ok: false, code: 'FILE_NOT_FOUND', error: 'Manifest or artifact file not found.' },
    };
  }

  const manifest = JSON.parse(readFileSync(absManifest, 'utf8')) as SignedMarketplaceManifest;
  const artifactContent = readFileSync(absArtifact, 'utf8');
  const localVerify = verifyMarketplacePackage(manifest, artifactContent);
  if (!localVerify.valid) {
    return {
      status: 403,
      ok: false,
      body: {
        ok: false,
        code: localVerify.code ?? 'LOCAL_VERIFICATION_FAILED',
        errors: localVerify.errors,
        error: localVerify.errors.join('; '),
      },
    };
  }

  const registry = (options.registryUrl || DEFAULT_MARKETPLACE_REGISTRY).replace(/\/+$/, '');
  let targetUrl: URL;
  try {
    targetUrl = new URL(registry);
  } catch {
    return {
      status: 400,
      ok: false,
      body: { ok: false, code: 'INVALID_REGISTRY_URL', error: 'Registry URL must be a valid HTTP(S) URL.' },
    };
  }
  const isLoopback = targetUrl.hostname === '127.0.0.1' || targetUrl.hostname === 'localhost' || targetUrl.hostname === '::1';
  if (targetUrl.protocol !== 'https:' && !isLoopback) {
    return {
      status: 400,
      ok: false,
      body: {
        ok: false,
        code: 'INSECURE_REGISTRY_ORIGIN',
        error: 'Non-loopback marketplace registries must use HTTPS before transmitting seller credentials.',
      },
    };
  }

  const publisherDid = (options.publisherDid || manifest.publisherDid || '').trim();
  const fetchFn = options.fetchImpl ?? fetch;

  // Scope ambient AGENT_OS_SELLER_TOKEN strictly to the configured HTTPS origin so an overridden
  // `--registry` URL can NEVER exfiltrate ambient seller credentials!
  const defaultOrigin = new URL(DEFAULT_MARKETPLACE_REGISTRY).origin;
  const configuredTokenOriginRaw = (process.env.AGENT_OS_SELLER_TOKEN_ORIGIN || '').trim();
  let allowedAmbientOrigin = defaultOrigin;
  if (configuredTokenOriginRaw) {
    try {
      allowedAmbientOrigin = new URL(configuredTokenOriginRaw).origin;
    } catch {
      allowedAmbientOrigin = '';
    }
  }
  const explicitToken = (options.authToken || '').trim();
  const ambientToken = (process.env.AGENT_OS_SELLER_TOKEN || '').trim();
  const authToken = explicitToken || (ambientToken && targetUrl.origin === allowedAmbientOrigin ? ambientToken : '');

  const resp = await fetchFn(`${registry}/api/v1/marketplace/publish`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(publisherDid ? { 'X-Agent-OS-Publisher-Did': publisherDid } : {}),
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
    body: JSON.stringify({
      publisherDid,
      manifest,
      artifactContent,
    }),
  });
  const body = (await resp.json()) as Record<string, any>;
  return { status: resp.status, ok: resp.ok, body };
}

async function runPublish(args: string[]): Promise<void> {
  const asJson = args.includes('--json');
  const positionalManifest = args[0] && !args[0].startsWith('--') ? args[0] : undefined;
  const manifestPath = argValue(args, '--manifest') || positionalManifest;
  const artifactPath = argValue(args, '--artifact');
  const registryUrl = argValue(args, '--registry') || DEFAULT_MARKETPLACE_REGISTRY;
  const publisherDid = argValue(args, '--publisher');
  if (argValue(args, '--token')) {
    console.error(
      'CLI_SECRET_FORBIDDEN: Passing --token on the command line is disallowed. Use --token-file <path> or origin-scoped AGENT_OS_SELLER_TOKEN (+ AGENT_OS_SELLER_TOKEN_ORIGIN for custom HTTPS registries).',
    );
    process.exit(1);
  }
  const tokenFile = argValue(args, '--token-file');
  const authToken = tokenFile ? readFileSync(resolve(tokenFile), 'utf8').trim() : undefined;

  if (!manifestPath || !artifactPath) {
    console.error(
      'Usage: agent-os marketplace publish <manifest.json> --artifact <file> [--registry <https-url>] [--publisher <did:ccd:...>] [--token-file <path>] [--json]',
    );
    process.exit(1);
  }

  const res = await publishMarketplacePackage({
    manifestPath,
    artifactPath,
    registryUrl,
    publisherDid,
    authToken,
  });

  if (asJson) {
    console.log(JSON.stringify({ status: res.status, ...res.body }, null, 2));
  } else if (res.ok) {
    console.log(
      `PUBLISHED: ${res.body.listing?.slug}@${res.body.listing?.manifest?.version} to ${registryUrl} (safetyScore=${res.body.listing?.safetyScore})`,
    );
  } else {
    console.error(`PUBLISH BLOCKED (${res.status} ${res.body.code || 'ERROR'}): ${res.body.error || 'Unknown error'}`);
  }
  process.exit(res.ok ? 0 : 1);
}

const isMain = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const [subcmd, ...rest] = process.argv.slice(2);
  if (subcmd === 'sign') {
    runSign(rest);
  } else if (subcmd === 'verify') {
    runVerify(rest);
  } else if (subcmd === 'publish') {
    void runPublish(rest);
  } else {
    console.error('Usage: agent-os marketplace <sign|verify|publish> [options]');
    process.exit(1);
  }
}
