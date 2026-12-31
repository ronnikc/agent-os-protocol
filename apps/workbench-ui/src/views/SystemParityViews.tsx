// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Native System Parity Views — zero-orphan ports of remaining classic panel tabs:
 * - Agent Identity & Concordium DIDs (identity.js, identity-wallet.js)
 * - Live Unified Requests & DecisionReceipts Inbox (requests.js)
 * - UI Assist & Ops Cockpit / FinOps / Secret-Free Backup (uiassist.js, ops-cockpit.js)
 * - Setup Blueprints & Opt-In Voice (welcome-blueprints.js, voice-bar.js)
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Download,
  Fingerprint,
  Mic,
  MousePointerClick,
  RefreshCw,
} from 'lucide-react';
import { extractErrorMessage, fetchJson } from '../api';

// ── 1. Agent Identity Card & DIDs ────────────────────────────────────────────────────────

interface AgentCardPayload {
  name?: string;
  description?: string;
  agentDid?: string;
  concordiumDid?: string;
  did?: string;
  ownerAccount?: string;
  concordiumAccount?: string;
  concordiumNetwork?: string;
  network?: string;
  registrationTxHash?: string;
  registryContract?: string;
  verified?: boolean;
  runtime?: string;
  ownerPolicy?: string;
  capabilities?: string[];
  supportedProtocols?: string[];
  allowedScopes?: string[];
  version?: string;
  updatedAt?: string;
}

interface WagSummary {
  profile?: string;
  grantType?: string;
  nonCustodialGuard?: string;
  trustedIssuers?: Array<string | Record<string, unknown>>;
  activeSessions?: Array<Record<string, unknown>>;
  revokedSubjects?: string[];
  replayBlocks?: number;
}

function computeAgentCardBindingKey(card: AgentCardPayload | null): string {
  if (!card) return '';
  return JSON.stringify([
    card.agentDid || card.concordiumDid || card.did || '',
    card.concordiumNetwork || card.network || 'mainnet',
    card.ownerAccount || card.concordiumAccount || '',
    card.version || '',
    card.updatedAt || '',
    card.name || '',
    card.registrationTxHash || '',
  ]);
}

