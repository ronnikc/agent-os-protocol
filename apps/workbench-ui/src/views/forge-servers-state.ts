// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Forge Studio managed-server view state (no DOM / React dependencies, so the Panel suites drive it
 * against a real Panel):
 * - `pruneServerIdentities` drops a cached endpoint identity as soon as its server is no longer
 *   `running` (stopped, exited, failed, stopping) or is gone from `GET /api/forge/servers`, so a
 *   stale `verified_managed_server` label never outlives the process it described;
 * - `startServerPolling` polls the server list with exponential backoff while any server is
 *   `starting` and stops by itself once none is.
 */

export interface ServerStateLike {
  serverId: string;
  state: string;
}

export function hasStartingServer(servers: readonly ServerStateLike[] | undefined | null): boolean {
  return (servers ?? []).some((s) => s.state === 'starting');
}

/** Keeps only identities of servers that are listed and `running`; returns `prev` unchanged when nothing is dropped. */
export function pruneServerIdentities<T>(
  prev: Readonly<Record<string, T>>,
  servers: readonly ServerStateLike[] | undefined | null,
): Record<string, T> {
  const running = new Set((servers ?? []).filter((s) => s.state === 'running').map((s) => s.serverId));
  const keys = Object.keys(prev);
  if (keys.every((k) => running.has(k))) return prev as Record<string, T>;
  const next: Record<string, T> = {};
  for (const k of keys) if (running.has(k)) next[k] = prev[k]!;
  return next;
}

export interface ServerPollingOptions<I extends { servers: readonly ServerStateLike[] }> {
  fetchServers: () => Promise<I>;
  onUpdate: (info: I) => void;
  onError?: (err: unknown) => void;
  /** First delay. Default 1000 ms. */
  initialDelayMs?: number;
  /** Backoff ceiling. Default 10 000 ms. */
  maxDelayMs?: number;
  /** Backoff factor. Default 1.6. */
  factor?: number;
  /** Timer seam (tests). */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface ServerPoller {
  stop: () => void;
  /** Resolves once polling ended (no server starting any more, or `stop()`). */
  done: Promise<void>;
  /** Number of list fetches made so far. */
  readonly polls: number;
  /** Delays scheduled so far (backoff trace). */
  readonly delays: readonly number[];
}

/** Polls while any server is `starting`, with exponential backoff; stops when none is. */
export function startServerPolling<I extends { servers: readonly ServerStateLike[] }>(opts: ServerPollingOptions<I>): ServerPoller {
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const maxDelay = Math.max(1, opts.maxDelayMs ?? 10_000);
  const factor = Math.max(1, opts.factor ?? 1.6);
  let delay = Math.max(1, Math.min(opts.initialDelayMs ?? 1000, maxDelay));
  let stopped = false;
  let handle: unknown;
  let polls = 0;
  const delays: number[] = [];
  let finish: () => void = () => undefined;
  const done = new Promise<void>((res) => {
    finish = res;
  });
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (handle !== undefined) clearTimer(handle);
    finish();
  };
  const schedule = (): void => {
    if (stopped) return;
    delays.push(delay);
    const wait = delay;
    delay = Math.min(maxDelay, Math.round(delay * factor));
    handle = setTimer(() => {
      handle = undefined;
      void tick();
    }, wait);
  };
  const tick = async (): Promise<void> => {
    if (stopped) return;
    polls += 1;
    try {
      const info = await opts.fetchServers();
      if (stopped) return;
      opts.onUpdate(info);
      if (!hasStartingServer(info.servers)) {
        stop();
        return;
      }
    } catch (err) {
      if (stopped) return;
      opts.onError?.(err);
    }
    schedule();
  };
  schedule();
  return {
    stop,
    done,
    get polls() {
      return polls;
    },
    get delays() {
      return delays;
    },
  };
}
