// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 57 / Sprint 57.0.2 (`V9-09`, `V9-11`) — Desktop Async Collaboration Controls
 * & Side-by-Side Sandboxed Rich Artifact/Media Preview Component.
 *
 * Security invariants:
 * - Zero inline `style=` attributes, zero `dangerouslySetInnerHTML`, zero remote subresources.
 * - Untrusted HTML renders ONLY inside `<iframe sandbox="" referrerPolicy="no-referrer" srcDoc={...} />`
 *   using server-sanitized HTML (`?variant=preview`).
 * - Saved/Pinned thread state is strictly independent of Follow/Mentions/Mute notifications.
 * - Unsupported or oversized formats degrade cleanly to Safe Download (`?download=1`).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, Bookmark, Download, Eye, Search, X } from 'lucide-react';
import { fetchJson, operatorHeaders } from '../api';

export interface DesktopAttachmentMeta {
  attachment_id: string;
  thread_id: string;
  turn_id: string | null;
  file_name: string;
  mime_type: string;
  byte_length: number;
  sha256: string;
  preview_kind: 'markdown' | 'html' | 'pdf' | 'image' | 'audio' | 'video' | 'unsupported';
  supports_inline_preview: boolean;
  supports_range: boolean;
  safe_download_only: boolean;
  has_thumbnail: boolean;
  created_by: string;
  created_at: string;
}

export interface DesktopReactionSummary {
  emoji: string;
  count: number;
  reacted_by_me: boolean;
}

export interface DesktopSearchHit {
  turn_id: string;
  thread_id: string;
  thread_title: string;
  author_id: string;
  snippet: string;
  created_at: string;
}

export interface DesktopMentionItem {
  mention_id: string;
  thread_id: string;
  thread_title: string;
  turn_id: string;
  mentioned_principal: string;
  author_id: string;
  snippet: string;
  created_at: string;
  notification_mode: 'follow' | 'mentions_only' | 'mute';
  muted: boolean;
}

export interface DesktopSavedThreadItem {
  thread_id: string;
  title: string;
  archived: boolean;
  saved_at: string;
  notification_mode: 'follow' | 'mentions_only' | 'mute';
}

