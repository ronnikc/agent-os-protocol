// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 32 (AO-32C) — Per-Turn AbortController + Monotonic Turn Fence,
 * Steering vs. Queued Follow-Ups (Held on Stop), Capped Backoff & Mid-Stream Recovery.
 */

export type TurnAbortOrigin = 'user_stop' | 'provider_abort' | 'timeout';

export interface ActiveTurnHandle {
  turnId: number;
  controller: AbortController;
  signal: AbortSignal;
  startedAtMs: number;
  getAbortOrigin: () => TurnAbortOrigin | null;
}

export interface QueuedTurnMessage {
  seq: number;
  content: string;
  mode: 'steer' | 'queue';
  enqueuedAtMs: number;
}

/**
 * Governs per-turn lifecycle invariants:
 * - Real `AbortController` per turn so Stop cancels the in-flight provider HTTP request immediately.
 * - Monotonic `turnId` fence so a late Stop for turn N can NEVER cancel turn N+1.
 * - Distinguishes `user_stop` from `provider_abort` and `timeout`.
 * - Separates active mid-turn steering (`steer`) from queued next-turn messages (`queue`),
 *   preserving rapid-fire correction order and holding queued messages after Stop until released.
 */
export class TurnLifecycleController {
  private nextTurnId = 1;
  private nextMsgSeq = 1;
  private activeTurn: {
    turnId: number;
    controller: AbortController;
    abortOrigin: TurnAbortOrigin | null;
    acceptsSteer: boolean;
    startedAtMs: number;
  } | null = null;
  private readonly steeringQueue: QueuedTurnMessage[] = [];
  private readonly nextTurnQueue: QueuedTurnMessage[] = [];
  private queueHeldAfterStop = false;

  beginTurn(options?: { acceptsSteer?: boolean }): ActiveTurnHandle {
    const turnId = this.nextTurnId;
    this.nextTurnId += 1;
    const controller = new AbortController();
    const record = {
      turnId,
      controller,
      abortOrigin: null as TurnAbortOrigin | null,
      acceptsSteer: options?.acceptsSteer ?? true,
      startedAtMs: Date.now(),
    };
    this.activeTurn = record;
    return {
      turnId,
      controller,
      signal: controller.signal,
      startedAtMs: record.startedAtMs,
      getAbortOrigin: () => record.abortOrigin,
    };
  }

  finishTurn(turnId: number): void {
    if (this.activeTurn?.turnId === turnId) {
      this.activeTurn = null;
    }
  }

  /**
   * Cancels the active turn. If `targetTurnId` is provided and does not match the current active turn,
   * the late stop is safely ignored (`false`) so it cannot kill a newer turn.
   */
  stopTurn(origin: TurnAbortOrigin = 'user_stop', targetTurnId?: number): boolean {
    if (!this.activeTurn) return false;
    if (targetTurnId !== undefined && this.activeTurn.turnId !== targetTurnId) {
      return false;
    }
    this.activeTurn.abortOrigin = origin;
    if (origin === 'user_stop') {
      this.queueHeldAfterStop = true;
    }
    this.activeTurn.controller.abort(origin);
    return true;
  }

  /**
   * Accepts a rapid-fire user message:
   * - If a turn is running AND `acceptsSteer` is true AND `preferSteer` is true -> goes to mid-turn `steer` queue.
   * - Otherwise falls back cleanly to ordered `nextTurnQueue` (never dropped).
   */
  submitMessage(content: string, options?: { preferSteer?: boolean }): QueuedTurnMessage {
    const preferSteer = options?.preferSteer ?? false;
    const canSteer = Boolean(this.activeTurn && this.activeTurn.acceptsSteer && !this.activeTurn.controller.signal.aborted);
    const mode: 'steer' | 'queue' = preferSteer && canSteer ? 'steer' : 'queue';
    const item: QueuedTurnMessage = {
      seq: this.nextMsgSeq,
      content,
      mode,
      enqueuedAtMs: Date.now(),
    };
    this.nextMsgSeq += 1;
    if (mode === 'steer') {
      this.steeringQueue.push(item);
    } else {
      this.nextTurnQueue.push(item);
    }
    return item;
  }

  drainSteerMessages(): QueuedTurnMessage[] {
    return this.steeringQueue.splice(0, this.steeringQueue.length);
  }

  isQueueOnHold(): boolean {
    return this.queueHeldAfterStop;
  }

  releaseHold(): void {
    this.queueHeldAfterStop = false;
  }

  /** Returns next queued turn message in strict FIFO order, or `undefined` while held after Stop. */
  dequeueNextTurnMessage(): QueuedTurnMessage | undefined {
    if (this.queueHeldAfterStop) return undefined;
    return this.nextTurnQueue.shift();
  }

  peekQueuedMessages(): QueuedTurnMessage[] {
    return [...this.nextTurnQueue];
  }
}

