// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Signed Outbound Event Webhooks (`@agent-os/lobby-server`).
 *
 * Delivers SSRF-guarded, cryptographically signed JSON webhook notifications
 * (`request.decided`, `loop.checkpoint`, `handoff.reviewed`, `task.completed`)
 * to external agent kits and downstream services with bounded retries and audit history.
 */

import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { validateDecisionHookUrl } from './decision-hooks.js';

export type OutboundWebhookEventType =
  | 'request.decided'
  | 'loop.checkpoint'
  | 'handoff.reviewed'
  | 'task.completed';

export interface OutboundWebhookTarget {
  id?: string;
  url: string;
  /** Optional shared HMAC-SHA256 signing secret (`X-Agent-OS-Signature-256`). */
  secret?: string;
  /** Optional Ed25519 private key (`X-Agent-OS-Signature-Ed25519`). */
  signingKey?: KeyObject | string;
  /** Optional event filter; omit or pass empty array to subscribe to all events. */
  events?: OutboundWebhookEventType[];
  /** Allow non-loopback `https://` targets (default: `false`, loopback-only SSRF guard). */
  allowRemote?: boolean;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface OutboundWebhookDeliveryRecord {
  deliveryId: string;
  targetId: string;
  url: string;
  event: OutboundWebhookEventType;
  attempts: number;
  status: 'delivered' | 'failed';
  httpStatus?: number;
  error?: string;
  at: string;
}

export function signOutboundWebhookHmac(secret: string, timestampSec: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`, 'utf8').digest('hex')}`;
}

export function verifyOutboundWebhookHmac(
  secret: string,
  timestampSec: string,
  signatureHeader: string,
  rawBody: string,
  options: { nowSec?: number; maxSkewSec?: number } = {},
): boolean {
  if (!secret || !timestampSec || !signatureHeader) return false;
  const ts = Number(timestampSec);
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkew = options.maxSkewSec ?? 300;
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > maxSkew) return false;
  const expected = signOutboundWebhookHmac(secret, timestampSec, rawBody);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader.trim(), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyOutboundWebhookEd25519(
  publicKey: KeyObject | string,
  timestampSec: string,
  signatureHeader: string,
  rawBody: string,
): boolean {
  if (!timestampSec || !signatureHeader) return false;
  try {
    const keyObj = typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey;
    return cryptoVerify(
      null,
      Buffer.from(`${timestampSec}.${rawBody}`, 'utf8'),
      keyObj,
      Buffer.from(signatureHeader.trim(), 'base64url'),
    );
  } catch {
    return false;
  }
}

interface NormalizedTarget {
  id: string;
  url: string;
  secret?: string;
  signingKey?: KeyObject;
  events: Set<OutboundWebhookEventType>;
  timeoutMs: number;
  maxRetries: number;
}

export class OutboundWebhookDispatcher {
  private readonly targets: NormalizedTarget[] = [];
  private readonly deliveries: OutboundWebhookDeliveryRecord[] = [];
  private readonly fetchImpl: typeof fetch;
  private readonly retryDelayMs: number;

  constructor(
    targets: OutboundWebhookTarget[] = [],
    options: { fetchFn?: typeof fetch; retryDelayMs?: number } = {},
  ) {
    this.fetchImpl = options.fetchFn ?? fetch;
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? 150);
    for (const target of targets) {
      this.addTarget(target);
    }
  }

  addTarget(target: OutboundWebhookTarget): void {
    const checked = validateDecisionHookUrl(target.url, { allowRemote: target.allowRemote });
    if (!checked.ok) {
      throw new Error(checked.error);
    }
    const signingKey = target.signingKey
      ? typeof target.signingKey === 'string'
        ? createPrivateKey(target.signingKey)
        : target.signingKey
      : undefined;
    this.targets.push({
      id: target.id || `wh_${randomUUID().slice(0, 8)}`,
      url: checked.url.href,
      secret: target.secret?.trim() || undefined,
      signingKey,
      events: new Set(target.events ?? []),
      timeoutMs: Math.max(500, Math.min(target.timeoutMs ?? 5_000, 30_000)),
      maxRetries: Math.max(0, Math.min(target.maxRetries ?? 2, 5)),
    });
  }

