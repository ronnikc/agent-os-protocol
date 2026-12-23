// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprint 40.0.7 — Single-Authority Wallet & Unified Approvals Views (`D09` & `D10`).
 * Strictly reuses Phase 38 wallet-only vault, OS Keychain, private approval review window,
 * and Shared Orders recovery — zero second vault, signing path, or approval queue.
 */

import { useCallback, useEffect, useState } from 'react';
import { CheckSquare, Lock, RefreshCw, ShieldCheck, Wallet } from 'lucide-react';
import { extractErrorMessage, fetchJson } from '../api';

interface WalletBridgeStatus {
  singleVaultAuthority: true;
  secondVaultForbidden: true;
  walletState: string;
  automaticSpendLabel: string;
  unlockGrantsSpend: false;
  launchAtLoginDefault: false;
  pendingApprovals: number;
  supportedStates: string[];
}

interface ApprovalItem {
  id: string;
  actor: string;
  action: string;
  destination: string;
  audience: string;
  duration: string;
  maxCostUsd: number;
  termsDigest: string;
  status: string;
}

export function WalletView() {
  const [status, setStatus] = useState<WalletBridgeStatus | null>(null);
  const [reconcileNote, setReconcileNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void fetchJson<WalletBridgeStatus>('/api/desktop/wallet/bridge-status')
      .then(setStatus)
      .catch(() => {});
  }, []);

  const handleCheckOrder = async () => {
    setBusy(true);
    try {
      const res = await fetchJson<{ duplicateChargePrevented: boolean; additionalChargeUsd: number }>('/api/desktop/orders/reconcile', {
        method: 'POST',
        body: JSON.stringify({ orderId: 'demo-check-order', txHash: '0x0000reconcile' }),
      });
      setReconcileNote(
        `Shared Orders check complete: duplicateChargePrevented=${String(res.duplicateChargePrevented)}, additionalCharge=$${res.additionalChargeUsd}.`,
      );
    } catch (err) {
      setReconcileNote(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wb-panel rounded-xl border p-5 space-y-4 text-xs" data-testid="desktop-wallet-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <Wallet size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Agent Wallet (Single Authority)
          </h2>
          <p className="wb-muted">
            Reuses the Phase 38 native Agent Wallet vault and OS Keychain directly — zero second vault and zero duplicate signing path.
          </p>
        </div>
        <span className="wb-badge" style={{ borderColor: 'var(--wb-success)', color: 'var(--wb-success)' }}>
          {status?.walletState ?? 'Locked'} · {status?.automaticSpendLabel ?? 'Browse only · $0'}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="wb-panel-alt rounded-lg border p-3">
          <div className="wb-muted text-[11px]">Unlock rule</div>
          <div className="mt-1 font-semibold">Unlocking grants no spend</div>
        </div>
        <div className="wb-panel-alt rounded-lg border p-3">
          <div className="wb-muted text-[11px]">Deep links (`agent-os://`)</div>
          <div className="mt-1 font-semibold">Review only · never signs on click</div>
        </div>
        <div className="wb-panel-alt rounded-lg border p-3">
          <div className="wb-muted text-[11px]">Launch at login</div>
          <div className="mt-1 font-semibold">Off by default</div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="wb-btn min-h-[44px]" disabled={busy} onClick={() => void handleCheckOrder()}>
          <RefreshCw size={13} className={busy ? 'animate-spin' : ''} aria-hidden="true" />
          Check original order (0 duplicate charges)
        </button>
        <span className="wb-muted inline-flex items-center gap-1">
          <Lock size={12} aria-hidden="true" />
          States: {(status?.supportedStates ?? ['Locked', 'Paused', 'Disconnected', 'Browse only · $0', 'Authorized (single operation)']).join(' · ')}
        </span>
      </div>

      {reconcileNote && (
        <div role="status" aria-live="polite" className="wb-panel-alt rounded-lg border p-3 font-mono text-[11px]">
          {reconcileNote}
        </div>
      )}
    </section>
  );
}

export function ApprovalsView() {
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadApprovals = useCallback(async () => {
    try {
      const res = await fetchJson<{ items?: ApprovalItem[] }>('/api/desktop/approvals');
      setApprovals(res.items ?? []);
    } catch {
      // Offline resilient
    }
  }, []);

  useEffect(() => {
    void loadApprovals();
  }, [loadApprovals]);

  const decide = async (item: ApprovalItem, decision: 'approve_once' | 'decline') => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetchJson<{ approval: ApprovalItem }>(`/api/desktop/approvals/${encodeURIComponent(item.id)}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, expectedTermsDigest: item.termsDigest }),
      });
      setApprovals((prev) => prev.map((a) => (a.id === item.id ? res.approval : a)));
      setNotice(`Recorded '${res.approval.status}' — signing authority immediately re-locked.`);
    } catch (err) {
      setNotice(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wb-panel rounded-xl border p-5 space-y-4 text-xs" data-testid="desktop-approvals-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <CheckSquare size={16} style={{ color: 'var(--wb-accent)' }} aria-hidden="true" />
            Unified Approvals Queue
          </h2>
          <p className="wb-muted">
            Every decision displays actor, action, destination, audience, duration, and maximum cost including fees — and immediately re-locks after one operation.
          </p>
        </div>
        <span className="wb-badge">Single queue · $0 auto-spend</span>
      </div>

      {notice && (
        <div role="status" aria-live="polite" className="wb-panel-alt rounded-lg border px-3 py-2">
          {notice}
        </div>
      )}

      {approvals.length === 0 ? (
        <div className="wb-panel-alt rounded-lg border p-4 text-center">
          <ShieldCheck size={18} className="mx-auto mb-1" style={{ color: 'var(--wb-success)' }} aria-hidden="true" />
          <p className="font-medium">No pending approval requests.</p>
          <p className="wb-muted mt-1">Deep links and notifications never execute signing on click.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {approvals.map((item) => (
            <div key={item.id} className="wb-panel-alt rounded-lg border p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <strong>{item.actor} — {item.action}</strong>
                <span className="wb-badge">{item.status}</span>
              </div>
              <div className="wb-muted flex flex-wrap gap-3 text-[11px]">
                <span>Destination: {item.destination}</span>
                <span>Audience: {item.audience}</span>
                <span>Duration: {item.duration}</span>
                <span>Max cost (incl. fees): ${item.maxCostUsd}</span>
              </div>
              {item.status === 'pending' && (
                <div className="flex gap-2">
                  <button type="button" className="wb-btn wb-btn-accent min-h-[40px]" disabled={busy} onClick={() => void decide(item, 'approve_once')}>
                    Approve once
                  </button>
                  <button type="button" className="wb-btn min-h-[40px]" disabled={busy} onClick={() => void decide(item, 'decline')}>
                    Decline
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
