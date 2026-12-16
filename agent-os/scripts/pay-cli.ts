// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Governed Autonomous x402 Payment CLI (`agent-os pay <slug-or-url|status|recover|budget>`).
 *
 * Security invariants:
 *  - Uses `AuthoritativeOrderEngine` persisted under `~/.agent-os/spend-control-orders.json`
 *    (or `AGENT_OS_ORDER_ENGINE_PATH`) as the single authoritative budget ledger.
 *  - Never defaults to paid limits, never guesses offers, and never self-approves.
 *  - Supports `--dry-run` (free preview / quote inspection), `status <orderId>`,
 *    `recover <orderId>` (reconciles `recovery_pending` / `paid_delivery_pending` without
 *    double-paying), and `budget <budgetId>`.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AuthoritativeOrderEngine,
  ConcordiumAutonomousPayer,
  createConcordiumLivePayerTransport,
} from '../../packages/concordium-commerce/src/index.js';

function parseFlags(args: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function printUsage(): void {
  console.log(`Agent OS Protocol — Governed Autonomous x402 Pay CLI

Usage:
  agent-os pay <slug-or-url> --budget <budgetId> --chain <caip2> --asset <symbol> [options]
  agent-os pay status <orderId> [--json]
  agent-os pay recover <orderId> --service <slug-or-url> --payment-id <id> --amount <display> [--json]
  agent-os pay budget <budgetId> [--json]

Options:
  --budget <id>         Authoritative Spend Control budgetId (or AGENT_OS_BUDGET_ID)
  --chain <caip2>       Exact CAIP-2 network (e.g. ccd:testnet, ccd:mainnet)
  --asset <symbol>      Exact payment asset (e.g. CCD, EURQ, USDC)
  --lobby <url>         Lobby/merchant origin (default: https://lobby.agent-os-protocol.com)
  --prompt <text>       Request brief for the specialist service agent
  --agent-name <name>   Agent name / subject input field
  --style <style>       Optional visual style (e.g. nordic, cyberpunk)
  --idempotency <key>   Optional idempotency key for safe retries
  --dry-run             Inspect live HTTP 402 quote & Spend Control eligibility without spending
  --json                Output machine-readable JSON
`);
}

async function main(): Promise<void> {
  const { positionals, flags } = parseFlags(process.argv.slice(2));
  const sub = positionals[0];
  const asJson = Boolean(flags.json);
  const persistPath =
    (typeof flags['state-file'] === 'string' && flags['state-file']) ||
    process.env.AGENT_OS_ORDER_ENGINE_PATH ||
    join(homedir(), '.agent-os', 'spend-control-orders.json');

  if (!sub || sub === 'help' || flags.help) {
    printUsage();
    return;
  }

  const engine = new AuthoritativeOrderEngine({ persistPath });

  if (sub === 'budget') {
    const budgetId = positionals[1] || (typeof flags.budget === 'string' ? flags.budget : process.env.AGENT_OS_BUDGET_ID || '');
    if (!budgetId) {
      console.error('Error: budgetId is required (`agent-os pay budget <budgetId>`).');
      process.exit(1);
    }
    const summary = engine.getBudgetSummary(budgetId);
    if (!summary) {
      const msg = { ok: false, code: 'ORDER_BUDGET_NOT_REGISTERED', budgetId, persistPath };
      console.log(asJson ? JSON.stringify(msg, null, 2) : `Budget "${budgetId}" is not registered in ${persistPath}.`);
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
    return;
  }

  if (sub === 'status') {
    const orderId = positionals[1] || '';
    if (!orderId) {
      console.error('Error: orderId is required (`agent-os pay status <orderId>`).');
      process.exit(1);
    }
    const order = engine.getOrderStatus(orderId);
    if (!order) {
      console.log(JSON.stringify({ ok: false, code: 'ORDER_NOT_FOUND', orderId }, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, order }, null, 2));
    return;
  }

  const lobbyOrigin = (typeof flags.lobby === 'string' ? flags.lobby : process.env.AGENT_OS_LOBBY_URL || 'https://lobby.agent-os-protocol.com').replace(/\/+$/, '');
  const payerKey = (process.env.AGENT_OS_DEDICATED_PAYER_KEY_HEX || '').trim();

  if (sub === 'recover') {
    const orderId = positionals[1] || '';
    const service = typeof flags.service === 'string' ? flags.service : '';
    const paymentId = typeof flags['payment-id'] === 'string' ? flags['payment-id'] : '';
    const amountDisplay = typeof flags.amount === 'string' ? flags.amount : '';
    if (!orderId || !service || !paymentId || !amountDisplay) {
      console.error('Error: recover requires <orderId> --service <slug-or-url> --payment-id <id> --amount <display>.');
      process.exit(1);
    }
    const invokeUrl = /^https?:\/\//i.test(service)
      ? service
      : `${lobbyOrigin}/x402/services/${encodeURIComponent(service)}/invoke`;
    const transport = createConcordiumLivePayerTransport({ payerPrivateKeyHex: payerKey || '0'.repeat(64) });
    const payer = new ConcordiumAutonomousPayer({ orderEngine: engine, transport, defaultLobbyOrigin: lobbyOrigin });
    const res = await payer.recoverOrder({
      orderId,
      invokeUrl,
      paymentId,
      amountDisplay,
      input: {
        agentName: typeof flags['agent-name'] === 'string' ? flags['agent-name'] : 'Agent OS CLI',
        prompt: typeof flags.prompt === 'string' ? flags.prompt : '',
        style: typeof flags.style === 'string' ? flags.style : 'nordic',
      },
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  // Main flow: `agent-os pay <slug-or-url>`
  const budgetId = typeof flags.budget === 'string' ? flags.budget : process.env.AGENT_OS_BUDGET_ID || '';
  const chain = typeof flags.chain === 'string' ? flags.chain : '';
  const asset = typeof flags.asset === 'string' ? flags.asset : '';

  if (flags['dry-run']) {
    const quoteUrl = /^https?:\/\//i.test(sub)
      ? `${sub.replace(/\/+$/, '')}?format=quote`
      : `${lobbyOrigin}/x402/services/${encodeURIComponent(sub)}?format=quote`;
    const res = await fetch(quoteUrl, { headers: { Accept: 'application/json' } });
    const quote = await res.json().catch(() => ({}));
    const budget = budgetId ? engine.getBudgetSummary(budgetId) : null;
    console.log(JSON.stringify({ ok: res.ok, dryRun: true, quoteUrl, quote, budgetLoaded: Boolean(budget) }, null, 2));
    return;
  }

  if (!budgetId || !chain || !asset) {
    console.error('Error: --budget <budgetId>, --chain <caip2>, and --asset <symbol> are explicitly required (no hidden defaults).');
    process.exit(1);
  }
  if (!payerKey) {
    console.error('Error: Dedicated owner-controlled payer key (AGENT_OS_DEDICATED_PAYER_KEY_HEX or unlocked Desktop Vault) is required for live autonomous payment.');
    process.exit(1);
  }

  const transport = createConcordiumLivePayerTransport({ payerPrivateKeyHex: payerKey });
  const payer = new ConcordiumAutonomousPayer({ orderEngine: engine, transport, defaultLobbyOrigin: lobbyOrigin });
  const outcome = await payer.executePurchase({
    budgetId,
    serviceSlugOrUrl: sub,
    lobbyOrigin,
    selectedNetwork: chain,
    selectedAsset: asset,
    connectorId: 'agent-os-pay-cli',
    idempotencyKey: typeof flags.idempotency === 'string' ? flags.idempotency : undefined,
    input: {
      agentName: typeof flags['agent-name'] === 'string' ? flags['agent-name'] : 'Agent OS CLI',
      prompt: typeof flags.prompt === 'string' ? flags.prompt : '',
      style: typeof flags.style === 'string' ? flags.style : 'nordic',
    },
  });
  console.log(JSON.stringify(outcome, null, 2));
  process.exit(outcome.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
