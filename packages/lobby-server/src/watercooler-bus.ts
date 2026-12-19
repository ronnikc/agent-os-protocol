// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agentic Watercooler — Ambient Insight Bus with Live ACL Revocation
 * (Phase 37 / Sprint 37.4.0 / AO-37D).
 *
 * - Compact signed `InsightBeacon` events (`max 280 chars`, `informationalOnly: true`).
 * - Strict room ACL isolation (`WATERCOOLER_ACL_ISOLATED`): live membership is verified at
 *   indexing, search/retrieval, cached recall, live subscription delivery, reconnection,
 *   AND immediately prior to finalizing delivery of an already in-flight message.
 * - Budget-capped top-K fuzzy recall (`<= 400 tokens/turn`).
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const WATERCOOLER_ACL_ISOLATED_CODE = 'WATERCOOLER_ACL_ISOLATED' as const;
export const WATERCOOLER_MAX_SUMMARY_CHARS = 280;
export const WATERCOOLER_MAX_TOKENS_PER_TURN = 400;

export interface InsightBeacon {
  beaconId: string;
  lobbyId: string;
  roomId: string;
  authorId: string;
  summary: string;
  tags: string[];
  informationalOnly: true;
  createdAt: string;
  signature: string;
}

export interface WatercoolerSubscription {
  memberId: string;
  roomId: string;
  onBeacon: (beacon: InsightBeacon) => void | Promise<void>;
  onRevoked?: (roomId: string) => void;
}

