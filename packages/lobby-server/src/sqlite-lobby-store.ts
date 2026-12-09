// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Production Hosted SQLite WAL Lobby Store Selector & Atomic Lossless JSON Migrator
 * (`@agent-os/lobby-server` — Phase 18 Sprint 18.4.0 / AO-18E).
 *
 * Selects the hosted lobby persistence backend via `AGENT_OS_LOBBY_STORE_BACKEND=sqlite|postgres|json`:
 *  - `sqlite` (default in `deploy/ecosystem.config.cjs`): pure-Node `node:sqlite` WAL mode with
 *    automatic, atomic, idempotent one-time migration from legacy `lobby-store-db.json` (preserving
 *    the original JSON intact as `<file>.migrated.bak`).
 *  - `postgres`: marks Postgres coordinator telemetry while keeping local store fallback when no
 *    live PG pool is wired.
 *  - `json`: legacy flat-file `InMemoryLobbyStore`.
 */

import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { InMemoryLobbyStore, type LobbyStore } from './store.js';
import { SqliteLobbyStore } from './sqlite-store.js';

const require = createRequire(import.meta.url);

export function isNodeSqliteAvailable(): boolean {
  try {
    const mod = require('node:sqlite') as { DatabaseSync?: unknown } | undefined;
    return typeof mod?.DatabaseSync === 'function';
  } catch {
    return false;
  }
}

export const LOBBY_STORE_SCHEMA_VERSION = 2 as const;

export type LobbyStoreBackendKind = 'sqlite' | 'postgres' | 'json';

export interface LobbyMigrationCounts {
  lobbyCount: number;
  taskCount: number;
  requestCount: number;
  messageCount: number;
  kbCount: number;
  providerKeyCount: number;
  integrationCount: number;
  nicknameCount: number;
}

export interface HostedLobbyStoreTelemetry {
  storeBackend: LobbyStoreBackendKind;
  storeSchemaVersion: number;
  migratedFromJson: boolean;
  journalMode?: string;
  fallbackReason?: string;
}

export interface HostedLobbyStoreResolution extends HostedLobbyStoreTelemetry {
  store: LobbyStore;
  sqlitePath?: string;
  backupJsonPath?: string;
  migrationCounts?: LobbyMigrationCounts;
}

function countSnapshotEntities(snapshot: Record<string, unknown>): LobbyMigrationCounts {
  const lobbies = Array.isArray(snapshot.lobbies) ? (snapshot.lobbies as Array<Record<string, unknown>>) : [];
  let taskCount = 0;
  let messageCount = 0;

  for (const l of lobbies) {
    if (Array.isArray(l.tasks)) taskCount += l.tasks.length;
    if (Array.isArray(l.messages)) messageCount += l.messages.length;
  }

  const kbCount = Array.isArray(snapshot.knowledgeBases) ? snapshot.knowledgeBases.length : 0;
  const providerKeyCount = Array.isArray(snapshot.providerKeys) ? snapshot.providerKeys.length : 0;
  const integrationCount = Array.isArray(snapshot.integrations) ? snapshot.integrations.length : 0;
  const requestCount = Array.isArray(snapshot.requests) ? snapshot.requests.length : 0;
  const nicknameCount = Array.isArray(snapshot.agentNicknames) ? snapshot.agentNicknames.length : 0;

  return {
    lobbyCount: lobbies.length,
    taskCount,
    requestCount,
    messageCount,
    kbCount,
    providerKeyCount,
    integrationCount,
    nicknameCount,
  };
}

/**
 * Atomically and idempotently migrates a legacy `lobby-store-db.json` file into a WAL-mode
 * `SqliteLobbyStore`, verifies exact entity counts post-import, and preserves a `.migrated.bak`
 * snapshot of the legacy JSON without deleting the original file.
 */
export function migrateHostedJsonLobbyToSqlite(
  legacyJsonPath: string,
  sqlitePath: string,
): {
  migrated: boolean;
  backupJsonPath?: string;
  counts?: LobbyMigrationCounts;
} {
  if (!legacyJsonPath || !existsSync(legacyJsonPath)) {
    return { migrated: false };
  }

  // Idempotency guard: if SQLite DB already exists and contains lobbies, skip migration cleanly.
  if (existsSync(sqlitePath)) {
    const existing = new SqliteLobbyStore(sqlitePath);
    try {
      const existingSnap = existing.getSnapshot();
      const existingCounts = countSnapshotEntities(existingSnap);
      if (existingCounts.lobbyCount > 0 || existingCounts.requestCount > 0 || existingCounts.nicknameCount > 0) {
        return { migrated: false, counts: existingCounts };
      }
    } finally {
      existing.close();
    }
  }

  const raw = readFileSync(legacyJsonPath, 'utf8').trim();
  if (!raw) return { migrated: false };

  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const expectedCounts = countSnapshotEntities(parsed);

  const sqliteStore = new SqliteLobbyStore(sqlitePath);
  try {
    sqliteStore.importJsonSnapshot(parsed);
    const actualCounts = countSnapshotEntities(sqliteStore.getSnapshot());
    const keys: Array<keyof LobbyMigrationCounts> = [
      'lobbyCount',
      'taskCount',
      'requestCount',
      'messageCount',
      'kbCount',
      'providerKeyCount',
      'integrationCount',
      'nicknameCount',
    ];
    for (const k of keys) {
      if (actualCounts[k] !== expectedCounts[k]) {
        throw new Error(
          `Lossless SQLite migration verification mismatch on ${k}: expected ${expectedCounts[k]}, got ${actualCounts[k]}`,
        );
      }
    }
  } finally {
    sqliteStore.close();
  }

  const backupJsonPath = `${legacyJsonPath}.migrated.bak`;
  if (!existsSync(backupJsonPath)) {
    copyFileSync(legacyJsonPath, backupJsonPath);
  }

  return {
    migrated: true,
    backupJsonPath,
    counts: expectedCounts,
  };
}

