// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI runner for `agent-os doctor --x402 <url> [--facilitator <url>] [--json]`.
 *
 * Safely inspects a paid x402/x401 endpoint before an agent authorizes any spend,
 * verifying quote syntax, facilitator `/supported` alignment, Concordium account
 * credentials, and PLT allow/deny/pause eligibility.
 */

import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { credentials } from '@grpc/grpc-js';
import {
  CONCORDIUM_MAINNET_CAIP2,
  CONCORDIUM_TESTNET_CAIP2,
  getConcordiumGrpcUrl,
  parseGrpcUrl,
} from '@x402/concordium';
import { inspectX402Endpoint } from '@agent-os/concordium-commerce';

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const url = parseFlag(args, '--x402');
  const facilitatorUrl = parseFlag(args, '--facilitator');
  const asJson = args.includes('--json');
  const allowLoopback = args.includes('--allow-loopback');
  const skipChain = args.includes('--offline') || args.includes('--skip-chain');
  const networkFlag = parseFlag(args, '--network');

  if (!url) {
    console.error('Usage: agent-os doctor --x402 <https-url> [--facilitator <url>] [--network mainnet|testnet] [--skip-chain] [--json]');
    process.exitCode = 1;
    return;
  }

  let node: ConcordiumGRPCNodeClient | undefined;
  if (!skipChain) {
    const net = networkFlag === 'mainnet' ? CONCORDIUM_MAINNET_CAIP2 : CONCORDIUM_TESTNET_CAIP2;
    const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(net));
    node = new ConcordiumGRPCNodeClient(host, port, credentials.createSsl(), { timeout: 8_000 });
  }

  const report = await inspectX402Endpoint(url, {
    facilitatorUrl,
    node,
    allowLoopbackHttp: allowLoopback,
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    if (!report.safeToPay) process.exitCode = 1;
    return;
  }

  console.log(`Agent OS Protocol — x402 Preflight Doctor\n`);
  console.log(`  URL:          ${report.url}`);
  console.log(`  HTTP Status:  ${report.httpStatus}`);
  console.log(`  x401 Gate:    ${report.x401Required ? 'required' : 'none'}`);
  console.log(`  x402 Quote:   ${report.x402Required ? `${report.quotes.length} option(s)` : 'none'}`);
  console.log(`  Safe to Pay:  ${report.safeToPay ? 'YES' : 'NO'}`);

  for (const [idx, q] of report.quotes.entries()) {
    console.log(`\n  Quote #${idx + 1} (${q.valid ? 'VALID' : 'INVALID'}):`);
    console.log(`    Network:   ${q.network}`);
    console.log(`    Asset:     ${q.asset} (amount: ${q.amount} atomic units)`);
    console.log(`    PayTo:     ${q.payTo}`);
    console.log(`    FeePayer:  ${q.feePayer ?? 'missing'}`);
    if (q.sellerIdentity) {
      console.log(`    Seller ID: ${q.sellerIdentity.status}${q.sellerIdentity.validTo ? ` (validTo ${q.sellerIdentity.validTo})` : ''}`);
    }
    if (q.pltEligibility) {
      console.log(`    PLT Check: ${q.pltEligibility.eligible ? 'eligible' : `blocked (${q.pltEligibility.reason})`}`);
    }
    if (q.buyerProofRequired.length > 0) {
      console.log(`    Buyer ZK:  requires [${q.buyerProofRequired.join(', ')}]`);
    }
    for (const issue of q.issues) console.log(`    [ERROR]    ${issue}`);
    for (const warn of q.warnings) console.log(`    [WARN]     ${warn}`);
  }

  for (const issue of report.issues) console.log(`\n  [ERROR] ${issue}`);
  for (const warn of report.warnings) console.log(`  [WARN]  ${warn}`);

  if (!report.safeToPay) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`x402 preflight failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
