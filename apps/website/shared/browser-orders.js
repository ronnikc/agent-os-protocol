// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createSharedOrderRecoveryClient, renderSharedOrdersPanel, verifiedBytes, verifyDirectDelivery } from './orders-client.js?review=38';
import { readGlobalWalletSession, readSellerSessionToken, ensureSellerAuthToken } from './wallet-session.js?v=6.0.0-wc3';

const lobby = 'https://lobby.agent-os-protocol.com';
const prefix = 'agent_os_checkout_ref_v1:';
const changed = () => window.dispatchEvent(new Event('agent-orders-changed'));

function accounts() {
  const { concordiumAddress, evmAddress, solanaAddress } = readGlobalWalletSession();
  return [concordiumAddress, evmAddress, solanaAddress].filter(Boolean);
}

export function localOrders(payers) {
  const rows = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const row = JSON.parse(localStorage.getItem(key));
    if (row?.direct && payers.includes(row.payer) && key === prefix + row.orderId) rows.push(row);
  }
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

// Store public references only. Write uncertainty BEFORE asking an external wallet
// to broadcast. The wallet may disappear before it gives us the transaction hash.
export function beginOrder({ orderId, slug, network, payer, origin }) {
  const key = prefix + orderId;
  const prior = localOrders([payer]).find(o => o.slug === slug && o.status !== 'delivered');
  if (prior) throw new Error(`Check original order ${prior.orderId} in Your orders. Do not pay again.`);
  let order = { direct: true, orderId, slug, network, payer, origin, createdAt: Date.now() };
  function persist(status, txHash = order.txHash) {
    order = { ...order, status, txHash };
    localStorage.setItem(key, JSON.stringify(order));
    changed();
  }
  persist('submitted_uncertain');
  return {
    broadcast: txHash => persist('submitted', txHash),
    confirmed: () => persist('paid_delivery_pending'),
    delivered: artifactSha256 => { order.artifactSha256 = artifactSha256; persist('delivered'); },
    rejected: () => {
      if (order.status !== 'submitted_uncertain') return;
      localStorage.removeItem(key);
      changed();
    },
  };
}

function download(bytes, id) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = id.replace(/[^a-zA-Z0-9_-]/g, '_') + '.bin';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function mountBrowserOrders(mount) {
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.className = 'p38-btn-secondary';
  refresh.textContent = 'Load buyer orders';
  const notice = document.createElement('p');
  notice.setAttribute('role', 'status');
  const panel = document.createElement('div');
  mount.replaceChildren(refresh, notice, panel);
  let epoch = 0;
  let retryAuth = false;
  async function load(interactive = false) {
    const ticket = ++epoch;
    panel.replaceChildren();
    const account = readGlobalWalletSession().concordiumAddress;
    let token = account && readSellerSessionToken(account);
    const active = () => epoch === ticket && account === readGlobalWalletSession().concordiumAddress;
    const requireSession = () => {
      if (!active() || !account || !token || readSellerSessionToken(account) !== token) {
        throw new Error('Reconnect the buyer wallet and reload orders.');
      }
    };
    const client = createSharedOrderRecoveryClient({
      lobbyOrigin: lobby,
      getAuthHeaders: () => {
        requireSession();
        return { authorization: 'Bearer ' + token };
      },
    });
    const rows = localOrders(accounts());
    notice.textContent = 'Connect your Concordium buyer wallet in Launch to load Spend Control orders.';
    if (account && (interactive || token)) {
      notice.textContent = 'Loading orders…';
      try {
        if (!token || (interactive && retryAuth)) token = await ensureSellerAuthToken({
          lobbyOrigin: lobby, account, forceRefresh: retryAuth, purposeLabel: 'View buyer orders',
        });
        requireSession();
        const data = await client.listOrders();
        requireSession();
        retryAuth = false;
        rows.push(...data.orders);
        notice.textContent = 'Spend Control and orders placed in this browser. Recovery costs 0 CCD.';
      } catch {
        if (!active()) return;
        retryAuth = true;
        notice.textContent = 'Could not load buyer history. Reconnect your wallet. Do not pay again.';
        if (!rows.length) return;
      }
    } else if (!rows.length) return;
    if (!active()) return;

    async function check(o, recover) {
      if (!o.direct) {
        requireSession();
        const fresh = await client.reconcileOrder(o.orderId);
        requireSession();
        if (fresh.orderId !== o.orderId) throw new Error('Order reference changed. Refresh orders.');
        if (recover) {
          if (fresh.artifactSha256 !== o.artifactSha256) throw new Error('Receipt changed. Contact support.');
          const bytes = await client.downloadOrder(fresh);
          requireSession();
          download(bytes, o.orderId);
        } else await load();
        return;
      }
      if (o.origin !== lobby || o.payer !== account || !token) throw new Error('Load orders with the original buyer account or contact support with this reference. Do not pay again.');
      requireSession();
      const result = await fetch(lobby + '/x402/services/' + encodeURIComponent(o.slug) + '/invoke?statusOnly=1', {
        method: 'POST', redirect: 'error', cache: 'no-store', body: '{}',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token,
          'x-payment-identifier': o.orderId, 'x-agent-os-recovery': '1' },
      });
      requireSession();
      const data = await result.json();
      if (result.status === 202) throw new Error('Payment recorded. Delivery delayed. Keep ' + o.supportReference + '.');
      if (!result.ok || !data.recoveredExisting || data.paymentIdentifier !== o.orderId) {
        throw new Error('Order not confirmed. Keep ' + o.supportReference + ' and check the original transaction. Do not pay again.');
      }
      const output = data.output;
      const expected = await verifyDirectDelivery(data, o);
      if (recover) {
        let bytes;
        if (output.privateArtifactId && output.privateAccessToken) {
          const artifact = await createSharedOrderRecoveryClient({ lobbyOrigin: lobby }).recoverBuyerArtifact({
            artifactId: output.privateArtifactId, bearerToken: output.privateAccessToken,
          });
          if (!artifact.ok) throw new Error('Private result unavailable. Keep ' + o.supportReference + '.');
          bytes = artifact.bytes;
        } else bytes = new TextEncoder().encode(output.text || '');
        bytes = await verifiedBytes(bytes, expected);
        requireSession();
        download(bytes, o.orderId);
      }
      requireSession();
      const key = prefix + o.orderId;
      const original = localOrders([account]).find(row => row.orderId === o.orderId);
      if (original && original.status !== 'delivered') {
        localStorage.setItem(key, JSON.stringify({ ...original, status: 'delivered', artifactSha256: expected }));
        await load();
      }
    }
    renderSharedOrdersPanel(panel, {
      orders: rows, total: rows.length,
      onCheckStatus: o => check(o, false),
      onRecoverArtifact: o => check(o, true),
    });
  }
  const reload = (interactive = false) => load(interactive).catch(() => {
    notice.textContent = 'Order storage unavailable. Reconnect before continuing.';
  });
  refresh.addEventListener('click', async () => {
    refresh.disabled = true;
    try { await reload(true); } finally { refresh.disabled = false; }
  });
  window.addEventListener('buyer-session-changed', () => reload());
  window.addEventListener('agent-orders-changed', () => reload());
  window.addEventListener('storage', e => {
    if (!e.key || e.key.startsWith(prefix) || e.key === 'agent_os_global_wallet_session_v1') void reload();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      ++epoch;
      panel.replaceChildren();
    } else void reload();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) void reload(); });
  void reload();
}
