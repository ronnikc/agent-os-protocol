// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agentic Watercooler stream (Sprint 37.4.0 / AO-37D).
 *
 * - Independent load / error state: a 403 (`WATERCOOLER_ACL_ISOLATED`) or any other failure is
 *   shown inline in this panel only and never blanks the surrounding view.
 * - Switching room reloads only the beacons; stale responses are discarded (AbortController +
 *   request id) so a slow answer for the previous room can never overwrite the current one.
 * - The live region is `aria-live="polite"`; the Pause Stream control stops polling AND silences
 *   the live region. Polling is cleaned up on unmount, room change and pause.
 * - Beacons are informational only; they never trigger actions.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  extractErrorMessage,
  getWatercoolerContext,
  listWatercoolerBeacons,
  listWatercoolerRooms,
  pinWatercoolerBeacon,
  unwrapWatercoolerPage,
  type InsightBeaconView,
  type WatercoolerContextView,
  type WatercoolerRoomView,
} from '../api';

const POLL_MS = 8_000;

function parseErr(err: unknown): string {
  const maybe = err as { response?: { data?: { error?: string } }; message?: string };
  return maybe?.response?.data?.error ?? extractErrorMessage(err);
}

function isAbort(err: unknown): boolean {
  return (err as { name?: string })?.name === 'AbortError';
}

const errorStyle = {
  background: 'var(--wb-danger-bg)',
  borderColor: 'var(--wb-danger)',
  color: 'var(--wb-text)',
} as const;