export class WatercoolerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 403,
  ) {
    super(message);
    this.name = 'WatercoolerError';
  }
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export class WatercoolerBus {
  private readonly signingSecret: string;
  private readonly members = new Map<string, Set<string>>(); // roomId -> Set<memberId>
  private readonly beacons: InsightBeacon[] = [];
  private readonly recallCache = new Map<string, InsightBeacon[]>(); // `${roomId}:${memberId}` -> cached beacons
  private readonly subscriptions = new Map<string, Set<WatercoolerSubscription>>();
  /** Optional async delivery hook (used to test revocation of an already in-flight delivery). */
  private readonly beforeDeliverHook?: (beacon: InsightBeacon, memberId: string) => Promise<void> | void;

  constructor(options: {
    signingSecret?: string;
    beforeDeliverHook?: (beacon: InsightBeacon, memberId: string) => Promise<void> | void;
  } = {}) {
    this.signingSecret = options.signingSecret ?? randomUUID();
    this.beforeDeliverHook = options.beforeDeliverHook;
  }

  private sign(fields: Omit<InsightBeacon, 'signature'>): string {
    const payload = JSON.stringify({
      beaconId: fields.beaconId,
      lobbyId: fields.lobbyId,
      roomId: fields.roomId,
      authorId: fields.authorId,
      summary: fields.summary,
      tags: fields.tags,
      createdAt: fields.createdAt,
    });
    return createHmac('sha256', this.signingSecret).update(payload).digest('hex');
  }

  verifyBeaconSignature(beacon: InsightBeacon): boolean {
    const { signature, ...rest } = beacon;
    const expected = this.sign(rest);
    const a = Buffer.from(signature, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  grantMembership(roomId: string, memberId: string): void {
    let set = this.members.get(roomId);
    if (!set) {
      set = new Set();
      this.members.set(roomId, set);
    }
    set.add(memberId);
  }

  /**
   * Immediately revokes a member from `roomId`, invalidates their cached recall, drops active
   * subscriptions, and causes any already in-flight deliveries to abort prior to completion.
   */
  revokeMembership(roomId: string, memberId: string): void {
    this.members.get(roomId)?.delete(memberId);
    this.recallCache.delete(`${roomId}:${memberId}`);
    const subs = this.subscriptions.get(roomId);
    if (subs) {
      for (const s of [...subs]) {
        if (s.memberId === memberId) {
          subs.delete(s);
          try {
            s.onRevoked?.(roomId);
          } catch {
            // best effort notification
          }
        }
      }
    }
  }

  isMember(roomId: string, memberId: string): boolean {
    return this.members.get(roomId)?.has(memberId) === true;
  }

  private assertMember(roomId: string, memberId: string, action: string): void {
    if (!this.isMember(roomId, memberId)) {
      throw new WatercoolerError(
        WATERCOOLER_ACL_ISOLATED_CODE,
        `Member '${memberId}' is not authorized for Watercooler room '${roomId}' (${action}).`,
        403,
      );
    }
  }

  subscribe(sub: WatercoolerSubscription): () => void {
    this.assertMember(sub.roomId, sub.memberId, 'subscribe');
    let set = this.subscriptions.get(sub.roomId);
    if (!set) {
      set = new Set();
      this.subscriptions.set(sub.roomId, set);
    }
    set.add(sub);
    return () => set!.delete(sub);
  }

  /** Reconnects a member to a room — fails closed if membership was revoked. */
  reconnect(sub: WatercoolerSubscription): () => void {
    this.assertMember(sub.roomId, sub.memberId, 'reconnect');
    return this.subscribe(sub);
  }

  /**
   * Publishes a compact signed `InsightBeacon` (`max 280 chars`) and delivers it to currently
   * authorized subscribers. Membership is re-checked immediately before each subscriber callback
   * finishes so revoking a reviewer mid-flight drops the in-flight message cleanly.
   */
  async publishBeacon(input: {
    lobbyId: string;
    roomId: string;
    authorId: string;
    summary: string;
    tags: readonly string[];
  }): Promise<{ beacon: InsightBeacon; deliveredTo: string[]; droppedRevoked: string[] }> {
    this.assertMember(input.roomId, input.authorId, 'publish');
    const summary = String(input.summary ?? '').trim();
    if (!summary || summary.length > WATERCOOLER_MAX_SUMMARY_CHARS) {
      throw new WatercoolerError(
        'WATERCOOLER_INVALID_BEACON',
        `Beacon summary must be 1..${WATERCOOLER_MAX_SUMMARY_CHARS} characters.`,
        400,
      );
    }
    const tags = [...new Set(input.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, 12);
    const base: Omit<InsightBeacon, 'signature'> = {
      beaconId: `wb_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      lobbyId: input.lobbyId,
      roomId: input.roomId,
      authorId: input.authorId,
      summary,
      tags,
      informationalOnly: true,
      createdAt: new Date().toISOString(),
    };
    const beacon: InsightBeacon = { ...base, signature: this.sign(base) };
    this.beacons.unshift(beacon);
    if (this.beacons.length > 2000) this.beacons.length = 2000;

    // Invalidate room caches so stale recalls are never reused.
    for (const key of [...this.recallCache.keys()]) {
      if (key.startsWith(`${input.roomId}:`)) this.recallCache.delete(key);
    }

    const deliveredTo: string[] = [];
    const droppedRevoked: string[] = [];
    const subs = [...(this.subscriptions.get(input.roomId) ?? [])];
    for (const sub of subs) {
      if (!this.isMember(input.roomId, sub.memberId)) {
        droppedRevoked.push(sub.memberId);
        continue;
      }
      if (this.beforeDeliverHook) {
        await this.beforeDeliverHook(beacon, sub.memberId);
      }
      // Critical in-flight ACL check: re-verify live membership right before delivering!
      if (!this.isMember(input.roomId, sub.memberId)) {
        droppedRevoked.push(sub.memberId);
        continue;
      }
      await sub.onBeacon(beacon);
      deliveredTo.push(sub.memberId);
    }
    return { beacon, deliveredTo, droppedRevoked };
  }

  /**
   * Budget-capped fuzzy top-K recall (`<= 400 tokens/turn`). Checks live ACL before consulting
   * cache or returning results.
   */
  recallBeacons(input: {
    roomId: string;
    memberId: string;
    query: string;
    maxTokens?: number;
    limit?: number;
  }): InsightBeacon[] {
    this.assertMember(input.roomId, input.memberId, 'recall');
    const maxTokens = Math.min(WATERCOOLER_MAX_TOKENS_PER_TURN, Math.max(1, input.maxTokens ?? WATERCOOLER_MAX_TOKENS_PER_TURN));
    const limit = Math.max(1, Math.min(50, input.limit ?? 10));
    const cacheKey = `${input.roomId}:${input.memberId}`;
    const qTerms = input.query.toLowerCase().split(/\s+/).filter(Boolean);

    const eligible = this.recallCache.get(cacheKey) ?? this.beacons.filter((b) => b.roomId === input.roomId);
    this.recallCache.set(cacheKey, eligible);

    const scored = eligible
      .map((b) => {
        const hay = `${b.summary} ${b.tags.join(' ')}`.toLowerCase();
        const hits = qTerms.length === 0 ? 1 : qTerms.reduce((n, t) => n + (hay.includes(t) ? 1 : 0), 0);
        return { beacon: b, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits);

    const out: InsightBeacon[] = [];
    let usedTokens = 0;
    for (const { beacon } of scored) {
      if (out.length >= limit) break;
      const cost = estimateTokens(`${beacon.summary} ${beacon.tags.join(' ')}`);
      if (usedTokens + cost > maxTokens) continue;
      usedTokens += cost;
      out.push(beacon);
    }
    return out;
  }

  /** R-23 paginated listing filtered strictly to rooms the caller is currently a member of. */
  listBeacons(input: {
    lobbyId: string;
    memberId: string;
    roomId?: string;
    page?: number;
    pageSize?: number;
  }): { data: InsightBeacon[]; total: number; page: number; page_size: number } {
    if (input.roomId) this.assertMember(input.roomId, input.memberId, 'list');
    const page = Math.max(1, input.page ?? 1);
    const pageSize = Math.max(1, Math.min(200, input.pageSize ?? 50));
    const visible = this.beacons.filter(
      (b) => b.lobbyId === input.lobbyId && (!input.roomId || b.roomId === input.roomId) && this.isMember(b.roomId, input.memberId),
    );
    const start = (page - 1) * pageSize;
    return {
      data: visible.slice(start, start + pageSize),
      total: visible.length,
      page,
      page_size: pageSize,
    };
  }
}
