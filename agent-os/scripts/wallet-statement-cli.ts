// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI runner for `agent-os wallet statement <account> [--facilitator <url> | --state-file <path>] [--json]`.
 *
 * Produces a structured spend statement per asset and per payee from a self-hosted
 * facilitator's `/statement` endpoint or local persisted facilitator state file.
 */

import { existsSync, readFileSync } from 'node:fs';
import { AccountAddress } from '@concordium/web-sdk';
import {
  buildSpendStatement,
  type AgentSpendStatement,
  type ChainTransferEntry,
  type SponsoredSettlementRecord,
} from '@agent-os-protocol/concordium-commerce';

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h') {
    console.log(
      'Usage:\n' +
        '  agent-os wallet statement <concordium-account> --facilitator <url> [--json]\n' +
        '  agent-os wallet statement <concordium-account> --state-file <path.json> [--json]',
    );
    return;
  }
  if (sub !== 'statement') {
    console.error(`Unknown wallet subcommand "${sub}". Use "statement".`);
    process.exitCode = 1;
    return;
  }

  const account = args[1];
  if (!account || account.startsWith('--')) {
    console.error('Concordium base58 account address is required.');
    process.exitCode = 1;
    return;
  }
  AccountAddress.fromBase58(account);

  const facilitatorUrl = parseFlag(args, '--facilitator');
  const stateFile = parseFlag(args, '--state-file');
  const asJson = args.includes('--json');

  let statement: AgentSpendStatement;
  if (facilitatorUrl) {
    const endpoint = `${facilitatorUrl.replace(/\/$/, '')}/statement?account=${encodeURIComponent(account)}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(10_000), cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`Facilitator /statement returned HTTP ${res.status}`);
    }
    statement = (await res.json()) as AgentSpendStatement;
  } else if (stateFile) {
    if (!existsSync(stateFile)) {
      throw new Error(`State file not found: ${stateFile}`);
    }
    const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as { recent?: SponsoredSettlementRecord[] };
    const transfers: ChainTransferEntry[] = (raw.recent ?? []).map((p) => ({
      timestamp: p.settledAt,
      txHash: p.transaction,
      network: p.network,
      asset: p.asset,
      amount: p.amount,
      payer: p.payer,
      payTo: p.payTo,
    }));
    statement = await buildSpendStatement(account, transfers);
  } else {
    throw new Error('Specify either --facilitator <url> or --state-file <path.json>.');
  }

  if (asJson) {
    console.log(JSON.stringify(statement, null, 2));
    return;
  }

  console.log(`Agent OS Protocol — Spend Statement for ${statement.account}\n`);
  console.log(`  Generated: ${statement.generatedAt}`);
  console.log(`  Payments:  ${statement.paymentCount}`);
  console.log('\n  Totals by asset (atomic units):');
  const assets = Object.entries(statement.totalsByAsset);
  if (assets.length === 0) {
    console.log('    (no payments recorded)');
  } else {
    for (const [asset, total] of assets) {
      console.log(`    - ${asset.padEnd(8)} ${total}`);
    }
  }
  if (statement.payees.length > 0) {
    console.log('\n  Payees:');
    for (const payee of statement.payees) {
      const idStatus = payee.identity ? ` [${payee.identity.status}]` : '';
      const totals = Object.entries(payee.totalsByAsset)
        .map(([a, v]) => `${v} ${a}`)
        .join(', ');
      console.log(`    - ${payee.payTo}${idStatus} (${payee.paymentCount} tx: ${totals})`);
    }
  }
}

main().catch((err) => {
  console.error(`Wallet statement failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
