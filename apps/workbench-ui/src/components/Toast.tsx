// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Minimal accessible Workbench toast (`toast.error` / `toast.success` / `toast.info`).
 *
 * - No dependency: a tiny module-level store plus one `<Toaster />` mounted once at the app root,
 *   outside any inert/modal region so notices stay reachable and announced.
 * - Errors render in an `role="alert"` (`aria-live="assertive"`) region; other notices in a
 *   `role="status"` (`aria-live="polite"`) region. Every toast has a keyboard-reachable Dismiss.
 * - Identical consecutive messages are de-duplicated (a failing poll does not stack toasts).
 *   Errors stay until dismissed or replaced (max 4 visible); other notices auto-dismiss after 6 s.
 */

import { useEffect, useState } from 'react';

export type ToastKind = 'error' | 'success' | 'info';

export interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

const MAX_VISIBLE = 4;
const AUTO_DISMISS_MS = 6_000;

let items: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<(items: ToastItem[]) => void>();
const timers = new Map<number, number>();

function emit(): void {
  for (const l of listeners) l(items);
}

function dismiss(id: number): void {
  const t = timers.get(id);
  if (t !== undefined) {
    window.clearTimeout(t);
    timers.delete(id);
  }
  const before = items.length;
  items = items.filter((i) => i.id !== id);
  if (items.length !== before) emit();
}

function push(kind: ToastKind, raw: unknown): number {
  const message = (typeof raw === 'string' ? raw : String(raw ?? '')).trim().slice(0, 500) || 'Something went wrong.';
  const dup = items.find((i) => i.kind === kind && i.message === message);
  if (dup) return dup.id;
  const item: ToastItem = { id: nextId++, kind, message };
  items = [...items, item];
  while (items.length > MAX_VISIBLE) {
    const dropped = items[0];
    items = items.slice(1);
    const t = timers.get(dropped.id);
    if (t !== undefined) window.clearTimeout(t);
    timers.delete(dropped.id);
  }
  if (kind !== 'error' && typeof window !== 'undefined') {
    timers.set(item.id, window.setTimeout(() => dismiss(item.id), AUTO_DISMISS_MS));
  }
  emit();
  return item.id;
}

export const toast = {
  error: (message: unknown) => push('error', message),
  success: (message: unknown) => push('success', message),
  info: (message: unknown) => push('info', message),
  dismiss,
};

const STYLES: Record<ToastKind, { background: string; borderColor: string; color: string }> = {
  error: { background: 'var(--wb-surface)', borderColor: 'var(--wb-danger)', color: 'var(--wb-text)' },
  success: { background: 'var(--wb-surface)', borderColor: 'var(--wb-success)', color: 'var(--wb-text)' },
  info: { background: 'var(--wb-surface)', borderColor: 'var(--wb-border-strong)', color: 'var(--wb-text)' },
};

function ToastList({ list }: { list: ToastItem[] }) {
  return (
    <>
      {list.map((t) => (
        <div
          key={t.id}
          className="pointer-events-auto flex items-start justify-between gap-3 rounded-lg border-l-4 border px-3 py-2 text-xs shadow-lg"
          style={STYLES[t.kind]}
        >
          <span>
            <span className="sr-only">{t.kind === 'error' ? 'Error: ' : t.kind === 'success' ? 'Success: ' : 'Notice: '}</span>
            {t.message}
          </span>
          <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" onClick={() => dismiss(t.id)} aria-label={`Dismiss: ${t.message.slice(0, 60)}`}>
            Dismiss
          </button>
        </div>
      ))}
    </>
  );
}

/** Mount once at the app root. */
export function Toaster() {
  const [list, setList] = useState<ToastItem[]>(items);
  useEffect(() => {
    listeners.add(setList);
    setList(items);
    return () => {
      listeners.delete(setList);
    };
  }, []);
  const errors = list.filter((t) => t.kind === 'error');
  const notices = list.filter((t) => t.kind !== 'error');
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-[min(28rem,calc(100vw-2rem))] flex-col gap-2" data-testid="wb-toaster">
      <div role="alert" aria-live="assertive" aria-atomic="false" className="flex flex-col gap-2">
        <ToastList list={errors} />
      </div>
      <div role="status" aria-live="polite" aria-atomic="false" className="flex flex-col gap-2">
        <ToastList list={notices} />
      </div>
    </div>
  );
}
