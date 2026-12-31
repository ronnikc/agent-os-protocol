// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Shows the live list of Mainnet test payments.
const box = document.getElementById('caw-testers');
const make = (tag, text, props = {}) => Object.assign(document.createElement(tag), { textContent: text, ...props });
const when = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
let shown = '';

function render(list) {
  const key = JSON.stringify(list.latest) + list.payments;
  if (key === shown) return;
  shown = key;
  if (!list.payments) {
    box.replaceChildren(make('p', 'No Mainnet test yet. Yours can be the first.', { className: 'caw-tester-count' }));
    return;
  }
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const count = make('p', `${plural(list.payments, 'payment')} from ${plural(list.accounts, 'account')}`, { className: 'caw-tester-count' });
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const title of ['Account', 'Amount', 'Time', 'Transaction']) head.append(make('th', title, { scope: 'col' }));
  const body = table.createTBody();
  for (const item of list.latest) {
    const row = body.insertRow();
    row.append(make('td', item.account), make('td', `${item.amount} CCD`), make('td', when.format(new Date(item.time))));
    const url = new URL(item.url);
    const link = make('a', `${item.transaction.slice(0, 8)}…`, { href: url.origin === 'https://ccdscan.io' ? url.href : '#testers', target: '_blank', rel: 'noopener noreferrer' });
    link.setAttribute('aria-label', `Transaction ${item.transaction.slice(0, 8)} on CCDScan`);
    row.insertCell().append(link);
  }
  const wrap = make('div', '', { className: 'caw-table' });
  wrap.append(table);
  box.replaceChildren(count, wrap);
}

async function load() {
  if (document.hidden) return;
  try {
    const response = await fetch('/api/agent-wallet-testers.json');
    if (!response.ok) throw new Error(String(response.status));
    render(await response.json());
  } catch {
    if (!shown) box.replaceChildren(make('p', 'The chain could not be read. The list loads again in 30 seconds.'));
  }
}

if (box) {
  load();
  setInterval(load, 30_000);
  document.addEventListener('visibilitychange', load);
}
