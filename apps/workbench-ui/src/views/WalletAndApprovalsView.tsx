// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useState } from 'react';
import { Wallet } from 'lucide-react';
import { nativeDesktop } from '../lib/native-desktop';
import { UnifiedRequestsInboxView } from './SystemParityViews';

interface WalletStatus {
  locked: boolean;
  requestsPaused: boolean;
  pendingApprovals: number;
  automaticSpendLabel: string;
}
interface WalletHistory {
  items: { operationId: string; summary: string; paymentStatus: string; deliveryStatus: string; recoveryStatus: string }[];
}

function NativeWallet({ history = false }: { history?: boolean }) {
  const [status, setStatus] = useState<WalletStatus | null>(null);
  const [orders, setOrders] = useState<WalletHistory | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(true);
  const refresh = useCallback(async () => {
    setBusy(true);
    setMessage('');
    setStatus(null);
    setOrders(null);
    try {
      const state = await nativeDesktop<WalletStatus>('get_wallet_mode_status');
      if (typeof state?.locked !== 'boolean' || !Number.isInteger(state.pendingApprovals)) throw new Error();
      setStatus(state);
      if (history) setOrders(await nativeDesktop<WalletHistory>('list_wallet_history', { limit: 25 }));
    } catch {
      setMessage('Native wallet information unavailable. Open Agent Wallet to review requests and check delivery before retrying any order.');
    } finally {
      setBusy(false);
    }
  }, [history]);
  useEffect(() => { void refresh(); }, [refresh]);
  const review = async () => {
    setBusy(true);
    try {
      await nativeDesktop('open_wallet_review', { requestId: null });
      setMessage('Review the request in the private wallet window.');
    } catch {
      setMessage('Could not open the request. Refresh the wallet before continuing.');
    } finally { setBusy(false); }
  };

  return (
    <section className="wb-panel space-y-3 rounded-xl border p-5 text-sm">
      <h2 className="flex items-center gap-2 font-semibold"><Wallet aria-hidden="true" size={18} />Agent Wallet</h2>
      <p className="wb-muted">Browse only · $0. Opening a request here cannot sign or pay.</p>
      {status && <p>{status.locked ? 'Locked' : 'Unlocked'} · {status.requestsPaused ? 'Requests paused' : 'Requests enabled'} · {status.pendingApprovals} pending</p>}
      {message && <p role="status">{message}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="wb-btn min-h-[44px]" onClick={() => void refresh()} disabled={busy}>
          {busy ? 'Checking wallet…' : 'Refresh wallet'}
        </button>
        {status && status.pendingApprovals > 0 && <button type="button" className="wb-btn min-h-[44px]" onClick={() => void review()} disabled={busy}>
          Review in Wallet
        </button>}
        <a className="wb-btn min-h-[44px]" href="https://wallet.agent-os-protocol.com/" target="_blank" rel="noopener noreferrer">Open Web Wallet</a>
      </div>
      {orders && <div className="space-y-2">
        <h3 className="font-semibold">Recent wallet activity</h3>
        {orders.items.length === 0 && <p>No recorded activity in this wallet.</p>}
        {orders.items.map(item => <article key={item.operationId} className="wb-panel-alt rounded-lg border p-3">
          <strong>{item.summary}</strong>
          <p>Payment {item.paymentStatus} · Delivery {item.deliveryStatus} · Recovery {item.recoveryStatus}</p>
        </article>)}
      </div>}
    </section>
  );
}

export function WalletView() {
  return <NativeWallet history />;
}
export function ApprovalsView() {
  return <div className="space-y-4"><NativeWallet /><UnifiedRequestsInboxView /></div>;
}
