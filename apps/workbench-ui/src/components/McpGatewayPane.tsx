// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, RotateCcw, ShieldCheck, Wrench } from 'lucide-react';
import { extractErrorMessage } from '../api';

interface GatewayClientStatus {
  id: string;
  label: string;
  configRelPath: string;
  exists: boolean;
  configured: boolean;
}

interface GatewayClientDiff {
  clientId: string;
  configRelPath: string;
  beforeJson: string;
  afterJson: string;
  changed: boolean;
}

interface GatewayPreview {
  previewDigest: string;
  clients: GatewayClientDiff[];
}

interface GatewayBackup {
  clientId: string;
  backupPath: string | null;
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
  const [selected, setSelected] = useState<Set<string>>(new Set(['claude', 'codex']));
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
      onError(`Operation failed: ${extractErrorMessage(err)}`);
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
      onError(`Operation failed: ${extractErrorMessage(err)}`);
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
      onError(`Operation failed: ${extractErrorMessage(err)}`);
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
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    }
  };

  const handleApply = async () => {
    if (!preview || !grantId) return;
    setSaving(true);
    onError(null);
    try {
      const res = await reqJson<{ backups: GatewayBackup[] }>('/api/mcp-gateway/sync', {
        method: 'POST',
        body: JSON.stringify({
          clientIds: Array.from(selected),
          dryRun: false,
          previewDigest: preview.previewDigest,
          grantId,
        }),
      });
      setBackups(res.backups ?? []);
      onStatus(`Applied MCP gateway config to ${selected.size} client(s) with backups.`);
      await loadClients();
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleRestore = async (b: GatewayBackup) => {
    if (!b.backupPath || !grantId) return;
    setSaving(true);
    onError(null);
    try {
      await reqJson('/api/mcp-gateway/restore', {
        method: 'POST',
        body: JSON.stringify({ clientId: b.clientId, backupPath: b.backupPath, grantId }),
      });
      onStatus(`Restored ${b.clientId} from backup.`);
      await loadClients();
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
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

      {backups.some((b) => b.backupPath) && (
        <div className="wb-panel rounded-xl border p-4 text-xs">
          <h4 className="mb-2 font-semibold">Saved Backups (Lossless Restore)</h4>
          <ul className="space-y-2">
            {backups.filter((b) => b.backupPath).map((b) => (
              <li key={b.backupPath!} className="wb-panel-alt flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
                <code className="truncate font-mono text-[11px]">{b.backupPath}</code>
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