export function deriveSqlitePathFromStoreFile(storeFile?: string): string {
  const trimmed = storeFile?.trim();
  if (!trimmed) return 'lobby-store.sqlite';
  if (/\.(sqlite|sqlite3|db)$/i.test(trimmed)) return trimmed;
  if (/\.json$/i.test(trimmed)) return trimmed.replace(/\.json$/i, '.sqlite');
  return `${trimmed}.sqlite`;
}

/**
 * Resolves the hosted Lobby store according to `AGENT_OS_LOBBY_STORE_BACKEND=sqlite|postgres|json`
 * (or explicit options). Automatically migrates legacy JSON into SQLite WAL when `sqlite` is active.
 */
export function resolveHostedLobbyStore(options?: {
  backend?: LobbyStoreBackendKind;
  storeFile?: string;
  sqlitePath?: string;
  legacyJsonPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Test hook to simulate hosts without built-in `node:sqlite` (e.g. Node 20.x). */
  sqliteAvailableOverride?: boolean;
}): HostedLobbyStoreResolution {
  const env = options?.env ?? process.env;
  const rawBackend = (
    options?.backend ||
    env.AGENT_OS_LOBBY_STORE_BACKEND ||
    env.AGENT_OS_LOBBY_STORE ||
    ''
  )
    .trim()
    .toLowerCase();

  const storeFile = options?.storeFile ?? env.AGENT_OS_LOBBY_STORE_FILE?.trim();
  const inferredSqlite = Boolean(storeFile && /\.(sqlite|sqlite3|db)$/i.test(storeFile));

  let backend: LobbyStoreBackendKind;
  if (rawBackend === 'sqlite' || (!rawBackend && inferredSqlite)) {
    backend = 'sqlite';
  } else if (rawBackend === 'postgres') {
    backend = 'postgres';
  } else if (rawBackend === 'json') {
    backend = 'json';
  } else {
    backend = 'json';
  }

  if (backend === 'sqlite') {
    const sqlitePath =
      options?.sqlitePath?.trim() ||
      env.AGENT_OS_LOBBY_SQLITE_FILE?.trim() ||
      deriveSqlitePathFromStoreFile(storeFile);
    const legacyJsonPath =
      options?.legacyJsonPath?.trim() ||
      (storeFile && /\.json$/i.test(storeFile) ? storeFile : undefined);

    const sqliteSupported =
      typeof options?.sqliteAvailableOverride === 'boolean'
        ? options.sqliteAvailableOverride
        : isNodeSqliteAvailable();

    if (!sqliteSupported) {
      const fallbackPath = legacyJsonPath || storeFile;
      console.warn(
        `[Lobby Store] Built-in node:sqlite is unavailable on Node ${process.version}; falling back cleanly to JSON store (${fallbackPath || 'default'}). Upgrade host to Node >=22.19.0 to activate automatic SQLite WAL migration.`,
      );
      return {
        store: new InMemoryLobbyStore(fallbackPath),
        storeBackend: 'json',
        storeSchemaVersion: LOBBY_STORE_SCHEMA_VERSION,
        migratedFromJson: false,
        fallbackReason: 'node_sqlite_unavailable',
      };
    }

    try {
      let migratedFromJson = false;
      let backupJsonPath: string | undefined;
      let migrationCounts: LobbyMigrationCounts | undefined;

      if (legacyJsonPath && existsSync(legacyJsonPath)) {
        const mig = migrateHostedJsonLobbyToSqlite(legacyJsonPath, sqlitePath);
        migratedFromJson = mig.migrated;
        backupJsonPath = mig.backupJsonPath;
        migrationCounts = mig.counts;
      }

      const sqliteStore = new SqliteLobbyStore(sqlitePath);
      return {
        store: sqliteStore,
        storeBackend: 'sqlite',
        storeSchemaVersion: LOBBY_STORE_SCHEMA_VERSION,
        migratedFromJson,
        journalMode: sqliteStore.journalMode(),
        sqlitePath,
        backupJsonPath,
        migrationCounts,
      };
    } catch (err) {
      const fallbackPath = legacyJsonPath || storeFile;
      console.warn(
        `[Lobby Store] SQLite WAL initialization failed (${err instanceof Error ? err.message : String(err)}); falling back cleanly to JSON store (${fallbackPath || 'default'}).`,
      );
      return {
        store: new InMemoryLobbyStore(fallbackPath),
        storeBackend: 'json',
        storeSchemaVersion: LOBBY_STORE_SCHEMA_VERSION,
        migratedFromJson: false,
        fallbackReason: 'sqlite_init_error',
      };
    }
  }

  if (backend === 'postgres') {
    const fallbackStore = new InMemoryLobbyStore(storeFile);
    return {
      store: fallbackStore,
      storeBackend: 'postgres',
      storeSchemaVersion: LOBBY_STORE_SCHEMA_VERSION,
      migratedFromJson: false,
    };
  }

  return {
    store: new InMemoryLobbyStore(storeFile),
    storeBackend: 'json',
    storeSchemaVersion: LOBBY_STORE_SCHEMA_VERSION,
    migratedFromJson: false,
  };
}
