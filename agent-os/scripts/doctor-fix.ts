#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 25 Sprint 25.4.0 (`AO-25E`) — Safe Self-Healing Ops (`agent-os doctor --fix`).
 *
 * Defaults to read-only `--dry-run` plan output; requires `--apply` to mutate allowed targets.
 * Hard-forbids touching any key, vault, `.env`, mandate, receipt, or audit bundle artifact
 * (`DOCTOR_FIX_FORBIDDEN_TARGET`).
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DOCTOR_FIX_FORBIDDEN_TARGET = 'DOCTOR_FIX_FORBIDDEN_TARGET' as const;

export class DoctorFixError extends Error {
  readonly code: typeof DOCTOR_FIX_FORBIDDEN_TARGET;

  constructor(message: string) {
    super(`${DOCTOR_FIX_FORBIDDEN_TARGET}: ${message}`);
    this.name = 'DoctorFixError';
    this.code = DOCTOR_FIX_FORBIDDEN_TARGET;
  }
}

const FORBIDDEN_PATTERNS: RegExp[] = [
  /(^|[\\/])\.vault-device-key$/i,
  /(^|[\\/])\.env(\..+)?$/i,
  /(^|[\\/])(mandates|receipts|wallets?)([\\/]|$)/i,
  /\.agent-os-audit\.json$/i,
  /\.(pem|key|p12|pfx|jks)$/i,
];

export function assertDoctorFixTargetAllowed(targetPath: string): void {
  const norm = targetPath.replace(/\\/g, '/');
  for (const rx of FORBIDDEN_PATTERNS) {
    if (rx.test(norm)) {
      throw new DoctorFixError(
        `Auto-remediation is strictly forbidden on protected security/governance target: ${targetPath}`,
      );
    }
  }
}

export interface DoctorFixAction {
  kind: 'stale-lock' | 'sqlite-wal-checkpoint' | 'expired-cache';
  targetPath: string;
  detail: string;
  applied: boolean;
}

export interface DoctorFixReport {
  schemaVersion: 'agent-os-doctor-fix/v1';
  workspaceDir: string;
  dryRun: boolean;
  actionsPlanned: number;
  actionsApplied: number;
  actions: DoctorFixAction[];
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isSafeNonSymlinkFileInside(filePath: string, rootRealDir: string): boolean {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    const real = realpathSync(filePath);
    return real.startsWith(rootRealDir + sep);
  } catch {
    return false;
  }
}

