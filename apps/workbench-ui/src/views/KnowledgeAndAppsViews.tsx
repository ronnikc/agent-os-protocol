// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Native Knowledge, Skills, Local Apps & Agent Runtime Views — zero-orphan ports of classic panel tabs:
 * - Living Memory v3 & Zero-Python RAG Knowledge Base (memory.js, memory-inspector.js, kb.js)
 * - Skills Studio (skills.js)
 * - Local Apps Hub & Signed Marketplace Packs (apps.js, marketplace-browser.js)
 * - Local Agent Process Runtime & Logs (agents.js)
 */

import { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Box,
  Brain,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { extractErrorMessage, fetchJson } from '../api';

// ── 1. Living Memory v3 & Knowledge Base v2 ──────────────────────────────────────────────

interface MemoryEntry {
  id: string;
  title?: string;
  content?: string;
  text?: string;
  scope?: string;
  pinned?: boolean;
  confidence?: number;
}

interface KbDoc {
  id?: string;
  title?: string;
  source?: string;
  chunks?: number;
  createdAt?: string;
}

export function MemoryAndKbView() {
  const [memStats, setMemStats] = useState<Record<string, unknown> | null>(null);
  const [memQuery, setMemQuery] = useState('');
  const [memResults, setMemResults] = useState<MemoryEntry[]>([]);
  const [contradictions, setContradictions] = useState<Array<{ id?: string; summary?: string }>>([]);
  const [newMemoryText, setNewMemoryText] = useState('');

  const [kbDocs, setKbDocs] = useState<KbDoc[]>([]);
  const [kbQuery, setKbQuery] = useState('');
  const [kbHits, setKbHits] = useState<Array<{ title?: string; citation?: string; content?: string; snippet?: string; score?: number }>>([]);
  const [kbTitle, setKbTitle] = useState('');
  const [kbBody, setKbBody] = useState('');

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [statsRes, searchRes, contraRes, kbRes] = await Promise.all([
        fetchJson<Record<string, unknown>>('/api/memory/v3/stats').catch(() => null),
        fetchJson<{
          memories?: Array<MemoryEntry | { entry?: MemoryEntry; score?: number }>;
          entries?: MemoryEntry[];
          results?: MemoryEntry[];
        }>(`/api/memory/v3/search?q=${encodeURIComponent(memQuery)}`).catch(() => ({ memories: [], entries: [], results: [] })),
        fetchJson<{ contradictions?: Array<{ id?: string; summary?: string }> }>('/api/memory/v3/contradictions').catch(() => ({ contradictions: [] })),
        fetchJson<{ documents?: KbDoc[] }>('/api/kb/v2/documents').catch(() => ({ documents: [] })),
      ]);
      setMemStats(statsRes);
      const rawMemories = Array.isArray(searchRes.memories)
        ? searchRes.memories
        : Array.isArray(searchRes.entries)
          ? searchRes.entries
          : Array.isArray(searchRes.results)
            ? searchRes.results
            : [];
      const normalizedMemories: MemoryEntry[] = rawMemories
        .map((item) => {
          const unwrapped = item && typeof item === 'object' && 'entry' in item && item.entry ? item.entry : (item as MemoryEntry);
          return unwrapped;
        })
        .filter((m): m is MemoryEntry => Boolean(m && (m.id || m.title || m.content || m.text)));
      setMemResults(normalizedMemories);
      setContradictions(Array.isArray(contraRes.contradictions) ? contraRes.contradictions : []);
      setKbDocs(Array.isArray(kbRes.documents) ? kbRes.documents : []);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [memQuery]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const addMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMemoryText.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const content = newMemoryText.trim();
      const firstLine = content.split(/\r?\n/)[0]?.trim() || content;
      const title = firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
      await fetchJson('/api/memory/v3/entries', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, content, scope: 'workspace', kind: 'fact' }),
      });
      setNewMemoryText('');
      setNotice('Saved memory note (isolated from base model weights).');
      await refresh();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const forgetMemory = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await fetchJson('/api/memory/v3/forget', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      setNotice(`Removed memory entry ${id}.`);
      await refresh();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const queryKb = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kbQuery.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetchJson<{
        hits?: Array<{ title?: string; citation?: string; content?: string; snippet?: string; score?: number }>;
        results?: Array<{ title?: string; citation?: string; content?: string; snippet?: string; score?: number }>;
      }>(`/api/kb/v2/query?q=${encodeURIComponent(kbQuery.trim())}`);
      setKbHits(Array.isArray(res.hits) ? res.hits : Array.isArray(res.results) ? res.results : []);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const ingestKb = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kbTitle.trim() || !kbBody.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const title = kbTitle.trim();
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'note';
      await fetchJson('/api/kb/v2/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourcePath: `kb/${slug}.md`, title, content: kbBody.trim() }),
      });
      setKbTitle('');
      setKbBody('');
      setNotice('Indexed document into local Zero-Python Knowledge Base.');
      await refresh();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-4" data-testid="desktop-memory-kb-view">
      {error && <div role="alert" className="wb-alert wb-alert-danger">{error}</div>}
      {notice && <div role="status" aria-live="polite" className="wb-alert wb-alert-success">{notice}</div>}

      {/* Living Memory v3 */}
      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Brain size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              Living Memory &amp; Graph Inspector
            </h3>
            <p className="wb-muted mt-0.5 text-xs">
              Hybrid search, pin/forget controls, and contradiction review — strictly separate from model weights.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {memStats && (
              <span className="wb-badge">
                Entries: {String((memStats as { stats?: { memories?: number } }).stats?.memories ?? (memStats as { totalEntries?: number; total?: number }).totalEntries ?? (memStats as { total?: number }).total ?? memResults.length)} · Contradictions: {contradictions.length}
              </span>
            )}
            <button type="button" className="wb-btn min-h-[36px]" onClick={() => void refresh()} disabled={loading}>
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
          <div className="space-y-2">
            <div className="flex gap-2">
              <input
                type="text"
                value={memQuery}
                onChange={(e) => setMemQuery(e.target.value)}
                placeholder="Search living memory…"
                className="wb-input min-h-[38px] flex-1"
              />
              <button type="button" className="wb-btn min-h-[38px]" onClick={() => void refresh()}>
                <Search size={13} aria-hidden="true" />
              </button>
            </div>
            <div className="wb-panel-alt max-h-56 space-y-1.5 overflow-y-auto rounded-lg border p-2.5">
              {memResults.length === 0 ? (
                <p className="wb-muted py-4 text-center text-xs">No memory entries stored yet.</p>
              ) : (
                memResults.slice(0, 20).map((m) => (
                  <div key={m.id} className="wb-panel flex items-start justify-between gap-2 rounded border p-2 text-xs">
                    <div className="min-w-0 flex-1 leading-relaxed">
                      {m.title && <p className="font-medium">{m.title}</p>}
                      <p className={m.title ? 'wb-muted' : ''}>{m.content || m.text || m.id}</p>
                    </div>
                    <button
                      type="button"
                      className="wb-btn wb-btn-danger min-h-[30px]"
                      onClick={() => void forgetMemory(m.id)}
                      disabled={busy}
                      title="Forget entry"
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>

          <form onSubmit={(e) => void addMemory(e)} className="wb-panel-alt flex flex-col gap-2 rounded-lg border p-3">
            <span className="text-xs font-medium">Add Explicit Memory Note</span>
            <textarea
              value={newMemoryText}
              onChange={(e) => setNewMemoryText(e.target.value)}
              rows={4}
              placeholder="e.g. Always run npm run verify-all before tagging a release."
              className="wb-input w-full text-xs"
            />
            <button type="submit" className="wb-btn wb-btn-accent min-h-[38px] self-start" disabled={busy || !newMemoryText.trim()}>
              <Plus size={13} aria-hidden="true" /> Save Memory Entry
            </button>
          </form>
        </div>
      </div>

      {/* Zero-Python Local RAG Knowledge Base */}
      <div className="wb-panel rounded-xl border p-4">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <BookOpen size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
          Local Knowledge Base ({kbDocs.length} documents)
        </h3>
        <p className="wb-muted mt-0.5 text-xs">
          Zero-Python local RAG document index (`/api/kb/v2/*`). Search indexed docs or ingest new reference notes.
        </p>

        <div className="mt-3 grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <form onSubmit={(e) => void queryKb(e)} className="flex gap-2">
              <input
                type="text"
                value={kbQuery}
                onChange={(e) => setKbQuery(e.target.value)}
                placeholder="Query knowledge base…"
                className="wb-input min-h-[38px] flex-1"
              />
              <button type="submit" className="wb-btn min-h-[38px]" disabled={busy}>
                <Search size={13} aria-hidden="true" /> Query
              </button>
            </form>
            {kbHits.length > 0 && (
              <div className="wb-panel-alt space-y-1.5 rounded-lg border p-2.5 text-xs">
                {kbHits.slice(0, 6).map((h, i) => (
                  <div key={i} className="wb-panel rounded border p-2">
                    <div className="font-medium">{h.citation || h.title || `Match #${i + 1}`}</div>
                    {(h.snippet || h.content) && <p className="wb-muted mt-0.5 text-[11px] leading-relaxed">{h.snippet || h.content}</p>}
                  </div>
                ))}
              </div>
            )}
            <div className="wb-panel-alt max-h-48 space-y-1 overflow-y-auto rounded-lg border p-2.5 text-xs">
              {kbDocs.length === 0 ? (
                <p className="wb-muted py-3 text-center">No Knowledge Base documents ingested yet.</p>
              ) : (
                kbDocs.map((d, i) => (
                  <div key={d.id ?? i} className="flex items-center justify-between gap-2 py-1">
                    <span className="truncate font-medium">{d.title || d.source || d.id}</span>
                    {typeof d.chunks === 'number' && <span className="wb-badge">{d.chunks} chunks</span>}
                  </div>
                ))
              )}
            </div>
          </div>

          <form onSubmit={(e) => void ingestKb(e)} className="wb-panel-alt flex flex-col gap-2 rounded-lg border p-3">
            <span className="text-xs font-medium">Ingest Local Document</span>
            <input
              type="text"
              value={kbTitle}
              onChange={(e) => setKbTitle(e.target.value)}
              placeholder="Document title (e.g. Architecture Notes)"
              className="wb-input min-h-[38px]"
            />
            <textarea
              value={kbBody}
              onChange={(e) => setKbBody(e.target.value)}
              rows={4}
              placeholder="Paste markdown or plain-text reference content…"
              className="wb-input w-full text-xs"
            />
            <button type="submit" className="wb-btn min-h-[38px] self-start" disabled={busy || !kbTitle.trim() || !kbBody.trim()}>
              <Plus size={13} aria-hidden="true" /> Ingest Document
            </button>
          </form>
        </div>
      </div>
    </section>
  );
}

// ── 2. Skills Studio ─────────────────────────────────────────────────────────────────────

interface SkillItem {
  name?: string;
  slug?: string;
  id?: string;
  category?: string;
  description?: string;
}

export function SkillsStudioView() {
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchJson<{ skills?: SkillItem[] }>('/api/skills').catch(() => ({ skills: [] }));
      setSkills(Array.isArray(res.skills) ? res.skills : []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const filtered = skills.filter((s) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    return `${s.name || ''} ${s.slug || ''} ${s.category || ''} ${s.description || ''}`.toLowerCase().includes(q);
  });

  return (
    <section className="wb-panel rounded-xl border p-4" data-testid="desktop-skills-studio-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Sparkles size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Skills Studio ({skills.length} skills)
          </h3>
          <p className="wb-muted mt-0.5 text-xs">
            Inspect reusable agent skills shipped in `agent-os/sub-agents/skills/` and workspace skill packs.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter skills…"
            className="wb-input min-h-[36px]"
          />
          <button type="button" className="wb-btn min-h-[36px]" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="mt-3 grid max-h-96 grid-cols-1 gap-2 overflow-y-auto md:grid-cols-2">
        {filtered.slice(0, 60).map((s, idx) => (
          <div key={s.slug ?? s.id ?? idx} className="wb-panel-alt rounded-lg border p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">{s.name || s.slug || s.id}</span>
              {s.category && <span className="wb-badge">{s.category}</span>}
            </div>
            {s.description && <p className="wb-muted mt-1 line-clamp-2 text-[11px]">{s.description}</p>}
          </div>
        ))}
        {!loading && filtered.length === 0 && (
          <p className="wb-muted col-span-full py-6 text-center text-xs">No matching skills found.</p>
        )}
      </div>
    </section>
  );
}

// ── 3. Local Apps Hub & Signed Marketplace Packs ─────────────────────────────────────────

export function LocalAppsHubView() {
  const [appsStatus, setAppsStatus] = useState<Record<string, unknown> | null>(null);
  const [catalog, setCatalog] = useState<Array<{ id?: string; name?: string; description?: string; verified?: boolean }>>([]);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [statusRes, catRes] = await Promise.all([
        fetchJson<Record<string, unknown>>('/api/apps/local/status').catch(() => null),
        fetchJson<{ items?: Array<{ id?: string; name?: string; description?: string; verified?: boolean }>; packs?: Array<{ id?: string; name?: string; description?: string; verified?: boolean }> }>('/api/marketplace/catalog').catch(() => ({ items: [] as Array<{ id?: string; name?: string; description?: string; verified?: boolean }>, packs: [] as Array<{ id?: string; name?: string; description?: string; verified?: boolean }> })),
      ]);
      setAppsStatus(statusRes);
      setCatalog(Array.isArray(catRes.items) ? catRes.items : Array.isArray(catRes.packs) ? catRes.packs : []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <section className="space-y-4" data-testid="desktop-local-apps-view">
      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Box size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              Local Apps Hub &amp; Signed Marketplace Packs
            </h3>
            <p className="wb-muted mt-0.5 text-xs">
              Local integrations, MCP connectors, and cryptographically signed capability packs (`/api/apps/local/status`, `/api/marketplace/catalog`).
            </p>
          </div>
          <button type="button" className="wb-btn min-h-[36px]" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
          </button>
        </div>

        {appsStatus && (() => {
          const wsName = String(appsStatus.workspaceName || 'Active Workspace');
          const jogCi = appsStatus.jogCi as { tiers?: Array<{ id?: string; label?: string; description?: string }> } | undefined;
          const tiers = Array.isArray(jogCi?.tiers) ? jogCi.tiers : [];
          const workflows = Array.isArray(appsStatus.workflows) ? appsStatus.workflows : [];
          const mcpClients = ['Claude Desktop', 'Cursor', 'VS Code', 'Windsurf', 'Antigravity / ACP'];
          return (
            <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
              <div className="wb-panel-alt rounded-lg border p-3.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">Workspace &amp; MCP Connectors</span>
                  <span className="wb-badge">Secret-Free Config</span>
                </div>
                <div className="wb-muted mt-1.5 text-[11px]">
                  Active workspace: <strong className="text-[var(--wb-text)]">{wsName}</strong> · {workflows.length} detected workflow(s)
                </div>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {mcpClients.map((client) => (
                    <span key={client} className="wb-badge">{client}</span>
                  ))}
                </div>
                <p className="wb-muted mt-2.5 text-[11px]">
                  Zero-secret MCP proxy bridges local editors and cloud apps without exposing API keys or wallet credentials to workspace files.
                </p>
              </div>
              <div className="wb-panel-alt rounded-lg border p-3.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">CI Runners &amp; Compute Integrations</span>
                  <span className="wb-badge">Optional</span>
                </div>
                {tiers.length > 0 ? (
                  <div className="mt-2 space-y-1.5">
                    {tiers.slice(0, 3).map((t, idx) => (
                      <div key={t.id ?? idx} className="wb-panel rounded border p-2">
                        <div className="font-medium">{t.label || t.id}</div>
                        {t.description && <div className="wb-muted text-[11px]">{t.description}</div>}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="wb-muted mt-2 text-[11px]">Connect optional GitHub, Slack, Discord, Telegram, or CI runner integrations from Settings.</p>
                )}
              </div>
            </div>
          );
        })()}

        <div className="mt-3">
          <div className="mb-2 flex items-center justify-between text-xs">
            <span className="font-semibold">Signed Capability Packs &amp; Connectors ({catalog.length})</span>
            <span className="wb-muted text-[11px]">Ed25519 / ML-DSA-65 verified manifests</span>
          </div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {catalog.length === 0 ? (
              <p className="wb-muted col-span-full py-4 text-center text-xs">No external capability packs installed — bundled 142-specialist core catalog is active locally.</p>
            ) : (
              catalog.slice(0, 24).map((p, idx) => (
                <div key={p.id ?? idx} className="wb-panel-alt rounded-lg border p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{p.name || p.id}</span>
                    <span className="wb-badge">{p.verified ? 'Signed' : 'Local'}</span>
                  </div>
                  {p.description && <p className="wb-muted mt-1 text-[11px]">{p.description}</p>}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

// ── 4. Local Agent Process Runtime & Logs ────────────────────────────────────────────────

export function AgentsRuntimeView() {
  const [statuses, setStatuses] = useState<Array<{ slug: string; name?: string; status?: string; pid?: number | null }>>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetchJson<{ agents?: Array<{ slug: string; name?: string; status?: string; pid?: number | null }> }>('/api/agents/status');
      setStatuses(Array.isArray(res.agents) ? res.agents : []);
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (endpoint: string, body?: Record<string, unknown>, label?: string) => {
    setBusy(true);
    setError(null);
    try {
      await fetchJson(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      setNotice(label || 'Agent runtime updated.');
      await refresh();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const running = statuses.filter((a) => a.status === 'running');

  return (
    <section className="wb-panel rounded-xl border p-4" data-testid="desktop-agents-runtime-view">
      {error && <div role="alert" className="wb-alert wb-alert-danger mb-3">{error}</div>}
      {notice && <div role="status" aria-live="polite" className="wb-alert wb-alert-success mb-3">{notice}</div>}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Local Agent Processes ({running.length} running / {statuses.length} catalog)</h3>
          <p className="wb-muted mt-0.5 text-xs">
            Start or stop background specialist runtimes directly (`/api/agents/status`, `/api/agents/start`, `/api/agents/stop`).
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="wb-btn wb-btn-danger min-h-[36px]" onClick={() => void act('/api/agents/stop-all', {}, 'Stopped all running local agents.')} disabled={busy}>
            <Square size={12} aria-hidden="true" /> Stop All
          </button>
          <button type="button" className="wb-btn min-h-[36px]" onClick={() => void refresh()}>
            <RefreshCw size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="mt-3 max-h-80 space-y-1.5 overflow-y-auto">
        {statuses.slice(0, 40).map((a) => (
          <div key={a.slug} className="wb-panel-alt flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
            <div className="min-w-0">
              <span className="font-medium">{a.name || a.slug}</span>
              <span className="wb-muted ml-2 font-mono text-[10px]">{a.status || 'stopped'}{a.pid ? ` · pid ${a.pid}` : ''}</span>
            </div>
            <div className="flex gap-1.5">
              {a.status === 'running' ? (
                <button type="button" className="wb-btn wb-btn-danger min-h-[32px]" onClick={() => void act('/api/agents/stop', { slug: a.slug }, `Stopped ${a.slug}.`)} disabled={busy}>
                  <Square size={11} aria-hidden="true" /> Stop
                </button>
              ) : (
                <button type="button" className="wb-btn min-h-[32px]" onClick={() => void act('/api/agents/start', { slug: a.slug }, `Started ${a.slug}.`)} disabled={busy}>
                  <Play size={11} aria-hidden="true" /> Start
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