export function useDesktopThreadCollaboration(threadId: string) {
  const [savedThreads, setSavedThreads] = useState<DesktopSavedThreadItem[]>([]);
  const [mentions, setMentions] = useState<DesktopMentionItem[]>([]);
  const [notificationMode, setNotificationMode] = useState<'follow' | 'mentions_only' | 'mute'>('follow');
  const [reactionsByTurn, setReactionsByTurn] = useState<Record<string, DesktopReactionSummary[]>>({});
  const [attachments, setAttachments] = useState<DesktopAttachmentMeta[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<DesktopSearchHit[] | null>(null);
  const [searchTotal, setSearchTotal] = useState(0);

  const isSaved = savedThreads.some((s) => s.thread_id === threadId);

  const refreshCollaboration = useCallback(async () => {
    const enc = encodeURIComponent(threadId);
    const [savedRes, mentionsRes, prefsRes, reactRes, attRes] = await Promise.all([
      fetchJson<{ saved_threads?: DesktopSavedThreadItem[] }>('/api/workbench/collaboration/saved-threads').catch(() => ({ saved_threads: [] })),
      fetchJson<{ mentions?: DesktopMentionItem[] }>('/api/workbench/collaboration/mentions').catch(() => ({ mentions: [] })),
      fetchJson<{ preferences?: Array<{ thread_id: string; mode: 'follow' | 'mentions_only' | 'mute' }> }>('/api/workbench/collaboration/notifications').catch(() => ({ preferences: [] })),
      fetchJson<{ by_turn?: Record<string, DesktopReactionSummary[]> }>(`/api/workbench/threads/${enc}/reactions`).catch(() => ({ by_turn: {} })),
      fetchJson<{ attachments?: DesktopAttachmentMeta[] }>(`/api/workbench/threads/${enc}/attachments`).catch(() => ({ attachments: [] })),
    ]);
    setSavedThreads(Array.isArray(savedRes.saved_threads) ? savedRes.saved_threads : []);
    setMentions(Array.isArray(mentionsRes.mentions) ? mentionsRes.mentions : []);
    const pref = (prefsRes.preferences ?? []).find((p) => p.thread_id === threadId);
    setNotificationMode(pref?.mode ?? 'follow');
    setReactionsByTurn(reactRes.by_turn ?? {});
    setAttachments(Array.isArray(attRes.attachments) ? attRes.attachments : []);
  }, [threadId]);

  useEffect(() => {
    void refreshCollaboration();
  }, [refreshCollaboration]);

  const toggleSaved = useCallback(async () => {
    const enc = encodeURIComponent(threadId);
    await fetchJson(`/api/workbench/threads/${enc}/saved`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ saved: !isSaved }),
    });
    await refreshCollaboration();
  }, [threadId, isSaved, refreshCollaboration]);

  const updateNotificationMode = useCallback(
    async (mode: 'follow' | 'mentions_only' | 'mute') => {
      const enc = encodeURIComponent(threadId);
      await fetchJson(`/api/workbench/threads/${enc}/notifications`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      setNotificationMode(mode);
      await refreshCollaboration();
    },
    [threadId, refreshCollaboration],
  );

  const toggleReaction = useCallback(
    async (turnId: string, emoji: string) => {
      const existing = (reactionsByTurn[turnId] ?? []).find((r) => r.emoji === emoji && r.reacted_by_me);
      const encT = encodeURIComponent(threadId);
      const encM = encodeURIComponent(turnId);
      const res = await fetchJson<{ reactions?: DesktopReactionSummary[] }>(
        `/api/workbench/threads/${encT}/turns/${encM}/reactions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ emoji, action: existing ? 'remove' : 'add' }),
        },
      );
      setReactionsByTurn((prev) => ({ ...prev, [turnId]: res.reactions ?? [] }));
    },
    [threadId, reactionsByTurn],
  );

  const runMessageSearch = useCallback(async (q: string) => {
    setSearchQuery(q);
    const trimmed = q.trim();
    if (!trimmed) {
      setSearchHits(null);
      setSearchTotal(0);
      return;
    }
    const res = await fetchJson<{ total?: number; hits?: DesktopSearchHit[] }>(
      `/api/workbench/collaboration/search?q=${encodeURIComponent(trimmed)}&limit=25`,
    ).catch(() => ({ total: 0, hits: [] }));
    setSearchTotal(Number(res.total ?? 0));
    setSearchHits(Array.isArray(res.hits) ? res.hits : []);
  }, []);

  return {
    savedThreads,
    mentions,
    notificationMode,
    isSaved,
    reactionsByTurn,
    attachments,
    searchQuery,
    searchHits,
    searchTotal,
    refreshCollaboration,
    toggleSaved,
    updateNotificationMode,
    toggleReaction,
    runMessageSearch,
  };
}

export function DesktopCollaborationToolbar(props: {
  threadId: string;
  isSaved: boolean;
  notificationMode: 'follow' | 'mentions_only' | 'mute';
  savedThreads: DesktopSavedThreadItem[];
  mentions: DesktopMentionItem[];
  searchQuery: string;
  searchHits: DesktopSearchHit[] | null;
  searchTotal: number;
  attachments: DesktopAttachmentMeta[];
  activeAttachmentId: string | null;
  onToggleSaved: () => void;
  onChangeNotificationMode: (mode: 'follow' | 'mentions_only' | 'mute') => void;
  onSearch: (q: string) => void;
  onSelectThread: (tid: string) => void;
  onOpenPreview: (att: DesktopAttachmentMeta) => void;
}) {
  const [drawer, setDrawer] = useState<'none' | 'saved' | 'mentions'>('none');
  const [draftQ, setDraftQ] = useState(props.searchQuery);

  return (
    <div className="space-y-2" data-testid="desktop-collab-toolbar">
      <div className="wb-panel-alt flex flex-wrap items-center gap-2 rounded-lg border p-2 text-xs">
        <button
          type="button"
          className="wb-btn min-h-[34px] text-xs"
          aria-pressed={props.isSaved}
          onClick={props.onToggleSaved}
          data-testid="desktop-thread-pin-btn"
        >
          <Bookmark size={12} aria-hidden="true" />
          {props.isSaved ? 'Saved / Pinned' : 'Save Thread'}
        </button>

        <label className="flex items-center gap-1.5 text-xs">
          <Bell size={12} aria-hidden="true" />
          <span className="sr-only">Thread notification preference</span>
          <select
            aria-label="Thread notification preference"
            className="wb-input min-h-[34px] text-xs"
            value={props.notificationMode}
            onChange={(e) => props.onChangeNotificationMode(e.target.value as 'follow' | 'mentions_only' | 'mute')}
            data-testid="desktop-thread-notif-select"
          >
            <option value="follow">Follow</option>
            <option value="mentions_only">Mentions only</option>
            <option value="mute">Mute</option>
          </select>
        </label>

        <button
          type="button"
          className="wb-btn min-h-[34px] text-xs"
          aria-expanded={drawer === 'saved'}
          onClick={() => setDrawer((d) => (d === 'saved' ? 'none' : 'saved'))}
          data-testid="desktop-saved-threads-btn"
        >
          Saved ({props.savedThreads.length})
        </button>

        <button
          type="button"
          className="wb-btn min-h-[34px] text-xs"
          aria-expanded={drawer === 'mentions'}
          onClick={() => setDrawer((d) => (d === 'mentions' ? 'none' : 'mentions'))}
          data-testid="desktop-mentions-btn"
        >
          Mentions ({props.mentions.length})
        </button>

        <form
          className="flex flex-1 min-w-[160px] items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            props.onSearch(draftQ);
          }}
        >
          <input
            type="search"
            value={draftQ}
            onChange={(e) => setDraftQ(e.target.value)}
            placeholder="Search authorized messages…"
            aria-label="Search authorized thread messages"
            className="wb-input min-h-[34px] w-full text-xs"
            data-testid="desktop-collab-search-input"
          />
          <button type="submit" className="wb-btn min-h-[34px] text-xs" data-testid="desktop-collab-search-btn">
            <Search size={12} aria-hidden="true" />
            Search
          </button>
        </form>
      </div>

      {props.attachments.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="desktop-attachments-bar">
          <span className="wb-muted">Artifacts:</span>
          {props.attachments.map((att) => (
            <button
              key={att.attachment_id}
              type="button"
              className="wb-btn min-h-[32px] text-xs"
              aria-pressed={props.activeAttachmentId === att.attachment_id}
              onClick={() => props.onOpenPreview(att)}
              data-testid={`desktop-preview-btn-${att.attachment_id}`}
            >
              <Eye size={12} aria-hidden="true" />
              {att.file_name} ({att.preview_kind})
            </button>
          ))}
        </div>
      )}

      {drawer === 'saved' && (
        <div className="wb-panel-alt rounded-lg border p-2.5 text-xs space-y-1.5" data-testid="desktop-saved-threads-panel">
          <div className="font-semibold">Saved Threads (independent of follow/mute)</div>
          {props.savedThreads.length === 0 ? (
            <p className="wb-muted">No saved threads yet.</p>
          ) : (
            props.savedThreads.map((s) => (
              <div key={s.thread_id} className="flex items-center justify-between gap-2">
                <button type="button" className="wb-btn min-h-[30px] text-xs" onClick={() => props.onSelectThread(s.thread_id)}>
                  {s.title}
                </button>
                <span className="wb-badge">{s.notification_mode}</span>
              </div>
            ))
          )}
        </div>
      )}

      {drawer === 'mentions' && (
        <div className="wb-panel-alt rounded-lg border p-2.5 text-xs space-y-1.5" data-testid="desktop-mentions-panel">
          <div className="font-semibold">Scoped Mentions</div>
          {props.mentions.length === 0 ? (
            <p className="wb-muted">No mentions across authorized threads.</p>
          ) : (
            props.mentions.map((m) => (
              <div key={m.mention_id} className="wb-panel rounded border p-2">
                <div className="flex items-center justify-between gap-2">
                  <strong>{m.thread_title}</strong>
                  <span className="wb-badge">{m.notification_mode}</span>
                </div>
                <p className="wb-muted mt-1">{m.snippet}</p>
              </div>
            ))
          )}
        </div>
      )}

      {props.searchHits !== null && (
        <div className="wb-panel-alt rounded-lg border p-2.5 text-xs space-y-1.5" data-testid="desktop-collab-search-results">
          <div className="flex items-center justify-between gap-2">
            <strong>Search results ({props.searchTotal})</strong>
            <button type="button" className="wb-btn min-h-[28px] text-[11px]" onClick={() => { setDraftQ(''); props.onSearch(''); }}>
              Clear
            </button>
          </div>
          {props.searchHits.length === 0 ? (
            <p className="wb-muted">No matches in authorized threads.</p>
          ) : (
            props.searchHits.map((hit) => (
              <div key={hit.turn_id} className="wb-panel rounded border p-2">
                <div className="font-medium">{hit.thread_title} · {hit.author_id}</div>
                <p className="wb-muted mt-0.5">{hit.snippet}</p>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

export function DesktopArtifactPreviewPane(props: {
  threadId: string;
  attachment: DesktopAttachmentMeta;
  onClose: () => void;
}) {
  const { threadId, attachment, onClose } = props;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const blobUrlRef = useRef<string | null>(null);

  const contentUrl = `/api/workbench/threads/${encodeURIComponent(threadId)}/attachments/${encodeURIComponent(attachment.attachment_id)}/content`;

  useEffect(() => {
    let active = true;
    const revokePrev = () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
    revokePrev();
    setBlobUrl(null);
    setTextContent(null);
    setError(null);

    if (attachment.safe_download_only || attachment.preview_kind === 'unsupported') {
      setLoading(false);
      return () => { active = false; revokePrev(); };
    }

    setLoading(true);
    const targetUrl = attachment.preview_kind === 'html' ? `${contentUrl}?variant=preview` : contentUrl;
    void fetch(targetUrl, { credentials: 'same-origin', headers: operatorHeaders(targetUrl) })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Preview unavailable (${res.status}).`);
        if (attachment.preview_kind === 'markdown' || attachment.preview_kind === 'html') {
          const txt = await res.text();
          if (active) setTextContent(txt);
        } else {
          const blob = await res.blob();
          const obj = URL.createObjectURL(blob);
          if (!active) {
            URL.revokeObjectURL(obj);
            return;
          }
          blobUrlRef.current = obj;
          setBlobUrl(obj);
        }
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Preview failed.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      revokePrev();
    };
  }, [contentUrl, attachment.attachment_id, attachment.preview_kind, attachment.safe_download_only]);

  const handleSafeDownload = useCallback(async () => {
    const dlUrl = `${contentUrl}?download=1`;
    try {
      const res = await fetch(dlUrl, { credentials: 'same-origin', headers: operatorHeaders(dlUrl) });
      if (!res.ok) throw new Error(`Download unavailable (${res.status}).`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = attachment.file_name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    }
  }, [contentUrl, attachment.file_name]);

  return (
    <aside className="p57-preview-pane text-xs" aria-label={`Artifact preview: ${attachment.file_name}`} data-testid="desktop-artifact-preview-pane">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <strong className="block truncate">{attachment.file_name}</strong>
          <span className="wb-muted font-mono text-[10px]">{attachment.mime_type} · {attachment.byte_length} bytes</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleSafeDownload()}
            className="wb-btn min-h-[32px] text-xs"
            data-testid="desktop-preview-safe-download"
          >
            <Download size={12} aria-hidden="true" />
            Safe Download
          </button>
          <button type="button" className="wb-btn min-h-[32px]" aria-label="Close artifact preview" onClick={onClose} data-testid="desktop-preview-close">
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      {loading && <p role="status" className="wb-muted">Loading isolated preview…</p>}
      {error && <p role="alert" className="wb-alert wb-alert-danger">{error}</p>}

      {!loading && !error && attachment.safe_download_only && (
        <div className="wb-panel rounded-lg border p-3" data-testid="desktop-preview-fallback">
          <p className="font-medium">Inline preview disabled for this format or size.</p>
          <p className="wb-muted mt-1">Use <strong>Safe Download</strong> above to inspect this file locally.</p>
        </div>
      )}

      {!loading && !error && !attachment.safe_download_only && attachment.preview_kind === 'markdown' && (
        <pre className="p57-preview-markdown" data-testid="desktop-preview-markdown">{textContent ?? ''}</pre>
      )}

      {!loading && !error && !attachment.safe_download_only && attachment.preview_kind === 'html' && (
        <iframe
          className="p57-preview-iframe"
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={textContent ?? ''}
          title={`Sandboxed HTML preview of ${attachment.file_name}`}
          data-testid="desktop-preview-html-iframe"
        />
      )}

      {!loading && !error && !attachment.safe_download_only && attachment.preview_kind === 'image' && blobUrl && (
        <img className="p57-preview-media" src={blobUrl} alt={attachment.file_name} data-testid="desktop-preview-image" />
      )}

      {!loading && !error && !attachment.safe_download_only && attachment.preview_kind === 'pdf' && blobUrl && (
        <iframe className="p57-preview-iframe" src={blobUrl} title={`PDF preview of ${attachment.file_name}`} data-testid="desktop-preview-pdf" />
      )}

      {!loading && !error && !attachment.safe_download_only && attachment.preview_kind === 'audio' && blobUrl && (
        <audio className="p57-preview-audio" controls src={blobUrl} data-testid="desktop-preview-audio" />
      )}

      {!loading && !error && !attachment.safe_download_only && attachment.preview_kind === 'video' && blobUrl && (
        <video className="p57-preview-media" controls src={blobUrl} data-testid="desktop-preview-video" />
      )}
    </aside>
  );
}
