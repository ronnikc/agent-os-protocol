// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, RotateCcw, ShieldCheck, Wrench } from 'lucide-react';
import { extractErrorMessage, operatorHeaders } from '../api';

interface GatewayClientStatus {
  id: string;
  label: string;
  /** `user` means a file in the home directory (Codex reads ~/.codex/config.toml). */
  scope?: 'workspace' | 'user';
  configRelPath: string;
  exists: boolean;
  configured: boolean;
}

interface GatewayClientDiff {
  clientId: string;
  scope?: 'workspace' | 'user';
  configRelPath: string;
  beforeJson: string;
  afterJson: string;
  changed: boolean;
}

interface GatewayPreview {
  previewDigest: string;
  clients: GatewayClientDiff[];
}

interface GatewayBackupEntry {
  clientId: string;
  configPath: string;
  existedBefore: boolean;
}

interface GatewayBackup {
  backupId: string;
  createdAt: string;
  entries: GatewayBackupEntry[];
}

interface McpGatewayPaneProps {
  onStatus: (msg: string) => void;
  onError: (msg: string | null) => void;
}

async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      // Issuing / revoking execution grants is the operator's call: send the paired session factor.
      ...operatorHeaders(url),
    },
  });
  const body = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return body;
}

export function McpGatewayPane({ onStatus, onError }: McpGatewayPaneProps) {
  const [clients, setClients] = useState<GatewayClientStatus[]>([]);
  // Workspace-scoped clients by default; Codex writes to the home directory, so it is opt-in.
  const [selected, setSelected] = useState<Set<string>>(new Set(['claude']));
  const [preview, setPreview] = useState<GatewayPreview | null>(null);
  const [grantId, setGrantId] = useState<string>('');
  const [backups, setBackups] = useState<GatewayBackup[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadClients = useCallback(async () => {
    setLoading(true);
    onError(null);
    try {
      const res = await reqJson<{ data?: GatewayClientStatus[] }>('/api/mcp-gateway/clients');
      setClients((res as { data?: GatewayClientStatus[] }).data ?? []);
    } catch (err) {
      const msg = extractErrorMessage(err);
      if (/GRANT_(EXPIRED|REVOKED|NOT_FOUND)/.test(msg)) setGrantId('');
      onError(`Operation failed: ${msg}`);
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void loadClients();
  }, [loadClients]);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setPreview(null);
  };

  const handlePreview = async () => {
    setSaving(true);
    onError(null);
    try {
      const res = await reqJson<GatewayPreview>('/api/mcp-gateway/sync', {
        method: 'POST',
        body: JSON.stringify({ clientIds: Array.from(selected), dryRun: true }),
      });
      setPreview(res);
      onStatus(`Preview ready (${res.previewDigest.slice(0, 12)}…) for ${res.clients.length} client(s).`);
    } catch (err) {
      const msg = extractErrorMessage(err);
      if (/GRANT_(EXPIRED|REVOKED|NOT_FOUND)/.test(msg)) setGrantId('');
      if (/GRANT_(EXPIRED|REVOKED|NOT_FOUND)/.test(msg)) setGrantId('');
      onError(`Operation failed: ${msg}`);
    } finally {
      setSaving(false);
    }
  };

  const handleIssueGrant = async () => {
    setSaving(true);
    onError(null);
    try {
      const res = await reqJson<{ grant: { grantId: string } }>('/api/workbench/execution-grants', {
        method: 'POST',
        body: JSON.stringify({
          principal: 'local-operator',
          target: 'mcp-gateway',
          actions: ['cli-config:preview', 'cli-config:apply', 'cli-config:restore'],
        }),
      });
      setGrantId(res.grant.grantId);
      onStatus(`Issued scoped CLI config grant ${res.grant.grantId}.`);
    } catch (err) {
      const msg = extractErrorMessage(err);
      if (/GRANT_(EXPIRED|REVOKED|NOT_FOUND)/.test(msg)) setGrantId('');
      if (/GRANT_(EXPIRED|REVOKED|NOT_FOUND)/.test(msg)) setGrantId('');
      onError(`Operation failed: ${msg}`);
    } finally {
      setSaving(false);
    }
  };

  const handleRevokeGrant = async () => {
    if (!grantId) return;
    onError(null);
    try {
      await reqJson(`/api/workbench/execution-grants/${encodeURIComponent(grantId)}`, { method: 'DELETE' });
      setGrantId('');
      onStatus('Execution grant revoked immediately.');
    } catch (err) {
      const msg = extractErrorMessage(err);
      if (/GRANT_(EXPIRED|REVOKED|NOT_FOUND)/.test(msg)) setGrantId('');
      onError(`Operation failed: ${msg}`);
    }
  };

  const loadBackups = useCallback(async () => {
    try {
      const res = await reqJson<{ data?: GatewayBackup[] }>('/api/mcp-gateway/backups');
      setBackups(res.data ?? []);
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    void loadBackups();
  }, [loadBackups]);

  const handleApply = async () => {
    if (!preview || !grantId) return;
    setSaving(true);
    onError(null);
    try {
      const res = await reqJson<{ backupId: string; appliedClients: string[] }>('/api/mcp-gateway/sync', {
        method: 'POST',
        body: JSON.stringify({
          clientIds: Array.from(selected),
          dryRun: false,
          previewDigest: preview.previewDigest,
          grantId,
        }),
      });
      onStatus(`Applied MCP gateway config to ${res.appliedClients.length} client(s); backup ${res.backupId}.`);
      setPreview(null);
      await Promise.all([loadClients(), loadBackups()]);
    } catch (err) {
      const msg = extractErrorMessage(err);
      if (/GRANT_(EXPIRED|REVOKED|NOT_FOUND)/.test(msg)) setGrantId('');
      if (/GRANT_(EXPIRED|REVOKED|NOT_FOUND)/.test(msg)) setGrantId('');
      onError(`Operation failed: ${msg}`);
    } finally {
      setSaving(false);
    }
  };

  const handleRestore = async (b: GatewayBackup, force = false) => {
    if (!grantId) return;
    setSaving(true);
    onError(null);
    try {
      await reqJson('/api/mcp-gateway/restore', {
        method: 'POST',
        body: JSON.stringify({ backupId: b.backupId, grantId, force }),
      });
      onStatus(`Restored ${b.entries.map((e) => e.clientId).join(', ')} from backup ${b.backupId}.`);
      await Promise.all([loadClients(), loadBackups()]);
    } catch (err) {
      const msg = extractErrorMessage(err);
      if (!force && msg.includes('CONFIG_CHANGED_SINCE_APPLY')
        && window.confirm('This config was edited after the sync. Restore anyway and discard those edits?')) {
        setSaving(false);
        await handleRestore(b, true);
        return;
      }
      if (/GRANT_(EXPIRED|REVOKED|NOT_FOUND)/.test(msg)) setGrantId('');
      onError(`Operation failed: ${msg}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-4" aria-label="Unified Local MCP and CLI Gateway">
      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <Wrench size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              <h3 className="text-sm font-semibold">Unified Local MCP &amp; CLI Gateway</h3>
            </div>
            <p className="wb-muted mt-1 text-xs">
              Sync <code>agent-os-governance</code> across local CLIs using dry-run preview digests, secret blocking, and timestamped backups.
            </p>
          </div>
          <button type="button" className="wb-btn" disabled={loading || saving} onClick={() => void loadClients()}>
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            Refresh Clients
          </button>
        </div>

        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          {clients.map((c) => (
            <label key={c.id} className="wb-panel-alt flex cursor-pointer items-center justify-between rounded-lg border px-3 py-2 text-xs">
              <span className="flex items-center gap-2">
                <input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} />
                <span className="font-medium">{c.label}</span>
                <code className="wb-muted font-mono text-[10px]">{c.configRelPath}</code>
                {c.scope === 'user' && (
                  <span className="wb-muted text-[10px]" title="Written to your home directory, not the workspace">(user-wide)</span>
                )}
              </span>
              <span className="font-mono text-[10px]" style={{ color: c.configured ? 'var(--wb-success)' : 'var(--wb-text-muted)' }}>
                {c.configured ? 'synced' : c.exists ? 'detected' : 'new'}
              </span>
            </label>
          ))}
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button type="button" className="wb-btn" disabled={saving || selected.size === 0} onClick={() => void handlePreview()}>
            Dry-Run Preview
          </button>
          <button type="button" className="wb-btn" disabled={saving} onClick={() => void handleIssueGrant()}>
            <ShieldCheck size={13} aria-hidden="true" />
            {grantId ? `Grant: ${grantId}` : 'Issue Scoped Grant'}
          </button>
          {grantId && (
            <button type="button" className="wb-btn" style={{ color: 'var(--wb-danger)' }} onClick={() => void handleRevokeGrant()}>
              Revoke Grant
            </button>
          )}
          <button
            type="button"
            className="wb-btn wb-btn-accent"
            disabled={saving || !preview || !grantId}
            onClick={() => void handleApply()}
          >
            {saving ? 'Applying…' : 'Apply Verified Sync'}
          </button>
        </div>
      </div>

      {preview && (
        <div className="wb-panel space-y-3 rounded-xl border p-4 text-xs">
          <div className="font-mono text-[11px]">
            previewDigest: <code>{preview.previewDigest}</code>
          </div>
          {preview.clients.map((diff) => (
            <div key={diff.clientId} className="wb-panel-alt rounded-lg border p-3">
              <div className="mb-1.5 flex items-center justify-between">
                <code className="font-mono font-semibold">{diff.configRelPath}</code>
                <span className="wb-muted text-[10px]">{diff.changed ? 'will update' : 'no change'}</span>
              </div>
              <pre className="max-h-48 overflow-auto rounded border p-2 font-mono text-[11px]" style={{ background: 'var(--wb-bg)', borderColor: 'var(--wb-border)' }}>
                {diff.afterJson}
              </pre>
            </div>
          ))}
        </div>
      )}

      {backups.length > 0 && (
        <div className="wb-panel rounded-xl border p-4 text-xs">
          <h4 className="mb-2 font-semibold">Saved Backups (Restore)</h4>
          <p className="wb-muted mb-2 text-[11px]">
            Restore puts back each file as it was before the sync, and removes files the sync created.
          </p>
          <ul className="space-y-2">
            {backups.map((b) => (
              <li key={b.backupId} className="wb-panel-alt flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
                <span className="min-w-0">
                  <code className="font-mono text-[11px]">{b.backupId}</code>
                  <span className="wb-muted block truncate text-[10px]">
                    {b.entries.map((e) => `${e.clientId}${e.existedBefore ? '' : ' (new file)'}`).join(', ')}
                  </span>
                </span>
                <button type="button" className="wb-btn px-2 py-1" disabled={saving || !grantId} onClick={() => void handleRestore(b)}>
                  <RotateCcw size={12} aria-hidden="true" />
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
