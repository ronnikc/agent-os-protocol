// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.4 — My Agents View (`D04`).
 * Creates named local agents with minimal default permissions (Files: None, Network: Off, Spending: $0),
 * clearly distinguishes Local draft ID from Verified Agent ID, and enforces zero cross-agent permission bleed.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bot, Plus, Search, ShieldCheck } from 'lucide-react';
import { extractErrorMessage, fetchJson, type AgentSummary } from '../api';

export interface ScopedAgentItem {
  id: string;
  localDraftId: string;
  identityKind: 'local_draft' | 'verified_agent_id';
  name: string;
  purpose: string;
  modelBinding: string;
  permissions: {
    files: 'none' | 'read_workspace' | 'write_workspace';
    network: 'off' | 'local_only' | 'approved_hosts';
    spendingUsd: number;
    learningConsent: boolean;
  };
}

export function MyAgentsView({ catalogAgents, loadingCatalog }: { catalogAgents: AgentSummary[]; loadingCatalog: boolean }) {
  const [myAgents, setMyAgents] = useState<ScopedAgentItem[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [purpose, setPurpose] = useState('');
  const [filesPerm, setFilesPerm] = useState<'none' | 'read_workspace' | 'write_workspace'>('none');
  const [networkPerm, setNetworkPerm] = useState<'off' | 'local_only' | 'approved_hosts'>('off');
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const loadAgents = useCallback(async () => {
    try {
      const res = await fetchJson<{ items?: ScopedAgentItem[]; data?: ScopedAgentItem[] }>('/api/desktop/agents');
      setMyAgents(res.items ?? res.data ?? []);
    } catch {
      setError('Could not load agents. Reopen My Agents to retry.');
    }
  }, []);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Enter a name for your agent.');
      return;
    }
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const res = await fetchJson<{ ok: boolean; agent: ScopedAgentItem }>(editing ? '/api/desktop/agents/' + encodeURIComponent(editing) : '/api/desktop/agents', {
        method: editing ? 'PUT' : 'POST',
        body: JSON.stringify({
          name: name.trim(),
          purpose: purpose.trim() || 'Local scoped assistant',
          permissions: { files: filesPerm, network: networkPerm, spendingUsd: 0 },
        }),
      });
      setMyAgents(prev => editing ? prev.map(a => a.id === editing ? res.agent : a) : [res.agent, ...prev]);
      setEditing(null);
      setName('');
      setPurpose('');
      setFilesPerm('none');
      setNetworkPerm('off');
      setStatus(`Created ${res.agent.name} (${res.agent.localDraftId}) with scoped minimal permissions.`);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const filteredCatalog = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return catalogAgents.slice(0, 24);
    return catalogAgents
      .filter((a) => a.name.toLowerCase().includes(q) || a.slug.toLowerCase().includes(q))
      .slice(0, 24);
  }, [catalogAgents, query]);

  return (
    <div className="space-y-5" data-testid="desktop-agents-view">
      <section className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold">
              <Bot size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              {editing ? 'Edit local agent' : 'Create a named local agent'}
            </h2>
            <p className="wb-muted text-xs">
              Saving uses the selected local model. A Forge binding takes precedence. Edits require fresh service trials.
            </p>
          </div>
          <span className="wb-badge">Local draft ID ≠ Verified Agent ID</span>
        </div>

        {error && (
          <div role="alert" className="mt-3 rounded-lg border px-3 py-2 text-xs" style={{ background: 'var(--wb-danger-bg)', color: 'var(--wb-danger)', borderColor: 'var(--wb-danger)' }}>
            {error}
          </div>
        )}
        {status && (
          <div role="status" aria-live="polite" className="wb-panel-alt mt-3 rounded-lg border px-3 py-2 text-xs">
            {status}
          </div>
        )}

        <form onSubmit={(e) => void handleCreate(e)} className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
          <label className="flex flex-col gap-1">
            <span className="wb-muted font-medium">Agent name</span>
            <input className="wb-input min-h-[44px]" value={name} onChange={(e) => setName(e.target.value)} placeholder="Quote Checker" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted font-medium">Purpose</span>
            <input className="wb-input min-h-[44px]" value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="Compare supplier quotes locally" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted font-medium">Workspace files permission</span>
            <select className="wb-input min-h-[44px]" value={filesPerm} onChange={(e) => setFilesPerm(e.target.value as 'none' | 'read_workspace' | 'write_workspace')}>
              <option value="none">None (Recommended minimum)</option>
              <option value="read_workspace">Read workspace files only</option>
              <option value="write_workspace">Scoped workspace edits (approval gated)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="wb-muted font-medium">Network permission</span>
            <select className="wb-input min-h-[44px]" value={networkPerm} onChange={(e) => setNetworkPerm(e.target.value as 'off' | 'local_only' | 'approved_hosts')}>
              <option value="off">Off (Offline local only)</option>
              <option value="local_only">Loopback local runtime only</option>
              <option value="approved_hosts">Explicitly approved hosts only</option>
            </select>
          </label>
          <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-2">
            <span className="wb-muted">Spending cap: <strong>$0 (Browse only)</strong> · Learning: <strong>Off</strong></span>
            {editing && <button type="button" className="wb-btn" disabled={saving} onClick={() => {
              setEditing(null); setName(''); setPurpose(''); setFilesPerm('none'); setNetworkPerm('off');
            }}>Cancel edit</button>}
            <button type="submit"  className="wb-btn wb-btn-accent min-h-[44px] px-4" disabled={saving}>
              <Plus size={14} aria-hidden="true" />
              {saving ? 'Saving…' : editing ? 'Save changes' : 'Create agent'}
            </button>
          </div>
        </form>

        {myAgents.length > 0 && (
          <div className="mt-4 space-y-2">
            <h3 className="wb-muted text-[11px] font-semibold uppercase">Your Local Agents ({myAgents.length})</h3>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {myAgents.map((a) => (
                <div key={a.id} className="wb-panel-alt rounded-lg border p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <strong>{a.name}</strong>
                    <span className="wb-badge">{a.identityKind === 'verified_agent_id' ? 'Verified Agent ID' : a.localDraftId}</span>
                  </div>
                  <p className="wb-muted mt-1">{a.purpose}</p>
                  <p className="wb-muted my-2 break-all">Agent ID {a.id} · {a.modelBinding}</p>
                  <button className="wb-btn min-h-[44px]" disabled={saving} type="button" onClick={() => {
                    setEditing(a.id); setName(a.name); setPurpose(a.purpose);
                    setFilesPerm(a.permissions.files); setNetworkPerm(a.permissions.network);
                  }}>Edit agent</button>
                  <div className="wb-muted mt-2 flex flex-wrap gap-2 font-mono text-[10px]">
                    <span>Files: {a.permissions.files}</span>
                    <span>Network: {a.permissions.network}</span>
                    <span>Spend: ${a.permissions.spendingUsd}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <ShieldCheck size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Bundled Specialist Catalog ({catalogAgents.length})
          </h3>
          <div className="wb-panel-alt flex items-center gap-2 rounded-lg border px-2.5 py-1.5">
            <Search size={13} className="wb-muted" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter specialists…"
              aria-label="Filter specialist catalog"
              className="bg-transparent text-xs outline-none"
              style={{ color: 'var(--wb-text)' }}
            />
          </div>
        </div>
        <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {filteredCatalog.length === 0 ? (
            <p className="wb-muted col-span-full py-6 text-center text-xs">
              {loadingCatalog ? 'Loading specialist catalog…' : 'No matching specialists found.'}
            </p>
          ) : (
            filteredCatalog.map((agent) => (
              <div key={agent.slug} className="wb-panel-alt rounded-lg border p-3">
                <div className="truncate text-xs font-semibold">{agent.name}</div>
                <div className="wb-muted mt-0.5 truncate font-mono text-[11px]">{agent.slug}</div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
