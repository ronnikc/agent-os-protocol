// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { chmodSync, closeSync, existsSync, openSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

const SETGID_BIT = 0o2000;
const GROUP_RW = 0o060;

/**
 * Make a SQLite database in a shared, setgid directory writable by its group.
 *
 * SQLite creates new database files with mode `0644 & ~umask`, so at most `0640`, whatever the
 * process umask, and it copies the main file's mode onto the `-wal`/`-shm` files it creates.
 * The hosted ledger and order engine live in a setgid directory shared by two OS users
 * (e.g. `/var/lib/agent-os-hosted-ledger`, `2770 agentos-payout:agentos-ledger`), so both must be
 * able to write them. Without this, whichever process created a database first leaves the other
 * with `attempt to write a readonly database`.
 *
 * Call this before `new DatabaseSync(path)`. It:
 *  - pre-creates a missing database file as `0660` (an empty file is a valid new SQLite database);
 *  - adds group read/write to an existing database and its `-wal`/`-shm` files that this process
 *    owns but whose group cannot write them (repairs installs created before this fix).
 *
 * No-op for `:memory:`, on Windows, or when the parent directory is not setgid, so private
 * single-user stores (e.g. under `~/.agent-os-lobby`) keep SQLite's default permissions.
 */
export function ensureSharedSqliteFile(dbPath: string): void {
  if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file:') || process.platform === 'win32') return;

  let dirMode: number;
  try {
    dirMode = statSync(dirname(dbPath)).mode;
  } catch {
    return; // parent does not exist yet; caller creates it, and it is not a shared setgid dir
  }
  if ((dirMode & SETGID_BIT) === 0) return;

  if (!existsSync(dbPath)) {
    try {
      closeSync(openSync(dbPath, 'wx', 0o660));
      chmodSync(dbPath, 0o660); // openSync's mode is filtered by umask
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err; // another process won the race
    }
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const st = statSync(p);
      if (st.uid === uid && (st.mode & GROUP_RW) !== GROUP_RW) chmodSync(p, (st.mode & 0o7777) | GROUP_RW);
    } catch {
      // missing (normal for -wal/-shm) or not ours: nothing to repair
    }
  }
}