export function WatercoolerPanel() {
  const [context, setContext] = useState<WatercoolerContextView | null>(null);
  const [rooms, setRooms] = useState<WatercoolerRoomView[]>([]);
  const [selectedRoom, setSelectedRoom] = useState('');
  const [beacons, setBeacons] = useState<InsightBeaconView[]>([]);
  const [total, setTotal] = useState(0);
  const [query, setQuery] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [streamPaused, setStreamPaused] = useState(false);
  const [summary, setSummary] = useState('');
  const [tags, setTags] = useState('');

  const requestSeq = useRef(0);
  const inflight = useRef<AbortController | null>(null);

  // ── context + rooms (once) ──────────────────────────────────────────────
  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const ctx = await getWatercoolerContext(ctrl.signal);
        if (ctrl.signal.aborted) return;
        setContext(ctx);
        if (!ctx.lobbyId) {
          setError('No lobby is active yet. Connect to a lobby to use the Watercooler.');
          setLoading(false);
          return;
        }
        const list = unwrapWatercoolerPage<WatercoolerRoomView>(await listWatercoolerRooms(ctx.lobbyId, ctrl.signal));
        if (ctrl.signal.aborted) return;
        setRooms(list);
        setSelectedRoom((prev) => (prev && list.some((r) => r.roomId === prev) ? prev : list[0]?.roomId ?? ''));
        if (list.length === 0) setLoading(false);
      } catch (err) {
        if (isAbort(err) || ctrl.signal.aborted) return;
        setError(parseErr(err));
        setLoading(false);
      }
    })();
    return () => ctrl.abort();
  }, []);

  // ── beacons for the selected room (stale-response guarded) ──────────────
  const loadBeacons = useCallback(
    async (opts: { quiet?: boolean } = {}) => {
      const lobbyId = context?.lobbyId;
      if (!lobbyId || !selectedRoom) return;
      inflight.current?.abort();
      const ctrl = new AbortController();
      inflight.current = ctrl;
      const seq = ++requestSeq.current;
      if (!opts.quiet) setLoading(true);
      try {
        const res = await listWatercoolerBeacons(lobbyId, selectedRoom, appliedQuery, 1, 20, ctrl.signal);
        if (seq !== requestSeq.current) return;
        setBeacons(unwrapWatercoolerPage<InsightBeaconView>(res));
        setTotal(typeof res.total === 'number' ? res.total : 0);
        setError(null);
      } catch (err) {
        if (isAbort(err) || seq !== requestSeq.current) return;
        // Keep the panel usable; show the error inline only (e.g. 403 WATERCOOLER_ACL_ISOLATED).
        setBeacons([]);
        setTotal(0);
        setError(parseErr(err));
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [context?.lobbyId, selectedRoom, appliedQuery],
  );

  useEffect(() => {
    void loadBeacons();
    return () => inflight.current?.abort();
  }, [loadBeacons]);

  useEffect(() => {
    if (streamPaused || !context?.lobbyId || !selectedRoom) return;
    const id = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void loadBeacons({ quiet: true });
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [streamPaused, context?.lobbyId, selectedRoom, loadBeacons]);

  const currentRoom = rooms.find((r) => r.roomId === selectedRoom);
  const canPublish = Boolean(currentRoom?.canPublish);

  const handlePin = async (e: React.FormEvent) => {
    e.preventDefault();
    const lobbyId = context?.lobbyId;
    const text = summary.trim();
    if (!lobbyId || !selectedRoom || !text) return;
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const res = await pinWatercoolerBeacon(lobbyId, {
        roomId: selectedRoom,
        summary: text,
        tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
      });
      setSummary('');
      setStatus(`Pinned signed beacon ${res.beacon.beaconId} to #${selectedRoom}.`);
      await loadBeacons({ quiet: true });
    } catch (err) {
      setError(parseErr(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="wb-panel rounded-xl border p-4" aria-labelledby="watercooler-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="watercooler-heading" className="text-sm font-semibold">
          Agentic Watercooler (Signed Insight Beacons)
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          {context && (
            <span className="wb-muted font-mono text-[11px]">
              {context.mode === 'swarm' ? 'Swarm lobby' : 'Local lobby'}
            </span>
          )}
          <label className="flex items-center gap-1.5 text-xs">
            <span className="wb-muted text-[11px]">Room</span>
            <select
              aria-label="Watercooler room scope"
              value={selectedRoom}
              disabled={rooms.length === 0}
              onChange={(e) => {
                setSelectedRoom(e.target.value);
                setStatus(null);
              }}
              className="wb-panel-alt rounded border px-2 py-1 text-xs"
            >
              {rooms.length === 0 && <option value="">No rooms available</option>}
              {rooms.map((room) => (
                <option key={room.roomId} value={room.roomId}>
                  #{room.roomId}
                  {room.canPublish ? '' : ' (read only)'}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="wb-btn text-xs"
            aria-pressed={streamPaused}
            onClick={() => setStreamPaused((p) => !p)}
          >
            {streamPaused ? 'Resume Stream' : 'Pause Stream'}
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="mt-3 flex items-start justify-between gap-2 rounded border px-3 py-2 text-xs" style={errorStyle}>
          <span>{error}</span>
          <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}
      {status && (
        <p role="status" className="wb-muted mt-2 text-xs">
          {status}
        </p>
      )}

      <form
        className="mt-3 flex flex-wrap items-end gap-2 text-xs"
        onSubmit={(e) => {
          e.preventDefault();
          setAppliedQuery(query.trim());
        }}
      >
        <label className="flex min-w-[200px] flex-1 flex-col gap-1">
          <span className="wb-muted text-[11px]">Recall (top-K, ≤ 400 tokens)</span>
          <input
            type="search"
            maxLength={280}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search beacons in this room…"
            className="wb-panel-alt rounded border px-2.5 py-1.5 text-xs"
          />
        </label>
        <button type="submit" className="wb-btn text-xs" disabled={loading || !selectedRoom}>
          Recall
        </button>
        {appliedQuery && (
          <button
            type="button"
            className="wb-btn text-xs"
            onClick={() => {
              setQuery('');
              setAppliedQuery('');
            }}
          >
            Clear
          </button>
        )}
      </form>

      <form onSubmit={(e) => void handlePin(e)} className="mt-3 flex flex-wrap items-end gap-2 text-xs">
        <label className="flex min-w-[220px] flex-1 flex-col gap-1">
          <span className="wb-muted text-[11px]">Beacon summary (max 280 chars, informational only)</span>
          <input
            type="text"
            maxLength={280}
            required
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            placeholder="Share compact cross-worktree insight…"
            className="wb-panel-alt rounded border px-2.5 py-1.5 text-xs"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="wb-muted text-[11px]">Tags (module, symbol or domain; comma-separated)</span>
          <input
            type="text"
            value={tags}
            onChange={(e) => setTags(e.target.value)}
            placeholder="policy, scheduler"
            className="wb-panel-alt w-48 rounded border px-2 py-1.5 font-mono text-xs"
          />
        </label>
        <button
          type="submit"
          className="wb-btn wb-btn-primary text-xs"
          disabled={saving || loading || !canPublish}
          title={canPublish ? undefined : 'You can read but not publish in this room.'}
        >
          Pin Beacon
        </button>
      </form>

      <p className="wb-muted mt-3 text-[11px]">
        {appliedQuery ? `Top ${beacons.length} recalled for “${appliedQuery}”` : `${total} beacon${total === 1 ? '' : 's'} in #${selectedRoom || '—'}`}
        {streamPaused ? ' · stream paused' : ''}
      </p>
      <ul aria-live={streamPaused ? 'off' : 'polite'} aria-atomic="false" aria-busy={loading} className="mt-2 space-y-2">
        {beacons.length === 0 ? (
          <li className="wb-muted py-3 text-xs">
            {loading ? 'Loading Watercooler beacons…' : selectedRoom ? `No beacons in #${selectedRoom} yet.` : 'Select a room.'}
          </li>
        ) : (
          beacons.map((b) => (
            <li key={b.beaconId} className="wb-panel-alt rounded-lg border p-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[11px]">
                  #{b.roomId} · {b.authorId}
                </span>
                <span className="wb-muted font-mono text-[11px]" title={`Signed by ${b.signer?.keyId ?? 'unknown key'}`}>
                  informational only · {b.signer?.keyId?.slice(8, 18) ?? b.signature.slice(0, 10)}
                </span>
              </div>
              <p className="mt-1">{b.summary}</p>
              {b.tags.length > 0 && <div className="wb-muted mt-1 font-mono text-[11px]">[{b.tags.join(', ')}]</div>}
            </li>
          ))
        )}
      </ul>
    </section>
  );
}