export function runDoctorFix(options: {
  workspaceDir: string;
  apply?: boolean;
  walThresholdBytes?: number;
  cacheTtlMs?: number;
  explicitTargets?: string[];
}): DoctorFixReport {
  const workspaceDir = resolve(options.workspaceDir);
  const apply = Boolean(options.apply);
  const walThresholdBytes = options.walThresholdBytes ?? 1024 * 1024;
  const cacheTtlMs = options.cacheTtlMs ?? 7 * 24 * 60 * 60 * 1000;

  // Validate any caller-supplied target paths against hard protection guard first.
  for (const explicit of options.explicitTargets ?? []) {
    assertDoctorFixTargetAllowed(explicit);
    try {
      if (lstatSync(explicit).isSymbolicLink()) {
        throw new DoctorFixError(`Symlink target is forbidden for auto-remediation: ${explicit}`);
      }
    } catch (err) {
      if (err instanceof DoctorFixError) throw err;
    }
  }

  const actions: DoctorFixAction[] = [];
  const stateDir = join(workspaceDir, '.agent-os');

  // 1. Stale .pid / .lock files inside .agent-os/ (strictly non-symlink regular files inside stateDir)
  if (existsSync(stateDir) && !lstatSync(stateDir).isSymbolicLink() && lstatSync(stateDir).isDirectory()) {
    const stateRealDir = realpathSync(stateDir);
    for (const entry of readdirSync(stateDir)) {
      if (!entry.endsWith('.pid') && !entry.endsWith('.lock')) continue;
      const abs = join(stateDir, entry);
      assertDoctorFixTargetAllowed(abs);
      if (!isSafeNonSymlinkFileInside(abs, stateRealDir)) continue;
      const content = readFileSync(abs, 'utf8').trim();
      const pidMatch = /^\d+$/.exec(content);
      const pid = pidMatch ? Number(pidMatch[0]) : -1;
      if (!isPidAlive(pid)) {
        if (apply) unlinkSync(abs);
        actions.push({
          kind: 'stale-lock',
          targetPath: abs,
          detail: `Removed orphaned lock/pid file (${basename(abs)}, dead pid=${pid})`,
          applied: apply,
        });
      }
    }

    // 2. Oversized SQLite WAL files inside .agent-os/
    for (const entry of readdirSync(stateDir)) {
      if (!entry.endsWith('.sqlite') && !entry.endsWith('.db')) continue;
      const dbPath = join(stateDir, entry);
      const walPath = `${dbPath}-wal`;
      if (!existsSync(walPath)) continue;
      assertDoctorFixTargetAllowed(dbPath);
      if (!isSafeNonSymlinkFileInside(dbPath, stateRealDir) || !isSafeNonSymlinkFileInside(walPath, stateRealDir)) {
        continue;
      }
      const walSize = lstatSync(walPath).size;
      if (walSize >= walThresholdBytes) {
        if (apply) {
          const db = new DatabaseSync(dbPath);
          try {
            db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
            db.exec('PRAGMA integrity_check;');
          } finally {
            db.close();
          }
        }
        actions.push({
          kind: 'sqlite-wal-checkpoint',
          targetPath: dbPath,
          detail: `Checkpoint & truncate SQLite WAL (${walSize} bytes >= ${walThresholdBytes} threshold)`,
          applied: apply,
        });
      }
    }

    // 3. Expired temp files inside .agent-os/cache/
    const cacheDir = join(stateDir, 'cache');
    if (existsSync(cacheDir) && !lstatSync(cacheDir).isSymbolicLink() && lstatSync(cacheDir).isDirectory()) {
      const cacheRealDir = realpathSync(cacheDir);
      if (cacheRealDir.startsWith(stateRealDir + sep)) {
        const cutoff = Date.now() - cacheTtlMs;
        for (const entry of readdirSync(cacheDir)) {
          const abs = join(cacheDir, entry);
          assertDoctorFixTargetAllowed(abs);
          if (!isSafeNonSymlinkFileInside(abs, cacheRealDir)) continue;
          const st = lstatSync(abs);
          if (st.mtimeMs < cutoff) {
            if (apply) unlinkSync(abs);
            actions.push({
              kind: 'expired-cache',
              targetPath: abs,
              detail: `Removed expired cache entry (${entry})`,
              applied: apply,
            });
          }
        }
      }
    }
  }

  return {
    schemaVersion: 'agent-os-doctor-fix/v1',
    workspaceDir,
    dryRun: !apply,
    actionsPlanned: actions.length,
    actionsApplied: actions.filter((a) => a.applied).length,
    actions,
  };
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const apply = args.includes('--apply');
  const workspaceDir = resolve(getFlag(args, '--workspace') ?? process.cwd());

  try {
    const report = runDoctorFix({ workspaceDir, apply });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `Agent OS Doctor Fix (${report.dryRun ? 'DRY-RUN — pass --apply to execute' : 'APPLIED'}): ${report.actionsPlanned} action(s) planned, ${report.actionsApplied} applied`,
      );
      for (const a of report.actions) {
        console.log(`  - [${a.kind}] ${a.detail}`);
      }
    }
  } catch (err) {
    if (err instanceof DoctorFixError) {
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

const isDirectEntry =
  process.argv[1] &&
  (process.argv[1].endsWith('doctor-fix.ts') || process.argv[1].endsWith('doctor-fix.js'));
if (isDirectEntry) {
  main();
}
