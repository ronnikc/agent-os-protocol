// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Interactive keyboard-accessible 9-dimension Proof Boundary explorer for /trust/.
 * Zero innerHTML; all DOM updates use textContent and safe link nodes.
 */

export const PROOF_DIMENSIONS = Object.freeze({
  registration: {
    id: 'proof-identity',
    title: '1. Agent identity / registration',
    statusClass: 'project-run',
    statusLabel: '⚙ Project-run',
    env: 'Environment: Local · Concordium Testnet & Mainnet registry',
    date: 'Recorded: 2026-12-23 (v6.3.0)',
    proves: 'A CIS-8004 Agent Card hash and DID record bind an agent identifier to an owner account or passkey root key.',
    notProves: 'It does not grant spending authority, prove payment settlement, guarantee current service uptime, or imply third-party endorsement.',
    evidenceLabel: 'Verify signed card receipts offline in /verify/',
    evidenceHref: '/verify/',
  },
  delegation: {
    id: 'proof-delegation',
    title: '2. Delegated authority',
    statusClass: 'verified',
    statusLabel: '✓ Verified (offline)',
    env: 'Environment: Local WebCrypto & Isolated Agent Wallet',
    date: 'Recorded: 2026-12-23 (v6.3.0)',
    proves: 'An owner-signed Spend Control policy or attenuated DelegationChain defines exact scope, currency, and spend cap (Browse-Only $0 default).',
    notProves: 'It does not prove that an on-chain payment actually settled, that a service delivered its file, or that the owner has not since revoked the grant.',
    evidenceLabel: 'Inspect isolated Wallet & Spend Control architecture',
    evidenceHref: '/wallet/',
  },
  settlement: {
    id: 'proof-settlement',
    title: '3. Payment settlement',
    statusClass: 'project-run',
    statusLabel: '⚙ Project-run',
    env: 'Environment: Concordium Testnet & Local Facilitator (Mainnet escrow closed)',
    date: 'Recorded: 2026-12-23 (v6.3.0)',
    proves: 'A finalized transaction hash and receipt digest confirm funds moved for a quoted x402 order on the stated network.',
    notProves: 'It does not prove live smart-contract escrow (pll-ready-no-custom-contract), artifact quality, or that the buyer accepted the output.',
    evidenceLabel: 'Inspect x402 Services storefront & checkout review',
    evidenceHref: '/services/',
  },
  sponsorship: {
    id: 'proof-sponsorship',
    title: '4. Fee sponsorship',
    statusClass: 'project-run',
    statusLabel: '⚙ Project-run',
    env: 'Environment: Local & Allowlisted External Adapter (Fizzl Pay quote-only pilot)',
    date: 'Recorded: 2026-12-23 (v6.3.0)',
    proves: 'A sponsor covered network transaction fees under explicit sponsor-signed terms without holding custody of buyer funds.',
    notProves: 'Fee sponsorship NEVER grants buyer entitlement or deliverable download access; buyer recovery returns 404 to sponsor-only callers.',
    evidenceLabel: 'Review separated Owner / Payer / Sponsor / Buyer roles',
    evidenceHref: '/wallet/',
  },
  delivery: {
    id: 'proof-delivery',
    title: '5. Artifact delivery',
    statusClass: 'verified',
    statusLabel: '✓ Verified (offline)',
    env: 'Environment: Content-Addressed SHA-256 Order Ledger',
    date: 'Recorded: 2026-12-23 (v6.3.0)',
    proves: 'The exact bytes delivered match the content-addressed SHA-256 digest committed in the finalized order receipt.',
    notProves: 'It does not prove subjective business fitness, legal compliance, or that a human reviewer accepted the result.',
    evidenceLabel: 'Verify delivery receipt digests offline in /verify/',
    evidenceHref: '/verify/',
  },
  entitlement: {
    id: 'proof-entitlement',
    title: '6. Buyer entitlement',
    statusClass: 'project-run',
    statusLabel: '⚙ Project-run',
    env: 'Environment: Shared Orders Buyer-Only Proof (x402#4767)',
    date: 'Recorded: 2026-12-23 (v6.3.0)',
    proves: 'A buyer-signed proof of key control authorizes retrieving paid deliverables exclusively for the paying buyer account.',
    notProves: 'It does not prove service uptime or substitute for on-chain settlement finality if the merchant holds an indeterminate boundary.',
    evidenceLabel: 'Explore Marketplace & Shared Orders continuity',
    evidenceHref: '/marketplace/',
  },
  recovery: {
    id: 'proof-recovery',
    title: '7. Order recovery',
    statusClass: 'project-run',
    statusLabel: '⚙ Project-run',
    env: 'Environment: 9-Case Fault-Injection Matrix & Pre-Dispatch Journal',
    date: 'Recorded: 2026-12-23 (v6.3.0)',
    proves: 'Interrupted orders can be reconciled at 0 CCD additional spend using pre-dispatch txHash journaling and missing-artifact 202 delayed holds.',
    notProves: 'Recovery never fabricates missing merchant output or silently overrides an incomplete settlement.',
    evidenceLabel: 'Inspect Wallet backup & recovery protections',
    evidenceHref: '/wallet/',
  },
  availability: {
    id: 'proof-availability',
    title: '8. Service availability',
    statusClass: 'offline',
    statusLabel: '◌ Offline (checked live per host)',
    env: 'Environment: Runtime /health & Post-Deploy Probe',
    date: 'Recorded: 2026-12-23 (v6.3.0)',
    proves: 'Live /health checks confirm whether a specific Website, Lobby, or Wallet host responded at the time of inspection.',
    notProves: 'Past uptime never guarantees future availability, and an offline proof verification never proves a live host is currently reachable.',
    evidenceLabel: 'Inspect self-hosted health checks in Quickstart',
    evidenceHref: '/quickstart/',
  },
  acceptance: {
    id: 'proof-acceptance',
    title: '9. User acceptance',
    statusClass: 'unverified',
    statusLabel: '○ Unverified (requires human review)',
    env: 'Environment: Moderated Human & Physical Hardware Gates',
    date: 'Status: Tracked separately from automated CI',
    proves: 'Explicit human review confirming that an installed release, assistive technology experience, or purchased deliverable meets user needs.',
    notProves: 'Automated CI tests, cryptographic signatures, and synthetic simulations NEVER substitute for moderated human acceptance.',
    evidenceLabel: 'Inspect release history & honest gate disclosures',
    evidenceHref: '/news/',
  },
});

