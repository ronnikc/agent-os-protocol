// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Everything the relay keeps on disk: which wallet key belongs to which agent app, and hashes of the access tokens.
// There is no column for a payment, an amount, an account, a merchant or a limit. Keep it that way.

import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export interface Connection { id: string; wallet: string; client: string; host: string; created: number; seen: number; expires: number }
export interface Tokens { access: string; refresh: string }

export const ACCESS_MS = 15 * 60_000;
export const UNUSED_MS = 90 * 86_400_000;
/** The answer with the new tokens can get lost. The app may then use the previous refresh token once more. */
const GRACE_MS = 60_000;
const DAY_MS = 86_400_000;

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const secret = () => randomBytes(32).toString('base64url');

export class RelayStore {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly now: () => number) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, redirects TEXT NOT NULL, created INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY, wallet TEXT NOT NULL UNIQUE, client TEXT NOT NULL, host TEXT NOT NULL,
        created INTEGER NOT NULL, seen INTEGER NOT NULL, expires INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS tokens (
        hash TEXT PRIMARY KEY, connection TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, expires INTEGER NOT NULL, replaced INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE INDEX IF NOT EXISTS token_connection ON tokens(connection);`);
  }

  addClient(id: string, redirects: string[]): void {
    this.db.prepare('INSERT INTO clients (id, redirects, created) VALUES (?, ?, ?)').run(id, JSON.stringify(redirects), this.now());
  }

  clientRedirects(id: string): string[] | undefined {
    const row = this.db.prepare('SELECT redirects FROM clients WHERE id = ?').get(id) as { redirects: string } | undefined;
    return row && JSON.parse(row.redirects);
  }

  /** `expires` is the end date that the owner chose, or 0. */
  addConnection(wallet: string, client: string, host: string, expires: number): Connection {
    const time = this.now();
    const row = { id: secret(), wallet, client, host, created: time, seen: time, expires };
    this.db.prepare('INSERT INTO connections (id, wallet, client, host, created, seen, expires) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, wallet, client, host, time, time, expires);
    return row;
  }

  private read(column: 'id' | 'wallet', value: string): Connection | undefined {
    const row = this.db.prepare(`SELECT * FROM connections WHERE ${column} = ?`).get(value) as unknown as Connection | undefined;
    return row && this.isOver(row) ? undefined : row;
  }

  private isOver = (c: Connection) => (c.expires > 0 && c.expires <= this.now()) || c.seen + UNUSED_MS <= this.now();
  byId = (id: string) => this.read('id', id);
  byWallet = (key: string) => this.read('wallet', key);

  touch(c: Connection): void {
    if (this.now() - c.seen > DAY_MS / 24) this.db.prepare('UPDATE connections SET seen = ? WHERE id = ?').run(this.now(), c.id);
  }

  setExpiry(id: string, expires: number): void {
    this.db.prepare('UPDATE connections SET expires = ? WHERE id = ?').run(expires, id);
  }

  /** The tokens go with it. */
  remove(id: string): void {
    this.db.prepare('DELETE FROM connections WHERE id = ?').run(id);
  }

  issue(connection: string): Tokens {
    const tokens = { access: secret(), refresh: secret() };
    const add = this.db.prepare('INSERT INTO tokens (hash, connection, kind, expires) VALUES (?, ?, ?, ?)');
    add.run(sha256(tokens.access), connection, 'access', this.now() + ACCESS_MS);
    add.run(sha256(tokens.refresh), connection, 'refresh', this.now() + UNUSED_MS);
    return tokens;
  }

  authenticate(token: string): Connection | undefined {
    const row = this.db.prepare("SELECT connection, expires FROM tokens WHERE hash = ? AND kind = 'access'").get(sha256(token)) as
      { connection: string; expires: number } | undefined;
    return row && row.expires > this.now() ? this.byId(row.connection) : undefined;
  }

  /** Each refresh token works once. A second use means that somebody copied it, so the connection ends. */
  refresh(token: string, client: string): { tokens?: Tokens; stolen?: Connection } {
    const row = this.db.prepare("SELECT connection, expires, replaced FROM tokens WHERE hash = ? AND kind = 'refresh'").get(sha256(token)) as
      { connection: string; expires: number; replaced: number } | undefined;
    const connection = row && this.byId(row.connection);
    if (!row || !connection || connection.client !== client || row.expires <= this.now()) return {};
    if (row.replaced && row.replaced + GRACE_MS <= this.now()) return { stolen: connection };
    if (!row.replaced) this.db.prepare('UPDATE tokens SET replaced = ? WHERE hash = ?').run(this.now(), sha256(token));
    this.touch(connection);
    return { tokens: this.issue(connection.id) };
  }

  /** Returns the connections that ended. */
  sweep(): Connection[] {
    const time = this.now();
    const over = (this.db.prepare('SELECT * FROM connections').all() as unknown as Connection[]).filter(this.isOver);
    for (const c of over) this.remove(c.id);
    this.db.prepare('DELETE FROM tokens WHERE expires <= ?').run(time);
    this.db.prepare('DELETE FROM clients WHERE created <= ? AND id NOT IN (SELECT client FROM connections)').run(time - UNUSED_MS);
    return over;
  }

  close(): void { this.db.close(); }
}

/** Counts events per key in a fixed window. It is kept in memory only. */
export class Limiter {
  private counts = new Map<string, { until: number; count: number }>();
  constructor(private readonly max: number, private readonly window: number, private readonly now: () => number) {}

  isFull(key: string): boolean {
    const entry = this.counts.get(key);
    return Boolean(entry && entry.until > this.now() && entry.count >= this.max);
  }

  /** Returns false when there were too many. */
  hit(key: string): boolean {
    const entry = this.counts.get(key);
    if (!entry || entry.until <= this.now()) {
      this.counts.set(key, { until: this.now() + this.window, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.max;
  }

  sweep(): void {
    for (const [key, entry] of this.counts) if (entry.until <= this.now()) this.counts.delete(key);
  }
}