/**
 * Overflow-safe capped exponential backoff with optional deterministic jitter.
 * Caps the exponent at 20 so `2 ** attempt` can never overflow into `Infinity` / `NaN`.
 */
export function computeCappedBackoffMs(
  attempt: number,
  options?: { baseMs?: number; maxMs?: number; jitterRatio?: number; randomFn?: () => number },
): number {
  const baseMs = Math.max(1, options?.baseMs ?? 250);
  const maxMs = Math.max(baseMs, options?.maxMs ?? 30_000);
  const safeAttempt = Math.max(0, Math.min(20, Math.floor(Number.isFinite(attempt) ? attempt : 0)));
  const raw = Math.min(maxMs, baseMs * 2 ** safeAttempt);
  const jitterRatio = Math.max(0, Math.min(0.5, options?.jitterRatio ?? 0));
  if (jitterRatio === 0) return raw;
  const rnd = options?.randomFn ? options.randomFn() : Math.random();
  const delta = raw * jitterRatio * (rnd * 2 - 1);
  return Math.max(1, Math.min(maxMs, Math.round(raw + delta)));
}

/**
 * Inspects a raw JSON chunk delivered inside an HTTP 200 SSE stream for embedded provider errors
 * (OpenAI `error`, Anthropic `type: "error"`, Gemini `error` / `finishReason: "SAFETY"`).
 */
export function detectEmbeddedStreamChunkError(chunk: unknown): string | null {
  if (!chunk || typeof chunk !== 'object') return null;
  const obj = chunk as Record<string, unknown>;
  if (obj.type === 'error') {
    const errObj = obj.error as Record<string, unknown> | undefined;
    return String(errObj?.message ?? obj.message ?? 'Provider stream error chunk');
  }
  if (obj.error && typeof obj.error === 'object') {
    const errObj = obj.error as Record<string, unknown>;
    return String(errObj.message ?? JSON.stringify(errObj));
  }
  if (typeof obj.error === 'string' && obj.error.trim()) {
    return obj.error;
  }
  return null;
}

/**
 * Streams text chunks from a resumable provider factory, catching mid-stream drops and embedded
 * SSE error chunks, retrying with capped backoff, and slicing away any already-emitted prefix
 * on reconnect so the caller NEVER receives duplicated answer text.
 */
export async function* streamWithMidAnswerRecovery(input: {
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  signal?: AbortSignal;
  openStream: (attempt: number, receivedSoFar: string, signal?: AbortSignal) => AsyncIterable<string | { error: string }>;
  /** Optional best-effort capture hook fired ONLY when an earlier attempt failed and a retry completed cleanly. */
  onRetryResolved?: (info: { attempts: number; lastError: string; recoveredOutput: string }) => void;
}): AsyncGenerator<{ text: string; resumed: boolean; attempt: number }> {
  const maxRetries = Math.max(0, input.maxRetries ?? 2);
  let accumulated = '';
  let lastError = '';

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (input.signal?.aborted) {
      throw new Error(`STREAM_ABORTED:${String(input.signal.reason ?? 'user_stop')}`);
    }
    try {
      let attemptBuffer = '';
      for await (const item of input.openStream(attempt, accumulated, input.signal)) {
        if (input.signal?.aborted) {
          throw new Error(`STREAM_ABORTED:${String(input.signal.reason ?? 'user_stop')}`);
        }
        const embeddedErr = detectEmbeddedStreamChunkError(item);
        if (embeddedErr) {
          throw new Error(`STREAM_CHUNK_ERROR:${embeddedErr}`);
        }
        const chunk = typeof item === 'string' ? item : '';
        if (!chunk) continue;

        attemptBuffer += chunk;
        // Deduplicate any replayed prefix on reconnect
        if (attempt > 0 && accumulated.length > 0) {
          if (accumulated.startsWith(attemptBuffer)) {
            continue;
          }
          if (attemptBuffer.startsWith(accumulated)) {
            const delta = attemptBuffer.slice(accumulated.length);
            if (delta) {
              accumulated += delta;
              yield { text: delta, resumed: true, attempt };
            }
            continue;
          }
        }
        accumulated += chunk;
        yield { text: chunk, resumed: attempt > 0, attempt };
      }
      if (attempt > 0 && lastError && input.onRetryResolved) {
        try {
          input.onRetryResolved({ attempts: attempt + 1, lastError, recoveredOutput: accumulated });
        } catch {
          // capture hook is strictly best-effort
        }
      }
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = msg;
      if (msg.startsWith('STREAM_ABORTED:') || attempt >= maxRetries) {
        throw err;
      }
      const delayMs = computeCappedBackoffMs(attempt, {
        baseMs: input.baseBackoffMs ?? 10,
        maxMs: input.maxBackoffMs ?? 200,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
