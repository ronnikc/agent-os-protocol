// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.6 — My Services View (`D07` & `D08`).
 * Prominent Blank Draft alongside examples, revision-bound trials, automatic stale-trial
 * invalidation on edit, Buyer Preview modal, private-by-default ($0), and separate device share/revoke.
 */

import { useCallback, useEffect, useState } from 'react';
import { Eye, FlaskConical, Plus, Share2, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { extractErrorMessage, fetchJson } from '../api';
import { JobServiceConsole } from './JobServiceConsole';
import { JobTrials } from './JobTrials';

interface DesktopServiceItem {
  id: string;
  name: string;
  agentId: string;
  inputsSchema: string;
  deliverableSpec: string;
  acceptanceRule: string;
  visibilityLabel: string;
  publicListed: boolean;
  priceUsd: number;
  serviceRevisionHash: string;
  lastTrial?: {trialId: string; output: string; source: string; inputSummary: string} | null;
  status: 'Awaiting review' | 'Draft' | 'Trial reviewed' | 'Trial stale' | 'Private active' | 'Revoked';
}

export function MyServicesView({
  onStatus,
  onError,
}: {
  onStatus: (msg: string) => void;
  onError: (msg: string | null) => void;
}) {
  const [services, setServices] = useState<DesktopServiceItem[]>([]);
  const [name, setName] = useState('');
  const [inputsSchema, setInputsSchema] = useState('');
  const [deliverableSpec, setDeliverableSpec] = useState('');
  const [acceptanceRule, setAcceptanceRule] = useState('');
  const [trialInput, setTrialInput] = useState('');
  const [agentId, setAgentId] = useState('');
  const [agents, setAgents] = useState<Array<{id: string; name: string; localDraftId: string}>>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const reset = () => {
    setEditing(null); setAgentId(''); setName(''); setInputsSchema(''); setAcceptanceRule(''); setDeliverableSpec('');
  };
  const [previewSvc, setPreviewSvc] = useState<DesktopServiceItem | null>(null);
  const [subTab, setSubTab] = useState<'drafts' | 'console' | 'trials'>('drafts');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadServices = useCallback(async () => {
    try {
      const res = await fetchJson<{ items?: DesktopServiceItem[] }>('/api/desktop/services');
      setServices(res.items ?? []);
    } catch {
      setNotice('Could not refresh services. Check the runtime before retrying.');
    }
  }, []);

  useEffect(() => {
    void loadServices();
    void fetchJson<{items: typeof agents}>('/api/desktop/agents')
      .then(r => setAgents(r.items)).catch(() => setNotice('Unable to load agents. Reopen My Services to retry.'));
  }, [loadServices]);

  const handleCreateBlankDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !inputsSchema.trim() || !deliverableSpec.trim() || !acceptanceRule.trim()) {
      onError('Fill in name, inputs, deliverable, and acceptance rule before saving a blank draft.');
      return;
    }
    setBusy(true);
    onError(null);
    try {
      const res = await fetchJson<{ service: DesktopServiceItem }>(editing ? '/api/desktop/services/' + encodeURIComponent(editing) : '/api/desktop/services', {
        method: editing ? 'PUT' : 'POST',
        body: JSON.stringify({
          agentId, fromBlankDraft: true,
          name: name.trim(),
          inputsSchema: inputsSchema.trim(),
          deliverableSpec: deliverableSpec.trim(),
          acceptanceRule: acceptanceRule.trim(),
        }),
      });
      setServices(prev => editing ? prev.map(s => s.id === editing ? res.service : s) : [res.service, ...prev]);
      reset();
      setNotice(`Saved private draft "${res.service.name}" (Only you · This device · $0).`);
    } catch (err) {
      onError(extractErrorMessage(err));
      void loadServices();
    } finally {
      setBusy(false);
    }
  };

  const runServiceAction = async (svcId: string, action: 'trials' | 'activate-private' | 'revoke-access', payload: Record<string, unknown> = {}) => {
    setBusy(true);
    onError(null);
    try {
      const res = await fetchJson<{ service: DesktopServiceItem }>(`/api/desktop/services/${encodeURIComponent(svcId)}/${action}`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setServices((prev) => prev.map((s) => (s.id === svcId ? res.service : s)));
      setNotice(`Service updated: ${res.service.status} (${res.service.visibilityLabel}).`);
      if (action === 'trials') setTrialInput('');
      onStatus(`Service ${res.service.name}: ${res.service.status}`);
    } catch (err) {
      onError(extractErrorMessage(err));
      void loadServices();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="desktop-services-view">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="wb-btn min-h-[44px]" style={subTab === 'drafts' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined} onClick={() => setSubTab('drafts')}>
          <Plus size={13} aria-hidden="true" /> Blank Draft &amp; Private Services
        </button>
        <button type="button" className="wb-btn min-h-[44px]" style={subTab === 'console' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined} onClick={() => setSubTab('console')}>
          <Share2 size={13} aria-hidden="true" /> Shared Services Console
        </button>
        <button type="button" className="wb-btn min-h-[44px]" style={subTab === 'trials' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined} onClick={() => setSubTab('trials')}>
          <FlaskConical size={13} aria-hidden="true" /> Job Trials
        </button>
      </div>

      {subTab === 'drafts' && (
        <>
          <section className="wb-panel rounded-xl border p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold">{editing ? 'Edit private service' : 'Create a custom service'}</h2>
                <p className="wb-muted text-xs">
                  New services default strictly to <strong>Only you · This device · $0</strong>. Any edit invalidates prior trials until re-run on the exact revision.
                </p>
              </div>
              <span className="wb-badge">Private by default · $0</span>
            </div>

            {notice && (
              <div role="status" aria-live="polite" className="wb-panel-alt rounded-lg border px-3 py-2 text-xs">
                {notice}
              </div>
            )}

            <form onSubmit={(e) => void handleCreateBlankDraft(e)} className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
              <label className="flex flex-col gap-1">
                <span className="wb-muted font-medium">Assigned agent</span>
                <select className="wb-input min-h-[44px]" value={agentId} onChange={e => setAgentId(e.target.value)}>
                  <option value="">Unassigned draft</option>
                  {agents.map(a => <option key={a.id} value={a.id}>{a.name} · {a.localDraftId}</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="wb-muted font-medium">Service name</span>
                <input className="wb-input min-h-[44px]" value={name} onChange={(e) => setName(e.target.value)} placeholder="My Custom Checklist Verifier" />
              </label>
              <label className="flex flex-col gap-1">
                <span className="wb-muted font-medium">Required inputs</span>
                <input className="wb-input min-h-[44px]" value={inputsSchema} onChange={(e) => setInputsSchema(e.target.value)} placeholder="Markdown checklist + target deadline" />
              </label>
              <label className="flex flex-col gap-1">
                <span className="wb-muted font-medium">Deliverable output</span>
                <input className="wb-input min-h-[44px]" value={deliverableSpec} onChange={(e) => setDeliverableSpec(e.target.value)} placeholder="Structured pass/fail readiness report" />
              </label>
              <label className="flex flex-col gap-1">
                <span className="wb-muted font-medium">Acceptance rule</span>
                <input className="wb-input min-h-[44px]" value={acceptanceRule} onChange={(e) => setAcceptanceRule(e.target.value)} placeholder="Every requirement cited with evidence" />
              </label>
              <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-2">
                <span className="wb-muted">Sharing with another device, public listing, and pricing remain separate explicit decisions.</span>
                <button type="submit" className="wb-btn wb-btn-accent min-h-[44px] px-4" disabled={busy}>
                  <Plus size={14} aria-hidden="true" />
                  {busy ? 'Saving…' : editing ? 'Save changes' : 'Create blank draft'}
                </button>
              </div>
              {editing && <div>
                Editing invalidates the trial and withdraws previous grants.
                <button type="button" className="wb-btn min-h-[44px]" disabled={busy} onClick={reset}>Cancel edit</button>
              </div>}
            </form>
          </section>

          <section className="wb-panel rounded-xl border p-5 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Your Private Services ({services.length})</h3>
              <input className="wb-input min-h-[44px] w-64 max-w-full" value={trialInput} onChange={(e) => setTrialInput(e.target.value)} aria-label="Fresh trial input" placeholder="Fresh trial input…" />
            </div>
            {services.length === 0 ? (
              <p className="wb-muted py-4 text-center">No custom services yet — create a blank draft above.</p>
            ) : (
              services.map((svc) => (
                <div key={svc.id} className="wb-panel-alt rounded-lg border p-3.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <strong>{svc.name}</strong>
                      <span className="wb-muted ml-2 font-mono text-[10px]">rev:{svc.serviceRevisionHash.slice(0, 12)}</span>
                    </div>
                    <div className="flex gap-1.5">
                      <span className="wb-badge">{svc.status}</span>
                      <span className="wb-badge">{svc.visibilityLabel}</span>
                    </div>
                  </div>
                  <p className="wb-muted break-words">{svc.agentId ? agents.find(a => a.id === svc.agentId)?.name ?? 'Check agent binding' : 'Edit to assign an agent'} · {svc.acceptanceRule}</p>
                  {svc.lastTrial?.output && <div className="wb-panel rounded-lg p-3">
                    <p className="break-words">Trial input · {svc.lastTrial.inputSummary}</p>
                    <pre className="my-2 whitespace-pre-wrap break-words">{svc.lastTrial.output}</pre>
                    <p className="wb-muted break-all">{svc.lastTrial.source}</p>
                  </div>}
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className="wb-btn min-h-[44px]" disabled={busy} onClick={() => {
                      setEditing(svc.id); setName(svc.name); setAgentId(svc.agentId); setInputsSchema(svc.inputsSchema);
                      setDeliverableSpec(svc.deliverableSpec); setAcceptanceRule(svc.acceptanceRule);
                    }}>Edit draft</button>
                    <button type="button" className="wb-btn min-h-[44px]" disabled={busy} onClick={() => setPreviewSvc(svc)}>
                      <Eye size={13} aria-hidden="true" /> Buyer Preview
                    </button>
                    <button type="button" className="wb-btn min-h-[44px]" disabled={busy || !trialInput.trim() || !svc.agentId} onClick={() => void runServiceAction(svc.id, 'trials', { freshInput: trialInput })}>
                      <FlaskConical size={13} aria-hidden="true" /> Run trial
                    </button>
                    <button type="button" className="wb-btn wb-btn-accent min-h-[44px]" disabled={busy || svc.status !== 'Awaiting review'} onClick={() => void runServiceAction(svc.id, 'activate-private', { acceptOutput: true, trialId: svc.lastTrial?.trialId })}>
                      <ShieldCheck size={13} aria-hidden="true" /> Accept output and activate privately
                    </button>
                    <button type="button" className="wb-btn min-h-[44px]" disabled={busy} onClick={() => void runServiceAction(svc.id, 'revoke-access')}>
                      <ShieldAlert size={13} aria-hidden="true" /> Revoke access
                    </button>
                  </div>
                </div>
              ))
            )}
          </section>
        </>
      )}

      {subTab === 'console' && <JobServiceConsole onStatus={onStatus} onError={onError} />}
      {subTab === 'trials' && <JobTrials onStatus={onStatus} onError={onError} />}

      {previewSvc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'var(--wb-overlay)' }} role="dialog" aria-modal="true" aria-labelledby="buyer-preview-title">
          <div className="wb-panel w-full max-w-lg rounded-2xl border p-5 text-xs space-y-3">
            <div className="flex items-center justify-between">
              <h3 id="buyer-preview-title" className="text-sm font-semibold">Buyer Preview · {previewSvc.name}</h3>
              <button type="button" className="wb-btn min-h-[44px]" onClick={() => setPreviewSvc(null)} aria-label="Close buyer preview">
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <p className="wb-muted">Audience: <strong>{previewSvc.visibilityLabel}</strong> · Publicly listed: <strong>{previewSvc.publicListed ? 'Yes' : 'No (Private)'}</strong></p>
            <dl className="wb-panel-alt space-y-1.5 rounded-lg border p-3">
              <div><dt className="wb-muted">Inputs</dt><dd>{previewSvc.inputsSchema}</dd></div>
              <div><dt className="wb-muted">Deliverable</dt><dd>{previewSvc.deliverableSpec}</dd></div>
              <div><dt className="wb-muted">Acceptance rule</dt><dd>{previewSvc.acceptanceRule}</dd></div>
              <div><dt className="wb-muted">Bound revision</dt><dd className="font-mono">{previewSvc.serviceRevisionHash.slice(0, 20)}…</dd></div>
            </dl>
          </div>
        </div>
      )}
    </div>
  );
}
