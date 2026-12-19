// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Concurrency fixture for verify-phase37-forge-managed-server: one OS process acting like a Panel
 * on a shared user-data dir, mutating the managed-model-server ledger through the same
 * `ManagedModelServerLedgerStore` the supervisor uses.
 *
 *   writer <ledgerPath> <writerId> <count>  records <count> entries `msrv_<writerId>_<i>` and deletes
 *                                           every odd one again, as fast as it can
 *   reaper <ledgerPath> <id,id,...>         deletes the listed (resolved) entries, like a booting Panel
 *
 * Both wait for `<ledgerPath>.go` to exist first, so every process starts mutating at once.
 */

import { existsSync } from 'node:fs';
import { ManagedModelServerLedgerStore, type ManagedModelServerLedgerEntry } from '@agent-os/providers';

const [mode, ledgerPath, arg1, arg2] = process.argv.slice(2);
if (!mode || !ledgerPath || !arg1) {
  process.stderr.write('usage: forge-ledger-writer.ts writer|reaper <ledgerPath> ...\n');
  process.exit(2);
}
const store = new ManagedModelServerLedgerStore(ledgerPath);

function entry(serverId: string, i: number): ManagedModelServerLedgerEntry {
  return {
    serverId,
    pid: 100_000 + i,
    pgid: null,
    port: 20_000 + i,
    binary: '/nonexistent/llama-server',
    executable: '/nonexistent/llama-server',
    startIdentity: null,
    modelId: 'concurrency',
    startedAt: new Date().toISOString(),
    ownerPid: process.pid,
    ownerStartIdentity: null,
    bootId: `boot-${process.pid}`,
  };
}

while (!existsSync(`${ledgerPath}.go`)) await new Promise((r) => setTimeout(r, 2));

if (mode === 'writer') {
  const count = Number(arg2);
  for (let i = 0; i < count; i++) {
    store.put(entry(`msrv_${arg1}_${i}`, i));
    if (i % 2 === 1) store.remove(`msrv_${arg1}_${i}`);
  }
} else if (mode === 'reaper') {
  for (let round = 0; round < 5; round++) {
    store.removeResolved(new Set(arg1.split(',')));
    await new Promise((r) => setTimeout(r, 5));
  }
} else {
  process.exit(2);
}
process.stdout.write('done\n');
