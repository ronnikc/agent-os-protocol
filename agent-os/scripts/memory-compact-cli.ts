#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 25 Sprint 25.4.0 (`AO-25E`) CLI — `agent-os memory compact [--traces <file>] [--older-than-days 30] [--archive <path>] [--dry-run] [--json]`.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  compactTraceChain,
  MemoryCompactError,
  type ChainedTraceEntry,
} from '@agent-os/memory';

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function main(): void {
  const args = process.argv.slice(2);
  const sub = args[0] === 'compact' ? 'compact' : args[0];
  const asJson = args.includes('--json');
  const dryRun = args.includes('--dry-run');

  if (sub && sub !== 'compact' && !sub.startsWith('--')) {
    console.log('Usage: agent-os memory compact [--traces <file>] [--older-than-days 30] [--archive <path>] [--dry-run] [--json]');
    process.exit(sub === '--help' || sub === '-h' ? 0 : 1);
  }

  const days = Number(getFlag(args, '--older-than-days') ?? 30);
  const olderThanIso = new Date(Date.now() - Math.max(0, days) * 24 * 60 * 60 * 1000).toISOString();
  const tracesPath = getFlag(args, '--traces');
  const archivePath = getFlag(args, '--archive');

  try {
    const traces: ChainedTraceEntry[] =
      tracesPath && existsSync(resolve(tracesPath))
        ? (JSON.parse(readFileSync(resolve(tracesPath), 'utf8')) as ChainedTraceEntry[])
        : [];
    const result = compactTraceChain({
      traces,
      olderThanIso,
      archivePath: archivePath ? resolve(archivePath) : undefined,
      dryRun,
    });
    if (!dryRun && tracesPath && result.archivedCount > 0) {
      writeFileSync(resolve(tracesPath), JSON.stringify(result.retainedTraces, null, 2) + '\n', 'utf8');
    }
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Agent OS Memory Compactor (${result.dryRun ? 'DRY-RUN' : 'APPLIED'}): archived=${result.archivedCount}, retained=${result.retainedTraces.length}, headSha256=${result.chainHeadSha256.slice(0, 16)}…`,
      );
    }
  } catch (err) {
    if (err instanceof MemoryCompactError) {
      if (asJson) {
        console.log(JSON.stringify({ ok: false, code: err.code, error: err.message }, null, 2));
      } else {
        console.error(`ERROR [${err.code}]: ${err.message}`);
      }
      process.exit(2);
    }
    console.error((err as Error).message);
    process.exit(1);
  }
}

main();
