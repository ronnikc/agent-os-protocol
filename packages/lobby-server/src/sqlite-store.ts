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

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import {
  DEFAULT_ROOM_ID,
  type LobbyEvent,
  type LobbyMessage,
  type LobbyRequest,
  type LobbyTask,
} from '@agent-os-protocol/protocol-core';
import {
  CONFLICT_ROOM_PREFIX,
  InMemoryLobbyStore,
  resolveCanonicalMessageThreadId,
  type LobbyStore,
  type ThreadMessagePageResult,
  type ThreadMessageStats,
} from './store.js';

interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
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
  private closed = false;

  constructor(dbPath: string) {
    super(dbPath, true);
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = openDatabaseSync(dbPath);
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
    this.loadFromSqlite();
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
  }

  protected override saveSync(required = false): void {
    if (this.closed) return;
    try {
      const data = this.serializeSnapshot();
      // Keep messages/tasks/events compact inside the snapshot (they live in indexed tables too).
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
    }
    return ok;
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
      `INSERT OR REPLACE INTO tasks(task_id, lobby_id, status, assigned_to, seq, payload)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(task.task_id, task.lobby_id, task.status, task.assigned_to, task.seq ?? 0, JSON.stringify(task));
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
      `INSERT OR REPLACE INTO lobby_requests(request_id, lobby_id, status, agent_id, terms_digest, updated_at, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      request.request_id,
      effectiveLobbyId,
      request.status,
      request.agent_id,
      request.terms_digest ?? '',
      request.updated_at || request.created_at || new Date().toISOString(),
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
                `INSERT OR REPLACE INTO tasks(task_id, lobby_id, status, assigned_to, seq, payload)
                 VALUES (?, ?, ?, ?, ?, ?)`,
              ).run(
                task.task_id,
                task.lobby_id || lid,
                task.status,
                task.assigned_to ?? '',
                task.seq ?? 0,
                JSON.stringify(task),
              );
              taskCount++;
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