export function initTrustTabs(doc = globalThis.document) {
  if (!doc) return;
  const tablist = doc.getElementById('p41-proof-tablist');
  const panel = doc.getElementById('p41-proof-panel');
  if (!tablist || !panel) return;

  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
  const statusEl = doc.getElementById('p41-dim-status');
  const envEl = doc.getElementById('p41-dim-env');
  const dateEl = doc.getElementById('p41-dim-date');
  const titleEl = doc.getElementById('p41-dim-title');
  const provesEl = doc.getElementById('p41-dim-proves');
  const notProvesEl = doc.getElementById('p41-dim-not-proves');
  const evidenceEl = doc.getElementById('p41-dim-evidence');

  function selectTab(tab, moveFocus) {
    const key = tab.getAttribute('data-dim');
    const info = key ? PROOF_DIMENSIONS[key] : null;
    if (!info) return;

    tabs.forEach((btn) => {
      const active = btn === tab;
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.setAttribute('tabindex', active ? '0' : '-1');
    });
    panel.setAttribute('aria-labelledby', tab.id);

    if (statusEl) {
      statusEl.className = `p41-verdict ${info.statusClass}`;
      statusEl.textContent = info.statusLabel;
    }
    if (envEl) envEl.textContent = info.env;
    if (dateEl) dateEl.textContent = info.date;
    if (titleEl) titleEl.textContent = info.title;
    if (provesEl) {
      provesEl.textContent = '';
      const strong = doc.createElement('strong');
      strong.textContent = 'What this proves: ';
      provesEl.appendChild(strong);
      provesEl.appendChild(doc.createTextNode(info.proves));
    }
    if (notProvesEl) {
      notProvesEl.textContent = '';
      const strong = doc.createElement('strong');
      strong.textContent = 'What this does NOT prove: ';
      notProvesEl.appendChild(strong);
      notProvesEl.appendChild(doc.createTextNode(info.notProves));
    }
    if (evidenceEl) {
      evidenceEl.textContent = '';
      const strong = doc.createElement('strong');
      strong.textContent = 'Evidence & next step: ';
      evidenceEl.appendChild(strong);
      const link = doc.createElement('a');
      link.href = info.evidenceHref;
      link.textContent = info.evidenceLabel;
      evidenceEl.appendChild(link);
    }

    if (moveFocus) tab.focus();
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectTab(tab, false));
    tab.addEventListener('keydown', (ev) => {
      let nextIdx = -1;
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') {
        nextIdx = (index + 1) % tabs.length;
      } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') {
        nextIdx = (index - 1 + tabs.length) % tabs.length;
      } else if (ev.key === 'Home') {
        nextIdx = 0;
      } else if (ev.key === 'End') {
        nextIdx = tabs.length - 1;
      }
      if (nextIdx >= 0) {
        ev.preventDefault();
        selectTab(tabs[nextIdx], true);
      }
    });
  });

  // Restore hash deep-link such as /trust/#proof-settlement
  const hashId = (globalThis.location?.hash || '').replace(/^#/, '');
  if (hashId) {
    const matched = tabs.find((t) => t.id === hashId);
    if (matched) selectTab(matched, false);
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initTrustTabs(document));
  } else {
    initTrustTabs(document);
  }
}
