// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useRef, useState } from 'react';
import { ShieldCheck, Smartphone, Square, Terminal } from 'lucide-react';
import { extractErrorMessage, operatorHeaders } from '../api';

interface PtySessionInfo {
  sessionId: string;
  threadId: string;
  status: string;
  shell: string;
  worktreePath: string;
}

interface CompanionGrantInfo {
  grantId: string;
  pairedPrincipal: string;
  scopes: string[];
  allowRemoteExecution: false;
  revokedAt: string | null;
  expiresAt: string;
}

interface PtyAndCompanionPaneProps {
  threadId: string;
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
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

export function PtyAndCompanionPane({ threadId, onStatus, onError }: PtyAndCompanionPaneProps) {
  const [grantId, setGrantId] = useState('');
  const [session, setSession] = useState<PtySessionInfo | null>(null);
  const [terminalLog, setTerminalLog] = useState('');
  const [commandInput, setCommandInput] = useState('');
  const [companionPrincipal, setCompanionPrincipal] = useState('did:ccd:testnet:mobile-device');
  const [companionGrants, setCompanionGrants] = useState<CompanionGrantInfo[]>([]);
  const [saving, setSaving] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);

  const loadCompanionGrants = useCallback(async () => {
    try {
      const res = await reqJson<{ data?: CompanionGrantInfo[] }>(
        `/api/workbench/threads/${encodeURIComponent(threadId)}/companion-grants`,
      );
      setCompanionGrants((res as { data?: CompanionGrantInfo[] }).data ?? []);
    } catch {
      // Non-fatal on initial mount
    }
  }, [threadId]);

  useEffect(() => {
    void loadCompanionGrants();
    return () => {
      wsRef.current?.close();
    };
  }, [loadCompanionGrants]);

