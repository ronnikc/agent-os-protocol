// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 59 / Sprint 59.0.3 — Strictly Offline (`connect-src 'none'`) 3-Protocol Swarm
 * Comparison & Budgeted Message Bus Replay.
 * Zero network calls, zero inline `style=` attributes, zero raw HTML DOM injection sinks.
 */

(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const DATASET = {
    seed: 'agent-os-p59-protocols-v1',
    executionMode: 'scripted_offline_fixture',
    evidenceRevision: 'ev-arch-2027-01-rev3',
    identicalInputsDigest: 'e5e9a05c1d5ad12bcfc817e26a8028116bf92026507aa70a6f0794c8579b809d',
    question:
      'Should the payment verification worker migrate from single-region polling to regional outbox consumers with strict idempotency keys before Q2 release?',
    scenarios: [
      {
        protocol: 'hierarchical',
        label: 'Hierarchical',
        title: 'Hierarchical (Lead -> Sub-Manager -> Specialists)',
        summary: 'Strict tiered DM + specialist board ACLs; lead synthesizes specialist evidence before verified distinct-principal votes.',
        outcome: 'consensus_reached',
        winner: 'adopt_regional_outbox_with_canary',
        quorum: 3,
        votes: 4,
        dissentCount: 1,
        dissent: 'spec-latency voted defer_until_q3_audit — Prefer extra Q3 load soak despite 62ms p99 gain.',
        guard: '403 RECIPIENT_FORBIDDEN (spec-idempotency): Blocked unauthorized direct post to dm-lead-mgr outside specialist ACL.',
        messages: 5,
        refused: 0,
        nodes: [
          { id: 'lead-arch', label: 'Lead Arch', x: 180, y: 28, tone: 'lead' },
          { id: 'mgr-reliability', label: 'Mgr Reliability', x: 180, y: 92, tone: 'peer' },
          { id: 'spec-idempotency', label: 'Spec Idempotency', x: 80, y: 156, tone: 'worker' },
          { id: 'spec-latency', label: 'Spec Latency', x: 280, y: 156, tone: 'worker' },
        ],
        edges: [
          { from: 'lead-arch', to: 'mgr-reliability', label: 'DM 2', blocked: false },
          { from: 'mgr-reliability', to: 'spec-idempotency', label: 'Board 2', blocked: false },
          { from: 'mgr-reliability', to: 'spec-latency', label: 'Board 1', blocked: false },
        ],
        budgets: [
          { id: 'lead-arch', sent: 1, cap: 4, warn: false, note: '' },
          { id: 'mgr-reliability', sent: 2, cap: 4, warn: false, note: '' },
          { id: 'spec-idempotency', sent: 1, cap: 4, warn: false, note: '' },
          { id: 'spec-latency', sent: 1, cap: 4, warn: false, note: '' },
        ],
        tally: [
          { label: 'Adopt regional outbox + canary', count: 3 },
          { label: 'Keep single-region polling', count: 0 },
          { label: 'Defer until Q3 soak audit', count: 1 },
        ],
      },
      {
        protocol: 'peer_to_peer',
        label: 'Peer-to-Peer',
        title: 'Peer-to-Peer Mesh (Multi-Board Exchange)',
        summary: 'Four equal peers exchange findings across evidence & critique boards under hard per-agent 4-message caps.',
        outcome: 'consensus_reached',
        winner: 'adopt_regional_outbox_with_canary',
        quorum: 3,
        votes: 4,
        dissentCount: 1,
        dissent: 'peer-cost voted keep_single_region_polling — Preserves minimal ops footprint.',
        guard: '429 AGENT_SEND_BUDGET_EXCEEDED (peer-sre): Halted 5th peer message cleanly at hard per-agent send cap (4/4).',
        messages: 7,
        refused: 1,
        nodes: [
          { id: 'peer-sre', label: 'Peer SRE', x: 80, y: 42, tone: 'peer' },
          { id: 'peer-sec', label: 'Peer Sec', x: 280, y: 42, tone: 'peer' },
          { id: 'peer-cost', label: 'Peer Cost', x: 80, y: 146, tone: 'peer' },
          { id: 'peer-qa', label: 'Peer QA', x: 280, y: 146, tone: 'peer' },
        ],
        edges: [
          { from: 'peer-sre', to: 'peer-sec', label: 'Evidence 3', blocked: false },
          { from: 'peer-sec', to: 'peer-cost', label: 'Critique 2', blocked: false },
          { from: 'peer-qa', to: 'peer-sre', label: 'Evidence 2', blocked: false },
          { from: 'peer-sre', to: 'peer-cost', label: '429 Cap', blocked: true },
        ],
        budgets: [
          { id: 'peer-sre', sent: 4, cap: 4, warn: true, note: '429 AGENT_SEND_BUDGET_EXCEEDED' },
          { id: 'peer-sec', sent: 1, cap: 4, warn: false, note: '' },
          { id: 'peer-cost', sent: 1, cap: 4, warn: false, note: '' },
          { id: 'peer-qa', sent: 1, cap: 4, warn: false, note: '' },
        ],
        tally: [
          { label: 'Adopt regional outbox + canary', count: 3 },
          { label: 'Keep single-region polling', count: 1 },
          { label: 'Defer until Q3 soak audit', count: 0 },
        ],
      },
      {
        protocol: 'adversarial_debate',
        label: 'Adversarial Debate',
        title: 'Adversarial Structured Debate (PRO vs CON + Judge)',
        summary: 'Opposing PRO/CON advocates challenge evidence rev3 while an unconflicted independent judge verifies claims and breaks ties.',
        outcome: 'consensus_reached',
        winner: 'adopt_regional_outbox_with_canary',
        quorum: 3,
        votes: 4,
        dissentCount: 1,
        dissent: 'advocate-con voted defer_until_q3_audit — Retain Q3 soak audit before multi-region expansion.',
        guard: '403 FORGED_VOTE_REJECTED & 403 JUDGE_CONFLICT_FORBIDDEN fail closed against authoritative keyring.',
        messages: 5,
        refused: 0,
        nodes: [
          { id: 'advocate-pro', label: 'Advocate PRO', x: 75, y: 45, tone: 'pro' },
          { id: 'advocate-con', label: 'Advocate CON', x: 285, y: 45, tone: 'con' },
          { id: 'verifier-peer', label: 'Verifier Peer', x: 75, y: 150, tone: 'peer' },
          { id: 'independent-judge', label: 'Independent Judge', x: 285, y: 150, tone: 'judge' },
        ],
        edges: [
          { from: 'advocate-pro', to: 'advocate-con', label: 'PRO 2', blocked: false },
          { from: 'advocate-con', to: 'independent-judge', label: 'CON 1', blocked: false },
          { from: 'verifier-peer', to: 'independent-judge', label: 'Audit DM 2', blocked: false },
        ],
        budgets: [
          { id: 'advocate-pro', sent: 2, cap: 4, warn: false, note: '' },
          { id: 'advocate-con', sent: 1, cap: 4, warn: false, note: '' },
          { id: 'verifier-peer', sent: 1, cap: 4, warn: false, note: '' },
          { id: 'independent-judge', sent: 1, cap: 4, warn: false, note: '' },
        ],
        tally: [
          { label: 'Adopt regional outbox + canary', count: 3 },
          { label: 'Keep single-region polling', count: 0 },
          { label: 'Defer until Q3 soak audit', count: 1 },
        ],
      },
      {
        protocol: 'self_organizing',
        label: 'Self-Organizing',
        title: 'Self-Organizing Blackboard (Budgeted Discovery)',
        summary: 'Autonomous workers claim verification slices on one budgeted discovery board without widening permissions or resetting spent quotas.',
        outcome: 'consensus_reached',
        winner: 'adopt_regional_outbox_with_canary',
        quorum: 2,
        votes: 3,
        dissentCount: 1,
        dissent: 'worker-gamma voted keep_single_region_polling — Lower short-term operational complexity.',
        guard: '403 ALIAS_VOTE_FORBIDDEN rejected second vote from duplicate agent alias sharing principal-beta.',
        messages: 4,
        refused: 0,
        nodes: [
          { id: 'worker-alpha', label: 'Worker Alpha', x: 180, y: 36, tone: 'worker' },
          { id: 'worker-beta', label: 'Worker Beta', x: 75, y: 148, tone: 'worker' },
          { id: 'worker-gamma', label: 'Worker Gamma', x: 285, y: 148, tone: 'worker' },
        ],
        edges: [
          { from: 'worker-alpha', to: 'worker-beta', label: 'Board 2', blocked: false },
          { from: 'worker-beta', to: 'worker-gamma', label: 'Board 1', blocked: false },
          { from: 'worker-gamma', to: 'worker-alpha', label: 'Board 1', blocked: false },
        ],
        budgets: [
          { id: 'worker-alpha', sent: 2, cap: 4, warn: false, note: '' },
          { id: 'worker-beta', sent: 1, cap: 4, warn: false, note: '' },
          { id: 'worker-gamma', sent: 1, cap: 4, warn: false, note: '' },
        ],
        tally: [
          { label: 'Adopt regional outbox + canary', count: 2 },
          { label: 'Keep single-region polling', count: 1 },
          { label: 'Defer until Q3 soak audit', count: 0 },
        ],
      },
    ],
  };

  let activeProtocol = 'adversarial_debate';

  function el(tag, attrs, text) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== null && v !== undefined) node.setAttribute(k, String(v));
      }
    }
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs, text) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== null && v !== undefined) node.setAttribute(k, String(v));
      }
    }
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function render() {
    const root = document.getElementById('swarm-replay-root');
    if (!root) return;
    root.textContent = '';

    const scenario = DATASET.scenarios.find((s) => s.protocol === activeProtocol) || DATASET.scenarios[0];
    const statusRegion = el('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite', 'data-testid': 'spr-status' }, `Viewing ${scenario.title}`);
    root.appendChild(statusRegion);

    // Question card
    const qCard = el('section', { class: 'spr-card' });
    const meta = el('div', { class: 'spr-meta-row' });
    meta.appendChild(el('span', { class: 'spr-badge spr-badge-mint', 'data-testid': 'spr-exec-mode' }, `Execution: ${DATASET.executionMode}`));
    meta.appendChild(el('span', { class: 'spr-badge' }, `Evidence: ${DATASET.evidenceRevision}`));
    meta.appendChild(el('span', { class: 'spr-badge' }, `Inputs digest: ${DATASET.identicalInputsDigest.slice(0, 12)}`));
    meta.appendChild(el('span', { class: 'spr-badge' }, 'Cost: $0 · 0 network calls'));
    qCard.appendChild(meta);
    qCard.appendChild(el('p', { class: 'spr-question' }, DATASET.question));
    root.appendChild(qCard);

    // Protocol picker + active detail card
    const pickerCard = el('section', { class: 'spr-card' });
    const tablist = el('div', {
      class: 'spr-tablist',
      role: 'tablist',
      'aria-label': 'Choose Swarm Communication Protocol',
      'data-testid': 'spr-tablist',
    });
    for (const s of DATASET.scenarios) {
      const selected = s.protocol === activeProtocol;
      const btn = el(
        'button',
        {
          type: 'button',
          role: 'tab',
          id: `spr-tab-${s.protocol}`,
          class: 'spr-tab',
          'aria-selected': selected ? 'true' : 'false',
          tabindex: selected ? '0' : '-1',
          'data-testid': `spr-tab-${s.protocol}`,
        },
        s.label,
      );
      btn.addEventListener('click', () => {
        activeProtocol = s.protocol;
        render();
        document.getElementById(`spr-tab-${activeProtocol}`)?.focus({ preventScroll: true });
      });
      btn.addEventListener('keydown', ev => {
        const i = DATASET.scenarios.indexOf(s);
        const count = DATASET.scenarios.length;
        const next = { ArrowLeft: (i + count - 1) % count, ArrowRight: (i + 1) % count,
          Home: 0, End: count - 1 }[ev.key];
        if (typeof next !== 'number') return;
        ev.preventDefault();
        document.getElementById(`spr-tab-${DATASET.scenarios[next].protocol}`)?.click();
      });
      tablist.appendChild(btn);
    }
    pickerCard.appendChild(tablist);

    const panel = el('div', {
      role: 'tabpanel',
      'aria-labelledby': `spr-tab-${scenario.protocol}`,
      'data-testid': 'spr-active-panel',
    });
    panel.appendChild(el('h2', { 'data-testid': 'spr-active-title' }, scenario.title));
    panel.appendChild(el('p', { class: 'spr-subtitle' }, scenario.summary));

    const grid = el('div', { class: 'spr-grid-3' });

    // Column 1: SVG Message-Flow Graph
    const col1 = el('div', { class: 'spr-subcard' });
    col1.appendChild(el('h3', null, 'Message-Flow Topology (Native SVG)'));
    const svg = svgEl('svg', {
      class: 'spr-svg',
      viewBox: '0 0 360 190',
      role: 'img',
      'aria-label': `${scenario.label} message flow diagram`,
    });
    const nodeMap = new Map(scenario.nodes.map((n) => [n.id, n]));
    for (const edge of scenario.edges) {
      const src = nodeMap.get(edge.from);
      const dst = nodeMap.get(edge.to);
      if (!src || !dst) continue;
      svg.appendChild(
        svgEl('line', {
          x1: src.x,
          y1: src.y,
          x2: dst.x,
          y2: dst.y,
          class: edge.blocked ? 'spr-edge spr-edge-blocked' : 'spr-edge',
        }),
      );
      svg.appendChild(
        svgEl(
          'text',
          {
            x: Math.round((src.x + dst.x) / 2),
            y: Math.round((src.y + dst.y) / 2) - 5,
            'text-anchor': 'middle',
            class: 'spr-edge-lbl',
          },
          edge.label,
        ),
      );
    }
    for (const node of scenario.nodes) {
      const g = svgEl('g', { class: `spr-node spr-node--${node.tone}` });
      g.appendChild(svgEl('rect', { x: node.x - 58, y: node.y - 16, width: 116, height: 32, rx: 6 }));
      g.appendChild(svgEl('text', { x: node.x, y: node.y + 4, 'text-anchor': 'middle', class: 'spr-node-lbl' }, node.label));
      svg.appendChild(g);
    }
    col1.appendChild(svg);
    grid.appendChild(col1);

    // Column 2: Per-agent Send Budgets
    const col2 = el('div', { class: 'spr-subcard' });
    col2.appendChild(el('h3', null, 'Per-Agent Send Budgets'));
    const bList = el('ul', { class: 'spr-list', 'data-testid': 'spr-budget-list' });
    for (const b of scenario.budgets) {
      const li = el('li');
      const head = el('div', { class: 'spr-bar-head' });
      head.appendChild(el('label', { for: `spr-b-${b.id}` }, b.id));
      head.appendChild(el('span', { class: 'spr-mono' }, `${b.sent}/${b.cap}${b.note ? ` · ${b.note}` : ''}`));
      li.appendChild(head);
      li.appendChild(
        el('progress', {
          id: `spr-b-${b.id}`,
          class: b.warn ? 'spr-progress spr-progress-warn' : 'spr-progress',
          max: b.cap,
          value: b.sent,
        }),
      );
      bList.appendChild(li);
    }
    col2.appendChild(bList);
    grid.appendChild(col2);

    // Column 3: Verified Votes & Dissent
    const col3 = el('div', { class: 'spr-subcard' });
    col3.appendChild(el('h3', null, 'Verified Cryptographic Votes & Dissent'));
    const tList = el('ul', { class: 'spr-list', 'data-testid': 'spr-vote-tally' });
    for (let idx = 0; idx < scenario.tally.length; idx++) {
      const row = scenario.tally[idx];
      const li = el('li');
      const head = el('div', { class: 'spr-bar-head' });
      head.appendChild(el('label', { for: `spr-v-${idx}` }, row.label));
      head.appendChild(el('span', { class: 'spr-mono' }, `${row.count} / ${scenario.votes}`));
      li.appendChild(head);
      li.appendChild(el('progress', { id: `spr-v-${idx}`, class: 'spr-progress', max: scenario.votes, value: row.count }));
      tList.appendChild(li);
    }
    col3.appendChild(tList);
    col3.appendChild(el('p', { class: 'spr-note-box', 'data-testid': 'spr-dissent' }, `Dissent: ${scenario.dissent}`));
    col3.appendChild(el('p', { class: 'spr-note-box', 'data-testid': 'spr-guard' }, `Policy example · ${scenario.guard}`));
    grid.appendChild(col3);

    panel.appendChild(grid);
    pickerCard.appendChild(panel);
    root.appendChild(pickerCard);

    // Side-by-side 3-protocol comparison table
    const tableWrap = el('div', {
      tabindex: '0',
      role: 'region',
      'aria-labelledby': 'spr-cmp-caption',
      class: 'spr-table-wrap',
      'data-testid': 'spr-table-wrap',
    });
    const table = el('table', { class: 'spr-table', 'data-testid': 'spr-comparison-table' });
    table.appendChild(
      el('caption', { id: 'spr-cmp-caption' }, 'Side-by-Side 3-Protocol Comparison on Identical Inputs (scripted_offline_fixture · $0)'),
    );
    const thead = el('thead');
    const headRow = el('tr');
    for (const col of ['Protocol', 'Consensus Outcome', 'Winner', 'Verified Votes / Quorum', 'Dissent', 'Bus Msgs (Blocked)', 'Metered Spend']) {
      headRow.appendChild(el('th', { scope: 'col' }, col));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = el('tbody');
    for (const s of DATASET.scenarios.slice(0, 3)) {
      const tr = el('tr');
      tr.appendChild(el('th', { scope: 'row' }, s.label));
      tr.appendChild(el('td', null, s.outcome));
      const winTd = el('td');
      winTd.appendChild(el('code', null, s.winner));
      tr.appendChild(winTd);
      tr.appendChild(el('td', null, `${s.votes} / ${s.quorum}`));
      tr.appendChild(el('td', null, String(s.dissentCount)));
      tr.appendChild(el('td', null, `${s.messages} (${s.refused} blocked)`));
      tr.appendChild(el('td', null, '$0'));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    root.appendChild(tableWrap);
  }

  document.addEventListener('DOMContentLoaded', render);
})();
