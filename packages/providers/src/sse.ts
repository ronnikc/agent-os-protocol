// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Minimal Server-Sent-Events reader. Both the OpenAI- and Anthropic-compatible streaming APIs
 * emit `data: <payload>` lines; this yields each payload string (the caller parses JSON and
 * handles sentinels like `[DONE]`). Uses the reader API so it works against any web
 * ReadableStream (Node's global `fetch` and an injected fake `new Response(...)` alike).
 */
export async function* readSseData(
  body: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // When a signal is supplied, an abort cancels the pending read (even if the underlying stream
  // never errors by itself) and ends iteration; the caller checks `signal.aborted`.
  let onAbort: (() => void) | undefined;
  const aborted = signal
    ? new Promise<{ done: true; value: undefined }>((resolve) => {
        onAbort = () => resolve({ done: true, value: undefined });
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      })
    : undefined;
  try {
    for (;;) {
      const { done, value } = aborted ? await Promise.race([reader.read(), aborted]) : await reader.read();
      if (done) {
        if (signal?.aborted) await reader.cancel().catch(() => undefined);
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (line.startsWith('data:')) yield line.slice(5).trim();
      }
    }
    if (signal?.aborted) return;
    const tail = buffer.replace(/\r$/, '');
    if (tail.startsWith('data:')) yield tail.slice(5).trim();
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}