  const handleStartPty = async () => {
    setSaving(true);
    onError(null);
    try {
      const issuePtyGrant = async () => {
        const g = await reqJson<{ grant: { grantId: string } }>('/api/workbench/execution-grants', {
          method: 'POST',
          body: JSON.stringify({
            principal: 'local-operator',
            threadId,
            target: 'pty',
            actions: ['pty:attach', 'pty:write'],
          }),
        });
        setGrantId(g.grant.grantId);
        return g.grant.grantId;
      };
      let activeGrant = grantId || (await issuePtyGrant());

      const createSession = () =>
        reqJson<{ session: PtySessionInfo }>('/api/pty/sessions', {
          method: 'POST',
          body: JSON.stringify({ threadId, grantId: activeGrant }),
        });
      let s: { session: PtySessionInfo };
      try {
        s = await createSession();
      } catch (err) {
        // A grant kept in state may have expired or been revoked: issue a fresh one once.
        if (!/GRANT_(EXPIRED|REVOKED|NOT_FOUND)/.test(extractErrorMessage(err))) throw err;
        activeGrant = await issuePtyGrant();
        s = await createSession();
      }
      setSession(s.session);
      setTerminalLog(`[scoped minimal-env PTY started: ${s.session.sessionId} (${s.session.shell})]\n`);

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/api/pty/${encodeURIComponent(s.session.sessionId)}?grantId=${encodeURIComponent(activeGrant)}`);
      wsRef.current = ws;
      ws.onmessage = (ev) => {
        try {
          const frame = JSON.parse(String(ev.data)) as { type?: string; data?: string; reason?: string };
          if (frame.type === 'output' && typeof frame.data === 'string') {
            setTerminalLog((prev) => `${prev}${frame.data}`);
          } else if (frame.type === 'revoked') {
            setTerminalLog((prev) => `${prev}\n[closed: ${frame.reason ?? 'revoked'}]\n`);
          }
        } catch {
          // Ignore malformed frame
        }
      };
      onStatus(`Started scoped PTY ${s.session.sessionId}.`);
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  // Stop & revoke stay responsive even during pending operations.
  const handleKillPty = async () => {
    try {
      if (grantId) {
        await reqJson(`/api/workbench/execution-grants/${encodeURIComponent(grantId)}`, { method: 'DELETE' });
        setGrantId('');
      }
      if (session) {
        await reqJson(`/api/pty/sessions/${encodeURIComponent(session.sessionId)}`, { method: 'DELETE' });
        setSession(null);
      }
      wsRef.current?.close();
      onStatus('PTY session killed and execution grant revoked.');
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    }
  };

  const handleSendCmd = (e: React.FormEvent) => {
    e.preventDefault();
    if (!commandInput.trim() || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(JSON.stringify({ type: 'input', data: `${commandInput}\n` }));
    setCommandInput('');
  };

  const handleCreateCompanionGrant = async () => {
    setSaving(true);
    onError(null);
    try {
      // Desktop-side authorization for this thread; revoking it also ends the companion grant.
      const local = await reqJson<{ grant: { grantId: string } }>('/api/workbench/execution-grants', {
        method: 'POST',
        body: JSON.stringify({
          principal: 'local-operator',
          threadId,
          target: 'companion',
          actions: ['companion:view', 'companion:steer'],
        }),
      });
      await reqJson(`/api/workbench/threads/${encodeURIComponent(threadId)}/companion-grants`, {
        method: 'POST',
        body: JSON.stringify({
          pairedPrincipal: companionPrincipal,
          scopes: ['view_redacted_stream', 'request_pause_steer'],
          localAuthorizationGrantId: local.grant.grantId,
        }),
      });
      await loadCompanionGrants();
      onStatus('Issued revocable companion thread grant (allowRemoteExecution: false).');
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleRevokeCompanionGrant = async (cgId: string) => {
    try {
      await reqJson(`/api/workbench/threads/${encodeURIComponent(threadId)}/companion-grants/${encodeURIComponent(cgId)}`, {
        method: 'DELETE',
      });
      await loadCompanionGrants();
      onStatus(`Revoked companion grant ${cgId}.`);
    } catch (err) {
      onError(`Operation failed: ${extractErrorMessage(err)}`);
    }
  };

  return (
    <section className="space-y-4" aria-label="Scoped PTY and Companion Grants">
      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <Terminal size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              <h3 className="text-sm font-semibold">Scoped Local PTY ({threadId})</h3>
            </div>
            <p className="wb-muted mt-1 text-xs">
              Minimal credential-free child environment; killed immediately on grant revocation.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className="wb-btn wb-btn-accent" disabled={saving || Boolean(session)} onClick={() => void handleStartPty()}>
              <ShieldCheck size={13} aria-hidden="true" />
              {saving ? 'Starting…' : 'Start Scoped PTY'}
            </button>
            <button type="button" className="wb-btn" style={{ color: 'var(--wb-danger)' }} onClick={() => void handleKillPty()}>
              <Square size={12} aria-hidden="true" />
              Kill / Revoke
            </button>
          </div>
        </div>

        <pre className="mt-3 max-h-56 min-h-[120px] overflow-auto rounded-lg border p-3 font-mono text-[11px]" style={{ background: 'var(--wb-bg)', borderColor: 'var(--wb-border)' }}>
          {terminalLog || 'No active PTY session. Click "Start Scoped PTY" to attach.'}
        </pre>

        <form onSubmit={handleSendCmd} className="mt-2 flex gap-2">
          <input
            type="text"
            value={commandInput}
            onChange={(e) => setCommandInput(e.target.value)}
            placeholder="Enter command…"
            aria-label="Terminal command input"
            disabled={!session}
            className="wb-panel-alt flex-1 rounded-lg border px-2.5 py-1.5 font-mono text-xs"
          />
          <button type="submit" className="wb-btn" disabled={!session || !commandInput.trim()}>
            Send
          </button>
        </form>
      </div>

      <div className="wb-panel rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <Smartphone size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              <h3 className="text-sm font-semibold">Companion Thread Grants</h3>
            </div>
            <p className="wb-muted mt-1 text-xs">
              Distinct revocable grants for redacted stream viewing and pause/steer requests (<code>allowRemoteExecution: false</code>).
            </p>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap gap-2">
          <input
            type="text"
            value={companionPrincipal}
            onChange={(e) => setCompanionPrincipal(e.target.value)}
            aria-label="Paired companion principal"
            className="wb-panel-alt min-w-[240px] flex-1 rounded-lg border px-2.5 py-1.5 font-mono text-xs"
          />
          <button
            type="button"
            className="wb-btn wb-btn-accent"
            disabled={saving || !companionPrincipal.trim()}
            onClick={() => void handleCreateCompanionGrant()}
          >
            Grant View + Steer
          </button>
        </div>

        <ul className="mt-3 space-y-2 text-xs">
          {companionGrants.length === 0 ? (
            <li className="wb-muted py-2">No companion grants issued for this thread.</li>
          ) : (
            companionGrants.map((g) => (
              <li key={g.grantId} className="wb-panel-alt flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2">
                <div>
                  <code className="font-mono font-medium">{g.grantId}</code> · <span>{g.pairedPrincipal}</span>
                  <div className="wb-muted text-[10px]">{g.scopes.join(', ')} · allowRemoteExecution: false</div>
                </div>
                {g.revokedAt ? (
                  <span className="font-mono text-[10px]" style={{ color: 'var(--wb-danger)' }}>revoked</span>
                ) : (
                  <button type="button" className="wb-btn px-2 py-1" style={{ color: 'var(--wb-danger)' }} onClick={() => void handleRevokeCompanionGrant(g.grantId)}>
                    Revoke
                  </button>
                )}
              </li>
            ))
          )}
        </ul>
      </div>
    </section>
  );
}
