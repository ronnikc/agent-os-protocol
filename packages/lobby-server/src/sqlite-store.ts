// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Durable SQLite WAL LobbyStore — powered by Node.js 22.19+'s built-in `node:sqlite`
 * (`DatabaseSync`, zero native npm dependencies).
 *
 * High-frequency append/update paths (`appendMessage`, `upsertTask`, `deleteTask`, `appendEvent`)
 * execute O(1) indexed SQL writes instead of rewriting the full lobby JSON file, while lobby
 * metadata, hosted controls, and marketplace transactions persist atomically inside SQLite WAL.
 */

import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import {
  DEFAULT_ROOM_ID,
  extractMentionTokens,
  normalizeLobbyThread,
  type AgentCursorEventRecord,
  type AgentCursorIdempotencyRecord,
  type AgentCursorTokenRecord,
  type AgentHumanOwnershipRecord,
  type AgentOwnerClaimInviteRecord,
  type LobbyEvent,
  type LobbyMessage,
  type LobbyRequest,
  type LobbyRoom,
  type LobbySession,
  type LobbyTask,
  type LobbyThread,
  type ProjectContextItem,
  type ProjectOutboxRecord,
  type ProjectPlanSpec,
  type ProjectRecord,
  type CheckObservationRecord,
  type ThreadAttachmentRecord,
  type ThreadMentionRecord,
  type ThreadNotificationMode,
  type ThreadNotificationPrefRecord,
  type ThreadReactionRecord,
  type ThreadSavedPinRecord,
} from '@agent-os-protocol/protocol-core';
import { createHash, randomBytes } from 'node:crypto';
import {
  CONFLICT_ROOM_PREFIX,
  InMemoryLobbyStore,
  ProjectStoreError,
  resolveCanonicalMessageThreadId,
  type HostedClarificationReply,
  type HostedProcessFlowSeenMarker,
  type LobbyStore,
  type ThreadMessagePageResult,
  type ThreadMessageStats,
} from './store.js';

interface SqliteRunResult {
  changes?: number;
  lastInsertRowid?: number | bigint;
}