  hasTargets(): boolean {
    return this.targets.length > 0;
  }

  listDeliveries(limit = 50): OutboundWebhookDeliveryRecord[] {
    return this.deliveries.slice(0, Math.max(1, Math.min(limit, 200))).map((d) => ({ ...d }));
  }

  async dispatch(
    event: OutboundWebhookEventType,
    payload: Record<string, unknown>,
  ): Promise<OutboundWebhookDeliveryRecord[]> {
    const matching = this.targets.filter((t) => t.events.size === 0 || t.events.has(event));
    const results: OutboundWebhookDeliveryRecord[] = [];

    for (const target of matching) {
      const deliveryId = randomUUID();
      const tsSec = String(Math.floor(Date.now() / 1000));
      const envelope = {
        delivery_id: deliveryId,
        event,
        timestamp: new Date().toISOString(),
        data: payload,
      };
      const rawBody = JSON.stringify(envelope);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Agent-OS-Event': event,
        'X-Agent-OS-Delivery': deliveryId,
        'X-Agent-OS-Timestamp': tsSec,
      };
      if (target.secret) {
        headers['X-Agent-OS-Signature-256'] = signOutboundWebhookHmac(target.secret, tsSec, rawBody);
      }
      if (target.signingKey) {
        headers['X-Agent-OS-Signature-Ed25519'] = cryptoSign(
          null,
          Buffer.from(`${tsSec}.${rawBody}`, 'utf8'),
          target.signingKey,
        ).toString('base64url');
      }

      let attempts = 0;
      let delivered = false;
      let lastStatus: number | undefined;
      let lastError: string | undefined;

      for (let i = 0; i <= target.maxRetries; i++) {
        attempts += 1;
        try {
          const res = await this.fetchImpl(target.url, {
            method: 'POST',
            headers,
            body: rawBody,
            redirect: 'error',
            signal: AbortSignal.timeout(target.timeoutMs),
          });
          lastStatus = res.status;
          await res.body?.cancel().catch(() => {});
          if (res.ok) {
            delivered = true;
            lastError = undefined;
            break;
          }
          lastError = `HTTP ${res.status}`;
          if (res.status >= 400 && res.status < 500) break; // Do not retry client rejections
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
        if (i < target.maxRetries && this.retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.retryDelayMs * (i + 1)));
        }
      }

      const rec: OutboundWebhookDeliveryRecord = {
        deliveryId,
        targetId: target.id,
        url: target.url,
        event,
        attempts,
        status: delivered ? 'delivered' : 'failed',
        ...(lastStatus !== undefined ? { httpStatus: lastStatus } : {}),
        ...(lastError ? { error: lastError } : {}),
        at: new Date().toISOString(),
      };
      this.deliveries.unshift(rec);
      if (this.deliveries.length > 200) this.deliveries.length = 200;
      results.push(rec);
    }

    return results;
  }
}

export function resolveOutboundWebhookFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): OutboundWebhookDispatcher | undefined {
  const rawUrl = (env.AGENT_OS_OUTBOUND_WEBHOOK_URL ?? '').trim();
  if (!rawUrl) return undefined;
  const allowRemote =
    env.AGENT_OS_OUTBOUND_WEBHOOK_ALLOW_REMOTE === '1' ||
    env.AGENT_OS_OUTBOUND_WEBHOOK_ALLOW_REMOTE === 'true';
  const secret = (env.AGENT_OS_OUTBOUND_WEBHOOK_SECRET ?? '').trim() || undefined;
  return new OutboundWebhookDispatcher([
    {
      id: 'env-default',
      url: rawUrl,
      secret,
      allowRemote,
    },
  ]);
}
