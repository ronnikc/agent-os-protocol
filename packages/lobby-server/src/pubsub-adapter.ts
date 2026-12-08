// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Multi-Instance Lobby Pub/Sub WebSocket Fanout Adapter
 * (`@agent-os/lobby-server` — Phase 16 / AO-16C).
 *
 * Broadcasts lobby messages, approvals, and presence updates across horizontally scaled
 * Lobby pods without echo loops (`originPodId` filtering). Includes an in-memory bus for
 * local/CI tests and an SSRF-guarded Upstash Redis REST adapter for cloud deployments.
 */

export interface LobbyPubSubEnvelope {
  channel: string;
  originPodId: string;
  eventType: string;
  lobbyId: string;
  payload: Record<string, unknown>;
  publishedAt: string;
}

export type PubSubMessageHandler = (envelope: LobbyPubSubEnvelope) => void | Promise<void>;

export interface LobbyPubSubAdapter {
  readonly podId: string;
  publish(envelope: Omit<LobbyPubSubEnvelope, 'originPodId' | 'publishedAt'>): Promise<void>;
  subscribe(channel: string, handler: PubSubMessageHandler): () => void;
  close(): Promise<void>;
}

/**
 * Shared in-process pub-sub bus connecting multiple simulated Lobby pod adapters.
 */
export class InMemoryPubSubBus {
  private readonly listeners = new Map<string, Set<{ podId: string; handler: PubSubMessageHandler }>>();

  register(channel: string, podId: string, handler: PubSubMessageHandler): () => void {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    const entry = { podId, handler };
    set.add(entry);
    return () => {
      set?.delete(entry);
    };
  }

  async dispatch(envelope: LobbyPubSubEnvelope): Promise<void> {
    const set = this.listeners.get(envelope.channel);
    if (!set) return;
    for (const entry of set) {
      // Never echo back to the publishing pod
      if (entry.podId === envelope.originPodId) continue;
      await entry.handler(structuredClone(envelope));
    }
  }
}

export class InMemoryPubSubAdapter implements LobbyPubSubAdapter {
  private readonly unsubs: Array<() => void> = [];

  constructor(
    readonly podId: string,
    private readonly bus: InMemoryPubSubBus,
  ) {}

  async publish(envelope: Omit<LobbyPubSubEnvelope, 'originPodId' | 'publishedAt'>): Promise<void> {
    await this.bus.dispatch({
      ...envelope,
      originPodId: this.podId,
      publishedAt: new Date().toISOString(),
    });
  }

  subscribe(channel: string, handler: PubSubMessageHandler): () => void {
    const unsub = this.bus.register(channel, this.podId, handler);
    this.unsubs.push(unsub);
    return unsub;
  }

  async close(): Promise<void> {
    for (const u of this.unsubs.splice(0)) u();
  }
}

const PRIVATE_HOST_RE =
  /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1|.*\.local)$/i;

export function validatePubSubEndpointUrl(
  rawUrl: string,
  options?: { allowLoopback?: boolean },
): { ok: true; url: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: `Invalid pub-sub URL: ${rawUrl}` };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  if (parsed.protocol !== 'https:' && !(options?.allowLoopback && parsed.protocol === 'http:' && isLoopback)) {
    return { ok: false, error: 'Pub-sub endpoint must use HTTPS.' };
  }
  if (PRIVATE_HOST_RE.test(host) && !(options?.allowLoopback && isLoopback)) {
    return { ok: false, error: `SSRF guard blocked private/metadata pub-sub host: ${host}` };
  }
  return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
}

/**
 * Zero-dependency Upstash Redis REST Pub/Sub publisher (SSRF-guarded HTTPS).
 */
export class UpstashRestPubSubPublisher {
  private readonly baseUrl: string;

  constructor(
    readonly podId: string,
    opts: { restUrl: string; restToken: string; allowLoopback?: boolean; fetchImpl?: typeof fetch },
  ) {
    const checked = validatePubSubEndpointUrl(opts.restUrl, { allowLoopback: opts.allowLoopback });
    if (!checked.ok) {
      throw new Error(checked.error);
    }
    this.baseUrl = checked.url;
    this.token = opts.restToken;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  async publish(envelope: Omit<LobbyPubSubEnvelope, 'originPodId' | 'publishedAt'>): Promise<{ ok: boolean; status: number }> {
    const full: LobbyPubSubEnvelope = {
      ...envelope,
      originPodId: this.podId,
      publishedAt: new Date().toISOString(),
    };
    const res = await this.fetchImpl(`${this.baseUrl}/publish/${encodeURIComponent(envelope.channel)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(full),
      signal: AbortSignal.timeout(5_000),
    });
    return { ok: res.ok, status: res.status };
  }
}