interface SqliteStatementLike {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

const require = createRequire(import.meta.url);

function openDatabaseSync(dbPath: string): DatabaseSyncLike {
  const mod = require('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
  return new mod.DatabaseSync(dbPath);
}

export class SqliteLobbyStore extends InMemoryLobbyStore {
  private readonly db: DatabaseSyncLike;
  readonly sessionEpoch: number;
  private readonly dbPath: string;
  get snapshotSourcePath(): string { return this.dbPath; }
  get isRecoveryPending(): boolean {
    return [...this.restoreReconciliationStates.values()].some(state => state.reconciliation_required);
  }
  private closed = false;
  private ftsAvailable = false;
  private lastPreV3BackupPath: string | null = null;

  constructor(dbPath: string) {
    super(dbPath, true);
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      if (existsSync(`${dbPath}.v5-migration.lock`)) throw Error('Hosted migration or restore in progress.');
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = openDatabaseSync(dbPath);
    try {
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv_snapshots'").get()) {
        const version = this.getStoredSchemaVersion();
        if (version > 5) throw Error('Unsupported future hosted database schema.');
        if (version === 5) this.validateV5Tables();
      }
      this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS kv_snapshots (
        key TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT PRIMARY KEY,
        lobby_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        from_agent_id TEXT NOT NULL,
        to_agent_id TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_lobby_room_seq ON messages(lobby_id, room_id, seq);

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        lobby_id TEXT NOT NULL,
        status TEXT NOT NULL,
        assigned_to TEXT NOT NULL,
        seq INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_lobby_status ON tasks(lobby_id, status);

      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        lobby_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_lobby_type_seq ON events(lobby_id, type, seq);

      CREATE TABLE IF NOT EXISTS companion_decisions (digest TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS lobby_requests (
        request_id TEXT PRIMARY KEY,
        lobby_id TEXT NOT NULL,
        status TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        terms_digest TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lobby_requests_lobby_status ON lobby_requests(lobby_id, status);

      CREATE TABLE IF NOT EXISTS message_thread_conflicts (
        message_id TEXT PRIMARY KEY,
        lobby_id TEXT NOT NULL,
        indexed_room_id TEXT NOT NULL,
        payload_thread_id TEXT NOT NULL,
        payload_room_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        detected_at TEXT NOT NULL
      );
      `);
      this.migrateToSchemaV3();
      const epoch = this.db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('session_epoch');
      this.sessionEpoch = epoch ? Number(epoch.json) : 1;
      if (!Number.isSafeInteger(this.sessionEpoch) || this.sessionEpoch < 1) throw Error('Invalid session epoch.');
      this.loadFromSqlite();
      if (this.sessionEpoch > 1 && ![...this.restoreReconciliationStates.values()].some(
          (state) => state.execution_epoch === this.sessionEpoch && typeof state.reconciliation_required === 'boolean' &&
          Array.isArray(state.unresolved_items) && state.reconciliation_required === state.unresolved_items.some(item => !item.resolvedAt))) {
        throw Error('Missing or inconsistent restore reconciliation state.');
      }
    } catch (err) {
      try {
        this.closed = true;
        this.db.close();
      } catch {
        // ignore close failure on constructor abort
      }
      throw err;
    }
  }

  getLastPreV3BackupPath(): string | null {
    return this.lastPreV3BackupPath;
  }

  getStoredSchemaVersion(): number {
    if (this.closed) return 3;
    const row = this.db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('schema_version');
    if (!row || typeof row.json !== 'string') return 2;
    if (!/^\d+$/.test(row.json) || !Number.isSafeInteger(Number(row.json))) throw Error('Invalid hosted schema version.');
    return Number(row.json);
  }

  private validateV5Tables(): void {
    const existingTables = new Set(
      this.db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all()
        .map((r) => String(r.name)),
    );
    for (const reqTable of ['agent_os_fleet_pools', 'agent_os_fleet_tenants', 'agent_os_fleet_slot_leases', 'fleet_paused_actors',
      'agent_os_fleet_wait_queue', 'v5_migration_ledger', 'project_dispatch_outbox', 'projects', 'project_members', 'agent_human_ownership']) {
      if (!existingTables.has(reqTable)) {
        throw new Error(`Inconsistent v5 hosted database schema: missing required table "${reqTable}".`);
      }
    }
  }

  private hasTableColumn(tableName: string, columnName: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    return rows.some((r) => String(r.name ?? '') === columnName);
  }

  /**
   * Transactional SQLite Schema v2 -> v3 migration (Phase 47 / Sprint 47.0.0 WP-A3):
   * - Creates a timestamped pre-migration backup (`<dbPath>.pre-v3-<ts>.bak`) whenever an
   *   existing pre-v3 database contains prior state.
   * - Atomically creates normalized `projects`, `project_members`, `project_rooms`,
   *   `project_context_items`, `project_dispatch_outbox`, and `project_idempotency_keys`
   *   tables plus nullable indexed project columns on `tasks` and `lobby_requests`.
   */
  private migrateToSchemaV3(): void {
    const currentVer = this.getStoredSchemaVersion();
    if (currentVer > 5) throw new Error('Unsupported future hosted database schema.');
    const hasExistingState = Boolean(
      this.db.prepare('SELECT 1 AS ok FROM kv_snapshots WHERE key = ? LIMIT 1').get('state') ||
      this.db.prepare('SELECT 1 AS ok FROM messages LIMIT 1').get() ||
      this.db.prepare('SELECT 1 AS ok FROM tasks LIMIT 1').get(),
    );

    if (currentVer < 3 && hasExistingState && this.dbPath !== ':memory:' && existsSync(this.dbPath)) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // best effort checkpoint before snapshot backup
      }
      const backupPath = `${this.dbPath}.pre-v3-${Date.now()}.bak`;
      copyFileSync(this.dbPath, backupPath);
      this.lastPreV3BackupPath = backupPath;
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          project_id TEXT PRIMARY KEY,
          lobby_id TEXT NOT NULL,
          visibility TEXT NOT NULL DEFAULT 'private',
          status TEXT NOT NULL DEFAULT 'active',
          revision INTEGER NOT NULL DEFAULT 1,
          root_thread_id TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_projects_lobby_status ON projects(lobby_id, status);
        CREATE INDEX IF NOT EXISTS idx_projects_lobby_visibility ON projects(lobby_id, visibility);

        CREATE TABLE IF NOT EXISTS project_members (
          project_id TEXT NOT NULL,
          lobby_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          role TEXT NOT NULL,
          status TEXT NOT NULL,
          payload TEXT NOT NULL,
          PRIMARY KEY (project_id, principal_id)
        );
        CREATE INDEX IF NOT EXISTS idx_project_members_lobby_principal ON project_members(lobby_id, principal_id);

        CREATE TABLE IF NOT EXISTS project_rooms (
          lobby_id TEXT NOT NULL,
          room_id TEXT NOT NULL,
          project_id TEXT,
          parent_thread_id TEXT,
          thread_role TEXT NOT NULL DEFAULT 'standalone',
          thread_depth INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          payload TEXT NOT NULL,
          PRIMARY KEY (lobby_id, room_id)
        );
        CREATE INDEX IF NOT EXISTS idx_project_rooms_lobby_project ON project_rooms(lobby_id, project_id);

        CREATE TABLE IF NOT EXISTS project_context_items (
          item_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          lobby_id TEXT NOT NULL,
          scope TEXT NOT NULL,
          tier TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          withdrawn_at TEXT,
          updated_at TEXT NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_project_context_lobby_proj_scope ON project_context_items(lobby_id, project_id, scope);

        CREATE TABLE IF NOT EXISTS project_dispatch_outbox (
          operation_id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL,
          lobby_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          work_unit_id TEXT NOT NULL,
          attempt_id TEXT NOT NULL,
          assignment_revision INTEGER NOT NULL,
          status TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          payload TEXT NOT NULL,
          UNIQUE (lobby_id, project_id, idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS idx_project_outbox_lobby_proj_task ON project_dispatch_outbox(lobby_id, project_id, task_id);

        CREATE TABLE IF NOT EXISTS project_idempotency_keys (
          lobby_id TEXT NOT NULL,
          scope TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          payload TEXT NOT NULL,
          PRIMARY KEY (lobby_id, scope, idempotency_key)
        );

        CREATE TABLE IF NOT EXISTS reconciled_event_observations (
          lobby_id TEXT NOT NULL,
          observation_id TEXT NOT NULL,
          subject_id TEXT NOT NULL,
          commit_sha TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          payload TEXT NOT NULL,
          PRIMARY KEY (lobby_id, observation_id)
        );
        CREATE INDEX IF NOT EXISTS idx_reconciled_obs_lobby_subject ON reconciled_event_observations(lobby_id, subject_id, observed_at);

        CREATE TABLE IF NOT EXISTS process_flow_seen_markers (
          lobby_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          operator_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          revision_digest TEXT NOT NULL,
          seen_at TEXT NOT NULL,
          PRIMARY KEY (lobby_id, project_id, operator_id, node_id)
        );
        CREATE INDEX IF NOT EXISTS idx_pf_seen_lobby_operator ON process_flow_seen_markers(lobby_id, operator_id);
        CREATE INDEX IF NOT EXISTS idx_pf_seen_lobby_project ON process_flow_seen_markers(lobby_id, project_id);

        CREATE TABLE IF NOT EXISTS project_clarification_replies (
          lobby_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          client_request_id TEXT NOT NULL,
          reply_id TEXT NOT NULL UNIQUE,
          thread_id TEXT NOT NULL,
          operation_id TEXT,
          revision_digest TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          answer TEXT NOT NULL,
          answer_hash TEXT NOT NULL,
          answered_at TEXT NOT NULL,
          PRIMARY KEY (lobby_id, project_id, request_id, client_request_id)
        );
        CREATE INDEX IF NOT EXISTS idx_pf_clarif_lobby_project ON project_clarification_replies(lobby_id, project_id);

        CREATE TABLE IF NOT EXISTS agent_human_ownership (
          lobby_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          owned_by_human_id TEXT,
          ownership_status TEXT NOT NULL,
          verified_at TEXT,
          verified_by TEXT,
          ownership_epoch INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL,
          payload TEXT NOT NULL,
          PRIMARY KEY (lobby_id, agent_id)
        );
        CREATE INDEX IF NOT EXISTS idx_agent_own_lobby_human ON agent_human_ownership(lobby_id, owned_by_human_id);

        CREATE TABLE IF NOT EXISTS agent_owner_claim_invites (
          invite_id TEXT PRIMARY KEY,
          lobby_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          intended_human_id TEXT NOT NULL,
          invite_token_sha256 TEXT NOT NULL UNIQUE,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          consumed_by TEXT,
          revoked_at TEXT,
          revoked_by TEXT,
          payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_agent_claim_lobby_agent ON agent_owner_claim_invites(lobby_id, agent_id);

        CREATE TABLE IF NOT EXISTS agent_cursor_tokens (
          token_id TEXT PRIMARY KEY,
          lobby_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          owned_by_human_id TEXT NOT NULL,
          ownership_epoch INTEGER NOT NULL,
          token_sha256 TEXT NOT NULL UNIQUE,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT,
          revoked_at TEXT,
          revoked_by TEXT,
          revoked_reason TEXT,
          payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_agent_tok_lobby_agent ON agent_cursor_tokens(lobby_id, agent_id);
        CREATE INDEX IF NOT EXISTS idx_agent_tok_lobby_owner ON agent_cursor_tokens(lobby_id, owned_by_human_id);

        CREATE TABLE IF NOT EXISTS agent_cursor_events (
          lobby_id TEXT NOT NULL,
          event_seq INTEGER NOT NULL,
          room_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          payload TEXT NOT NULL,
          PRIMARY KEY (lobby_id, event_seq)
        );
        CREATE INDEX IF NOT EXISTS idx_agent_cur_ev_lobby_seq ON agent_cursor_events(lobby_id, event_seq);

        CREATE TABLE IF NOT EXISTS agent_cursor_idempotency (
          lobby_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          target_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          request_id TEXT NOT NULL,
          payload_sha256 TEXT NOT NULL,
          message_id TEXT NOT NULL,
          event_seq INTEGER NOT NULL,
          response_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (lobby_id, agent_id, target_id, operation, request_id)
        );

        CREATE TABLE IF NOT EXISTS thread_reactions (
          lobby_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          emoji TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (lobby_id, message_id, emoji, actor_id)
        );
        CREATE INDEX IF NOT EXISTS idx_thread_reactions_lobby_thread ON thread_reactions(lobby_id, thread_id);

        CREATE TABLE IF NOT EXISTS thread_mentions (
          mention_id TEXT PRIMARY KEY,
          lobby_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          mentioned_principal TEXT NOT NULL,
          author_id TEXT NOT NULL,
          snippet TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_thread_mentions_lobby_created ON thread_mentions(lobby_id, created_at);

        CREATE TABLE IF NOT EXISTS thread_saved_pins (
          lobby_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          saved_at TEXT NOT NULL,
          PRIMARY KEY (lobby_id, thread_id, actor_id)
        );
        CREATE INDEX IF NOT EXISTS idx_thread_saved_lobby_actor ON thread_saved_pins(lobby_id, actor_id);

        CREATE TABLE IF NOT EXISTS thread_notification_prefs (
          lobby_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (lobby_id, thread_id, actor_id)
        );
        CREATE INDEX IF NOT EXISTS idx_thread_notif_lobby_actor ON thread_notification_prefs(lobby_id, actor_id);

        CREATE TABLE IF NOT EXISTS thread_attachments (
          attachment_id TEXT PRIMARY KEY,
          lobby_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          message_id TEXT,
          file_name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          byte_length INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          content_base64 TEXT NOT NULL,
          thumbnail_base64 TEXT,
          thumbnail_mime_type TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_thread_attach_lobby_thread ON thread_attachments(lobby_id, thread_id);
      `);

      try {
        this.db.exec(
          `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(lobby_id UNINDEXED, room_id UNINDEXED, message_id UNINDEXED, content)`,
        );
        this.ftsAvailable = true;
      } catch {
        this.ftsAvailable = false;
      }

      for (const col of ['project_id', 'root_thread_id', 'child_thread_id']) {
        if (!this.hasTableColumn('tasks', col)) {
          this.db.exec(`ALTER TABLE tasks ADD COLUMN ${col} TEXT`);
        }
        if (!this.hasTableColumn('lobby_requests', col)) {
          this.db.exec(`ALTER TABLE lobby_requests ADD COLUMN ${col} TEXT`);
        }
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_tasks_lobby_project ON tasks(lobby_id, project_id);
        CREATE INDEX IF NOT EXISTS idx_lobby_requests_lobby_project ON lobby_requests(lobby_id, project_id);
      `);

      this.db
        .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
        .run('schema_version', String(Math.max(3, currentVer)), new Date().toISOString());
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  /**
   * Idempotently reconciles indexed `messages.room_id` and serialized JSON `payload`
   * (`thread_id` + `room_id`) for databases migrated by earlier releases.
   *
   * - Single-ID forms (`{thread_id}`, `{room_id}`, or matching `{thread_id, room_id}`) normalize
   *   to one canonical ID in both the indexed column and serialized JSON payload.
   * - Genuinely conflicting IDs (`thread_id !== room_id`, both non-empty) are quarantined into
   *   `message_thread_conflicts` and scoped under `__conflict__:<message_id>` so they never leak
   *   into `#general` or another thread.
   * - Re-running on an already-reconciled database performs zero writes (`repaired: 0`).
   */
  reconcileMessageThreadMembership(): { scanned: number; repaired: number; quarantinedConflicts: number } {
    if (this.closed) return { scanned: 0, repaired: 0, quarantinedConflicts: 0 };
    const rows = this.db.prepare('SELECT message_id, lobby_id, room_id, payload FROM messages').all();
    const repairs: Array<{ messageId: string; roomId: string; payload: string }> = [];
    const conflicts: Array<{
      messageId: string;
      lobbyId: string;
      indexedRoomId: string;
      payloadThreadId: string;
      payloadRoomId: string;
      payload: string;
      quarantineScope: string;
    }> = [];

    for (const row of rows) {
      const messageId = String(row.message_id);
      const lobbyId = String(row.lobby_id);
      const indexedRoomId = String(row.room_id ?? '');
      const rawPayload = String(row.payload ?? '');
      let parsed: LobbyMessage;
      try {
        parsed = JSON.parse(rawPayload) as LobbyMessage;
      } catch {
        continue;
      }
      const res = resolveCanonicalMessageThreadId(parsed);
      if (res.conflict) {
        const quarantineScope = `${CONFLICT_ROOM_PREFIX}${messageId}`;
        if (indexedRoomId !== quarantineScope) {
          conflicts.push({
            messageId,
            lobbyId,
            indexedRoomId,
            payloadThreadId: res.originalThreadId ?? '',
            payloadRoomId: res.originalRoomId ?? '',
            payload: rawPayload,
            quarantineScope,
          });
        }
        continue;
      }
      if (
        indexedRoomId !== res.canonicalId ||
        parsed.thread_id !== res.canonicalId ||
        parsed.room_id !== res.canonicalId
      ) {
        const normalized: LobbyMessage = { ...parsed, room_id: res.canonicalId, thread_id: res.canonicalId };
        repairs.push({ messageId, roomId: res.canonicalId, payload: JSON.stringify(normalized) });
      }
    }

    if (repairs.length === 0 && conflicts.length === 0) {
      return { scanned: rows.length, repaired: 0, quarantinedConflicts: 0 };
    }

    const nowIso = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updateMsg = this.db.prepare('UPDATE messages SET room_id = ?, payload = ? WHERE message_id = ?');
      for (const r of repairs) {
        updateMsg.run(r.roomId, r.payload, r.messageId);
      }
      const upsertConflict = this.db.prepare(
        `INSERT OR REPLACE INTO message_thread_conflicts(
          message_id, lobby_id, indexed_room_id, payload_thread_id, payload_room_id, payload, detected_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const updateConflictScope = this.db.prepare('UPDATE messages SET room_id = ? WHERE message_id = ?');
      for (const c of conflicts) {
        upsertConflict.run(
          c.messageId,
          c.lobbyId,
          c.indexedRoomId,
          c.payloadThreadId,
          c.payloadRoomId,
          c.payload,
          nowIso,
        );
        updateConflictScope.run(c.quarantineScope, c.messageId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }

    return { scanned: rows.length, repaired: repairs.length, quarantinedConflicts: conflicts.length };
  }

  /** Lists any legacy messages quarantined due to genuinely conflicting `thread_id` vs `room_id`. */
  listMessageThreadConflicts(lobbyId?: string): Array<{
    message_id: string;
    lobby_id: string;
    indexed_room_id: string;
    payload_thread_id: string;
    payload_room_id: string;
    detected_at: string;
  }> {
    if (this.closed) return [];
    const rows = lobbyId
      ? this.db
          .prepare(
            'SELECT message_id, lobby_id, indexed_room_id, payload_thread_id, payload_room_id, detected_at FROM message_thread_conflicts WHERE lobby_id = ? ORDER BY detected_at ASC',
          )
          .all(lobbyId)
      : this.db
          .prepare(
            'SELECT message_id, lobby_id, indexed_room_id, payload_thread_id, payload_room_id, detected_at FROM message_thread_conflicts ORDER BY detected_at ASC',
          )
          .all();
    return rows.map((r) => ({
      message_id: String(r.message_id),
      lobby_id: String(r.lobby_id),
      indexed_room_id: String(r.indexed_room_id),
      payload_thread_id: String(r.payload_thread_id),
      payload_room_id: String(r.payload_room_id),
      detected_at: String(r.detected_at),
    }));
  }

  private loadFromSqlite(): void {
    const snap = this.db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('state');
    if (snap && typeof snap.json === 'string') {
      try {
        const parsed = JSON.parse(snap.json);
        this.hydrateSnapshot(parsed);
      } catch (err) {
        console.error('[SQLite Lobby Store] Failed to parse kv snapshot:', err);
      }
    }
    // Idempotently repair any previously migrated rows whose indexed `room_id` disagreed with
    // canonical `thread_id`/`room_id` before reconciling the in-memory mirror.
    this.reconcileMessageThreadMembership();

    // Reconcile indexed row tables (messages, tasks, events) so row-level writes survive even
    // if the snapshot wasn't rewritten after every message/event.
    const msgRows = this.db
      .prepare('SELECT lobby_id, room_id, payload FROM messages WHERE room_id NOT LIKE ? ORDER BY seq ASC')
      .all(`${CONFLICT_ROOM_PREFIX}%`);
    const msgsByLobby = new Map<string, LobbyMessage[]>();
    for (const row of msgRows) {
      const lid = String(row.lobby_id);
      const list = msgsByLobby.get(lid) ?? [];
      try {
        const msg = JSON.parse(String(row.payload)) as LobbyMessage;
        const res = resolveCanonicalMessageThreadId(msg);
        if (!res.conflict && res.canonicalId === String(row.room_id)) {
          list.push({ ...msg, room_id: res.canonicalId, thread_id: res.canonicalId });
        }
      } catch {}
      msgsByLobby.set(lid, list);
    }
    for (const [lid, list] of msgsByLobby) {
      // Replace lobby messages cleanly from authoritative reconciled SQLite rows so kv_snapshot
      // never retains stale/conflicting pre-reconciliation copies.
      void super.clearMessages(lid);
      for (const m of list) {
        void super.appendMessage(lid, m);
      }
    }
    const taskRows = this.db.prepare('SELECT lobby_id, payload FROM tasks ORDER BY seq ASC').all();
    for (const row of taskRows) {
      try {
        const t = JSON.parse(String(row.payload)) as LobbyTask;
        void super.upsertTask(t);
      } catch {}
    }
    const eventRows = this.db.prepare('SELECT lobby_id, payload FROM events ORDER BY seq ASC').all();
    const existingEventIds = new Set<string>();
    for (const l of (this.serializeSnapshot().lobbies as any[])) {
      for (const e of l.events ?? []) existingEventIds.add(e.event_id);
    }
    for (const row of eventRows) {
      try {
        const ev = JSON.parse(String(row.payload)) as LobbyEvent;
        if (!existingEventIds.has(ev.event_id)) {
          void super.appendEvent(ev);
        }
      } catch {}
    }
    const reqRows = this.db.prepare('SELECT payload FROM lobby_requests ORDER BY updated_at ASC').all();
    for (const row of reqRows) {
      try {
        const reqItem = JSON.parse(String(row.payload)) as LobbyRequest;
        void super.createLobbyRequest(reqItem);
      } catch {}
    }
    const projRows = this.db.prepare('SELECT payload FROM projects ORDER BY updated_at ASC').all();
    for (const row of projRows) {
      try {
        const proj = JSON.parse(String(row.payload)) as ProjectRecord;
        this.projects.set(proj.project_id, proj);
      } catch {}
    }
    const idemRows = this.db.prepare('SELECT lobby_id, scope, idempotency_key, resource_id, created_at FROM project_idempotency_keys').all();
    for (const row of idemRows) {
      const scope = String(row.scope);
      if (scope === 'receipt') {
        this.projectConsumedReceipts.add(`${String(row.lobby_id)}::${String(row.idempotency_key)}`);
      } else {
        const k = `${String(row.lobby_id)}::${scope}::${String(row.idempotency_key)}`;
        this.projectIdempotency.set(k, { projectId: String(row.resource_id), createdAt: String(row.created_at) });
      }
    }
    const outboxRows = this.db.prepare('SELECT payload FROM project_dispatch_outbox ORDER BY updated_at ASC').all();
    for (const row of outboxRows) {
      try {
        const rec = JSON.parse(String(row.payload)) as ProjectOutboxRecord;
        this.projectOutbox.set(rec.operation_id, rec);
      } catch {}
    }
    const obsRows = this.db.prepare('SELECT lobby_id, payload FROM reconciled_event_observations ORDER BY observed_at ASC').all();
    for (const row of obsRows) {
      try {
        const obs = JSON.parse(String(row.payload)) as CheckObservationRecord;
        const lid = String(row.lobby_id);
        this.eventObservations.set(`${lid}::${obs.observation_id}`, { lobbyId: lid, observation: obs });
      } catch {}
    }
    const seenRows = this.db
      .prepare('SELECT lobby_id, project_id, operator_id, node_id, revision_digest, seen_at FROM process_flow_seen_markers ORDER BY seen_at ASC')
      .all();
    for (const row of seenRows) {
      const marker: HostedProcessFlowSeenMarker = {
        lobby_id: String(row.lobby_id),
        project_id: String(row.project_id),
        operator_id: String(row.operator_id),
        node_id: String(row.node_id),
        revision_digest: String(row.revision_digest),
        seen_at: String(row.seen_at),
      };
      this.processFlowSeenMarkers.set(this.seenMarkerKey(marker), marker);
    }
    const clarifRows = this.db
      .prepare(
        `SELECT lobby_id, project_id, request_id, client_request_id, reply_id, thread_id, operation_id, revision_digest, actor_id, answer, answer_hash, answered_at
         FROM project_clarification_replies ORDER BY answered_at ASC`,
      )
      .all();
    for (const row of clarifRows) {
      const rep: HostedClarificationReply = {
        lobby_id: String(row.lobby_id),
        project_id: String(row.project_id),
        request_id: String(row.request_id),
        client_request_id: String(row.client_request_id),
        reply_id: String(row.reply_id),
        thread_id: String(row.thread_id),
        operation_id: row.operation_id !== null && row.operation_id !== undefined ? String(row.operation_id) : null,
        revision_digest: String(row.revision_digest),
        actor_id: String(row.actor_id),
        answer: String(row.answer),
        answer_hash: String(row.answer_hash),
        answered_at: String(row.answered_at),
      };
      this.projectClarificationReplies.set(this.clarificationReplyKey(rep), rep);
    }
    this.agentHumanOwnerships.clear();
    this.agentOwnerClaimInvites.clear();
    this.agentCursorTokens.clear();
    this.agentCursorEvents.clear();
    this.agentCursorEventNextSeq.clear();
    this.agentCursorIdempotency.clear();
    this.threadReactions.clear();
    this.threadMentions.clear();
    this.threadSavedPins.clear();
    this.threadNotificationPrefs.clear();
    this.threadAttachments.clear();
    this.restoreReconciliationStates.clear();
    const reconRows = this.db.prepare("SELECT key, json FROM kv_snapshots WHERE key LIKE 'restore_reconciliation:%'").all();
    for (const row of reconRows) {
      try {
        const lid = String(row.key).slice('restore_reconciliation:'.length);
        const st = JSON.parse(String(row.json));
        if (lid && st && typeof st === 'object') this.restoreReconciliationStates.set(lid, st);
      } catch {
        // ignore malformed reconciliation row
      }
    }
    const ownRows = this.db.prepare('SELECT payload FROM agent_human_ownership ORDER BY lobby_id ASC, agent_id ASC').all();
    for (const row of ownRows) {
      try {
        const rec = JSON.parse(String(row.payload)) as AgentHumanOwnershipRecord;
        this.agentHumanOwnerships.set(this.agentOwnershipKey(rec.lobby_id, rec.agent_id), rec);
        this.syncAgentOwnershipProjection(rec);
      } catch {}
    }
    const invRows = this.db.prepare('SELECT payload FROM agent_owner_claim_invites ORDER BY created_at ASC').all();
    for (const row of invRows) {
      try {
        const inv = JSON.parse(String(row.payload)) as AgentOwnerClaimInviteRecord;
        this.agentOwnerClaimInvites.set(inv.invite_id, inv);
      } catch {}
    }
    const tokRows = this.db.prepare('SELECT payload FROM agent_cursor_tokens ORDER BY created_at ASC').all();
    for (const row of tokRows) {
      try {
        const tok = JSON.parse(String(row.payload)) as AgentCursorTokenRecord;
        this.agentCursorTokens.set(tok.token_id, tok);
      } catch {}
    }
    const curEvRows = this.db
      .prepare('SELECT lobby_id, event_seq, room_id, thread_id, event_type, resource_id, actor_id, created_at, payload FROM agent_cursor_events ORDER BY lobby_id ASC, event_seq ASC')
      .all();
    for (const row of curEvRows) {
      try {
        const ev: AgentCursorEventRecord = {
          lobby_id: String(row.lobby_id),
          event_seq: Number(row.event_seq),
          room_id: String(row.room_id),
          thread_id: String(row.thread_id),
          event_type: String(row.event_type) as AgentCursorEventRecord['event_type'],
          resource_id: String(row.resource_id),
          actor_id: String(row.actor_id),
          created_at: String(row.created_at),
          payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
        };
        const list = this.agentCursorEvents.get(ev.lobby_id) ?? [];
        list.push(ev);
        this.agentCursorEvents.set(ev.lobby_id, list);
        const curMax = this.agentCursorEventNextSeq.get(ev.lobby_id) ?? 0;
        if (ev.event_seq > curMax) this.agentCursorEventNextSeq.set(ev.lobby_id, ev.event_seq);
      } catch {}
    }
    const curSeqRows = this.db.prepare("SELECT key, json FROM kv_snapshots WHERE key LIKE 'cursor_seq:%'").all();
    for (const row of curSeqRows) {
      const lid = String(row.key).slice('cursor_seq:'.length);
      const val = Number.parseInt(String(row.json), 10);
      if (Number.isFinite(val) && val > (this.agentCursorEventNextSeq.get(lid) ?? 0)) {
        this.agentCursorEventNextSeq.set(lid, val);
      }
    }
    const curIdemRows = this.db
      .prepare(
        `SELECT lobby_id, agent_id, target_id, operation, request_id, payload_sha256, message_id, event_seq, response_json, created_at
         FROM agent_cursor_idempotency ORDER BY created_at ASC`,
      )
      .all();
    for (const row of curIdemRows) {
      const rec: AgentCursorIdempotencyRecord = {
        lobby_id: String(row.lobby_id),
        agent_id: String(row.agent_id),
        target_id: String(row.target_id),
        operation: String(row.operation),
        request_id: String(row.request_id),
        payload_sha256: String(row.payload_sha256),
        message_id: String(row.message_id),
        event_seq: Number(row.event_seq),
        response_json: String(row.response_json),
        created_at: String(row.created_at),
      };
      this.agentCursorIdempotency.set(
        this.agentCursorIdempotencyKey(rec.lobby_id, rec.agent_id, rec.target_id, rec.operation, rec.request_id),
        rec,
      );
    }
    const macRow = this.db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('cursor_mac_key');
    if (macRow && typeof macRow.json === 'string' && macRow.json.length >= 32) {
      this.cursorMacKey = macRow.json;
    }
    for (const row of this.db.prepare('SELECT lobby_id, thread_id, message_id, emoji, actor_id, created_at FROM thread_reactions').all()) {
      const rec: ThreadReactionRecord = {
        lobby_id: String(row.lobby_id),
        thread_id: String(row.thread_id),
        message_id: String(row.message_id),
        emoji: String(row.emoji),
        actor_id: String(row.actor_id),
        created_at: String(row.created_at),
      };
      this.threadReactions.set(this.threadReactionKey(rec.lobby_id, rec.message_id, rec.emoji, rec.actor_id), rec);
    }
    for (const row of this.db.prepare('SELECT mention_id, lobby_id, thread_id, message_id, mentioned_principal, author_id, snippet, created_at FROM thread_mentions').all()) {
      const rec: ThreadMentionRecord = {
        mention_id: String(row.mention_id),
        lobby_id: String(row.lobby_id),
        thread_id: String(row.thread_id),
        message_id: String(row.message_id),
        mentioned_principal: String(row.mentioned_principal),
        author_id: String(row.author_id),
        snippet: String(row.snippet),
        created_at: String(row.created_at),
      };
      this.threadMentions.set(rec.mention_id, rec);
    }
    for (const row of this.db.prepare('SELECT lobby_id, thread_id, actor_id, saved_at FROM thread_saved_pins').all()) {
      const rec: ThreadSavedPinRecord = {
        lobby_id: String(row.lobby_id),
        thread_id: String(row.thread_id),
        actor_id: String(row.actor_id),
        saved_at: String(row.saved_at),
      };
      this.threadSavedPins.set(this.threadActorKey(rec.lobby_id, rec.thread_id, rec.actor_id), rec);
    }
    for (const row of this.db.prepare('SELECT lobby_id, thread_id, actor_id, mode, updated_at FROM thread_notification_prefs').all()) {
      const rec: ThreadNotificationPrefRecord = {
        lobby_id: String(row.lobby_id),
        thread_id: String(row.thread_id),
        actor_id: String(row.actor_id),
        mode: String(row.mode) as ThreadNotificationMode,
        updated_at: String(row.updated_at),
      };
      this.threadNotificationPrefs.set(this.threadActorKey(rec.lobby_id, rec.thread_id, rec.actor_id), rec);
    }
    for (const row of this.db.prepare('SELECT attachment_id, lobby_id, thread_id, message_id, file_name, mime_type, byte_length, sha256, content_base64, thumbnail_base64, thumbnail_mime_type, created_by, created_at FROM thread_attachments').all()) {
      const rec: ThreadAttachmentRecord = {
        attachment_id: String(row.attachment_id),
        lobby_id: String(row.lobby_id),
        thread_id: String(row.thread_id),
        message_id: row.message_id ? String(row.message_id) : null,
        file_name: String(row.file_name),
        mime_type: String(row.mime_type),
        byte_length: Number(row.byte_length),
        sha256: String(row.sha256),
        content_base64: String(row.content_base64),
        thumbnail_base64: row.thumbnail_base64 ? String(row.thumbnail_base64) : null,
        thumbnail_mime_type: row.thumbnail_mime_type ? String(row.thumbnail_mime_type) : null,
        created_by: String(row.created_by),
        created_at: String(row.created_at),
      };
      this.threadAttachments.set(rec.attachment_id, rec);
    }
    const ctxRows = this.db.prepare('SELECT payload FROM project_context_items ORDER BY updated_at ASC').all();
    for (const row of ctxRows) {
      try {
        const item = JSON.parse(String(row.payload)) as ProjectContextItem;
        this.projectContextItems.set(item.item_id, item);
      } catch {}
    }
    const roomRows = this.db.prepare('SELECT lobby_id, room_id, payload FROM project_rooms').all();
    for (const row of roomRows) {
      try {
        const room = JSON.parse(String(row.payload)) as LobbyRoom;
        const bucket = this.lobbies.get(room.lobby_id);
        if (!bucket) continue;
        bucket.rooms.set(room.room_id, normalizeLobbyThread(room, bucket.lobby.visibility));
      } catch {}
    }
  }

  override async createLobby(lobby: LobbySession, overwrite?: boolean): Promise<LobbySession> {
    const created = await super.createLobby(lobby, overwrite);
    this.saveSync();
    return created;
  }

  protected override saveSync(required = false): void {
    if (this.closed) return;
    try {
      const data = this.serializeSnapshot() as Record<string, unknown>;
      // Keep messages/tasks/events and Phase 57 cursor/invite/token tables authoritative in indexed SQLite tables
      // rather than duplicating sensitive hashes or unbounded cursor streams inside kv_snapshots('state').
      delete data.agentOwnerClaimInvites;
      delete data.agentCursorTokens;
      delete data.agentCursorEvents;
      delete data.agentCursorEventNextSeq;
      delete data.agentCursorIdempotency;
      delete data.threadReactions;
      delete data.threadMentions;
      delete data.threadSavedPins;
      delete data.threadNotificationPrefs;
      delete data.threadAttachments;
      this.db.prepare(
        'INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)',
      ).run('state', JSON.stringify(data), new Date().toISOString());
    } catch (err) {
      if (required) throw err;
      console.error('[SQLite Lobby Store] Failed to persist snapshot:', err);
    }
  }

  override async deleteLobby(lobbyId: string): Promise<boolean> {
    const ok = await super.deleteLobby(lobbyId);
    if (!this.closed && ok) {
      this.db.prepare('DELETE FROM messages WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM message_thread_conflicts WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM tasks WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM events WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM lobby_requests WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM agent_human_ownership WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM agent_owner_claim_invites WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM agent_cursor_tokens WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM agent_cursor_events WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM agent_cursor_idempotency WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM thread_reactions WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM thread_mentions WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM thread_saved_pins WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM thread_notification_prefs WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM thread_attachments WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM kv_snapshots WHERE key = ?').run(`restore_reconciliation:${lobbyId}`);
      this.restoreReconciliationStates.delete(lobbyId);
      if (this.ftsAvailable) {
        try { this.db.prepare('DELETE FROM messages_fts WHERE lobby_id = ?').run(lobbyId); } catch { /* ignore */ }
      }
      this.db.prepare('DELETE FROM kv_snapshots WHERE key = ?').run(`cursor_seq:${lobbyId}`);
      this.db.prepare('DELETE FROM projects WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM project_members WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM project_rooms WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM project_context_items WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM project_dispatch_outbox WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM project_idempotency_keys WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM process_flow_seen_markers WHERE lobby_id = ?').run(lobbyId);
      this.db.prepare('DELETE FROM project_clarification_replies WHERE lobby_id = ?').run(lobbyId);
    }
    return ok;
  }

  private upsertProjectRoomRow(room: LobbyRoom): void {
    if (this.closed) return;
    const normalized = normalizeLobbyThread(room);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO project_rooms(lobby_id, room_id, project_id, parent_thread_id, thread_role, thread_depth, updated_at, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        normalized.lobby_id,
        normalized.room_id,
        normalized.project_id ?? null,
        normalized.parent_thread_id ?? null,
        normalized.thread_role ?? 'standalone',
        normalized.thread_depth ?? 0,
        normalized.updated_at,
        JSON.stringify(normalized),
      );
  }

  private syncProjectMembersRows(project: ProjectRecord): void {
    this.db.prepare('DELETE FROM project_members WHERE project_id = ?').run(project.project_id);
    const ins = this.db.prepare(
      `INSERT OR REPLACE INTO project_members(project_id, lobby_id, principal_id, role, status, payload)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const m of project.members) {
      ins.run(project.project_id, project.lobby_id, m.principalId, m.role, m.status, JSON.stringify(m));
    }
  }

  override async upsertRoom(room: LobbyRoom): Promise<LobbyRoom> {
    const saved = await super.upsertRoom(room);
    this.upsertProjectRoomRow(saved);
    return saved;
  }

  override async deleteRoom(lobbyId: string, roomId: string): Promise<boolean> {
    const ok = await super.deleteRoom(lobbyId, roomId);
    if (!this.closed && ok) {
      this.db.prepare('DELETE FROM project_rooms WHERE lobby_id = ? AND room_id = ?').run(lobbyId, roomId);
    }
    return ok;
  }

  override async createProjectAtomic(
    project: ProjectRecord,
    rootThread: LobbyThread,
    idempotencyKey?: string,
  ): Promise<{ project: ProjectRecord; rootThread: LobbyThread; replayed: boolean }> {
    if (this.closed) throw new Error('Lobby store closed');
    const lobbyRec = this.lobbies.get(project.lobby_id);
    if (!lobbyRec) throw new ProjectStoreError('LOBBY_NOT_FOUND', `Lobby "${project.lobby_id}" not found.`, 404);
    const trimmedKey = idempotencyKey?.trim();
    const scopedIdem = trimmedKey ? `${project.lobby_id}::create::${trimmedKey}` : null;
    // Strictly synchronous SQLite transaction (ZERO `await` between BEGIN IMMEDIATE and COMMIT!)
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (trimmedKey) {
        const hit = this.db
          .prepare('SELECT resource_id FROM project_idempotency_keys WHERE lobby_id = ? AND scope = ? AND idempotency_key = ?')
          .get(project.lobby_id, 'create', trimmedKey);
        if (hit && typeof hit.resource_id === 'string') {
          const existingRow = this.db
            .prepare('SELECT payload FROM projects WHERE lobby_id = ? AND project_id = ?')
            .get(project.lobby_id, hit.resource_id);
          if (existingRow && typeof existingRow.payload === 'string') {
            const existingProj = JSON.parse(existingRow.payload) as ProjectRecord;
            const existingRoot = lobbyRec.rooms.get(existingProj.root_thread_id) ?? rootThread;
            this.db.exec('COMMIT');
            return {
              project: existingProj,
              rootThread: normalizeLobbyThread(existingRoot, lobbyRec.lobby.visibility),
              replayed: true,
            };
          }
        }
      }
      const dup = this.db.prepare('SELECT 1 FROM projects WHERE project_id = ?').get(project.project_id);
      if (dup) throw new ProjectStoreError('PROJECT_ALREADY_EXISTS', `Project "${project.project_id}" already exists.`, 409);

      const normalizedRoot = normalizeLobbyThread(
        { ...rootThread, lobby_id: project.lobby_id, project_id: project.project_id, thread_role: 'project_root', thread_depth: 0, parent_thread_id: null },
        lobbyRec.lobby.visibility,
      );
      if (lobbyRec.rooms.has(normalizedRoot.thread_id)) {
        throw new ProjectStoreError('ROOT_THREAD_EXISTS', `Root thread "${normalizedRoot.thread_id}" already exists.`, 409);
      }
      const projClone = structuredClone(project);
      projClone.root_thread_id = normalizedRoot.thread_id;

      this.db
        .prepare(
          `INSERT INTO projects(project_id, lobby_id, visibility, status, revision, root_thread_id, updated_at, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          projClone.project_id,
          projClone.lobby_id,
          projClone.visibility,
          projClone.status,
          projClone.revision,
          normalizedRoot.thread_id,
          projClone.updated_at,
          JSON.stringify(projClone),
        );
      this.syncProjectMembersRows(projClone);
      this.upsertProjectRoomRow(normalizedRoot);
      if (trimmedKey) {
        this.db
          .prepare(
            `INSERT INTO project_idempotency_keys(lobby_id, scope, idempotency_key, resource_id, created_at, payload)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(projClone.lobby_id, 'create', trimmedKey, projClone.project_id, projClone.created_at, JSON.stringify({ projectId: projClone.project_id }));
      }
      // Stage in-memory mirror and persist snapshot synchronously inside the same transaction
      this.projects.set(projClone.project_id, structuredClone(projClone));
      lobbyRec.rooms.set(normalizedRoot.thread_id, structuredClone(normalizedRoot));
      if (scopedIdem) this.projectIdempotency.set(scopedIdem, { projectId: projClone.project_id, createdAt: projClone.created_at });
      try {
        this.saveSync(true);
        this.db.exec('COMMIT');
      } catch (commitErr) {
        this.projects.delete(projClone.project_id);
        lobbyRec.rooms.delete(normalizedRoot.thread_id);
        if (scopedIdem) this.projectIdempotency.delete(scopedIdem);
        throw commitErr;
      }
      return { project: structuredClone(projClone), rootThread: structuredClone(normalizedRoot), replayed: false };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  override async updateProjectCas(
    lobbyId: string,
    projectId: string,
    expectedRevision: number,
    updater: (current: ProjectRecord) => ProjectRecord,
  ): Promise<ProjectRecord> {
    if (this.closed) throw new Error('Lobby store closed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT payload, revision FROM projects WHERE lobby_id = ? AND project_id = ?')
        .get(lobbyId, projectId);
      if (!row || typeof row.payload !== 'string') {
        throw new ProjectStoreError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      const current = JSON.parse(row.payload) as ProjectRecord;
      if (Number(row.revision) !== expectedRevision || current.revision !== expectedRevision) {
        throw new ProjectStoreError(
          'PROJECT_CONFLICT_CAS',
          `Stale project revision ${expectedRevision}; current revision is ${current.revision}.`,
          409,
        );
      }
      const next = structuredClone(updater(structuredClone(current)));
      next.project_id = current.project_id;
      next.lobby_id = current.lobby_id;
      next.root_thread_id = current.root_thread_id;
      next.revision = current.revision + 1;
      next.updated_at = new Date().toISOString();

      const upd = this.db
        .prepare(
          `UPDATE projects SET visibility = ?, status = ?, revision = ?, updated_at = ?, payload = ?
           WHERE project_id = ? AND lobby_id = ? AND revision = ?`,
        )
        .run(
          next.visibility,
          next.status,
          next.revision,
          next.updated_at,
          JSON.stringify(next),
          projectId,
          lobbyId,
          expectedRevision,
        );
      if (Number(upd?.changes ?? 0) !== 1) {
        throw new ProjectStoreError('PROJECT_CONFLICT_CAS', `Concurrent CAS conflict updating project "${projectId}".`, 409);
      }
      this.syncProjectMembersRows(next);
      this.projects.set(projectId, structuredClone(next));
      this.saveSync(true);
      this.db.exec('COMMIT');
      return structuredClone(next);
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  override async createProjectChildThreadAtomic(
    lobbyId: string,
    projectId: string,
    thread: LobbyThread,
    expectedProjectRevision?: number,
  ): Promise<{ project: ProjectRecord; thread: LobbyThread }> {
    if (this.closed) throw new Error('Lobby store closed');
    const lobbyRec = this.lobbies.get(lobbyId);
    if (!lobbyRec) throw new ProjectStoreError('LOBBY_NOT_FOUND', `Lobby "${lobbyId}" not found.`, 404);
    // Strictly synchronous SQLite transaction (ZERO `await` between BEGIN IMMEDIATE and COMMIT!)
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT payload, revision FROM projects WHERE lobby_id = ? AND project_id = ?').get(lobbyId, projectId);
      if (!row || typeof row.payload !== 'string') {
        throw new ProjectStoreError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      const current = JSON.parse(row.payload) as ProjectRecord;
      if (current.status === 'archived') {
        throw new ProjectStoreError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
      }
      const revCheck = expectedProjectRevision ?? current.revision;
      if (current.revision !== revCheck) {
        throw new ProjectStoreError('PROJECT_CONFLICT_CAS', `Stale project revision ${revCheck}.`, 409);
      }
      // Enforce maxChildThreads inside the SQLite write lock (eliminates TOCTOU fan-out race)
      const countRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM project_rooms WHERE lobby_id = ? AND project_id = ? AND thread_role = 'project_child'")
        .get(lobbyId, projectId);
      if (Number(countRow?.cnt ?? 0) >= current.limits.maxChildThreads) {
        throw new ProjectStoreError(
          'PROJECT_CHILD_LIMIT_EXCEEDED',
          `Project "${projectId}" reached maxChildThreads (${current.limits.maxChildThreads}).`,
          409,
        );
      }
      const normalized = normalizeLobbyThread(thread, lobbyRec.lobby.visibility);
      if (lobbyRec.rooms.has(normalized.thread_id)) {
        throw new ProjectStoreError('THREAD_ALREADY_EXISTS', `Thread "${normalized.thread_id}" already exists.`, 409);
      }
      const nextProject: ProjectRecord = {
        ...current,
        revision: current.revision + 1,
        updated_at: new Date().toISOString(),
      };
      const upd = this.db
        .prepare('UPDATE projects SET revision = ?, updated_at = ?, payload = ? WHERE project_id = ? AND lobby_id = ? AND revision = ?')
        .run(nextProject.revision, nextProject.updated_at, JSON.stringify(nextProject), projectId, lobbyId, revCheck);
      if (Number(upd?.changes ?? 0) !== 1) {
        throw new ProjectStoreError('PROJECT_CONFLICT_CAS', `Concurrent CAS conflict creating child thread in "${projectId}".`, 409);
      }
      this.upsertProjectRoomRow(normalized);
      const prevProj = this.projects.get(projectId);
      this.projects.set(projectId, structuredClone(nextProject));
      lobbyRec.rooms.set(normalized.thread_id, structuredClone(normalized));
      try {
        this.saveSync(true);
        this.db.exec('COMMIT');
      } catch (commitErr) {
        if (prevProj) this.projects.set(projectId, prevProj);
        lobbyRec.rooms.delete(normalized.thread_id);
        throw commitErr;
      }
      return { project: structuredClone(nextProject), thread: structuredClone(normalized) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  override async attachThreadToProjectAtomic(
    lobbyId: string,
    projectId: string,
    threadId: string,
    expectedProjectRevision: number,
    expectedThreadRevision: number,
    updatedThread: LobbyThread,
  ): Promise<{ project: ProjectRecord; thread: LobbyThread }> {
    if (this.closed) throw new Error('Lobby store closed');
    if (threadId === DEFAULT_ROOM_ID) {
      throw new ProjectStoreError('CANNOT_MIGRATE_GENERAL', 'Cannot migrate or attach #general into a Project.', 400);
    }
    const lobbyRec = this.lobbies.get(lobbyId);
    if (!lobbyRec) throw new ProjectStoreError('LOBBY_NOT_FOUND', `Lobby "${lobbyId}" not found.`, 404);
    // Strictly synchronous SQLite transaction (ZERO `await` between BEGIN IMMEDIATE and COMMIT!)
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT payload, revision FROM projects WHERE lobby_id = ? AND project_id = ?').get(lobbyId, projectId);
      if (!row || typeof row.payload !== 'string') {
        throw new ProjectStoreError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
      }
      const current = JSON.parse(row.payload) as ProjectRecord;
      if (current.status === 'archived') {
        throw new ProjectStoreError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
      }
      if (current.revision !== expectedProjectRevision) {
        throw new ProjectStoreError('PROJECT_CONFLICT_CAS', `Stale project revision ${expectedProjectRevision}.`, 409);
      }
      const existingRaw = lobbyRec.rooms.get(threadId);
      if (!existingRaw) {
        throw new ProjectStoreError('THREAD_NOT_FOUND', `Thread "${threadId}" not found.`, 404);
      }
      const existingThread = normalizeLobbyThread(existingRaw, lobbyRec.lobby.visibility);
      if (existingThread.project_id) {
        throw new ProjectStoreError('THREAD_ALREADY_IN_PROJECT', `Thread "${threadId}" already belongs to a project.`, 409);
      }
      if (existingThread.revision !== expectedThreadRevision) {
        throw new ProjectStoreError(
          'THREAD_REVISION_CONFLICT',
          `Stale thread revision ${expectedThreadRevision}; current revision is ${existingThread.revision}.`,
          409,
        );
      }
      const countRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM project_rooms WHERE lobby_id = ? AND project_id = ? AND thread_role = 'project_child'")
        .get(lobbyId, projectId);
      if (Number(countRow?.cnt ?? 0) >= current.limits.maxChildThreads) {
        throw new ProjectStoreError(
          'PROJECT_CHILD_LIMIT_EXCEEDED',
          `Project "${projectId}" reached maxChildThreads (${current.limits.maxChildThreads}).`,
          409,
        );
      }
      const nextProject: ProjectRecord = {
        ...current,
        revision: current.revision + 1,
        updated_at: new Date().toISOString(),
      };
      const upd = this.db
        .prepare('UPDATE projects SET revision = ?, updated_at = ?, payload = ? WHERE project_id = ? AND lobby_id = ? AND revision = ?')
        .run(nextProject.revision, nextProject.updated_at, JSON.stringify(nextProject), projectId, lobbyId, expectedProjectRevision);
      if (Number(upd?.changes ?? 0) !== 1) {
        throw new ProjectStoreError('PROJECT_CONFLICT_CAS', `Concurrent CAS conflict attaching thread to "${projectId}".`, 409);
      }
      const normalized = normalizeLobbyThread(updatedThread, lobbyRec.lobby.visibility);
      this.upsertProjectRoomRow(normalized);
      const prevProj = this.projects.get(projectId);
      this.projects.set(projectId, structuredClone(nextProject));
      lobbyRec.rooms.set(threadId, structuredClone(normalized));
      try {
        this.saveSync(true);
        this.db.exec('COMMIT');
      } catch (commitErr) {
        if (prevProj) this.projects.set(projectId, prevProj);
        lobbyRec.rooms.set(threadId, existingRaw);
        throw commitErr;
      }
      return { project: structuredClone(nextProject), thread: structuredClone(normalized) };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  override async createProjectOutboxAtomic(
    rec: ProjectOutboxRecord,
  ): Promise<{ record: ProjectOutboxRecord; replayed: boolean }> {
    if (this.closed) throw new Error('Lobby store closed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT payload FROM project_dispatch_outbox WHERE lobby_id = ? AND project_id = ? AND idempotency_key = ?')
        .get(rec.lobby_id, rec.project_id, rec.idempotency_key);
      if (existing && typeof existing.payload === 'string') {
        const parsed = JSON.parse(existing.payload) as ProjectOutboxRecord;
        this.projectOutbox.set(parsed.operation_id, parsed);
        this.db.exec('COMMIT');
        return { record: structuredClone(parsed), replayed: true };
      }
      const clone = structuredClone(rec);
      this.db
        .prepare(
          `INSERT INTO project_dispatch_outbox(
            operation_id, idempotency_key, lobby_id, project_id, task_id, work_unit_id,
            attempt_id, assignment_revision, status, updated_at, payload
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          clone.operation_id,
          clone.idempotency_key,
          clone.lobby_id,
          clone.project_id,
          clone.task_id,
          clone.work_unit_id,
          clone.attempt_id,
          clone.assignment_revision,
          clone.status,
          clone.updated_at,
          JSON.stringify(clone),
        );
      this.projectOutbox.set(clone.operation_id, structuredClone(clone));
      try {
        this.saveSync(true);
        this.db.exec('COMMIT');
      } catch (commitErr) {
        this.projectOutbox.delete(clone.operation_id);
        throw commitErr;
      }
      return { record: structuredClone(clone), replayed: false };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async updateProjectOutboxCas(
    lobbyId: string,
    projectId: string,
    operationId: string,
    expectedAssignmentRevision: number,
    updater: (current: ProjectOutboxRecord) => ProjectOutboxRecord,
  ): Promise<ProjectOutboxRecord> {
    if (this.closed) throw new Error('Lobby store closed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT payload, assignment_revision FROM project_dispatch_outbox WHERE operation_id = ? AND lobby_id = ? AND project_id = ?')
        .get(operationId, lobbyId, projectId);
      if (!row || typeof row.payload !== 'string') {
        throw new ProjectStoreError('OUTBOX_NOT_FOUND', `Outbox operation "${operationId}" not found.`, 404);
      }
      const current = JSON.parse(row.payload) as ProjectOutboxRecord;
      if (current.reconciliation_required && current.blocked_reason === 'reconciliation_required') {
        throw new ProjectStoreError('RECONCILIATION_REQUIRED', 'Reconcile restored work and reserved cost first.', 409);
      }
      if (Number(row.assignment_revision) !== expectedAssignmentRevision || current.assignment_revision !== expectedAssignmentRevision) {
        throw new ProjectStoreError(
          'WORK_UNIT_FENCED',
          `Stale assignment_revision ${expectedAssignmentRevision}; current revision is ${current.assignment_revision}.`,
          409,
        );
      }
      const next = structuredClone(updater(structuredClone(current)));
      next.operation_id = current.operation_id;
      next.lobby_id = current.lobby_id;
      next.project_id = current.project_id;
      next.updated_at = new Date().toISOString();
      const upd = this.db
        .prepare(
          `UPDATE project_dispatch_outbox
           SET attempt_id = ?, assignment_revision = ?, status = ?, updated_at = ?, payload = ?
           WHERE operation_id = ? AND lobby_id = ? AND project_id = ? AND assignment_revision = ?`,
        )
        .run(
          next.attempt_id,
          next.assignment_revision,
          next.status,
          next.updated_at,
          JSON.stringify(next),
          operationId,
          lobbyId,
          projectId,
          expectedAssignmentRevision,
        );
      if (Number(upd?.changes ?? 0) !== 1) {
        throw new ProjectStoreError('WORK_UNIT_FENCED', `Concurrent CAS fence conflict updating "${operationId}".`, 409);
      }
      const prev = this.projectOutbox.get(operationId);
      this.projectOutbox.set(operationId, structuredClone(next));
      try {
        this.saveSync(true);
        this.db.exec('COMMIT');
      } catch (commitErr) {
        if (prev) this.projectOutbox.set(operationId, prev);
        throw commitErr;
      }
      return structuredClone(next);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async consumeProjectReceiptDigest(lobbyId: string, digest: string): Promise<boolean> {
    if (this.closed) throw new Error('Lobby store closed');
    const key = `${lobbyId}::${digest}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const hit = this.db
        .prepare('SELECT 1 FROM project_idempotency_keys WHERE lobby_id = ? AND scope = ? AND idempotency_key = ?')
        .get(lobbyId, 'receipt', digest);
      if (hit) {
        this.projectConsumedReceipts.add(key);
        this.db.exec('COMMIT');
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO project_idempotency_keys(lobby_id, scope, idempotency_key, resource_id, created_at, payload)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(lobbyId, 'receipt', digest, digest, new Date().toISOString(), JSON.stringify({ consumed: true }));
      this.projectConsumedReceipts.add(key);
      try {
        this.saveSync(true);
        this.db.exec('COMMIT');
      } catch (commitErr) {
        this.projectConsumedReceipts.delete(key);
        throw commitErr;
      }
      return true;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async upsertProjectContextItem(
    item: ProjectContextItem,
    supersedeItemId?: string | null,
  ): Promise<ProjectContextItem> {
    if (this.closed) throw new Error('Lobby store closed');
    const clone = structuredClone(item);
    const prevOwn = this.projectContextItems.get(clone.item_id) ? structuredClone(this.projectContextItems.get(clone.item_id)!) : undefined;
    let prevSuperseded: ProjectContextItem | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (supersedeItemId) {
        const row = this.db
          .prepare('SELECT payload FROM project_context_items WHERE item_id = ? AND lobby_id = ? AND project_id = ?')
          .get(supersedeItemId, item.lobby_id, item.project_id) as { payload?: string } | undefined;
        if (!row?.payload) {
          throw new ProjectStoreError('CONTEXT_ITEM_NOT_FOUND', `Supersede target "${supersedeItemId}" not found.`, 404);
        }
        const target = JSON.parse(String(row.payload)) as ProjectContextItem;
        if (target.conflict_status === 'superseded' || target.withdrawn_at) {
          throw new ProjectStoreError('CONTEXT_SUPERSEDED', `Context item "${supersedeItemId}" was already superseded or withdrawn.`, 409);
        }
        prevSuperseded = structuredClone(target);
        const marked: ProjectContextItem = {
          ...target,
          conflict_status: 'superseded',
          updated_at: new Date().toISOString(),
        };
        this.db
          .prepare(
            `INSERT OR REPLACE INTO project_context_items(item_id, project_id, lobby_id, scope, tier, revision, withdrawn_at, updated_at, payload)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(marked.item_id, marked.project_id, marked.lobby_id, marked.scope, marked.tier, marked.revision, marked.withdrawn_at ?? null, marked.updated_at, JSON.stringify(marked));
        this.projectContextItems.set(supersedeItemId, marked);
      }
      this.db
        .prepare(
          `INSERT OR REPLACE INTO project_context_items(item_id, project_id, lobby_id, scope, tier, revision, withdrawn_at, updated_at, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(clone.item_id, clone.project_id, clone.lobby_id, clone.scope, clone.tier, clone.revision, clone.withdrawn_at ?? null, clone.updated_at, JSON.stringify(clone));
      this.projectContextItems.set(clone.item_id, clone);
      this.saveSync(true);
      this.db.exec('COMMIT');
      return structuredClone(clone);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      if (prevOwn) this.projectContextItems.set(clone.item_id, prevOwn);
      else this.projectContextItems.delete(clone.item_id);
      if (supersedeItemId && prevSuperseded) this.projectContextItems.set(supersedeItemId, prevSuperseded);
      throw err;
    }
  }

  override async withdrawProjectContextItem(
    lobbyId: string,
    projectId: string,
    itemId: string,
    actorId: string,
    reason: string,
  ): Promise<ProjectContextItem | undefined> {
    if (this.closed) throw new Error('Lobby store closed');
    let prevCur: ProjectContextItem | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT payload FROM project_context_items WHERE item_id = ? AND lobby_id = ? AND project_id = ?')
        .get(itemId, lobbyId, projectId) as { payload?: string } | undefined;
      if (!row?.payload) {
        this.db.exec('COMMIT');
        return undefined;
      }
      const cur = JSON.parse(String(row.payload)) as ProjectContextItem;
      prevCur = structuredClone(cur);
      const now = new Date().toISOString();
      const next: ProjectContextItem = {
        ...cur,
        approval_state: 'withdrawn',
        rights_classification: 'withdrawn',
        title: '[WITHDRAWN]',
        content: '[WITHDRAWN]',
        source_ref: '[WITHDRAWN]',
        tags: [],
        firewall_findings: [],
        withdrawn_at: now,
        withdrawn_by: actorId,
        withdrawal_reason: reason.slice(0, 300),
        updated_at: now,
      };
      this.db
        .prepare(
          `INSERT OR REPLACE INTO project_context_items(item_id, project_id, lobby_id, scope, tier, revision, withdrawn_at, updated_at, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(next.item_id, next.project_id, next.lobby_id, next.scope, next.tier, next.revision, next.withdrawn_at ?? null, next.updated_at, JSON.stringify(next));
      this.projectContextItems.set(itemId, next);
      this.saveSync(true);
      this.db.exec('COMMIT');
      return structuredClone(next);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      if (prevCur) this.projectContextItems.set(itemId, prevCur);
      throw err;
    }
  }

  override async upsertEventObservation(lobbyId: string, observation: CheckObservationRecord): Promise<CheckObservationRecord> {
    if (this.closed) return super.upsertEventObservation(lobbyId, observation);
    const clone = structuredClone(observation);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO reconciled_event_observations(lobby_id, observation_id, subject_id, commit_sha, observed_at, payload)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(lobbyId, clone.observation_id, clone.subject_id, clone.commit_sha, clone.observed_at, JSON.stringify(clone));
      this.eventObservations.set(`${lobbyId}::${clone.observation_id}`, { lobbyId, observation: clone });
      this.db.exec('COMMIT');
      return structuredClone(clone);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async upsertProcessFlowSeenMarker(marker: HostedProcessFlowSeenMarker): Promise<HostedProcessFlowSeenMarker> {
    if (this.closed) return super.upsertProcessFlowSeenMarker(marker);
    const key = this.seenMarkerKey(marker);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRow = this.db
        .prepare(
          `SELECT lobby_id, project_id, operator_id, node_id, revision_digest, seen_at
           FROM process_flow_seen_markers
           WHERE lobby_id = ? AND project_id = ? AND operator_id = ? AND node_id = ?`,
        )
        .get(marker.lobby_id, marker.project_id, marker.operator_id, marker.node_id);
      if (existingRow && String(existingRow.revision_digest) === marker.revision_digest) {
        const existing: HostedProcessFlowSeenMarker = {
          lobby_id: String(existingRow.lobby_id),
          project_id: String(existingRow.project_id),
          operator_id: String(existingRow.operator_id),
          node_id: String(existingRow.node_id),
          revision_digest: String(existingRow.revision_digest),
          seen_at: String(existingRow.seen_at),
        };
        this.processFlowSeenMarkers.set(key, existing);
        this.db.exec('COMMIT');
        return structuredClone(existing);
      }

      const clone = structuredClone(marker);
      this.db
        .prepare(
          `INSERT INTO process_flow_seen_markers(lobby_id, project_id, operator_id, node_id, revision_digest, seen_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(lobby_id, project_id, operator_id, node_id)
           DO UPDATE SET revision_digest = excluded.revision_digest, seen_at = excluded.seen_at`,
        )
        .run(
          clone.lobby_id,
          clone.project_id,
          clone.operator_id,
          clone.node_id,
          clone.revision_digest,
          clone.seen_at,
        );
      // Bounded retention (max 5000 markers per lobby).
      const countRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM process_flow_seen_markers WHERE lobby_id = ?')
        .get(clone.lobby_id);
      const cnt = Number(countRow?.cnt ?? 0);
      if (cnt > 5000) {
        const overflow = cnt - 5000;
        const staleRows = this.db
          .prepare(
            `SELECT lobby_id, project_id, operator_id, node_id
             FROM process_flow_seen_markers
             WHERE lobby_id = ?
             ORDER BY seen_at ASC
             LIMIT ?`,
          )
          .all(clone.lobby_id, overflow);
        const delStmt = this.db.prepare(
          `DELETE FROM process_flow_seen_markers
           WHERE lobby_id = ? AND project_id = ? AND operator_id = ? AND node_id = ?`,
        );
        for (const r of staleRows) {
          delStmt.run(r.lobby_id, r.project_id, r.operator_id, r.node_id);
          this.processFlowSeenMarkers.delete(
            this.seenMarkerKey({
              lobby_id: String(r.lobby_id),
              project_id: String(r.project_id),
              operator_id: String(r.operator_id),
              node_id: String(r.node_id),
            }),
          );
        }
      }
      this.processFlowSeenMarkers.set(key, clone);
      this.db.exec('COMMIT');
      return structuredClone(clone);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async deleteProcessFlowSeenMarkers(
    lobbyId: string,
    filter?: { projectId?: string; operatorId?: string; nodeId?: string },
  ): Promise<number> {
    if (this.closed) return super.deleteProcessFlowSeenMarkers(lobbyId, filter);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const clauses = ['lobby_id = ?'];
      const params: unknown[] = [lobbyId];
      if (filter?.projectId) {
        clauses.push('project_id = ?');
        params.push(filter.projectId);
      }
      if (filter?.operatorId) {
        clauses.push('operator_id = ?');
        params.push(filter.operatorId);
      }
      if (filter?.nodeId) {
        clauses.push('node_id = ?');
        params.push(filter.nodeId);
      }
      const res = this.db
        .prepare(`DELETE FROM process_flow_seen_markers WHERE ${clauses.join(' AND ')}`)
        .run(...params);
      for (const [k, m] of [...this.processFlowSeenMarkers.entries()]) {
        if (m.lobby_id !== lobbyId) continue;
        if (filter?.projectId && m.project_id !== filter.projectId) continue;
        if (filter?.operatorId && m.operator_id !== filter.operatorId) continue;
        if (filter?.nodeId && m.node_id !== filter.nodeId) continue;
        this.processFlowSeenMarkers.delete(k);
      }
      this.db.exec('COMMIT');
      return Number(res.changes ?? 0);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async commitProjectClarificationReplyAtomic(
    reply: HostedClarificationReply,
    updatedRequest: LobbyRequest,
  ): Promise<{ reply: HostedClarificationReply; replayed: boolean }> {
    if (this.closed) return super.commitProjectClarificationReplyAtomic(reply, updatedRequest);
    const key = this.clarificationReplyKey(reply);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRow = this.db
        .prepare(
          `SELECT lobby_id, project_id, request_id, client_request_id, reply_id, thread_id, operation_id, revision_digest, actor_id, answer, answer_hash, answered_at
           FROM project_clarification_replies
           WHERE lobby_id = ? AND project_id = ? AND request_id = ? AND client_request_id = ?`,
        )
        .get(reply.lobby_id, reply.project_id, reply.request_id, reply.client_request_id);
      if (existingRow) {
        const existing: HostedClarificationReply = {
          lobby_id: String(existingRow.lobby_id),
          project_id: String(existingRow.project_id),
          request_id: String(existingRow.request_id),
          client_request_id: String(existingRow.client_request_id),
          reply_id: String(existingRow.reply_id),
          thread_id: String(existingRow.thread_id),
          operation_id:
            existingRow.operation_id !== null && existingRow.operation_id !== undefined
              ? String(existingRow.operation_id)
              : null,
          revision_digest: String(existingRow.revision_digest),
          actor_id: String(existingRow.actor_id),
          answer: String(existingRow.answer),
          answer_hash: String(existingRow.answer_hash),
          answered_at: String(existingRow.answered_at),
        };
        this.projectClarificationReplies.set(key, existing);
        this.db.exec('COMMIT');
        return { reply: structuredClone(existing), replayed: true };
      }

      const cloneReply = structuredClone(reply);
      const cloneReq = structuredClone(updatedRequest);
      this.db
        .prepare(
          `INSERT INTO project_clarification_replies(
             lobby_id, project_id, request_id, client_request_id, reply_id,
             thread_id, operation_id, revision_digest, actor_id, answer, answer_hash, answered_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          cloneReply.lobby_id,
          cloneReply.project_id,
          cloneReply.request_id,
          cloneReply.client_request_id,
          cloneReply.reply_id,
          cloneReply.thread_id,
          cloneReply.operation_id,
          cloneReply.revision_digest,
          cloneReply.actor_id,
          cloneReply.answer,
          cloneReply.answer_hash,
          cloneReply.answered_at,
        );
      this.upsertLobbyRequestRow(cloneReply.lobby_id, cloneReq);
      this.projectClarificationReplies.set(key, cloneReply);
      this.requests.set(cloneReq.request_id, cloneReq);
      this.saveSync(true);
      this.db.exec('COMMIT');
      return { reply: structuredClone(cloneReply), replayed: false };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async upsertAgentHumanOwnership(record: AgentHumanOwnershipRecord): Promise<AgentHumanOwnershipRecord> {
    if (this.closed) throw new Error('Lobby store closed');
    const clone = structuredClone(record);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(
        `INSERT OR REPLACE INTO agent_human_ownership(
          lobby_id, agent_id, owned_by_human_id, ownership_status, verified_at, verified_by, ownership_epoch, updated_at, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        clone.lobby_id,
        clone.agent_id,
        clone.owned_by_human_id,
        clone.ownership_status,
        clone.verified_at,
        clone.verified_by,
        clone.ownership_epoch,
        clone.updated_at,
        JSON.stringify(clone),
      );
      this.agentHumanOwnerships.set(this.agentOwnershipKey(clone.lobby_id, clone.agent_id), clone);
      this.syncAgentOwnershipProjection(clone);
      this.saveSync(true);
      this.db.exec('COMMIT');
      return structuredClone(clone);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async createAgentOwnerClaimInvite(invite: AgentOwnerClaimInviteRecord): Promise<AgentOwnerClaimInviteRecord> {
    if (this.closed) throw new Error('Lobby store closed');
    const clone = structuredClone(invite);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(
        `INSERT INTO agent_owner_claim_invites(
          invite_id, lobby_id, agent_id, intended_human_id, invite_token_sha256, created_by, created_at, expires_at, consumed_at, consumed_by, revoked_at, revoked_by, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        clone.invite_id,
        clone.lobby_id,
        clone.agent_id,
        clone.intended_human_id,
        clone.invite_token_sha256,
        clone.created_by,
        clone.created_at,
        clone.expires_at,
        clone.consumed_at,
        clone.consumed_by,
        clone.revoked_at,
        clone.revoked_by,
        JSON.stringify(clone),
      );
      this.agentOwnerClaimInvites.set(clone.invite_id, clone);
      this.db.exec('COMMIT');
      return structuredClone(clone);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async revokeAgentOwnerClaimInvite(
    lobbyId: string,
    inviteId: string,
    revokedBy: string,
    nowIso = new Date().toISOString(),
  ): Promise<AgentOwnerClaimInviteRecord | undefined> {
    if (this.closed) throw new Error('Lobby store closed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT payload FROM agent_owner_claim_invites WHERE invite_id = ? AND lobby_id = ?')
        .get(inviteId, lobbyId);
      if (!row) {
        this.db.exec('COMMIT');
        return undefined;
      }
      const inv = JSON.parse(String(row.payload)) as AgentOwnerClaimInviteRecord;
      if (inv.consumed_at) {
        throw new ProjectStoreError('CLAIM_ALREADY_CONSUMED', 'Cannot revoke a claim invitation that has already been consumed.', 409);
      }
      const updated: AgentOwnerClaimInviteRecord = {
        ...inv,
        revoked_at: inv.revoked_at ?? nowIso,
        revoked_by: inv.revoked_by ?? revokedBy,
      };
      this.db
        .prepare('UPDATE agent_owner_claim_invites SET revoked_at = ?, revoked_by = ?, payload = ? WHERE invite_id = ?')
        .run(updated.revoked_at, updated.revoked_by, JSON.stringify(updated), inviteId);
      this.agentOwnerClaimInvites.set(inviteId, updated);
      this.db.exec('COMMIT');
      return structuredClone(updated);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async consumeAgentOwnerClaimInviteAtomic(input: {
    lobbyId: string;
    inviteTokenSha256: string;
    claimantHumanId: string;
    nowIso: string;
  }): Promise<{
    ownership: AgentHumanOwnershipRecord;
    invite: AgentOwnerClaimInviteRecord;
    revokedTokenIds: string[];
  }> {
    if (this.closed) throw new Error('Lobby store closed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT payload FROM agent_owner_claim_invites WHERE invite_token_sha256 = ?')
        .get(input.inviteTokenSha256);
      if (!row) {
        throw new ProjectStoreError('CLAIM_NOT_FOUND', 'Owner-claim invitation not found.', 404);
      }
      const found = JSON.parse(String(row.payload)) as AgentOwnerClaimInviteRecord;
      if (found.lobby_id !== input.lobbyId) {
        throw new ProjectStoreError('CLAIM_NOT_FOUND', 'Owner-claim invitation not found.', 404);
      }
      if (found.revoked_at) {
        throw new ProjectStoreError('CLAIM_REVOKED', 'Owner-claim invitation has been revoked.', 409);
      }
      if (found.consumed_at) {
        throw new ProjectStoreError('CLAIM_ALREADY_CONSUMED', 'Owner-claim invitation has already been consumed.', 409);
      }
      if (Date.parse(found.expires_at) <= Date.parse(input.nowIso)) {
        throw new ProjectStoreError('CLAIM_EXPIRED', 'Owner-claim invitation has expired.', 410);
      }
      if (found.intended_human_id !== input.claimantHumanId) {
        throw new ProjectStoreError(
          'CLAIM_INTENDED_HUMAN_MISMATCH',
          'This owner-claim invitation is bound to a different human principal.',
          403,
        );
      }
      const consumed: AgentOwnerClaimInviteRecord = {
        ...found,
        consumed_at: input.nowIso,
        consumed_by: input.claimantHumanId,
      };
      this.db
        .prepare('UPDATE agent_owner_claim_invites SET consumed_at = ?, consumed_by = ?, payload = ? WHERE invite_id = ?')
        .run(consumed.consumed_at, consumed.consumed_by, JSON.stringify(consumed), consumed.invite_id);
      this.agentOwnerClaimInvites.set(consumed.invite_id, consumed);

      const otherInvites = this.db
        .prepare(
          'SELECT invite_id, payload FROM agent_owner_claim_invites WHERE lobby_id = ? AND agent_id = ? AND invite_id != ? AND consumed_at IS NULL AND revoked_at IS NULL',
        )
        .all(input.lobbyId, consumed.agent_id, consumed.invite_id);
      for (const orow of otherInvites) {
        const other = JSON.parse(String(orow.payload)) as AgentOwnerClaimInviteRecord;
        const rev: AgentOwnerClaimInviteRecord = { ...other, revoked_at: input.nowIso, revoked_by: input.claimantHumanId };
        this.db
          .prepare('UPDATE agent_owner_claim_invites SET revoked_at = ?, revoked_by = ?, payload = ? WHERE invite_id = ?')
          .run(rev.revoked_at, rev.revoked_by, JSON.stringify(rev), rev.invite_id);
        this.agentOwnerClaimInvites.set(rev.invite_id, rev);
      }

      const prevRow = this.db
        .prepare('SELECT ownership_epoch FROM agent_human_ownership WHERE lobby_id = ? AND agent_id = ?')
        .get(input.lobbyId, consumed.agent_id);
      const nextEpoch = (prevRow ? Number(prevRow.ownership_epoch) : 0) + 1;
      const ownership: AgentHumanOwnershipRecord = {
        lobby_id: input.lobbyId,
        agent_id: consumed.agent_id,
        owned_by_human_id: input.claimantHumanId,
        ownership_status: 'verified',
        verified_at: input.nowIso,
        verified_by: input.claimantHumanId,
        ownership_epoch: nextEpoch,
        updated_at: input.nowIso,
      };
      this.db
        .prepare(
          `INSERT OR REPLACE INTO agent_human_ownership(
            lobby_id, agent_id, owned_by_human_id, ownership_status, verified_at, verified_by, ownership_epoch, updated_at, payload
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ownership.lobby_id,
          ownership.agent_id,
          ownership.owned_by_human_id,
          ownership.ownership_status,
          ownership.verified_at,
          ownership.verified_by,
          ownership.ownership_epoch,
          ownership.updated_at,
          JSON.stringify(ownership),
        );
      this.agentHumanOwnerships.set(this.agentOwnershipKey(input.lobbyId, consumed.agent_id), ownership);
      this.syncAgentOwnershipProjection(ownership);

      const tokRows = this.db
        .prepare('SELECT token_id, payload FROM agent_cursor_tokens WHERE lobby_id = ? AND agent_id = ? AND revoked_at IS NULL')
        .all(input.lobbyId, consumed.agent_id);
      const revokedTokenIds: string[] = [];
      for (const trow of tokRows) {
        const tok = JSON.parse(String(trow.payload)) as AgentCursorTokenRecord;
        const revTok: AgentCursorTokenRecord = {
          ...tok,
          revoked_at: input.nowIso,
          revoked_by: input.claimantHumanId,
          revoked_reason: 'ownership_claimed',
        };
        this.db
          .prepare('UPDATE agent_cursor_tokens SET revoked_at = ?, revoked_by = ?, revoked_reason = ?, payload = ? WHERE token_id = ?')
          .run(revTok.revoked_at, revTok.revoked_by, revTok.revoked_reason, JSON.stringify(revTok), revTok.token_id);
        this.agentCursorTokens.set(revTok.token_id, revTok);
        revokedTokenIds.push(revTok.token_id);
      }
      this.saveSync(true);
      this.db.exec('COMMIT');
      return {
        ownership: structuredClone(ownership),
        invite: structuredClone(consumed),
        revokedTokenIds,
      };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async transferOrRemoveAgentOwnerAtomic(input: {
    lobbyId: string;
    agentId: string;
    mode: 'transfer' | 'remove';
    newOwnerHumanId?: string | null;
    actorId: string;
    nowIso: string;
  }): Promise<{
    ownership: AgentHumanOwnershipRecord;
    revokedTokenIds: string[];
  }> {
    if (this.closed) throw new Error('Lobby store closed');
    if (input.mode === 'transfer' && (!input.newOwnerHumanId || !input.newOwnerHumanId.trim())) {
      throw new ProjectStoreError('NEW_OWNER_REQUIRED', 'new_owner_human_id is required when transferring ownership.', 400);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prevRow = this.db
        .prepare('SELECT ownership_epoch FROM agent_human_ownership WHERE lobby_id = ? AND agent_id = ?')
        .get(input.lobbyId, input.agentId);
      const nextEpoch = (prevRow ? Number(prevRow.ownership_epoch) : 0) + 1;
      const ownership: AgentHumanOwnershipRecord =
        input.mode === 'transfer'
          ? {
              lobby_id: input.lobbyId,
              agent_id: input.agentId,
              owned_by_human_id: input.newOwnerHumanId!.trim(),
              ownership_status: 'verified',
              verified_at: input.nowIso,
              verified_by: input.actorId,
              ownership_epoch: nextEpoch,
              updated_at: input.nowIso,
            }
          : {
              lobby_id: input.lobbyId,
              agent_id: input.agentId,
              owned_by_human_id: null,
              ownership_status: 'unclaimed',
              verified_at: null,
              verified_by: null,
              ownership_epoch: nextEpoch,
              updated_at: input.nowIso,
            };
      this.db
        .prepare(
          `INSERT OR REPLACE INTO agent_human_ownership(
            lobby_id, agent_id, owned_by_human_id, ownership_status, verified_at, verified_by, ownership_epoch, updated_at, payload
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ownership.lobby_id,
          ownership.agent_id,
          ownership.owned_by_human_id,
          ownership.ownership_status,
          ownership.verified_at,
          ownership.verified_by,
          ownership.ownership_epoch,
          ownership.updated_at,
          JSON.stringify(ownership),
        );
      this.agentHumanOwnerships.set(this.agentOwnershipKey(input.lobbyId, input.agentId), ownership);
      this.syncAgentOwnershipProjection(ownership);

      const reason = input.mode === 'transfer' ? 'owner_transferred' : 'owner_removed';
      const tokRows = this.db
        .prepare('SELECT token_id, payload FROM agent_cursor_tokens WHERE lobby_id = ? AND agent_id = ? AND revoked_at IS NULL')
        .all(input.lobbyId, input.agentId);
      const revokedTokenIds: string[] = [];
      for (const trow of tokRows) {
        const tok = JSON.parse(String(trow.payload)) as AgentCursorTokenRecord;
        const revTok: AgentCursorTokenRecord = {
          ...tok,
          revoked_at: input.nowIso,
          revoked_by: input.actorId,
          revoked_reason: reason,
        };
        this.db
          .prepare('UPDATE agent_cursor_tokens SET revoked_at = ?, revoked_by = ?, revoked_reason = ?, payload = ? WHERE token_id = ?')
          .run(revTok.revoked_at, revTok.revoked_by, revTok.revoked_reason, JSON.stringify(revTok), revTok.token_id);
        this.agentCursorTokens.set(revTok.token_id, revTok);
        revokedTokenIds.push(revTok.token_id);
      }

      const openInvites = this.db
        .prepare('SELECT invite_id, payload FROM agent_owner_claim_invites WHERE lobby_id = ? AND agent_id = ? AND consumed_at IS NULL AND revoked_at IS NULL')
        .all(input.lobbyId, input.agentId);
      for (const orow of openInvites) {
        const inv = JSON.parse(String(orow.payload)) as AgentOwnerClaimInviteRecord;
        const rev: AgentOwnerClaimInviteRecord = { ...inv, revoked_at: input.nowIso, revoked_by: input.actorId };
        this.db
          .prepare('UPDATE agent_owner_claim_invites SET revoked_at = ?, revoked_by = ?, payload = ? WHERE invite_id = ?')
          .run(rev.revoked_at, rev.revoked_by, JSON.stringify(rev), rev.invite_id);
        this.agentOwnerClaimInvites.set(rev.invite_id, rev);
      }
      this.saveSync(true);
      this.db.exec('COMMIT');
      return { ownership: structuredClone(ownership), revokedTokenIds };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async createAgentCursorToken(token: AgentCursorTokenRecord): Promise<AgentCursorTokenRecord> {
    if (this.closed) throw new Error('Lobby store closed');
    const clone = structuredClone(token);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO agent_cursor_tokens(
            token_id, lobby_id, agent_id, owned_by_human_id, ownership_epoch, token_sha256, created_by, created_at, expires_at, revoked_at, revoked_by, revoked_reason, payload
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          clone.token_id,
          clone.lobby_id,
          clone.agent_id,
          clone.owned_by_human_id,
          clone.ownership_epoch,
          clone.token_sha256,
          clone.created_by,
          clone.created_at,
          clone.expires_at,
          clone.revoked_at,
          clone.revoked_by,
          clone.revoked_reason,
          JSON.stringify(clone),
        );
      this.agentCursorTokens.set(clone.token_id, clone);
      this.db.exec('COMMIT');
      return structuredClone(clone);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async revokeAgentCursorToken(
    lobbyId: string,
    tokenId: string,
    revokedBy: string,
    reason: string,
    nowIso = new Date().toISOString(),
  ): Promise<AgentCursorTokenRecord | undefined> {
    if (this.closed) throw new Error('Lobby store closed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT payload FROM agent_cursor_tokens WHERE token_id = ? AND lobby_id = ?')
        .get(tokenId, lobbyId);
      if (!row) {
        this.db.exec('COMMIT');
        return undefined;
      }
      const tok = JSON.parse(String(row.payload)) as AgentCursorTokenRecord;
      const updated: AgentCursorTokenRecord = {
        ...tok,
        revoked_at: tok.revoked_at ?? nowIso,
        revoked_by: tok.revoked_by ?? revokedBy,
        revoked_reason: tok.revoked_reason ?? reason,
      };
      this.db
        .prepare('UPDATE agent_cursor_tokens SET revoked_at = ?, revoked_by = ?, revoked_reason = ?, payload = ? WHERE token_id = ?')
        .run(updated.revoked_at, updated.revoked_by, updated.revoked_reason, JSON.stringify(updated), tokenId);
      this.agentCursorTokens.set(tokenId, updated);
      this.db.exec('COMMIT');
      return structuredClone(updated);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async revokeAgentCursorTokensForOwner(
    lobbyId: string,
    ownerHumanId: string,
    revokedBy: string,
    reason: string,
    nowIso = new Date().toISOString(),
  ): Promise<string[]> {
    if (this.closed) throw new Error('Lobby store closed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db
        .prepare('SELECT token_id, payload FROM agent_cursor_tokens WHERE lobby_id = ? AND owned_by_human_id = ? AND revoked_at IS NULL')
        .all(lobbyId, ownerHumanId);
      const revoked: string[] = [];
      for (const row of rows) {
        const tok = JSON.parse(String(row.payload)) as AgentCursorTokenRecord;
        const updated: AgentCursorTokenRecord = {
          ...tok,
          revoked_at: nowIso,
          revoked_by: revokedBy,
          revoked_reason: reason,
        };
        this.db
          .prepare('UPDATE agent_cursor_tokens SET revoked_at = ?, revoked_by = ?, revoked_reason = ?, payload = ? WHERE token_id = ?')
          .run(updated.revoked_at, updated.revoked_by, updated.revoked_reason, JSON.stringify(updated), updated.token_id);
        this.agentCursorTokens.set(updated.token_id, updated);
        revoked.push(updated.token_id);
      }
      this.db.exec('COMMIT');
      return revoked;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  private insertCursorEventInTx(
    event: Omit<AgentCursorEventRecord, 'event_seq'>,
    maxEventsPerLobby = 2000,
  ): AgentCursorEventRecord {
    const maxEvents = Math.max(10, Math.min(50_000, Math.floor(maxEventsPerLobby)));
    const kvKey = `cursor_seq:${event.lobby_id}`;
    const kvRow = this.db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get(kvKey);
    const maxEvRow = this.db.prepare('SELECT MAX(event_seq) AS m FROM agent_cursor_events WHERE lobby_id = ?').get(event.lobby_id);
    const fromKv = kvRow ? Number.parseInt(String(kvRow.json), 10) : 0;
    const fromTable = maxEvRow && maxEvRow.m !== null && maxEvRow.m !== undefined ? Number(maxEvRow.m) : 0;
    const fromMem = this.agentCursorEventNextSeq.get(event.lobby_id) ?? 0;
    const nextSeq = Math.max(Number.isFinite(fromKv) ? fromKv : 0, fromTable, fromMem) + 1;
    const full: AgentCursorEventRecord = { ...structuredClone(event), event_seq: nextSeq };
    this.db
      .prepare(
        `INSERT INTO agent_cursor_events(lobby_id, event_seq, room_id, thread_id, event_type, resource_id, actor_id, created_at, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        full.lobby_id,
        full.event_seq,
        full.room_id,
        full.thread_id,
        full.event_type,
        full.resource_id,
        full.actor_id,
        full.created_at,
        JSON.stringify(full.payload),
      );
    this.db
      .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
      .run(kvKey, String(nextSeq), full.created_at);
    const cutoff = nextSeq - maxEvents;
    if (cutoff > 0) {
      this.db.prepare('DELETE FROM agent_cursor_events WHERE lobby_id = ? AND event_seq <= ?').run(full.lobby_id, cutoff);
    }
    this.agentCursorEventNextSeq.set(full.lobby_id, nextSeq);
    const list = this.agentCursorEvents.get(full.lobby_id) ?? [];
    list.push(full);
    if (cutoff > 0) {
      const filtered = list.filter((e) => e.event_seq > cutoff);
      this.agentCursorEvents.set(full.lobby_id, filtered);
    } else {
      this.agentCursorEvents.set(full.lobby_id, list);
    }
    return full;
  }

  override async appendAgentCursorEvent(
    event: Omit<AgentCursorEventRecord, 'event_seq'>,
    opts: { maxEventsPerLobby?: number } = {},
  ): Promise<AgentCursorEventRecord> {
    if (this.closed) throw new Error('Lobby store closed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const full = this.insertCursorEventInTx(event, opts.maxEventsPerLobby ?? 2000);
      this.db.exec('COMMIT');
      return structuredClone(full);
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override async listAgentCursorEventsAfter(
    lobbyId: string,
    afterSeq: number,
    limit: number,
  ): Promise<AgentCursorEventRecord[]> {
    if (this.closed) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT lobby_id, event_seq, room_id, thread_id, event_type, resource_id, actor_id, created_at, payload
         FROM agent_cursor_events WHERE lobby_id = ? AND event_seq > ? ORDER BY event_seq ASC LIMIT ?`,
      )
      .all(lobbyId, afterSeq, bounded);
    return rows.map((row) => ({
      lobby_id: String(row.lobby_id),
      event_seq: Number(row.event_seq),
      room_id: String(row.room_id),
      thread_id: String(row.thread_id),
      event_type: String(row.event_type) as AgentCursorEventRecord['event_type'],
      resource_id: String(row.resource_id),
      actor_id: String(row.actor_id),
      created_at: String(row.created_at),
      payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
    }));
  }

  override async getAgentCursorEventBounds(
    lobbyId: string,
  ): Promise<{ minAvailableSeq: number; latestSeq: number; count: number }> {
    if (this.closed) return { minAvailableSeq: 1, latestSeq: 0, count: 0 };
    const row = this.db
      .prepare('SELECT MIN(event_seq) AS min_seq, MAX(event_seq) AS max_seq, COUNT(*) AS cnt FROM agent_cursor_events WHERE lobby_id = ?')
      .get(lobbyId);
    const kvRow = this.db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get(`cursor_seq:${lobbyId}`);
    const fromKv = kvRow ? Number.parseInt(String(kvRow.json), 10) : 0;
    const maxFromTable = row && row.max_seq !== null && row.max_seq !== undefined ? Number(row.max_seq) : 0;
    const latestSeq = Math.max(Number.isFinite(fromKv) ? fromKv : 0, maxFromTable, this.agentCursorEventNextSeq.get(lobbyId) ?? 0);
    const count = Number(row?.cnt ?? 0);
    const minAvailableSeq = count > 0 && row?.min_seq !== null && row?.min_seq !== undefined ? Number(row.min_seq) : latestSeq + 1;
    return { minAvailableSeq, latestSeq, count };
  }

  override async commitAgentCursorMessageAtomic(input: {
    lobbyId: string;
    agentId: string;
    targetId: string;
    operation: string;
    requestId: string;
    payloadSha256: string;
    messageWithoutSeq: Omit<LobbyMessage, 'seq'>;
    createdAt: string;
    maxEventsPerLobby?: number;
  }): Promise<{ message: LobbyMessage; eventSeq: number; replayed: boolean }> {
    if (this.closed) throw new Error('Lobby store closed');
    const res = resolveCanonicalMessageThreadId(input.messageWithoutSeq);
    if (res.conflict) {
      throw new ProjectStoreError('THREAD_ROOM_MISMATCH', 'Conflicting thread_id and room_id.', 400);
    }
    const scope = res.canonicalId;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRow = this.db
        .prepare(
          `SELECT payload_sha256, event_seq, response_json FROM agent_cursor_idempotency
           WHERE lobby_id = ? AND agent_id = ? AND target_id = ? AND operation = ? AND request_id = ?`,
        )
        .get(input.lobbyId, input.agentId, input.targetId, input.operation, input.requestId);
      if (existingRow) {
        if (String(existingRow.payload_sha256) !== input.payloadSha256) {
          throw new ProjectStoreError(
            'REQUEST_ID_CONFLICT',
            'request_id was already committed with a different payload digest.',
            409,
          );
        }
        const parsed = JSON.parse(String(existingRow.response_json)) as { message: LobbyMessage };
        this.db.exec('COMMIT');
        return { message: parsed.message, eventSeq: Number(existingRow.event_seq), replayed: true };
      }
      const b = this.lobbies.get(input.lobbyId);
      if (!b) {
        throw new ProjectStoreError('LOBBY_NOT_FOUND', `Unknown lobby ${input.lobbyId}.`, 404);
      }
      const maxMsgRow = this.db.prepare('SELECT MAX(seq) AS m FROM messages WHERE lobby_id = ?').get(input.lobbyId);
      const maxMsgSeq = maxMsgRow && maxMsgRow.m !== null && maxMsgRow.m !== undefined ? Number(maxMsgRow.m) : 0;
      const nextMsgSeq = Math.max(b.seq, maxMsgSeq) + 1;
      const message: LobbyMessage = {
        ...structuredClone(input.messageWithoutSeq),
        seq: nextMsgSeq,
        room_id: scope,
        thread_id: scope,
      };
      this.db
        .prepare(
          `INSERT INTO messages(message_id, lobby_id, room_id, seq, from_agent_id, to_agent_id, content, created_at, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          message.message_id,
          input.lobbyId,
          scope,
          message.seq,
          message.from_agent_id,
          message.to_agent_id,
          message.content,
          message.created_at,
          JSON.stringify(message),
        );
      const ev = this.insertCursorEventInTx(
        {
          lobby_id: input.lobbyId,
          room_id: scope,
          thread_id: scope,
          event_type: 'message',
          resource_id: message.message_id,
          actor_id: message.from_agent_id,
          created_at: input.createdAt,
          payload: { message },
        },
        input.maxEventsPerLobby ?? 2000,
      );
      const responseJson = JSON.stringify({ message });
      this.db
        .prepare(
          `INSERT INTO agent_cursor_idempotency(
            lobby_id, agent_id, target_id, operation, request_id, payload_sha256, message_id, event_seq, response_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.lobbyId,
          input.agentId,
          input.targetId,
          input.operation,
          input.requestId,
          input.payloadSha256,
          message.message_id,
          ev.event_seq,
          responseJson,
          input.createdAt,
        );
      b.seq = nextMsgSeq;
      b.lobby.message_seq = nextMsgSeq;
      b.messages.push(message);
      const idemRec: AgentCursorIdempotencyRecord = {
        lobby_id: input.lobbyId,
        agent_id: input.agentId,
        target_id: input.targetId,
        operation: input.operation,
        request_id: input.requestId,
        payload_sha256: input.payloadSha256,
        message_id: message.message_id,
        event_seq: ev.event_seq,
        response_json: responseJson,
        created_at: input.createdAt,
      };
      this.agentCursorIdempotency.set(
        this.agentCursorIdempotencyKey(input.lobbyId, input.agentId, input.targetId, input.operation, input.requestId),
        idemRec,
      );
      this.indexMessageSearchAndMentions(input.lobbyId, scope, message);
      this.saveSync(true);
      this.db.exec('COMMIT');
      return { message: structuredClone(message), eventSeq: ev.event_seq, replayed: false };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  override getOrCreateCursorMacKey(): string {
    if (this.cursorMacKey) return this.cursorMacKey;
    if (!this.closed) {
      const row = this.db.prepare('SELECT json FROM kv_snapshots WHERE key = ?').get('cursor_mac_key');
      if (row && typeof row.json === 'string' && row.json.length >= 32) {
        this.cursorMacKey = row.json;
        return this.cursorMacKey;
      }
      const fresh = randomBytes(32).toString('hex');
      this.db
        .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
        .run('cursor_mac_key', fresh, new Date().toISOString());
      this.cursorMacKey = fresh;
      return fresh;
    }
    return super.getOrCreateCursorMacKey();
  }

  override rotateCursorMacKey(): string {
    const fresh = randomBytes(32).toString('hex');
    this.cursorMacKey = fresh;
    if (!this.closed) {
      this.db
        .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
        .run('cursor_mac_key', fresh, new Date().toISOString());
    }
    return fresh;
  }

  protected override recordAppendedMessageCursorEvent(_lobbyId: string, _normalized: LobbyMessage): void {
    // Handled durably inside SqliteLobbyStore.appendMessage via insertCursorEventInTx.
  }

  override async appendMessage(lobbyId: string, message: LobbyMessage): Promise<void> {
    const res = resolveCanonicalMessageThreadId(message);
    if (res.conflict) {
      throw new Error(
        `THREAD_ROOM_MISMATCH: Conflicting message thread_id ("${res.originalThreadId}") and room_id ("${res.originalRoomId}").`,
      );
    }
    const scope = res.canonicalId;
    const normalized: LobbyMessage = { ...message, room_id: scope, thread_id: scope };
    await super.appendMessage(lobbyId, normalized);
    if (this.closed) return;
    this.db.prepare(
      `INSERT OR REPLACE INTO messages(message_id, lobby_id, room_id, seq, from_agent_id, to_agent_id, content, created_at, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      normalized.message_id,
      lobbyId,
      scope,
      normalized.seq,
      normalized.from_agent_id,
      normalized.to_agent_id,
      normalized.content,
      normalized.created_at,
      JSON.stringify(normalized),
    );
    // Emit a bounded durable cursor event so long-polling agents observe regular room/thread messages immediately.
    try {
      this.insertCursorEventInTx({
        lobby_id: lobbyId,
        room_id: scope,
        thread_id: scope,
        event_type: 'message',
        resource_id: normalized.message_id,
        actor_id: normalized.from_agent_id,
        created_at: normalized.created_at,
        payload: { message: normalized },
      });
    } catch {
      // keep regular message append resilient if cursor event insert hits transient state
    }
    this.indexMessageSearchAndMentions(lobbyId, scope, normalized);
  }

  private indexMessageSearchAndMentions(lobbyId: string, scope: string, normalized: LobbyMessage): void {
    if (this.closed) return;
    if (this.ftsAvailable) {
      try {
        this.db.prepare('DELETE FROM messages_fts WHERE lobby_id = ? AND message_id = ?').run(lobbyId, normalized.message_id);
        this.db
          .prepare('INSERT INTO messages_fts(lobby_id, room_id, message_id, content) VALUES (?, ?, ?, ?)')
          .run(lobbyId, scope, normalized.message_id, normalized.content);
      } catch {
        // fallback search stays available
      }
    }
    const tokens = extractMentionTokens(normalized.content);
    if (tokens.length > 0) {
      const snippet = String(normalized.content ?? '').slice(0, 200);
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO thread_mentions(mention_id, lobby_id, thread_id, message_id, mentioned_principal, author_id, snippet, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const tok of tokens) {
        const mentionId = `mnt_${createHash('sha256').update(`${lobbyId}|${normalized.message_id}|${tok}`).digest('hex').slice(0, 20)}`;
        const rec: ThreadMentionRecord = {
          mention_id: mentionId,
          lobby_id: lobbyId,
          thread_id: scope,
          message_id: normalized.message_id,
          mentioned_principal: tok,
          author_id: normalized.from_agent_id,
          snippet,
          created_at: normalized.created_at,
        };
        try {
          stmt.run(
            rec.mention_id,
            rec.lobby_id,
            rec.thread_id,
            rec.message_id,
            rec.mentioned_principal,
            rec.author_id,
            rec.snippet,
            rec.created_at,
          );
          this.threadMentions.set(rec.mention_id, rec);
        } catch {
          // ignore duplicate mention error
        }
      }
    }
  }

  protected override recordExtractedMentionsInMemory(_lobbyId: string, _normalized: LobbyMessage): ThreadMentionRecord[] {
    return [];
  }

  override async toggleMessageReaction(input: {
    lobbyId: string;
    threadId: string;
    messageId: string;
    emoji: string;
    actorId: string;
    action: 'add' | 'remove';
    createdAt?: string;
  }): Promise<ThreadReactionRecord[]> {
    if (this.closed) throw new Error('Lobby store closed');
    const key = this.threadReactionKey(input.lobbyId, input.messageId, input.emoji, input.actorId);
    if (input.action === 'remove') {
      this.db
        .prepare('DELETE FROM thread_reactions WHERE lobby_id = ? AND message_id = ? AND emoji = ? AND actor_id = ?')
        .run(input.lobbyId, input.messageId, input.emoji, input.actorId);
      this.threadReactions.delete(key);
    } else {
      const createdAt = input.createdAt ?? new Date().toISOString();
      const rec: ThreadReactionRecord = {
        lobby_id: input.lobbyId,
        thread_id: input.threadId,
        message_id: input.messageId,
        emoji: input.emoji,
        actor_id: input.actorId,
        created_at: createdAt,
      };
      this.db
        .prepare(
          `INSERT OR REPLACE INTO thread_reactions(lobby_id, thread_id, message_id, emoji, actor_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(rec.lobby_id, rec.thread_id, rec.message_id, rec.emoji, rec.actor_id, rec.created_at);
      this.threadReactions.set(key, rec);
    }
    return this.listThreadReactions(input.lobbyId, input.threadId);
  }

  override async setThreadSaved(
    lobbyId: string,
    threadId: string,
    actorId: string,
    saved: boolean,
    nowIso = new Date().toISOString(),
  ): Promise<boolean> {
    if (this.closed) throw new Error('Lobby store closed');
    const key = this.threadActorKey(lobbyId, threadId, actorId);
    if (saved) {
      this.db
        .prepare('INSERT OR REPLACE INTO thread_saved_pins(lobby_id, thread_id, actor_id, saved_at) VALUES (?, ?, ?, ?)')
        .run(lobbyId, threadId, actorId, nowIso);
      this.threadSavedPins.set(key, { lobby_id: lobbyId, thread_id: threadId, actor_id: actorId, saved_at: nowIso });
    } else {
      this.db
        .prepare('DELETE FROM thread_saved_pins WHERE lobby_id = ? AND thread_id = ? AND actor_id = ?')
        .run(lobbyId, threadId, actorId);
      this.threadSavedPins.delete(key);
    }
    return saved;
  }

  override async setThreadNotificationPref(
    lobbyId: string,
    threadId: string,
    actorId: string,
    mode: ThreadNotificationMode,
    nowIso = new Date().toISOString(),
  ): Promise<ThreadNotificationPrefRecord> {
    if (this.closed) throw new Error('Lobby store closed');
    const rec: ThreadNotificationPrefRecord = {
      lobby_id: lobbyId,
      thread_id: threadId,
      actor_id: actorId,
      mode,
      updated_at: nowIso,
    };
    this.db
      .prepare('INSERT OR REPLACE INTO thread_notification_prefs(lobby_id, thread_id, actor_id, mode, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(rec.lobby_id, rec.thread_id, rec.actor_id, rec.mode, rec.updated_at);
    this.threadNotificationPrefs.set(this.threadActorKey(lobbyId, threadId, actorId), rec);
    return structuredClone(rec);
  }

  override async searchLobbyMessages(lobbyId: string, query: string, limit = 100): Promise<LobbyMessage[]> {
    if (this.closed) return [];
    const cleaned = String(query ?? '').trim();
    if (!cleaned) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    if (this.ftsAvailable) {
      const ftsTokens = cleaned
        .split(/\s+/)
        .map((t) => t.replace(/"/g, '').trim())
        .filter(Boolean);
      if (ftsTokens.length > 0) {
        const matchExpr = ftsTokens.map((t) => `"${t}"`).join(' AND ');
        try {
          const rows = this.db
            .prepare(
              `SELECT m.payload AS payload
               FROM messages_fts f
               JOIN messages m ON m.lobby_id = f.lobby_id AND m.message_id = f.message_id
               WHERE f.lobby_id = ? AND messages_fts MATCH ? AND m.room_id NOT LIKE ?
               ORDER BY m.seq DESC
               LIMIT ?`,
            )
            .all(lobbyId, matchExpr, `${CONFLICT_ROOM_PREFIX}%`, bounded);
          if (rows.length > 0) {
            return rows.map((r) => JSON.parse(String(r.payload)) as LobbyMessage);
          }
        } catch {
          // fall through to case-insensitive substring fallback
        }
      }
    }
    return super.searchLobbyMessages(lobbyId, cleaned, bounded);
  }

  override async upsertThreadAttachment(attachment: ThreadAttachmentRecord): Promise<ThreadAttachmentRecord> {
    if (this.closed) throw new Error('Lobby store closed');
    const clone = structuredClone(attachment);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO thread_attachments(
          attachment_id, lobby_id, thread_id, message_id, file_name, mime_type, byte_length, sha256,
          content_base64, thumbnail_base64, thumbnail_mime_type, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        clone.attachment_id,
        clone.lobby_id,
        clone.thread_id,
        clone.message_id,
        clone.file_name,
        clone.mime_type,
        clone.byte_length,
        clone.sha256,
        clone.content_base64,
        clone.thumbnail_base64,
        clone.thumbnail_mime_type,
        clone.created_by,
        clone.created_at,
      );
    this.threadAttachments.set(clone.attachment_id, clone);
    return structuredClone(clone);
  }

  override rebuildMessageSearchIndex(): number {
    if (this.closed) return 0;
    const rows = this.db
      .prepare('SELECT message_id, lobby_id, room_id, content FROM messages WHERE room_id NOT LIKE ?')
      .all(`${CONFLICT_ROOM_PREFIX}%`);
    if (this.ftsAvailable) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec('DELETE FROM messages_fts');
        const ins = this.db.prepare(
          'INSERT INTO messages_fts(lobby_id, room_id, message_id, content) VALUES (?, ?, ?, ?)',
        );
        for (const r of rows) {
          ins.run(String(r.lobby_id), String(r.room_id), String(r.message_id), String(r.content ?? ''));
        }
        this.db.exec('COMMIT');
      } catch (err) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    }
    return rows.length;
  }

  override getRestoreReconciliationState(lobbyId: string): import('./bucket-snapshot.js').RestoreReconciliationState | null {
    if (!this.closed) {
      const row = this.db
        .prepare('SELECT json FROM kv_snapshots WHERE key = ?')
        .get(`restore_reconciliation:${lobbyId}`);
      if (row && typeof row.json === 'string') {
        try {
          const parsed = JSON.parse(row.json);
          this.restoreReconciliationStates.set(lobbyId, parsed);
          return structuredClone(parsed);
        } catch {
          // ignore
        }
      }
    }
    return super.getRestoreReconciliationState(lobbyId);
  }

  override setRestoreReconciliationState(
    lobbyId: string,
    state: import('./bucket-snapshot.js').RestoreReconciliationState,
  ): void {
    const clone = structuredClone(state);
    if (this.closed) throw new Error('Cannot reconcile a closed lobby store.');
    this.db
      .prepare('INSERT OR REPLACE INTO kv_snapshots(key, json, updated_at) VALUES (?, ?, ?)')
      .run(`restore_reconciliation:${lobbyId}`, JSON.stringify(clone), new Date().toISOString());
    this.restoreReconciliationStates.set(lobbyId, clone);
  }

  override async getThreadMessageStats(lobbyId: string): Promise<Map<string, ThreadMessageStats>> {
    if (this.closed) return new Map();
    const rows = this.db.prepare(
      `SELECT agg.room_id AS room_id, agg.cnt AS cnt, latest.content AS content, latest.created_at AS created_at, latest.payload AS payload
       FROM (
         SELECT room_id, COUNT(*) AS cnt, MAX(seq) AS max_seq
         FROM messages
         WHERE lobby_id = ? AND room_id NOT LIKE ?
         GROUP BY room_id
       ) agg
       LEFT JOIN messages latest
         ON latest.lobby_id = ? AND latest.room_id = agg.room_id AND latest.seq = agg.max_seq`,
    ).all(lobbyId, `${CONFLICT_ROOM_PREFIX}%`, lobbyId);
    const out = new Map<string, ThreadMessageStats>();
    for (const row of rows) {
      const tid = String(row.room_id || DEFAULT_ROOM_ID);
      if (tid.startsWith(CONFLICT_ROOM_PREFIX)) continue;
      let validPreview = typeof row.content === 'string' ? row.content.slice(0, 140) : undefined;
      let validLatestAt = typeof row.created_at === 'string' ? row.created_at : undefined;
      if (typeof row.payload === 'string') {
        try {
          const parsed = JSON.parse(row.payload) as LobbyMessage;
          const res = resolveCanonicalMessageThreadId(parsed);
          if (res.conflict || res.canonicalId !== tid) {
            validPreview = undefined;
            validLatestAt = undefined;
          }
        } catch {
          // ignore malformed payload preview
        }
      }
      out.set(tid, {
        messageCount: Number(row.cnt ?? 0),
        latestPreview: validPreview,
        latestAt: validLatestAt,
      });
    }
    return out;
  }

  override async listThreadMessagesPage(
    lobbyId: string,
    threadId: string,
    opts: { limit: number; beforeSeq?: number | null; afterSeq?: number | null },
  ): Promise<ThreadMessagePageResult> {
    if (this.closed || !threadId || threadId.startsWith(CONFLICT_ROOM_PREFIX)) {
      return { messages: [], total: 0, hasOlder: false, hasNewer: false };
    }
    const limit = Math.max(1, Math.floor(opts.limit));
    const beforeSeq = opts.beforeSeq ?? null;
    const afterSeq = opts.afterSeq ?? null;

    const parseValidated = (rawRows: Array<Record<string, unknown>>): LobbyMessage[] => {
      const validated: LobbyMessage[] = [];
      for (const r of rawRows) {
        try {
          const msg = JSON.parse(String(r.payload)) as LobbyMessage;
          const res = resolveCanonicalMessageThreadId(msg);
          // Validate canonical thread membership on read so mismatched/conflicting rows never cross threads!
          if (res.conflict || res.canonicalId !== threadId) continue;
          validated.push({ ...msg, room_id: res.canonicalId, thread_id: res.canonicalId });
        } catch {
          // skip corrupt row
        }
      }
      return validated;
    };

    const countRow = this.db.prepare(
      'SELECT COUNT(*) AS cnt, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM messages WHERE lobby_id = ? AND room_id = ?',
    ).get(lobbyId, threadId);
    const total = Number(countRow?.cnt ?? 0);
    if (total === 0) return { messages: [], total: 0, hasOlder: false, hasNewer: false };
    const minSeq = Number(countRow?.min_seq ?? 0);
    const maxSeq = Number(countRow?.max_seq ?? 0);

    if (afterSeq !== null && beforeSeq === null) {
      const rows = this.db.prepare(
        'SELECT payload FROM messages WHERE lobby_id = ? AND room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
      ).all(lobbyId, threadId, afterSeq, limit + 1);
      const hasNewer = rows.length > limit;
      const pageRows = hasNewer ? rows.slice(0, limit) : rows;
      const messages = parseValidated(pageRows);
      const hasOlder = messages.length > 0 && messages[0]!.seq > minSeq;
      return { messages, total, hasOlder, hasNewer };
    }

    const rows =
      beforeSeq !== null && afterSeq !== null
        ? this.db.prepare(
            'SELECT payload FROM messages WHERE lobby_id = ? AND room_id = ? AND seq < ? AND seq > ? ORDER BY seq DESC LIMIT ?',
          ).all(lobbyId, threadId, beforeSeq, afterSeq, limit + 1)
        : beforeSeq !== null
          ? this.db.prepare(
              'SELECT payload FROM messages WHERE lobby_id = ? AND room_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
            ).all(lobbyId, threadId, beforeSeq, limit + 1)
          : this.db.prepare(
              'SELECT payload FROM messages WHERE lobby_id = ? AND room_id = ? ORDER BY seq DESC LIMIT ?',
            ).all(lobbyId, threadId, limit + 1);

    const hasOlder = rows.length > limit;
    const pageRows = (hasOlder ? rows.slice(0, limit) : rows).reverse();
    const messages = parseValidated(pageRows);
    const hasNewer = beforeSeq !== null && maxSeq >= beforeSeq;
    return { messages, total, hasOlder, hasNewer };
  }

  override async clearMessages(lobbyId: string, roomId?: string): Promise<void> {
    await super.clearMessages(lobbyId, roomId);
    if (this.closed) return;
    if (roomId) {
      this.db.prepare('DELETE FROM messages WHERE lobby_id = ? AND room_id = ?').run(lobbyId, roomId);
    } else {
      this.db.prepare('DELETE FROM messages WHERE lobby_id = ?').run(lobbyId);
    }
  }

  override async upsertTask(task: LobbyTask): Promise<void> {
    await super.upsertTask(task);
    if (this.closed) return;
    this.db.prepare(
      `INSERT OR REPLACE INTO tasks(task_id, lobby_id, status, assigned_to, seq, project_id, root_thread_id, child_thread_id, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      task.task_id,
      task.lobby_id,
      task.status,
      task.assigned_to,
      task.seq ?? 0,
      task.project_id ?? null,
      task.root_thread_id ?? null,
      task.child_thread_id ?? null,
      JSON.stringify(task),
    );
  }

  override async deleteTask(lobbyId: string, taskId: string): Promise<boolean> {
    const ok = await super.deleteTask(lobbyId, taskId);
    if (!this.closed && ok) {
      this.db.prepare('DELETE FROM tasks WHERE lobby_id = ? AND task_id = ?').run(lobbyId, taskId);
    }
    return ok;
  }

  override async appendEvent(event: LobbyEvent): Promise<void> {
    await super.appendEvent(event);
    if (this.closed) return;
    this.db.prepare(
      `INSERT OR REPLACE INTO events(event_id, lobby_id, seq, type, actor_id, at, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(event.event_id, event.lobby_id, event.seq, event.type, event.actor_id, event.at, JSON.stringify(event));
  }

  private upsertLobbyRequestRow(lobbyId: string, request: LobbyRequest): void {
    if (this.closed) return;
    const effectiveLobbyId = String(request.context?.lobby_id || lobbyId || 'local');
    this.db.prepare(
      `INSERT OR REPLACE INTO lobby_requests(request_id, lobby_id, status, agent_id, terms_digest, updated_at, project_id, root_thread_id, child_thread_id, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      request.request_id,
      effectiveLobbyId,
      request.status,
      request.agent_id,
      request.terms_digest ?? '',
      request.updated_at || request.created_at || new Date().toISOString(),
      request.project_id ?? null,
      request.root_thread_id ?? null,
      request.child_thread_id ?? null,
      JSON.stringify(request),
    );
  }

  override recordCompanionDecision(request: LobbyRequest, digest: string): 'recorded' | 'duplicate' | 'stale' {
    if (this.closed) throw new Error('Lobby store closed');
    if (!this.isCurrentCompanionRequest(request)) return 'stale';
    // Entries brought over from a JSON store predate the dedicated SQLite table.
    if (this.companionDecisions.has(digest)) return 'duplicate';
    // One conditional insert also serializes concurrent confirmations from other processes.
    const row = this.db.prepare(
      "INSERT OR IGNORE INTO companion_decisions(digest) SELECT ? FROM lobby_requests " +
      "WHERE request_id = ? AND lobby_id = ? AND status IN ('pending','quorum_pending') AND payload = ? RETURNING digest",
    ).get(digest, request.request_id, request.context?.lobby_id, JSON.stringify(request));
    if (row) return 'recorded';
    return this.db.prepare('SELECT digest FROM companion_decisions WHERE digest = ?').get(digest)
      ? 'duplicate' : 'stale';
  }

  override async createLobbyRequest(request: LobbyRequest): Promise<LobbyRequest> {
    const saved = await super.createLobbyRequest(request);
    this.upsertLobbyRequestRow(String(request.context?.lobby_id || 'local'), saved);
    return saved;
  }

  override async updateLobbyRequest(
    lobbyId: string,
    requestId: string,
    patch: Partial<LobbyRequest>,
  ): Promise<LobbyRequest | undefined> {
    const updated = await super.updateLobbyRequest(lobbyId, requestId, patch);
    if (updated) {
      this.upsertLobbyRequestRow(lobbyId, updated);
    }
    return updated;
  }

  /** Indexed query over durable LobbyRequests (including embedded DecisionReceipts). */
  queryLobbyRequests(lobbyId: string, opts: { status?: string; limit?: number } = {}): LobbyRequest[] {
    if (this.closed) return [];
    const limit = Math.max(1, Math.min(500, opts.limit ?? 200));
    const rows = opts.status
      ? this.db
          .prepare(
            'SELECT payload FROM lobby_requests WHERE lobby_id = ? AND status = ? ORDER BY updated_at DESC LIMIT ?',
          )
          .all(lobbyId, opts.status, limit)
      : this.db
          .prepare(
            'SELECT payload FROM lobby_requests WHERE lobby_id = ? ORDER BY updated_at DESC LIMIT ?',
          )
          .all(lobbyId, limit);
    return rows.map((r) => JSON.parse(String(r.payload)) as LobbyRequest);
  }

  /** Import a parsed InMemoryLobbyStore JSON snapshot atomically into SQLite tables + kv_snapshots. */
  importJsonSnapshot(data: Record<string, unknown>): {
    lobbyCount: number;
    requestCount: number;
    taskCount: number;
    messageCount: number;
  } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.hydrateSnapshot(data);
      this.saveSync(true);
      let requestCount = 0;
      let taskCount = 0;
      let messageCount = 0;
      const rawRequests = Array.isArray(data.requests) ? data.requests : [];
      for (const entry of rawRequests) {
        const reqItem = Array.isArray(entry) ? (entry[1] as LobbyRequest | undefined) : (entry as LobbyRequest | undefined);
        if (reqItem && typeof reqItem === 'object' && typeof reqItem.request_id === 'string') {
          this.upsertLobbyRequestRow(String(reqItem.context?.lobby_id || 'local'), reqItem);
          requestCount++;
        }
      }
      const rawLobbies = Array.isArray(data.lobbies) ? data.lobbies : [];
      const conflictInsert = this.db.prepare(
        `INSERT OR REPLACE INTO message_thread_conflicts(
          message_id, lobby_id, indexed_room_id, payload_thread_id, payload_room_id, payload, detected_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const nowIso = new Date().toISOString();
      for (const lobby of rawLobbies as Array<Record<string, unknown>>) {
        const lid = String(lobby.id ?? '');
        if (!lid) continue;
        if (Array.isArray(lobby.messages)) {
          for (const msg of lobby.messages as LobbyMessage[]) {
            if (msg?.message_id) {
              const res = resolveCanonicalMessageThreadId(msg);
              if (res.conflict) {
                const quarantineScope = `${CONFLICT_ROOM_PREFIX}${msg.message_id}`;
                const rawJson = JSON.stringify(msg);
                conflictInsert.run(
                  msg.message_id,
                  lid,
                  res.originalRoomId ?? '',
                  res.originalThreadId ?? '',
                  res.originalRoomId ?? '',
                  rawJson,
                  nowIso,
                );
                this.db.prepare(
                  `INSERT OR REPLACE INTO messages(message_id, lobby_id, room_id, seq, from_agent_id, to_agent_id, content, created_at, payload)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                ).run(
                  msg.message_id,
                  lid,
                  quarantineScope,
                  msg.seq ?? 0,
                  msg.from_agent_id,
                  msg.to_agent_id,
                  msg.content,
                  msg.created_at,
                  rawJson,
                );
                continue;
              }
              const canonical = res.canonicalId;
              const normalizedMsg: LobbyMessage = { ...msg, room_id: canonical, thread_id: canonical };
              this.db.prepare(
                `INSERT OR REPLACE INTO messages(message_id, lobby_id, room_id, seq, from_agent_id, to_agent_id, content, created_at, payload)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              ).run(
                normalizedMsg.message_id,
                lid,
                canonical,
                normalizedMsg.seq ?? 0,
                normalizedMsg.from_agent_id,
                normalizedMsg.to_agent_id,
                normalizedMsg.content,
                normalizedMsg.created_at,
                JSON.stringify(normalizedMsg),
              );
              messageCount++;
            }
          }
        }
        if (Array.isArray(lobby.tasks)) {
          for (const entry of lobby.tasks) {
            const task = (Array.isArray(entry) ? entry[1] : entry) as LobbyTask | undefined;
            if (task && typeof task === 'object' && typeof task.task_id === 'string') {
              this.db.prepare(
                `INSERT OR REPLACE INTO tasks(task_id, lobby_id, status, assigned_to, seq, payload, project_id, root_thread_id, child_thread_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              ).run(
                task.task_id,
                task.lobby_id || lid,
                task.status,
                task.assigned_to ?? '',
                task.seq ?? 0,
                JSON.stringify(task),
                task.project_id ?? null,
                task.root_thread_id ?? null,
                task.child_thread_id ?? null,
              );
              taskCount++;
            }
          }
        }
        if (Array.isArray(lobby.rooms)) {
          for (const entry of lobby.rooms) {
            const room = (Array.isArray(entry) ? entry[1] : entry) as LobbyRoom | undefined;
            if (room && typeof room === 'object' && typeof room.room_id === 'string') {
              this.upsertProjectRoomRow({ ...room, lobby_id: room.lobby_id || lid });
            }
          }
        }
        if (Array.isArray(lobby.events)) {
          for (const ev of lobby.events as LobbyEvent[]) {
            if (ev?.event_id) {
              this.db.prepare(
                `INSERT OR REPLACE INTO events(event_id, lobby_id, seq, type, actor_id, at, payload)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ).run(ev.event_id, ev.lobby_id || lid, ev.seq ?? 0, ev.type, ev.actor_id, ev.at, JSON.stringify(ev));
            }
          }
        }
      }
      // Populate normalized v3 projects, project_members, and project_idempotency_keys tables
      for (const proj of this.projects.values()) {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO projects(project_id, lobby_id, visibility, status, revision, root_thread_id, updated_at, payload)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            proj.project_id,
            proj.lobby_id,
            proj.visibility,
            proj.status,
            proj.revision,
            proj.root_thread_id,
            proj.updated_at,
            JSON.stringify(proj),
          );
        this.syncProjectMembersRows(proj);
      }
      for (const [scopedKey, idemRec] of this.projectIdempotency.entries()) {
        const parts = scopedKey.split('::');
        if (parts.length >= 3) {
          this.db
            .prepare(
              `INSERT OR REPLACE INTO project_idempotency_keys(lobby_id, scope, idempotency_key, resource_id, created_at, payload)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(parts[0], parts[1], parts.slice(2).join('::'), idemRec.projectId, idemRec.createdAt || nowIso, JSON.stringify({ projectId: idemRec.projectId }));
        }
      }
      for (const ci of this.projectContextItems.values()) {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO project_context_items(item_id, project_id, lobby_id, scope, tier, revision, withdrawn_at, updated_at, payload)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(ci.item_id, ci.project_id, ci.lobby_id, ci.scope, ci.tier, ci.revision, ci.withdrawn_at ?? null, ci.updated_at, JSON.stringify(ci));
      }
      this.db.exec('COMMIT');
      return { lobbyCount: rawLobbies.length, requestCount, taskCount, messageCount };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  /** Indexed substring search over lobby messages, optionally scoped to a room. */
  searchMessages(lobbyId: string, query: string, roomId?: string, limit = 50): LobbyMessage[] {
    if (this.closed) return [];
    const like = `%${query.replace(/[%_]/g, '')}%`;
    const rows = roomId
      ? this.db.prepare(
          'SELECT payload FROM messages WHERE lobby_id = ? AND room_id = ? AND content LIKE ? ORDER BY seq DESC LIMIT ?',
        ).all(lobbyId, roomId, like, limit)
      : this.db.prepare(
          'SELECT payload FROM messages WHERE lobby_id = ? AND content LIKE ? ORDER BY seq DESC LIMIT ?',
        ).all(lobbyId, like, limit);
    return rows.map(r => JSON.parse(String(r.payload)) as LobbyMessage).reverse();
  }

  /** Indexed query over durable lobby audit events by optional type. */
  queryEvents(lobbyId: string, opts: { type?: string; limit?: number } = {}): LobbyEvent[] {
    if (this.closed) return [];
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
    const rows = opts.type
      ? this.db.prepare('SELECT payload FROM events WHERE lobby_id = ? AND type = ? ORDER BY seq DESC LIMIT ?').all(lobbyId, opts.type, limit)
      : this.db.prepare('SELECT payload FROM events WHERE lobby_id = ? ORDER BY seq DESC LIMIT ?').all(lobbyId, limit);
    return rows.map(r => JSON.parse(String(r.payload)) as LobbyEvent).reverse();
  }

  /** Public read-only snapshot export for lossless migration count verification. */
  getSnapshot(): Record<string, unknown> {
    const records = this.db.prepare('SELECT digest FROM companion_decisions').all();
    return { ...this.serializeSnapshot(), companionDecisions: [...new Set([
      ...this.companionDecisions, ...records.map(row => String(row.digest)),
    ])] };
  }

  /** Read the active SQLite journal mode (verified as 'wal' in tests). */
  journalMode(): string {
    if (this.closed) return 'closed';
    const row = this.db.prepare('PRAGMA journal_mode').get();
    return String(row?.journal_mode ?? '');
  }

  close(): void {
    if (this.closed) return;
    this.flushPendingWrites();
    this.saveSync(false);
    this.closed = true;
    this.db.close();
  }
}

/**
 * Restores a pre-v3 SQLite backup snapshot atomically, removing any stale WAL/SHM sidecars so
 * the restored v2 database opens cleanly without WAL corruption.
 */
export function restoreSqlitePreV3Backup(sqlitePath: string, backupPath: string): boolean {
  if (!sqlitePath || sqlitePath === ':memory:' || !backupPath || !existsSync(backupPath)) {
    return false;
  }
  // Verify backup SQLite integrity before overwriting active database
  let verifyDb: DatabaseSyncLike | null = null;
  try {
    verifyDb = openDatabaseSync(backupPath);
    const check = verifyDb.prepare('PRAGMA quick_check').get();
    const okVal = String(check?.quick_check ?? '').toLowerCase();
    if (okVal !== 'ok') return false;
  } catch {
    return false;
  } finally {
    try { verifyDb?.close(); } catch { /* ignore */ }
  }
  const tmpRestore = `${sqlitePath}.rollback.${Date.now()}.tmp`;
  copyFileSync(backupPath, tmpRestore);
  try {
    const fd = openSync(tmpRestore, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // best-effort fsync on platforms that disallow r+ fsync
  }
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${sqlitePath}${suffix}`;
    if (existsSync(sidecar)) {
      try {
        rmSync(sidecar, { force: true });
      } catch {
        // best effort
      }
    }
  }
  renameSync(tmpRestore, sqlitePath);
  return true;
}

/**
 * Migrates a legacy JSON `InMemoryLobbyStore` file into a WAL-mode `SqliteLobbyStore`
 * without modifying or deleting the legacy JSON file.
 */
export function migrateJsonLobbyToSqlite(
  jsonPath: string,
  sqlitePath: string,
): { migrated: boolean; lobbyCount: number; requestCount: number } {
  if (!jsonPath || !existsSync(jsonPath) || existsSync(sqlitePath)) {
    return { migrated: false, lobbyCount: 0, requestCount: 0 };
  }
  const raw = readFileSync(jsonPath, 'utf8').trim();
  if (!raw) return { migrated: false, lobbyCount: 0, requestCount: 0 };
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const sqliteStore = new SqliteLobbyStore(sqlitePath);
  try {
    const counts = sqliteStore.importJsonSnapshot(parsed);
    return { migrated: true, ...counts };
  } finally {
    sqliteStore.close();
  }
}

/**
 * Opens a durable SQLite WAL Local LobbyStore by default (auto-migrating from a legacy
 * JSON store file when present), falling back cleanly to JSON `InMemoryLobbyStore` when
 * `preferJson` is set or `node:sqlite` is unavailable.
 */
export function createResilientLocalLobbyStore(options: {
  sqlitePath: string;
  legacyJsonPath?: string;
  preferJson?: boolean;
}): { store: InMemoryLobbyStore; backend: 'sqlite' | 'json'; migratedFromJson: boolean } {
  if (options.preferJson) {
    return {
      store: new InMemoryLobbyStore(options.legacyJsonPath),
      backend: 'json',
      migratedFromJson: false,
    };
  }
  try {
    let migratedFromJson = false;
    if (options.legacyJsonPath && existsSync(options.legacyJsonPath) && !existsSync(options.sqlitePath)) {
      const res = migrateJsonLobbyToSqlite(options.legacyJsonPath, options.sqlitePath);
      migratedFromJson = res.migrated;
    }
    return {
      store: new SqliteLobbyStore(options.sqlitePath),
      backend: 'sqlite',
      migratedFromJson,
    };
  } catch {
    return {
      store: new InMemoryLobbyStore(options.legacyJsonPath),
      backend: 'json',
      migratedFromJson: false,
    };
  }
}

/** Factory selecting SqliteLobbyStore when configured via env or `.sqlite`/`.db` path, else JSON InMemoryLobbyStore. */
export function createLobbyStore(storeFile?: string, mode?: 'json' | 'sqlite'): LobbyStore {
  const effectivePath = storeFile || process.env.AGENT_OS_LOBBY_STORE_FILE?.trim();
  const useSqlite = mode === 'sqlite'
    || process.env.AGENT_OS_LOBBY_STORE?.toLowerCase() === 'sqlite'
    || Boolean(effectivePath && /\.(sqlite|sqlite3|db)$/i.test(effectivePath));
  if (useSqlite) {
    return new SqliteLobbyStore(effectivePath || 'lobby-store.sqlite');
  }
  return new InMemoryLobbyStore(effectivePath);
}
