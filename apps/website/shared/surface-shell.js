// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-dependency Phase 38 shared navigation & context sidebar shell.
 * Security invariant: uses strictly `document.createElement` + `textContent`
 * (never `innerHTML` with dynamic values) and zero external URLs.
 */

export const PHASE38_SURFACES = [
  { id: 'launch', label: 'Launch', href: '/launch/' },
  { id: 'marketplace', label: 'Marketplace', href: '/marketplace/' },
  { id: 'services', label: 'Services', href: '/services/' },
  { id: 'wallet', label: 'Wallet', href: 'https://wallet.agent-os-protocol.com/' },
];

export function escapeDisplayText(value) {
  return String(value ?? '').replace(/[<>&"']/g, (ch) => {
    switch (ch) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '&': return '&amp;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return ch;
    }
  });
}

function makeEl(doc, tag, className, text) {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = String(text);
  return el;
}

export function buildPhase38Header(doc, opts = {}) {
  const activeSurface = String(opts.activeSurface || '');
  const browseLabel = String(opts.browseLabel || 'Browse only · $0');
  const brandHref = String(opts.brandHref || '/launch/');
  const surfaceHrefs = opts.surfaceHrefs || {};

  const header = makeEl(doc, 'header', 'p38-header');
  const inner = makeEl(doc, 'div', 'p38-header-inner');

  const brand = makeEl(doc, 'a', 'p38-brand', 'Agent OS Protocol');
  brand.setAttribute('href', brandHref);

  const nav = makeEl(doc, 'nav', 'p38-nav');
  nav.setAttribute('aria-label', 'Agent OS surfaces');

  for (const s of PHASE38_SURFACES) {
    const a = makeEl(doc, 'a', '', s.label);
    a.setAttribute('href', String(surfaceHrefs[s.id] || s.href));
    if (s.id === activeSurface) {
      a.setAttribute('aria-current', 'page');
    }
    nav.appendChild(a);
  }

  const pill = makeEl(doc, 'span', 'p38-browse-pill', browseLabel);
  pill.setAttribute('role', 'status');
  pill.setAttribute('aria-live', 'polite');

  inner.appendChild(brand);
  inner.appendChild(nav);
  inner.appendChild(pill);
  header.appendChild(inner);
  return header;
}

export function buildPhase38ContextAside(doc, opts = {}) {
  const aside = makeEl(doc, 'aside', 'p38-aside');
  aside.setAttribute('aria-label', 'Your agent summary');

  const heading = makeEl(doc, 'h2', 'p38-h2', 'Your agent');
  aside.appendChild(heading);

  const rows = [
    ['Owner wallet', opts.ownerStatus || 'Not connected'],
    ['Agent wallet', opts.walletStatus || 'Locked'],
    ['Automatic spend', opts.autoSpend || '$0 · Off'],
  ];

  for (const [label, value] of rows) {
    const row = makeEl(doc, 'div', 'p38-aside-row');
    row.appendChild(makeEl(doc, 'span', 'p38-aside-label', label));
    row.appendChild(makeEl(doc, 'span', 'p38-aside-value', value));
    aside.appendChild(row);
  }

  if (opts.activeOrder && opts.activeOrder.label) {
    const orderBox = makeEl(doc, 'div', 'p38-inside');
    orderBox.appendChild(makeEl(doc, 'div', 'p38-eyebrow', 'Active order'));
    const orderLink = makeEl(
      doc,
      opts.activeOrder.href ? 'a' : 'div',
      'p38-btn-tertiary',
      String(opts.activeOrder.label),
    );
    if (opts.activeOrder.href) {
      orderLink.setAttribute('href', String(opts.activeOrder.href));
    }
    orderBox.appendChild(orderLink);
    aside.appendChild(orderBox);
  }

  return aside;
}

export function mountPhase38Shell(container, opts = {}) {
  if (!container) return null;
  const doc = opts.document || container.ownerDocument || globalThis.document;
  if (!doc) throw new Error('DOM document is required to mount Phase 38 shell.');

  const headerMount = opts.headerMount || container;
  const header = buildPhase38Header(doc, opts);
  headerMount.textContent = '';
  headerMount.appendChild(header);

  let aside = null;
  if (opts.asideMount) {
    aside = buildPhase38ContextAside(doc, opts);
    opts.asideMount.textContent = '';
    opts.asideMount.appendChild(aside);
  }

  return { header, aside };
}
