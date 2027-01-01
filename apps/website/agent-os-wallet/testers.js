// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Shows the payments that reached our shop, read from each chain.
const box = document.getElementById('aosw-testers');
const make = (tag, text, props = {}) => Object.assign(document.createElement(tag), { textContent: text, ...props });
const when = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const NETWORKS = [
  { id: 'base', name: 'Base', note: 'real USDC', explorer: 'https://basescan.org' },
  { id: 'mainnet', name: 'Concordium', note: 'real CCD', explorer: 'https://ccdscan.io' },
  { id: 'base-sepolia', name: 'Base Sepolia', note: 'test USDC', explorer: 'https://sepolia.basescan.org', test: true },
  { id: 'solana-devnet', name: 'Solana Devnet', note: 'test USDC', explorer: 'https://explorer.solana.com', test: true },
];
const parts = new Map();
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Title, number of payments, and the newest ones. Test money stays folded until someone opens it. */
function render(part, { name, note, explorer }, list) {
  part.title.textContent = `${name}, ${note}${list?.payments ? `: ${plural(list.payments, 'payment')} from ${plural(list.accounts, 'account')}` : ''}`;
  if (!list) return make('p', 'This chain could not be read. The list loads again in 30 seconds.');
  if (!list.payments) return make('p', 'No payment yet. Yours can be the first.');
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const text of ['Account', 'Amount', 'Time', 'Transaction']) head.append(make('th', text, { scope: 'col' }));
  const body = table.createTBody();
  for (const item of list.latest.slice(0, 8)) {
    const row = body.insertRow();
    row.append(make('td', item.account), make('td', `${item.amount} ${list.currency === 'CCD' ? 'CCD' : 'USDC'}`), make('td', when.format(new Date(item.time))));
    const url = new URL(item.url);
    const link = make('a', `${item.transaction.slice(0, 8)}…`, { href: url.origin === explorer ? url.href : '#testers', target: '_blank', rel: 'noopener noreferrer' });
    link.setAttribute('aria-label', `Transaction ${item.transaction.slice(0, 8)} on ${name}`);
    row.insertCell().append(link);
  }
  const wrap = make('div', '', { className: 'caw-table' });
  wrap.append(table);
  return wrap;
}

async function load(network) {
  if (document.hidden) return;
  const part = parts.get(network.id);
  try {
    const response = await fetch(`/api/agent-wallet-testers.json?network=${network.id}`);
    if (!response.ok) throw new Error(String(response.status));
    const list = await response.json();
    const key = JSON.stringify(list.latest) + list.payments;
    if (key === part.shown) return;
    part.shown = key;
    part.body.replaceChildren(render(part, network, list));
  } catch {
    // What was shown before stays.
    if (!part.shown) part.body.replaceChildren(render(part, network));
  }
}

if (box) {
  for (const network of NETWORKS) {
    const element = make(network.test ? 'details' : 'div', '', { className: network.test ? 'caw-details' : 'aosw-live' });
    const title = make(network.test ? 'summary' : 'h3', `${network.name}, ${network.note}`, { className: network.test ? '' : 'p38-h3' });
    const body = make('div', '');
    body.append(make('p', 'Reading the chain.', { className: 'p38-muted' }));
    element.append(title, body);
    parts.set(network.id, { element, title, body, shown: '' });
  }
  box.replaceChildren(...[...parts.values()].map(p => p.element));
  const all = () => NETWORKS.forEach(load);
  all();
  setInterval(all, 30_000);
  document.addEventListener('visibilitychange', all);
}
