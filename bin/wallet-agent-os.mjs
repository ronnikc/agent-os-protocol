#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * `wallet-agent-os` — CAIP-397 CLI Wallet Protocol (CWP) Provider Binary.
 *
 * Automatically discovered on PATH by WalletConnect's `wallet` CLI, Claude Code,
 * Cursor, OpenClaw, and x402-browser-proxy. Speaks strict CAIP-397 JSON over
 * stdin/stdout with exit codes 0..6 backed by Agent OS Protocol's fail-closed
 * Concordium Agent ID + Spending Cap session store.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AgentWalletLockManager,
  CWP_EXIT_CODES,
  handleCwpCliInvocation,
} from '../packages/local-wallet/dist/index.js';

async function readStdinJson() {
  if (process.stdin.isTTY) return undefined;
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

async function main() {
  const operation = process.argv[2] || '';
  let input;
  try {
    input = await readStdinJson();
  } catch {
    process.stdout.write(JSON.stringify({ error: 'Invalid JSON on stdin.', code: 'INVALID_INPUT' }) + '\n');
    process.exit(CWP_EXIT_CODES.ERROR);
  }

  const sessionsDir =
    process.env.AGENT_OS_CWP_SESSIONS_DIR ||
    join(homedir(), '.config', 'wallet', 'agent-os-sessions');

  const lockManager = new AgentWalletLockManager({ sessionsDir });
  const extraAccounts = process.env.AGENT_OS_CWP_ACCOUNT
    ? [
        {
          chain: process.env.AGENT_OS_CWP_CHAIN || 'ccd:mainnet',
          address: process.env.AGENT_OS_CWP_ACCOUNT,
          ...(process.env.AGENT_OS_CWP_DID ? { did: process.env.AGENT_OS_CWP_DID } : {}),
        },
      ]
    : [];

  const result = await handleCwpCliInvocation(operation, input, {
    lockManager,
    extraAccounts,
  });

  process.stdout.write(JSON.stringify(result.payload) + '\n');
  process.exit(result.exitCode);
}

main().catch((err) => {
  process.stdout.write(
    JSON.stringify({
      error: err instanceof Error ? err.message : 'Internal wallet-agent-os error',
      code: 'INTERNAL_ERROR',
    }) + '\n',
  );
  process.exit(CWP_EXIT_CODES.ERROR);
});