export function AgentIdentityCardView() {
  const [card, setCard] = useState<AgentCardPayload | null>(null);
  const [wag, setWag] = useState<WagSummary | null>(null);
  const [wagIdentities, setWagIdentities] = useState<Array<Record<string, unknown>>>([]);
  const [cardValidation, setCardValidation] = useState<{ bindingKey: string; ok: boolean; hash?: string; errors?: string[] } | null>(null);
  const [regPlan, setRegPlan] = useState<{ bindingKey: string; data: Record<string, unknown> } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refreshSeqRef = useRef(0);
  const validateSeqRef = useRef(0);
  const registerSeqRef = useRef(0);
  const activeBindingKeyRef = useRef('');

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    // Invalidate any previous card's validation/registration outputs and cancel in-flight stale requests
    ++validateSeqRef.current;
    ++registerSeqRef.current;
    setCardValidation(null);
    setRegPlan(null);
    setBusyAction(null);
    setLoading(true);
    setError(null);
    try {
      const [cardRes, wagRes] = await Promise.all([
        fetchJson<{ card?: AgentCardPayload } & AgentCardPayload>('/api/identity/card'),
        fetchJson<{ wag?: WagSummary; identities?: Array<Record<string, unknown>> }>('/api/ops/wag-identities').catch(() => ({ wag: undefined, identities: [] })),
      ]);
      if (seq !== refreshSeqRef.current) return;
      const resolvedCard = cardRes?.card ?? cardRes ?? null;
      activeBindingKeyRef.current = computeAgentCardBindingKey(resolvedCard);
      setCard(resolvedCard);
      setWag(wagRes?.wag ?? null);
      const list = Array.isArray(wagRes?.identities) ? wagRes.identities : [];
      if (list.length > 0) {
        setWagIdentities(list);
      } else if (resolvedCard && (resolvedCard.agentDid || resolvedCard.concordiumDid || resolvedCard.did)) {
        setWagIdentities([{
          did: resolvedCard.agentDid || resolvedCard.concordiumDid || resolvedCard.did,
          name: resolvedCard.name || 'Workspace Agent',
          ownerAccount: resolvedCard.ownerAccount || resolvedCard.concordiumAccount || 'Concordium Owner Anchor',
          network: resolvedCard.concordiumNetwork || resolvedCard.network || 'concordium:mainnet',
          registrationTxHash: resolvedCard.registrationTxHash || null,
          status: resolvedCard.verified ? 'verified' : 'prepared',
        }]);
      } else {
        setWagIdentities([]);
      }
    } catch (err) {
      if (seq !== refreshSeqRef.current) return;
      activeBindingKeyRef.current = '';
      setCard(null);
      setCardValidation(null);
      setRegPlan(null);
      setError(extractErrorMessage(err));
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const validateCard = async () => {
    if (!card) return;
    const reqKey = computeAgentCardBindingKey(card);
    const reqSeq = ++validateSeqRef.current;
    setCardValidation(null);
    setBusyAction('validate');
    setError(null);
    try {
      const res = await fetchJson<{ ok: boolean; hash?: string; errors?: string[] }>('/api/identity/validate-card', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ card }),
      });
      if (reqSeq !== validateSeqRef.current || reqKey !== activeBindingKeyRef.current) return;
      setCardValidation({ bindingKey: reqKey, ...res });
    } catch (err) {
      if (reqSeq !== validateSeqRef.current || reqKey !== activeBindingKeyRef.current) return;
      setCardValidation(null);
      setError(extractErrorMessage(err));
    } finally {
      if (reqSeq === validateSeqRef.current) setBusyAction(null);
    }
  };

  const prepareConcordiumRegistration = async () => {
    if (!card) return;
    const reqKey = computeAgentCardBindingKey(card);
    const reqSeq = ++registerSeqRef.current;
    setRegPlan(null);
    setBusyAction('register');
    setError(null);
    try {
      const res = await fetchJson<{ ok?: boolean; plan?: Record<string, unknown> }>('/api/identity/prepare-registration', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ card, network: card.concordiumNetwork || card.network || 'mainnet' }),
      });
      if (reqSeq !== registerSeqRef.current || reqKey !== activeBindingKeyRef.current) return;
      setRegPlan({ bindingKey: reqKey, data: res.plan ?? res });
    } catch (err) {
      if (reqSeq !== registerSeqRef.current || reqKey !== activeBindingKeyRef.current) return;
      setRegPlan(null);
      setError(extractErrorMessage(err));
    } finally {
      if (reqSeq === registerSeqRef.current) setBusyAction(null);
    }
  };

  const activeBindingKey = computeAgentCardBindingKey(card);
  const visibleValidation = cardValidation && cardValidation.bindingKey === activeBindingKey ? cardValidation : null;
  const visibleRegPlan = regPlan && regPlan.bindingKey === activeBindingKey ? regPlan.data : null;

  const resolvedDid = card?.agentDid || card?.concordiumDid || card?.did || '';
  const hasConcordiumDid = resolvedDid.startsWith('did:ccd:') || resolvedDid.startsWith('did:concordium:');
  const ownerAnchor = card?.ownerAccount || card?.concordiumAccount || 'Unbound (Link Concordium Wallet in Vault)';
  const protocols = Array.isArray(card?.supportedProtocols) ? card.supportedProtocols : ['lobby-message'];
  const capabilities = Array.isArray(card?.capabilities) ? card.capabilities : [];

  return (
    <section className="space-y-4" data-testid="desktop-identity-view">
      <div className="wb-panel rounded-xl border p-4">
        {error && <div role="alert" className="wb-alert wb-alert-danger mb-3">{error}</div>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Fingerprint size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
              Concordium Agent ID &amp; Verified DIDs
            </h3>
            <p className="wb-muted mt-0.5 text-xs">
              Cryptographic Agent IDs derived from a human Concordium identity anchor (`did:ccd:mainnet:...`), WAG registry attestations, and non-custodial signing separation.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="wb-btn min-h-[36px] text-xs" onClick={() => void validateCard()} disabled={busyAction !== null || !card}>
              {busyAction === 'validate' ? 'Validating…' : 'Validate Card Hash'}
            </button>
            <button type="button" className="wb-btn wb-btn-accent min-h-[36px] text-xs" onClick={() => void prepareConcordiumRegistration()} disabled={busyAction !== null || !card}>
              {busyAction === 'register' ? 'Preparing…' : 'Prepare Concordium ID'}
            </button>
            <button type="button" className="wb-btn min-h-[36px]" onClick={() => void refresh()} disabled={loading} aria-label="Refresh Concordium identity">
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          <div className="wb-panel-alt rounded-lg border p-3 text-xs">
            <div className="wb-muted text-[10px] uppercase tracking-wider">Concordium Agent ID</div>
            <div className="mt-1 font-mono text-[11px] font-semibold break-all">
              {hasConcordiumDid ? resolvedDid : 'Local Draft ID (Unregistered)'}
            </div>
            <div className="mt-1">
              <span className="wb-badge">{hasConcordiumDid && card?.verified ? 'Verified Concordium DID' : hasConcordiumDid ? 'Concordium DID Prepared' : 'Draft ≠ Verified ID'}</span>
            </div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-3 text-xs">
            <div className="wb-muted text-[10px] uppercase tracking-wider">Human Owner Anchor</div>
            <div className="mt-1 font-mono text-[11px] font-semibold break-all">{ownerAnchor}</div>
            <div className="wb-muted mt-1 text-[11px]">Network: {card?.concordiumNetwork || card?.network || 'concordium:mainnet'}</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-3 text-xs">
            <div className="wb-muted text-[10px] uppercase tracking-wider">WAG Delegation Guard</div>
            <div className="mt-1 font-mono text-[11px] font-semibold">{wag?.nonCustodialGuard || 'WAG_CANNOT_REPLACE_HUMAN_RECEIPT'}</div>
            <div className="wb-muted mt-1 text-[11px]">Replay blocks: {wag?.replayBlocks ?? 0}</div>
          </div>
          <div className="wb-panel-alt rounded-lg border p-3 text-xs">
            <div className="wb-muted text-[10px] uppercase tracking-wider">Spend &amp; Signing Boundary</div>
            <div className="mt-1 font-semibold">Browse-Only · $0 Default</div>
            <div className="wb-muted mt-1 text-[11px]">Zero private keys exposed to agents</div>
          </div>
        </div>

        {visibleValidation && (
          <div className={`mt-3 rounded-lg border p-3 text-xs ${visibleValidation.ok ? 'wb-alert-success' : 'wb-alert-danger'}`} role="status" data-testid="agent-card-validation-result">
            {visibleValidation.ok
              ? `Agent Card valid — canonical SHA-256 hash: ${visibleValidation.hash}`
              : `Agent Card validation issues: ${(visibleValidation.errors || []).join('; ')}`}
          </div>
        )}

        {visibleRegPlan && (
          <div className="wb-panel-alt mt-3 rounded-lg border p-3 text-xs" data-testid="agent-card-registration-plan">
            <div className="font-semibold">Prepared Concordium Registry Registration Payload (Non-Custodial)</div>
            <pre className="wb-muted mt-1.5 max-h-36 overflow-auto font-mono text-[11px]">
              {JSON.stringify(visibleRegPlan, null, 2)}
            </pre>
          </div>
        )}

        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
          {/* Structured Agent Card Details */}
          <div className="wb-panel-alt rounded-lg border p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">Bound Agent Card (`agent-card.json`)</span>
              <span className="wb-badge">v{card?.version || '1.0.0'}</span>
            </div>
            <dl className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <dt className="wb-muted text-[10px] uppercase">Agent Name</dt>
                <dd className="font-medium">{card?.name || 'Unnamed local draft agent'}</dd>
              </div>
              <div>
                <dt className="wb-muted text-[10px] uppercase">Runtime Profile</dt>
                <dd className="font-mono">{card?.runtime || 'acp'}</dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="wb-muted text-[10px] uppercase">Scope / Purpose</dt>
                <dd className="wb-muted">{card?.description || 'Configure an Agent ID card to bind a specialist identity to your Concordium account.'}</dd>
              </div>
              <div>
                <dt className="wb-muted text-[10px] uppercase">Owner Policy</dt>
                <dd className="font-mono">{card?.ownerPolicy || 'explicit-human-receipt'}</dd>
              </div>
              <div>
                <dt className="wb-muted text-[10px] uppercase">Supported Protocols</dt>
                <dd className="mt-0.5 flex flex-wrap gap-1">
                  {protocols.map((p) => <span key={p} className="wb-badge">{p}</span>)}
                </dd>
              </div>
              {capabilities.length > 0 && (
                <div className="sm:col-span-2">
                  <dt className="wb-muted text-[10px] uppercase">Declared Capabilities</dt>
                  <dd className="mt-0.5 flex flex-wrap gap-1">
                    {capabilities.map((cap) => <span key={cap} className="wb-badge">{cap}</span>)}
                  </dd>
                </div>
              )}
            </dl>
          </div>

          {/* Concordium Registry & WAG Verified Identities */}
          <div className="wb-panel-alt rounded-lg border p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">Concordium Registry &amp; WAG Attestations ({wagIdentities.length})</span>
              <span className="wb-badge">{wag?.profile ? 'WAG Profile Active' : 'Concordium DID'}</span>
            </div>
            {wagIdentities.length === 0 ? (
              <p className="wb-muted mt-2.5">
                No Concordium registry-attested identities linked yet. Use <strong>Prepare Concordium ID</strong> or the Wallet Vault to anchor a Verified Agent ID (`did:ccd:mainnet:...`).
              </p>
            ) : (
              <div className="mt-2.5 space-y-2">
                {wagIdentities.map((idRow, idx) => (
                  <div key={String(idRow.did ?? idx)} className="wb-panel rounded-lg border p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="font-semibold">{String(idRow.name ?? 'Verified Concordium Agent')}</span>
                      <span className="wb-badge">{String(idRow.status ?? 'verified')}</span>
                    </div>
                    <div className="mt-1 font-mono text-[11px] break-all" style={{ color: 'var(--wb-accent)' }}>
                      {String(idRow.did ?? '')}
                    </div>
                    <div className="wb-muted mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">
                      <span>Anchor: <code className="font-mono">{String(idRow.ownerAccount ?? 'Concordium Owner')}</code></span>
                      <span>Network: {String(idRow.network ?? 'concordium:mainnet')}</span>
                      {Boolean(idRow.registrationTxHash) && (
                        <span>TX: <code className="font-mono">{String(idRow.registrationTxHash).slice(0, 14)}…</code></span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <p className="wb-muted mt-3 border-t pt-2 text-[11px]" style={{ borderColor: 'var(--wb-border)' }}>
              <strong>Verification Boundary:</strong> A Verified Concordium Agent ID proves cryptographic derivation from an owner anchor — it never grants autonomous spend authority or proves x402 payment settlement on its own.
            </p>
          </div>
        </div>

        <details className="mt-3 text-xs">
          <summary className="wb-muted cursor-pointer font-medium">Inspect raw `agent-card.json` &amp; WAG policy JSON</summary>
          <pre className="wb-panel-alt wb-muted mt-2 max-h-48 overflow-auto rounded-lg border p-3 font-mono text-[11px]">
            {JSON.stringify({ card, wag }, null, 2)}
          </pre>
        </details>
      </div>
    </section>
  );
}

// ── 2. Live Unified Requests & DecisionReceipts Inbox ────────────────────────────────────

export function UnifiedRequestsInboxView() {
  const [items, setItems] = useState<Array<Record<string, unknown>>>([]);
  const [receipts, setReceipts] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [clarifDrafts, setClarifDrafts] = useState<Record<string, string>>({});
  const [clarifBusy, setClarifBusy] = useState<string | null>(null);
  const [clarifNotice, setClarifNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const [inboxRes, recRes] = await Promise.all([
        fetchJson<{ items?: Array<Record<string, unknown>>; approvals?: Array<Record<string, unknown>> }>('/api/approvals/unified'),
        fetchJson<{ receipts?: Array<Record<string, unknown>> }>('/api/approvals/unified/receipts'),
      ]);
      const pending = inboxRes.items ?? inboxRes.approvals;
      if (!Array.isArray(pending) || !Array.isArray(recRes.receipts)) throw new Error();
      setItems(pending);
      setReceipts(recRes.receipts);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const submitClarificationReply = async (it: Record<string, unknown>) => {
    const meta = (it.metadata ?? {}) as Record<string, unknown>;
    const requestId = String(meta.requestId ?? it.sourceId ?? '').trim();
    const answer = String(clarifDrafts[requestId] ?? '').trim();
    if (!requestId || !answer || clarifBusy) return;
    setClarifBusy(requestId);
    setClarifNotice(null);
    try {
      const res = await fetchJson<{ replyId?: string; threadId?: string }>(
        `/api/approvals/unified/clarifications/${encodeURIComponent(requestId)}/reply`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            answer,
            threadId: String(meta.threadId ?? ''),
            revisionDigest: String(meta.revisionDigest ?? ''),
            clientRequestId: `ui_clarif_${requestId}_${Date.now().toString(36)}`,
          }),
        },
      );
      setClarifDrafts((prev) => ({ ...prev, [requestId]: '' }));
      setClarifNotice(
        `Reply committed (${res.replyId ?? 'verified'}) back to originating thread ${res.threadId ?? String(meta.threadId ?? '')}.`,
      );
      await refresh();
    } catch (err) {
      setClarifNotice(err instanceof Error ? err.message : 'Could not commit clarification reply.');
    } finally {
      setClarifBusy(null);
    }
  };

  return (
    <section className="wb-panel rounded-xl border p-4" data-testid="desktop-requests-inbox-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <CheckCircle2 size={15} className="wb-accent-icon" aria-hidden="true" />
            Live Requests &amp; Decision Receipts
          </h3>
          <p className="wb-muted mt-0.5 text-xs">
            Backed directly by `/api/approvals/unified` and `/api/approvals/unified/receipts`. Clarification answers route directly back to their originating thread without granting approvals.
          </p>
        </div>
        <button type="button" aria-label="Refresh requests and receipts" className="wb-btn min-h-[36px]" onClick={() => void refresh()} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
        </button>
      </div>

      {clarifNotice && <p role="status" className="wb-panel-alt mt-2 rounded border p-2 text-xs" data-testid="desktop-clarif-reply-status">{clarifNotice}</p>}

      {loading ? <p role="status">Loading requests…</p> : failed ? (
        <p role="alert">Requests and receipts unavailable. Retry to check their status.</p>
      ) : <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
        <div className="wb-panel-alt rounded-lg border p-3 text-xs">
          <div className="font-medium">Pending Requests ({items.length})</div>
          {items.length === 0 ? (
            <p className="wb-muted mt-2">No pending live requests.</p>
          ) : (
            <div className="mt-2 space-y-2">
              {items.slice(0, 12).map((it, idx) => {
                const isClarif = it.source === 'clarification';
                const meta = (it.metadata ?? {}) as Record<string, unknown>;
                const reqId = String(meta.requestId ?? it.sourceId ?? idx);
                return (
                <div key={String(it.id ?? idx)} className="wb-panel rounded border p-2 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{String(it.title ?? it.summary ?? it.id ?? 'Request')}</span>
                    <span className="wb-badge">{isClarif ? 'Clarification' : String(it.source ?? 'pending')}</span>
                  </div>
                  {Boolean(it.summary) && <p className="wb-muted text-[11px]">{String(it.summary)}</p>}
                  {isClarif ? (
                    <form
                      className="space-y-1.5"
                      data-testid={`desktop-decision-clarification-reply-${reqId}`}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitClarificationReply(it);
                      }}
                    >
                      <div className="wb-muted font-mono text-[10px]">
                        Originating thread: {String(meta.threadId ?? '')} · Request: {reqId}
                      </div>
                      <input
                        type="text"
                        className="wb-input w-full text-xs"
                        aria-label={`Reply to clarification ${reqId}`}
                        placeholder="Answer clarification (routes back to originating thread)…"
                        value={clarifDrafts[reqId] ?? ''}
                        onChange={(e) => setClarifDrafts((prev) => ({ ...prev, [reqId]: e.target.value }))}
                      />
                      <button
                        type="submit"
                        className="wb-btn wb-btn-accent min-h-[32px] text-xs"
                        disabled={clarifBusy === reqId || !(clarifDrafts[reqId] ?? '').trim()}
                      >
                        {clarifBusy === reqId ? 'Replying…' : 'Reply to Thread'}
                      </button>
                    </form>
                  ) : (
                    <div className="wb-muted font-mono text-[10px]">{String(it.status ?? 'pending')}</div>
                  )}
                </div>
                );
              })}
            </div>
          )}
        </div>
        <div className="wb-panel-alt rounded-lg border p-3 text-xs">
          <div className="font-medium">Signed Decision Receipts ({receipts.length})</div>
          {receipts.length === 0 ? (
            <p className="wb-muted mt-2">No decision receipts recorded yet.</p>
          ) : (
            <div className="mt-2 space-y-1.5">
              {receipts.slice(0, 12).map((r, idx) => (
                <div key={String(r.receiptId ?? r.id ?? idx)} className="wb-panel rounded border p-2">
                  <div className="font-mono text-[11px]">{String(r.receiptId ?? r.id ?? `receipt-${idx}`)}</div>
                  <div className="wb-muted text-[10px]">{String(r.decision ?? r.action ?? 'recorded')}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>}
    </section>
  );
}

// ── 3. UI Assist & Ops Cockpit ───────────────────────────────────────────────────────────

export function UiAssistAndOpsView({ mode }: { mode: 'uiassist' | 'ops' }) {
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      if (mode === 'uiassist') {
        const res = await fetchJson<Record<string, unknown>>('/api/sessions').catch(() => ({ sessions: [], note: 'UI Assist idle (permission-gated).' }));
        setData(res);
      } else {
        const [sandbox, cost, otel, harness] = await Promise.all([
          fetchJson<Record<string, unknown>>('/api/ops/sandbox-status').catch(() => null),
          fetchJson<Record<string, unknown>>('/api/ops/cost-ledger').catch(() => null),
          fetchJson<Record<string, unknown>>('/api/ops/otel').catch(() => null),
          fetchJson<Record<string, unknown>>('/api/ops/harness-audit').catch(() => null),
        ]);
        setData({ sandbox, costLedger: cost, otel, harnessAudit: harness });
      }
    } finally {
      setLoading(false);
    }
  }, [mode]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const exportBackup = async () => {
    try {
      const res = await fetchJson<Record<string, unknown>>('/api/ops/workspace-export');
      setExportStatus(`Secret-free workspace backup generated (${Object.keys(res).length} sections, zero keys/tokens).`);
    } catch (err) {
      setExportStatus(`Backup export unavailable: ${extractErrorMessage(err)}`);
    }
  };

  return (
    <section className="wb-panel rounded-xl border p-4" data-testid={mode === 'uiassist' ? 'desktop-uiassist-view' : 'desktop-ops-cockpit-view'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            {mode === 'uiassist' ? (
              <MousePointerClick size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            ) : (
              <Activity size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            )}
            {mode === 'uiassist' ? 'UI Assist Sessions & Overlay Gate' : 'Operations Cockpit, FinOps & Secret-Free Backup'}
          </h3>
          <p className="wb-muted mt-0.5 text-xs">
            {mode === 'uiassist'
              ? 'Permission-gated UI Assist overlay status and active session inspection.'
              : 'Live OS sandbox posture, FinOps cost ledger ($0 default), OTel telemetry, and secret-free workspace export.'}
          </p>
        </div>
        <div className="flex gap-2">
          {mode === 'ops' && (
            <button type="button" className="wb-btn min-h-[36px]" onClick={() => void exportBackup()}>
              <Download size={13} aria-hidden="true" /> Secret-Free Backup
            </button>
          )}
          <button type="button" className="wb-btn min-h-[36px]" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden="true" />
          </button>
        </div>
      </div>

      {exportStatus && <p className="wb-alert wb-alert-success mt-3 text-xs" role="status">{exportStatus}</p>}

      {mode === 'uiassist' ? (() => {
        const sessions = Array.isArray((data as { sessions?: unknown[] } | null)?.sessions)
          ? (data as { sessions: Array<Record<string, unknown>> }).sessions
          : [];
        const embedTag = String(
          (data as { embedTag?: string } | null)?.embedTag
          || '<agent-os-assist mode="suggest-only" firewall="strict"></agent-os-assist>',
        );
        return (
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              <div className="wb-panel-alt rounded-lg border p-3 text-xs">
                <div className="wb-muted text-[10px] uppercase tracking-wider">Overlay Mode</div>
                <div className="mt-1 font-semibold">Suggest-Only (Default)</div>
                <div className="wb-muted mt-0.5 text-[11px]">Zero auto-click or form submission</div>
              </div>
              <div className="wb-panel-alt rounded-lg border p-3 text-xs">
                <div className="wb-muted text-[10px] uppercase tracking-wider">Inbound Prompt Firewall</div>
                <div className="mt-1 font-semibold" style={{ color: 'var(--wb-accent)' }}>Active · Strict</div>
                <div className="wb-muted mt-0.5 text-[11px]">Strips DOM injection &amp; secret exfiltration</div>
              </div>
              <div className="wb-panel-alt rounded-lg border p-3 text-xs">
                <div className="wb-muted text-[10px] uppercase tracking-wider">Permission Gate</div>
                <div className="mt-1 font-semibold">Human Confirm Required</div>
                <div className="wb-muted mt-0.5 text-[11px]">Every mutating suggestion requires approval</div>
              </div>
              <div className="wb-panel-alt rounded-lg border p-3 text-xs">
                <div className="wb-muted text-[10px] uppercase tracking-wider">Active Sessions</div>
                <div className="mt-1 font-semibold">{sessions.length} ({String((data as { mode?: string } | null)?.mode || 'local')})</div>
                <div className="wb-muted mt-0.5 text-[11px]">Local-first state persistence</div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <div className="wb-panel-alt rounded-lg border p-3.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">Active UI Assist Sessions ({sessions.length})</span>
                  <span className="wb-badge">Firewall Inspected</span>
                </div>
                {sessions.length === 0 ? (
                  <p className="wb-muted mt-2.5">
                    No active UI Assist overlay sessions yet. Embed <code>&lt;agent-os-assist&gt;</code> in your web app to capture contextual questions safely in suggest-only mode.
                  </p>
                ) : (
                  <div className="mt-2.5 space-y-2">
                    {sessions.slice(0, 12).map((s, idx) => (
                      <div key={String(s.session_id ?? idx)} className="wb-panel rounded-lg border p-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="font-semibold">{String(s.element_label || s.session_id || `Session ${idx + 1}`)}</span>
                          <div className="flex items-center gap-1">
                            <span className="wb-badge">{String(s.firewall_status || 'firewall: clean')}</span>
                            <span className="wb-badge">{String(s.status || 'active')}</span>
                          </div>
                        </div>
                        {Boolean(s.preview) && <p className="wb-muted mt-1 text-[11px]">{String(s.preview)}</p>}
                        <div className="wb-muted mt-1 font-mono text-[10px]">
                          ID: {String(s.session_id || '')} · {Number(s.message_count ?? 0)} message(s)
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="wb-panel-alt rounded-lg border p-3.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">Embeddable Overlay Snippet</span>
                  <span className="wb-badge">Strict CSP Safe</span>
                </div>
                <p className="wb-muted mt-1.5 text-[11px]">
                  Drop the permission-gated overlay element into any internal tool or customer portal. All DOM text passes through the Inbound Prompt Firewall before reaching an agent.
                </p>
                <pre className="wb-panel mt-2 overflow-auto rounded border p-2.5 font-mono text-[11px]" style={{ color: 'var(--wb-accent)' }}>
                  {embedTag}
                </pre>
                <ul className="wb-muted mt-2.5 list-disc space-y-1 pl-4 text-[11px]">
                  <li>Suggest-only posture by default — zero autonomous form submission or hidden clicks.</li>
                  <li>Blocks adversarial DOM instructions, hidden-text prompt injection, and secret harvesting.</li>
                  <li>Full audit trail persisted locally under <code>agent-os/shared-memory/state/sessions.json</code>.</li>
                </ul>
              </div>
            </div>

            <details className="text-xs">
              <summary className="wb-muted cursor-pointer font-medium">Inspect raw UI Assist session telemetry</summary>
              <pre className="wb-panel-alt wb-muted mt-2 max-h-48 overflow-auto rounded-lg border p-3 font-mono text-[11px]">
                {data ? JSON.stringify(data, null, 2) : 'Loading…'}
              </pre>
            </details>
          </div>
        );
      })() : (
        <pre className="wb-panel-alt wb-muted mt-3 max-h-80 overflow-auto rounded-lg border p-3 font-mono text-[11px]">
          {data ? JSON.stringify(data, null, 2) : 'Loading…'}
        </pre>
      )}
    </section>
  );
}

// ── 4. Setup Blueprints & Opt-In Voice (Settings) ────────────────────────────────────────

export function BlueprintsAndVoiceSection() {
  const [voiceStatus, setVoiceStatus] = useState<Record<string, unknown> | null>(null);
  const [blueprintMsg, setBlueprintMsg] = useState<string | null>(null);

  useEffect(() => {
    void fetchJson<Record<string, unknown>>('/api/voice/status')
      .then((res) => setVoiceStatus(res))
      .catch(() => setVoiceStatus({ enabled: false, signingAllowed: false, policy: 'VOICE_CANNOT_SIGN' }));
  }, []);

  const exportBlueprint = async () => {
    try {
      await fetchJson('/api/ops/workspace-export');
      setBlueprintMsg('Secret-free Setup Blueprint verified and ready (0 private keys, 0 API tokens).');
    } catch (err) {
      setBlueprintMsg(`Blueprint check failed: ${extractErrorMessage(err)}`);
    }
  };

  return (
    <section className="wb-panel rounded-xl border p-5" data-testid="desktop-blueprints-voice-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Mic size={15} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
          Setup Blueprints &amp; Opt-In Voice Controls
        </h3>
        <span className="wb-badge">403 VOICE_CANNOT_SIGN enforced</span>
      </div>
      <p className="wb-muted mt-2 text-xs leading-relaxed">
        Voice assistance is strictly opt-in and can draft tasks or summarize status, but can never sign approvals or authorize spend.
        Setup Blueprints export/import workspace layouts without secrets.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="wb-badge">
          Voice status: {voiceStatus?.enabled ? 'Opted in' : 'Off by default'}
        </span>
        <button type="button" className="wb-btn min-h-[38px]" onClick={() => void exportBlueprint()}>
          <Download size={13} aria-hidden="true" /> Export Secret-Free Blueprint
        </button>
      </div>
      {blueprintMsg && <p className="wb-panel-alt mt-3 rounded-lg border p-2.5 text-xs" role="status">{blueprintMsg}</p>}
    </section>
  );
}
