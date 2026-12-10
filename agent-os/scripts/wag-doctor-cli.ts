// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI runner for `agent-os doctor --wag <url> [--allow-loopback] [--json]` (Phase 23 / AO-23B).
 *
 * Inspects a remote MCP server or Authorization Server's RFC 8414 metadata & JWKS for
 * IETF Workload Authorization Grant (`urn:ietf:params:oauth:grant-profile:wag`) support.
 */

import { discoverRemoteWagServer } from '@agent-os-protocol/governance-bridge';

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const targetUrl = parseFlag(args, '--wag');
  const allowLoopback = args.includes('--allow-loopback');
  const asJson = args.includes('--json');

  if (!targetUrl) {
    console.error('Usage: agent-os doctor --wag <https-url> [--allow-loopback] [--json]');
    process.exitCode = 1;
    return;
  }

  const result = await discoverRemoteWagServer(targetUrl, { allowLoopback });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Agent OS Protocol — WAG Discovery Doctor\n`);
    console.log(`  Discovery URL:  ${result.discoveryUrl}`);
    console.log(`  Reachable:      ${result.ok ? 'YES' : 'NO'}`);
    console.log(`  WAG Supported:  ${result.wagSupported ? 'YES (urn:ietf:params:oauth:grant-profile:wag)' : 'NO'}`);
    if (result.metadata) {
      console.log(`  Issuer:         ${result.metadata.issuer}`);
      console.log(`  Token Endpoint: ${result.metadata.token_endpoint}`);
      if (result.metadata.jwks_uri) {
        console.log(`  JWKS URI:       ${result.metadata.jwks_uri}${result.jwksKeyCount !== undefined ? ` (${result.jwksKeyCount} key(s))` : ''}`);
      }
    }
    if (result.error) console.log(`  Error:          ${result.error}`);
  }

  if (!result.ok || !result.wagSupported) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`wag doctor failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
